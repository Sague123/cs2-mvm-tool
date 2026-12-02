// cs2-mvm-tool — мост между CS2 (HLAE mirv_script) и приложением.
//
// Запуск в игре (CS2, запущенная через HLAE):
//   mirv_script_load "C:\путь\к\cs2-mvm-tool\hlae\bridge.js"
//
// Скрипт можно загружать повторно (горячая перезагрузка): старое соединение и
// старые хуки снимаются автоматически.
//
// Требуется HLAE 2.191.0+ (mirv.events, getDemoFilePath).
// Протокол сообщений описан в docs/PROTOCOL.md.

{
	const ID = 'cs2-mvm-tool/bridge';
	const BRIDGE_VERSION = '0.2.0';
	// 127.0.0.1, а не localhost: на Windows localhost может резолвиться в ::1.
	const WS_ADDRESS = 'ws://127.0.0.1:31337/mirv?hlae=1';

	const FRAME_START = 0; // SOURCESDK_CS2.ClientFrameStage_t.FRAME_START
	const FRAME_RENDER_PASS = 12; // SOURCESDK_CS2.ClientFrameStage_t.FRAME_RENDER_PASS

	const RECONNECT_INTERVAL_MS = 1000;
	const STATE_MIN_INTERVAL_MS = 33; // не чаще ~30 раз в секунду
	const STATE_HEARTBEAT_MS = 1000;

	// Игровые события, которые пересылаются в приложение.
	const FORWARDED_EVENTS = new Set([
		'player_death',
		'round_start',
		'round_freeze_end',
		'round_end',
		'round_officially_ended',
		'bomb_planted',
		'bomb_defused',
		'bomb_exploded',
		'begin_new_match'
	]);

	const UINT16_MAX = 0xffff;

	// Настройки от приложения
	const config = {
		clearDeathmsgOnRoundStart: false
	};

	// «Догонка»: быстро проиграть от начала раунда до нужного тика, чтобы киллфид
	// успел набрать все строки, затем вернуть скорость (и поставить паузу).
	const PRIME_SPEED = 8;
	const PRIME_TIMEOUT_MS = 30000;
	let prime = null; // { from, to, speed, pause, phase: 'seeking'|'running', startedAt }

	// ---------------------------------------------------------------------
	// WebSocket-соединение.
	// Все операции записи (feed/flush/close) выстраиваются в одну цепочку
	// промисов: HLAE отклоняет новую асинхронную операцию, пока не завершилась
	// предыдущая.
	// ---------------------------------------------------------------------
	class BridgeConnection {
		constructor() {
			this.wsIn = null;
			this.wsOut = null;
			this.inbox = [];
			this.error = null;
			this.closed = true;
			this.connecting = false;
			this.outChain = Promise.resolve();
			this.pendingFlush = false;
		}

		isConnected() {
			return this.error === null && this.wsOut !== null && !this.closed;
		}

		async connect(address) {
			if (this.connecting || this.isConnected()) return;
			this.connecting = true;
			this.error = null;
			this.inbox = [];
			this.outChain = Promise.resolve();
			try {
				const ws = await mirv.connect_async(address);
				this.wsIn = ws.in;
				this.wsOut = ws.out;
				this.closed = false;
				this.readLoop();
			} catch (e) {
				this.fail(e);
			} finally {
				this.connecting = false;
			}
		}

		fail(e) {
			if (this.error === null) this.error = e;
			this.closed = true;
			this.dropAll();
		}

		dropAll() {
			try {
				if (this.wsIn) this.wsIn.drop();
			} catch (e) {
				// уже освобождён
			}
			try {
				if (this.wsOut) this.wsOut.drop();
			} catch (e) {
				// уже освобождён
			}
			this.wsIn = null;
			this.wsOut = null;
		}

		async readLoop() {
			try {
				while (this.wsIn) {
					const message = await this.wsIn.next();
					if (message === null) {
						this.closed = true;
						this.dropAll();
						break;
					}
					if (typeof message === 'string') this.inbox.push(message);
					// Бинарные сообщения протоколом не используются.
					else if (message && typeof message.consume === 'function') message.consume();
				}
			} catch (e) {
				this.fail(e);
			}
		}

		next() {
			return this.inbox.length > 0 ? this.inbox.shift() : null;
		}

		enqueue(op) {
			this.outChain = this.outChain
				.then(() => {
					if (this.wsOut && !this.closed) return op(this.wsOut);
					return undefined;
				})
				.catch((e) => this.fail(e));
			return this.outChain;
		}

		send(obj) {
			if (!this.isConnected()) return;
			const text = JSON.stringify(obj);
			this.enqueue((out) => out.feed(text));
			this.pendingFlush = true;
		}

		flush() {
			if (!this.pendingFlush || !this.isConnected()) return;
			this.pendingFlush = false;
			this.enqueue((out) => out.flush());
		}

		close() {
			if (!this.wsOut) return;
			this.enqueue((out) => out.close());
		}
	}

	// ---------------------------------------------------------------------
	// Горячая перезагрузка: закрываем соединение предыдущей версии скрипта.
	// ---------------------------------------------------------------------
	const globalKey = '__cs2MvmToolBridge';
	const previous = globalThis[globalKey];
	if (previous && previous.conn) {
		try {
			previous.conn.close();
		} catch (e) {
			// ignore
		}
	}

	const conn = new BridgeConnection();
	const bridge = { conn, version: BRIDGE_VERSION };
	globalThis[globalKey] = bridge;

	// ---------------------------------------------------------------------
	// Вспомогательные функции
	// ---------------------------------------------------------------------
	function nowMs() {
		return Date.now();
	}

	function safe(fn, fallback) {
		try {
			const v = fn();
			return v === undefined ? fallback : v;
		} catch (e) {
			return fallback;
		}
	}

	function readState() {
		const playing = safe(() => mirv.isPlayingDemo(), false);
		return {
			playing,
			paused: playing ? safe(() => mirv.isDemoPaused(), false) : false,
			tick: playing ? safe(() => mirv.getDemoTick(), null) : null,
			time: playing ? safe(() => mirv.getDemoTime(), null) : null
		};
	}

	function playerInfo(userId) {
		// В CS2 userid + 1 = индекс сущности контроллера игрока.
		if (typeof userId !== 'number' || userId === UINT16_MAX || userId < 0) return null;
		const ctrl = safe(() => mirv.getEntityFromIndex(userId + 1), null);
		if (!ctrl || !safe(() => ctrl.isPlayerController(), false)) return null;
		const steamId = safe(() => ctrl.getSteamId(), null);
		return {
			userId,
			name: safe(() => ctrl.getSanitizedPlayerName(), null) || safe(() => ctrl.getPlayerName(), null),
			steamId: steamId === null ? null : steamId.toString(),
			team: safe(() => ctrl.getTeam(), null) // 2 = T, 3 = CT
		};
	}

	function parseEventData(raw) {
		try {
			return JSON.parse(raw);
		} catch (e) {
			return { raw };
		}
	}

	function sendHello() {
		const demoPath = safe(() => mirv.getDemoFilePath(), null);
		conn.send({
			type: 'hello',
			bridge: BRIDGE_VERSION,
			demoPath,
			demoPathResolved: demoPath ? safe(() => mirv.resolveGamePath(demoPath), null) : null,
			gameDir: safe(() => mirv.getGameDirectory(), null)
		});
	}

	// ---------------------------------------------------------------------
	// Входящие команды от приложения
	// ---------------------------------------------------------------------
	function exec(cmd) {
		mirv.exec(cmd);
	}

	function handleMessage(text) {
		let msg;
		try {
			msg = JSON.parse(text);
		} catch (e) {
			conn.send({ type: 'error', message: 'bad json' });
			return;
		}
		switch (msg.type) {
			case 'ping':
				conn.send({ type: 'pong', t: msg.t });
				break;
			case 'exec':
				if (typeof msg.cmd === 'string' && msg.cmd.length > 0) exec(msg.cmd);
				break;
			case 'seek': {
				const tick = Math.max(0, Math.floor(Number(msg.tick) || 0));
				exec('mirv_skip tick to ' + tick);
				break;
			}
			case 'skip': {
				const ticks = Math.floor(Number(msg.ticks) || 0);
				if (ticks !== 0) exec('mirv_skip tick ' + ticks);
				break;
			}
			case 'pause':
				exec('demo_pause');
				break;
			case 'resume':
				exec('demo_resume');
				break;
			case 'togglePause':
				exec('demo_togglepause');
				break;
			case 'timescale': {
				const v = Math.min(16, Math.max(0.01, Number(msg.value) || 1));
				exec('demo_timescale ' + v);
				break;
			}
			case 'hello':
				sendHello();
				break;
			case 'config':
				if (typeof msg.clearDeathmsgOnRoundStart === 'boolean')
					config.clearDeathmsgOnRoundStart = msg.clearDeathmsgOnRoundStart;
				break;
			case 'seekPrimed': {
				const from = Math.max(0, Math.floor(Number(msg.fromTick) || 0));
				const to = Math.max(from, Math.floor(Number(msg.toTick) || 0));
				prime = {
					from,
					to,
					speed: Math.min(16, Math.max(0.01, Number(msg.speed) || 1)),
					pause: msg.pause !== false,
					phase: 'seeking',
					startedAt: nowMs()
				};
				exec('mirv_deathmsg clear');
				exec('mirv_skip tick to ' + from);
				exec('demo_resume');
				exec('demo_timescale ' + PRIME_SPEED);
				break;
			}
			default:
				conn.send({ type: 'error', message: 'unknown type: ' + msg.type });
		}
	}

	// ---------------------------------------------------------------------
	// Хуки
	// ---------------------------------------------------------------------
	let lastConnectAttempt = 0;
	let wasConnected = false;
	let lastState = null;
	let lastStateSent = 0;

	function maybeSendState() {
		const state = readState();
		const t = nowMs();
		const changed =
			!lastState ||
			lastState.tick !== state.tick ||
			lastState.paused !== state.paused ||
			lastState.playing !== state.playing;
		const pausedChanged = !lastState || lastState.paused !== state.paused || lastState.playing !== state.playing;
		if (
			(changed && (pausedChanged || t - lastStateSent >= STATE_MIN_INTERVAL_MS)) ||
			t - lastStateSent >= STATE_HEARTBEAT_MS
		) {
			conn.send({ type: 'state', ...state });
			lastState = state;
			lastStateSent = t;
		}
	}

	function finishPrime(ok) {
		if (!prime) return;
		exec('demo_timescale ' + prime.speed);
		if (prime.pause) exec('demo_pause');
		conn.send({ type: 'primed', ok, tick: safe(() => mirv.getDemoTick(), null) });
		prime = null;
	}

	function updatePrime() {
		if (!prime) return;
		const tick = safe(() => mirv.getDemoTick(), null);
		if (nowMs() - prime.startedAt > PRIME_TIMEOUT_MS) {
			finishPrime(false);
			return;
		}
		if (tick === null) return;
		// Сначала дожидаемся, что перемотка к началу раунда применилась.
		if (prime.phase === 'seeking') {
			if (tick <= prime.to && Math.abs(tick - prime.from) < 256) prime.phase = 'running';
			return;
		}
		if (tick >= prime.to) finishPrime(true);
	}

	mirv.events.clientFrameStageNotify.off(ID);
	mirv.events.gameEvent.off(ID);

	mirv.events.clientFrameStageNotify.on(ID, (e) => {
		if (globalThis[globalKey] !== bridge) return; // устаревшая версия скрипта

		if (e.curStage === FRAME_START && e.isBefore) {
			if (!conn.isConnected()) {
				if (wasConnected) {
					wasConnected = false;
					mirv.warning('[cs2-mvm-tool] Соединение потеряно, переподключаюсь...\n');
				}
				const t = nowMs();
				if (!conn.connecting && t - lastConnectAttempt >= RECONNECT_INTERVAL_MS) {
					lastConnectAttempt = t;
					conn.connect(WS_ADDRESS);
				}
			} else {
				if (!wasConnected) {
					wasConnected = true;
					lastState = null;
					mirv.message('[cs2-mvm-tool] Подключено к ' + WS_ADDRESS + '\n');
					sendHello();
				}
				for (let m = conn.next(); m !== null; m = conn.next()) {
					try {
						handleMessage(m);
					} catch (err) {
						mirv.warning('[cs2-mvm-tool] Ошибка обработки сообщения: ' + err + '\n');
					}
				}
				updatePrime();
				maybeSendState();
				conn.flush();
			}

			// Просим HLAE обработать асинхронные задачи (WebSocket) лишний раз.
			mirv.run_jobs();
			mirv.run_jobs_async();
		}

		if (e.curStage === FRAME_RENDER_PASS && e.isBefore) {
			conn.flush();
		}
	});

	mirv.events.gameEvent.on(ID, (e) => {
		if (globalThis[globalKey] !== bridge) return;
		if (e.name === 'round_start' && config.clearDeathmsgOnRoundStart) exec('mirv_deathmsg clear');
		if (!conn.isConnected() || !FORWARDED_EVENTS.has(e.name)) return;

		const data = parseEventData(e.data);
		if (e.name === 'player_death') {
			data.attacker_info = playerInfo(data.attacker);
			data.victim_info = playerInfo(data.userid);
			data.assister_info = playerInfo(data.assister);
		}
		conn.send({
			type: 'gameEvent',
			name: e.name,
			tick: safe(() => mirv.getDemoTick(), null),
			data
		});
	});

	mirv.message('[cs2-mvm-tool] bridge ' + BRIDGE_VERSION + ' загружен, жду приложение на ' + WS_ADDRESS + '\n');
}
