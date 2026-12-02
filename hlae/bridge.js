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
//
// Консольные команды (можно забиндить):
//   mvm_cam_key     — поставить ключ камеры в текущем виде и моменте демки
//   mvm_cam_toggle  — включить / выключить камеру из приложения

if (typeof mirv === 'undefined' || !mirv.events || !mirv.events.cViewRenderSetupView) {
	// Старый HLAE: без mirv.events мост работать не может.
	if (typeof mirv !== 'undefined')
		mirv.warning('[cs2-mvm-tool] Нужен HLAE 2.191.0 или новее (нет mirv.events). Обновите HLAE.\n');
} else {
	const ID = 'cs2-mvm-tool/bridge';
	const BRIDGE_VERSION = '0.6.0';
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

	// ---------------------------------------------------------------------
	// Нативный мост движка SourceMVM_adv: mirv.mvmCall(name, argsJson) -> JSON-текст.
	// В обычном HLAE функции нет — тогда нативные панели недоступны.
	// ---------------------------------------------------------------------
	function nativeAvailable() {
		return typeof mirv.mvmCall === 'function';
	}

	function nativeCall(name, args) {
		if (!nativeAvailable()) return { error: 'нужна сборка SourceMVM_adv (в этом HLAE нет mirv.mvmCall)' };
		let raw;
		try {
			raw = mirv.mvmCall(String(name), args === undefined || args === null ? undefined : JSON.stringify(args));
		} catch (e) {
			return { error: String(e) };
		}
		if (raw === undefined) return { error: 'неизвестный вызов: ' + name };
		try {
			return JSON.parse(raw);
		} catch (e) {
			return { raw: String(raw) };
		}
	}

	function sendHello() {
		const demoPath = safe(() => mirv.getDemoFilePath(), null);
		conn.send({
			type: 'hello',
			bridge: BRIDGE_VERSION,
			native: nativeAvailable() ? safe(() => nativeCall('version'), null) : null,
			demoPath,
			demoPathResolved: demoPath ? safe(() => mirv.resolveGamePath(demoPath), null) : null,
			gameDir: safe(() => mirv.getGameDirectory(), null)
		});
	}

	// ---------------------------------------------------------------------
	// Камера: ключи из приложения, расчёт каждый кадр (общий код с интерфейсом)
	// ---------------------------------------------------------------------
	// <camera-eval> — сгенерировано tools/sync-camera-eval.mjs из app/public/camera-eval.js, не редактировать
	// cs2-mvm-tool: расчёт камеры по ключам.
	//
	// ОДИН И ТОТ ЖЕ КОД работает в интерфейсе (превью, graph editor) и в игре
	// (hlae/bridge.js содержит копию между метками camera-eval). После правки этого
	// файла выполните: node tools/sync-camera-eval.mjs
	//
	// Ключ: { id, t (тик, дробный), x, y, z, pitch, yaw, roll, fov,
	//         interp: 'bezier' | 'linear' | 'hold'   — как идти к СЛЕДУЮЩЕМУ ключу,
	//         tan: { <канал>: { mode: 'auto' | 'flat' | 'linear' | 'user', in, out } } }
	// Каждый канал — отдельная кривая значения от времени (как в graph editor UE / AE).
	// Наклоны тангентов — в единицах канала за тик.

	(function (root) {
		'use strict';

		var CHANNELS = ['x', 'y', 'z', 'pitch', 'yaw', 'roll', 'fov'];
		var POSITION = { x: true, y: true, z: true };

		function sortKeys(keys) {
			var ks = keys.slice();
			ks.sort(function (a, b) {
				return a.t - b.t;
			});
			return ks;
		}

		function tanOf(k, ch) {
			return (k.tan && k.tan[ch]) || null;
		}

		function sign(v) {
			return v > 0 ? 1 : v < 0 ? -1 : 0;
		}

		// Наклоны (in/out) каждого ключа для канала.
		function slopes(ks, ch) {
			var n = ks.length;
			var res = new Array(n);
			for (var i = 0; i < n; i++) {
				var k = ks[i];
				var tm = tanOf(k, ch);
				var mode = (tm && tm.mode) || 'auto';
				var dPrev = i > 0 ? (k[ch] - ks[i - 1][ch]) / Math.max(1e-6, k.t - ks[i - 1].t) : null;
				var dNext = i < n - 1 ? (ks[i + 1][ch] - k[ch]) / Math.max(1e-6, ks[i + 1].t - k.t) : null;
				if (mode === 'user') {
					var sin = typeof tm.in === 'number' ? tm.in : 0;
					var sout = typeof tm.out === 'number' ? tm.out : sin;
					res[i] = { in: sin, out: sout };
				} else if (mode === 'flat' || n < 2) {
					res[i] = { in: 0, out: 0 };
				} else if (mode === 'linear') {
					res[i] = {
						in: dPrev !== null ? dPrev : dNext,
						out: dNext !== null ? dNext : dPrev
					};
				} else {
					// auto: на краях — плавный старт/остановка (наклон 0);
					// внутри — Catmull-Rom без перелёта (монотонный, как Smart Auto в UE):
					// камера не проскакивает мимо ключа, даже если ключи стоят неравномерно.
					var m = 0;
					if (dPrev !== null && dNext !== null) {
						m = (ks[i + 1][ch] - ks[i - 1][ch]) / Math.max(1e-6, ks[i + 1].t - ks[i - 1].t);
						if (sign(dPrev) !== sign(dNext) || dPrev === 0 || dNext === 0) m = 0;
						else m = sign(m) * Math.min(Math.abs(m), 3 * Math.abs(dPrev), 3 * Math.abs(dNext));
					}
					res[i] = { in: m, out: m };
				}
			}
			return res;
		}

		// opts.constantSpeed — равномерная скорость по пути: позиция (X/Y/Z) перепараметризуется
		// по длине траектории, углы и FOV остаются по времени ключей.
		function prepare(keys, opts) {
			var ks = sortKeys(keys || []);
			var sl = {};
			for (var c = 0; c < CHANNELS.length; c++) sl[CHANNELS[c]] = slopes(ks, CHANNELS[c]);
			var p = { keys: ks, slopes: sl, arc: null };
			if (opts && opts.constantSpeed && ks.length >= 2 && ks[ks.length - 1].t > ks[0].t) p.arc = buildArc(p);
			return p;
		}

		// Таблица длины пути: T[i] — время, L[i] — пройденный путь к этому времени.
		function buildArc(p) {
			var t0 = p.keys[0].t;
			var t1 = p.keys[p.keys.length - 1].t;
			var n = Math.max(200, Math.min(4000, Math.ceil((t1 - t0) * 2)));
			var T = new Array(n + 1);
			var L = new Array(n + 1);
			var prev = null;
			var len = 0;
			for (var i = 0; i <= n; i++) {
				var t = t0 + ((t1 - t0) * i) / n;
				var q = [baseEval(p, 'x', t), baseEval(p, 'y', t), baseEval(p, 'z', t)];
				if (prev) len += Math.sqrt((q[0] - prev[0]) * (q[0] - prev[0]) + (q[1] - prev[1]) * (q[1] - prev[1]) + (q[2] - prev[2]) * (q[2] - prev[2]));
				T[i] = t;
				L[i] = len;
				prev = q;
			}
			return { t0: t0, t1: t1, T: T, L: L, total: len };
		}

		// Время на исходной кривой, где пройдена та же доля пути, что и доля времени t.
		function arcTime(arc, t) {
			if (arc.total <= 1e-6) return t;
			var s = ((t - arc.t0) / (arc.t1 - arc.t0)) * arc.total;
			var L = arc.L;
			var lo = 0;
			var hi = L.length - 1;
			while (lo < hi - 1) {
				var mid = (lo + hi) >> 1;
				if (L[mid] <= s) lo = mid;
				else hi = mid;
			}
			var span = L[hi] - L[lo];
			var f = span > 1e-9 ? (s - L[lo]) / span : 0;
			return arc.T[lo] + (arc.T[hi] - arc.T[lo]) * f;
		}

		// Индекс ключа i такой, что keys[i].t <= t < keys[i+1].t
		function segmentIndex(ks, t) {
			var lo = 0;
			var hi = ks.length - 1;
			while (lo < hi - 1) {
				var mid = (lo + hi) >> 1;
				if (ks[mid].t <= t) lo = mid;
				else hi = mid;
			}
			return lo;
		}

		function evalChannelPrepared(p, ch, t) {
			if (p.arc && POSITION[ch] && t > p.arc.t0 && t < p.arc.t1) return baseEval(p, ch, arcTime(p.arc, t));
			return baseEval(p, ch, t);
		}

		function baseEval(p, ch, t) {
			var ks = p.keys;
			var n = ks.length;
			if (n === 0) return null;
			if (n === 1 || t <= ks[0].t) return ks[0][ch];
			if (t >= ks[n - 1].t) return ks[n - 1][ch];
			var i = segmentIndex(ks, t);
			var a = ks[i];
			var b = ks[i + 1];
			var dt = b.t - a.t;
			if (dt <= 0) return b[ch];
			var s = (t - a.t) / dt;
			var interp = a.interp || 'bezier';
			if (interp === 'hold') return a[ch];
			if (interp === 'linear') return a[ch] + (b[ch] - a[ch]) * s;
			var m0 = p.slopes[ch][i].out * dt;
			var m1 = p.slopes[ch][i + 1].in * dt;
			var s2 = s * s;
			var s3 = s2 * s;
			return (2 * s3 - 3 * s2 + 1) * a[ch] + (s3 - 2 * s2 + s) * m0 + (-2 * s3 + 3 * s2) * b[ch] + (s3 - s2) * m1;
		}

		function evaluatePrepared(p, t) {
			if (p.keys.length === 0) return null;
			var out = {};
			for (var c = 0; c < CHANNELS.length; c++) out[CHANNELS[c]] = evalChannelPrepared(p, CHANNELS[c], t);
			return out;
		}

		function range(keys) {
			if (!keys || keys.length === 0) return null;
			var lo = Infinity;
			var hi = -Infinity;
			for (var i = 0; i < keys.length; i++) {
				if (keys[i].t < lo) lo = keys[i].t;
				if (keys[i].t > hi) hi = keys[i].t;
			}
			return { start: lo, end: hi };
		}

		// Привести угол к ближайшему к reference (чтобы поворот шёл коротким путём).
		function unwrapAngle(value, reference) {
			var v = value;
			while (v - reference > 180) v -= 360;
			while (v - reference < -180) v += 360;
			return v;
		}

		// ---------------------------------------------------------------------
		// Одномерные дорожки (эффекты): ключи { t, v, interp }
		// ---------------------------------------------------------------------
		function prepareTrack(keys) {
			var ks = sortKeys(
				(keys || []).filter(function (k) {
					return k && typeof k.t === 'number' && typeof k.v === 'number';
				})
			);
			return { keys: ks, slopes: { v: slopes(ks, 'v') }, arc: null };
		}

		function evalTrack(p, t, def) {
			if (!p || p.keys.length === 0) return def;
			return baseEval(p, 'v', t);
		}

		// Фаза шейка = интеграл частоты по времени (в оборотах). Таблица по тикам, чтобы при
		// перемотке и повторной записи шум был тем же самым, а смена частоты не давала скачков.
		var PHASE_STEP = 4; // тиков

		function buildPhaseTable(freqTrack, defFreq, tickrate, endTick) {
			var n = Math.max(2, Math.ceil(endTick / PHASE_STEP) + 1);
			var table = new Array(n);
			var acc = 0;
			table[0] = 0;
			for (var i = 1; i < n; i++) {
				var tMid = (i - 0.5) * PHASE_STEP;
				acc += (evalTrack(freqTrack, tMid, defFreq) * PHASE_STEP) / tickrate;
				table[i] = acc;
			}
			return { table: table, defFreq: defFreq, freqTrack: freqTrack, tickrate: tickrate };
		}

		function phaseAt(pt, tTicks) {
			if (tTicks <= 0) return (tTicks / pt.tickrate) * evalTrack(pt.freqTrack, 0, pt.defFreq);
			var f = tTicks / PHASE_STEP;
			var i = Math.floor(f);
			var last = pt.table.length - 1;
			if (i >= last) {
				var tail = ((tTicks - last * PHASE_STEP) / pt.tickrate) * evalTrack(pt.freqTrack, tTicks, pt.defFreq);
				return pt.table[last] + tail;
			}
			return pt.table[i] + (pt.table[i + 1] - pt.table[i]) * (f - i);
		}

		// Плавный шум «ручной камеры»: сумма синусов с некратными частотами, своя для каждого канала.
		var SHAKE = {
			x: [1.0, 0.13, 2.31, 1.7, 4.73, 0.4],
			y: [0.93, 2.9, 2.07, 0.25, 5.11, 3.3],
			z: [1.11, 1.3, 2.53, 4.1, 3.97, 2.2],
			pitch: [1.07, 0.7, 2.19, 5.2, 4.41, 1.9],
			yaw: [0.97, 3.6, 1.89, 2.4, 4.97, 0.8],
			roll: [0.89, 4.4, 2.41, 1.1, 3.83, 5.9]
		};
		var SHAKE_SCALE = { x: 1, y: 1, z: 0.7, pitch: 0.35, yaw: 0.35, roll: 0.2 };

		function shakeOffsets(phase, amp) {
			var out = {};
			var TAU = Math.PI * 2;
			for (var c in SHAKE) {
				var q = SHAKE[c];
				var n = 0.5 * Math.sin(TAU * q[0] * phase + q[1]) + 0.3 * Math.sin(TAU * q[2] * phase + q[3]) + 0.2 * Math.sin(TAU * q[4] * phase + q[5]);
				out[c] = n * amp * SHAKE_SCALE[c];
			}
			return out;
		}

		root.CameraEval = {
			prepareTrack: prepareTrack,
			evalTrack: evalTrack,
			buildPhaseTable: buildPhaseTable,
			phaseAt: phaseAt,
			shakeOffsets: shakeOffsets,
			CHANNELS: CHANNELS,
			prepare: prepare,
			evaluatePrepared: evaluatePrepared,
			evalChannelPrepared: evalChannelPrepared,
			evaluate: function (keys, t, opts) {
				return evaluatePrepared(prepare(keys, opts), t);
			},
			slopes: slopes,
			range: range,
			unwrapAngle: unwrapAngle
		};
	})(typeof globalThis !== 'undefined' ? globalThis : this);
	// </camera-eval>
	const CameraEval = globalThis.CameraEval;
	const TICKRATE = 64;

	const camera = {
		enabled: false,
		holdEnds: false, // держать первый/последний ключ за пределами пути
		prepared: null,
		range: null,
		lookAt: null, // { steamId, part: 'eyes'|'body', offsetZ, smooth (0..1) }
		constantSpeed: false,
		keys: []
	};

	// Look-at: камера смотрит на игрока (позиция — из ключей, углы pitch/yaw — на цель).
	let lookAtCache = { steamId: null, ctrlIndex: null, checkedAt: 0 };
	let lookAtPoint = null; // сглаженная точка цели
	let prevAbsTime = null;

	function findPawn(steamId) {
		const t = nowMs();
		if (lookAtCache.steamId !== steamId || (lookAtCache.ctrlIndex === null && t - lookAtCache.checkedAt > 1000)) {
			lookAtCache = { steamId, ctrlIndex: null, checkedAt: t };
			const hi = Math.min(128, safe(() => mirv.getHighestEntityIndex(), 64));
			for (let i = 1; i <= hi; i++) {
				const e = safe(() => mirv.getEntityFromIndex(i), null);
				if (!e || !safe(() => e.isPlayerController(), false)) continue;
				const sid = safe(() => e.getSteamId(), null);
				if (sid !== null && sid.toString() === steamId) {
					lookAtCache.ctrlIndex = i;
					break;
				}
			}
		}
		if (lookAtCache.ctrlIndex === null) return null;
		const ctrl = safe(() => mirv.getEntityFromIndex(lookAtCache.ctrlIndex), null);
		if (!ctrl) {
			lookAtCache.ctrlIndex = null;
			return null;
		}
		const h = safe(() => ctrl.getPlayerPawnHandle(), null);
		if (h === null || !safe(() => mirv.isHandleValid(h), false)) return null;
		return safe(() => mirv.getEntityFromIndex(mirv.getHandleEntryIndex(h)), null);
	}

	function applyLookAt(v, frameSec) {
		const la = camera.lookAt;
		if (!la || !la.steamId) return v;
		const pawn = findPawn(la.steamId);
		if (!pawn) return v;
		const p = la.part === 'body' ? safe(() => pawn.getOrigin(), null) : safe(() => pawn.getRenderEyeOrigin(), null);
		if (!p || p.length < 3) return v;
		const target = [p[0], p[1], p[2] + (la.part === 'body' ? 36 : 0) + (Number(la.offsetZ) || 0)];
		// Инерция: экспоненциальное сглаживание точки цели.
		const smooth = Math.min(0.99, Math.max(0, Number(la.smooth) || 0));
		if (lookAtPoint && smooth > 0 && frameSec > 0) {
			const a = 1 - Math.exp(-frameSec / (smooth * 0.5));
			for (let i = 0; i < 3; i++) lookAtPoint[i] += (target[i] - lookAtPoint[i]) * a;
		} else lookAtPoint = target;
		const dx = lookAtPoint[0] - v.x;
		const dy = lookAtPoint[1] - v.y;
		const dz = lookAtPoint[2] - v.z;
		const dist = Math.sqrt(dx * dx + dy * dy);
		if (dist < 1 && Math.abs(dz) < 1) return v;
		v.yaw = (Math.atan2(dy, dx) * 180) / Math.PI;
		v.pitch = (-Math.atan2(dz, dist) * 180) / Math.PI;
		return v;
	}
	let lastUserView = null; // вид до нашей подмены (свободная камера / POV)
	let timeOffset = null; // curTime - demoTime, секунды (для mirv_campath)

	function cameraSet(msg) {
		if (typeof msg.constantSpeed === 'boolean') camera.constantSpeed = msg.constantSpeed;
		if (Array.isArray(msg.keys)) {
			camera.keys = msg.keys.filter(
				(k) => k && typeof k.t === 'number' && CameraEval.CHANNELS.every((c) => typeof k[c] === 'number')
			);
		}
		camera.prepared = CameraEval.prepare(camera.keys, { constantSpeed: camera.constantSpeed });
		camera.range = CameraEval.range(camera.keys);
		if (typeof msg.enabled === 'boolean') {
			if (render) render.cameraBefore = msg.enabled;
			else camera.enabled = msg.enabled;
		}
		if (typeof msg.holdEnds === 'boolean') camera.holdEnds = msg.holdEnds;
		if (msg.lookAt !== undefined) {
			camera.lookAt = msg.lookAt && msg.lookAt.steamId ? msg.lookAt : null;
			lookAtPoint = null;
		}
	}

	function captureKey() {
		const dt = safe(() => mirv.getDemoTime(), null);
		if (dt === null || !lastUserView) {
			mirv.warning('[cs2-mvm-tool] Ключ не поставлен: нет демки или вида камеры\n');
			return;
		}
		conn.send({ type: 'cameraKey', tick: dt * TICKRATE, view: lastUserView });
		mirv.message('[cs2-mvm-tool] Ключ камеры: тик ' + (dt * TICKRATE).toFixed(1) + '\n');
	}

	// Нарисовать путь камеры в мире через основной mirv_campath (заменяет его содержимое).
	function drawPath(enabled, stepTicks) {
		const cp = safe(() => mirv.getMainCampath(), null);
		if (!cp) return;
		if (!enabled) {
			cp.clear();
			exec('mirv_campath draw enabled 0');
			return;
		}
		if (!camera.prepared || camera.prepared.keys.length < 2 || timeOffset === null) {
			mirv.warning('[cs2-mvm-tool] Путь: нужно минимум 2 ключа и проигрываемая демка\n');
			return;
		}
		const step = Math.max(1, Number(stepTicks) || 4);
		cp.clear();
		cp.enabled = false; // только отрисовка, камерой управляет мост
		for (let t = camera.range.start; t <= camera.range.end + 1e-6; t += step) {
			const v = CameraEval.evaluatePrepared(camera.prepared, t);
			const q = AdvancedfxMathQuaternion.fromQREulerAngles(
				AdvancedfxMathQREulerAngles.fromQEulerAngles(new AdvancedfxMathQEulerAngles(v.pitch, v.yaw, v.roll))
			);
			cp.add(t / TICKRATE + timeOffset, new AdvancedfxCampathValue(new AdvancedfxMathVector3(v.x, v.y, v.z), q, v.fov, false));
		}
		exec('mirv_campath draw enabled 1');
	}

	// ---------------------------------------------------------------------
	// Эффекты: шейк, скорость демки по дорожке (slow-mo), dolly zoom
	// ---------------------------------------------------------------------
	const effects = {
		shakeOn: false,
		shakeOnGame: false, // поверх любой камеры (свободная / POV), не только нашей
		ampTrack: CameraEval.prepareTrack([]),
		ampDef: 0,
		phase: CameraEval.buildPhaseTable(CameraEval.prepareTrack([]), 1.5, TICKRATE, 64),
		speedOn: false,
		speedTrack: CameraEval.prepareTrack([]),
		lastSpeed: null,
		dolly: false,
		dollyRef: null
	};
	let lastOutView = null;
	let lastViewSent = 0;

	function effectsSet(msg) {
		const sh = msg.shake || {};
		effects.shakeOn = sh.enabled === true;
		effects.shakeOnGame = sh.onGame === true;
		effects.ampTrack = CameraEval.prepareTrack(sh.ampKeys);
		effects.ampDef = Math.max(0, Number(sh.amp) || 0);
		const freqTrack = CameraEval.prepareTrack(sh.freqKeys);
		const lastFreqKey = freqTrack.keys.length ? freqTrack.keys[freqTrack.keys.length - 1].t : 0;
		effects.phase = CameraEval.buildPhaseTable(freqTrack, Math.max(0.01, Number(sh.freq) || 1.5), TICKRATE, lastFreqKey + 640);
		const sp = msg.speed || {};
		const wasSpeed = effects.speedOn && effects.speedTrack.keys.length > 0;
		effects.speedOn = sp.enabled === true;
		effects.speedTrack = CameraEval.prepareTrack(sp.keys);
		if (wasSpeed && !(effects.speedOn && effects.speedTrack.keys.length > 0)) {
			exec('demo_timescale 1');
			effects.lastSpeed = null;
		}
		effects.dolly = !!(msg.dolly && msg.dolly.enabled);
		effects.dollyRef = null;
	}

	// Скорость демки по дорожке: только при проигрывании, не во время перемоток / догонки.
	function updateSpeed() {
		if (!effects.speedOn || effects.speedTrack.keys.length === 0) return;
		if (prime || (render && render.phase !== 'recording')) return;
		if (!safe(() => mirv.isPlayingDemo(), false) || safe(() => mirv.isDemoPaused(), false)) return;
		const dt = safe(() => mirv.getDemoTime(), null);
		if (dt === null) return;
		const v = Math.min(16, Math.max(0.01, CameraEval.evalTrack(effects.speedTrack, dt * TICKRATE, 1)));
		if (effects.lastSpeed === null || Math.abs(v - effects.lastSpeed) > 0.004) {
			exec('demo_timescale ' + v.toFixed(3));
			effects.lastSpeed = v;
		}
	}

	// Dolly zoom: FOV меняется так, что цель look-at остаётся того же размера в кадре.
	function applyDolly(v, t) {
		if (!lookAtPoint) return v;
		const d = Math.sqrt(
			(lookAtPoint[0] - v.x) * (lookAtPoint[0] - v.x) + (lookAtPoint[1] - v.y) * (lookAtPoint[1] - v.y) + (lookAtPoint[2] - v.z) * (lookAtPoint[2] - v.z)
		);
		if (d < 1) return v;
		if (!effects.dollyRef || t < effects.dollyRef.t - 1) effects.dollyRef = { t, d0: d, fov0: v.fov };
		const half = (effects.dollyRef.fov0 * Math.PI) / 360;
		const fov = (Math.atan((Math.tan(half) * effects.dollyRef.d0) / d) * 360) / Math.PI;
		v.fov = Math.min(150, Math.max(5, fov));
		return v;
	}

	function applyShake(v, t) {
		if (!effects.shakeOn) return v;
		const amp = CameraEval.evalTrack(effects.ampTrack, t, effects.ampDef);
		if (!(amp > 0)) return v;
		const o = CameraEval.shakeOffsets(CameraEval.phaseAt(effects.phase, t), amp);
		v.x += o.x;
		v.y += o.y;
		v.z += o.z;
		v.pitch += o.pitch;
		v.yaw += o.yaw;
		v.roll += o.roll;
		return v;
	}

	// ---------------------------------------------------------------------
	// Очередь рендера: сегменты пишутся по очереди через mirv_streams
	// ---------------------------------------------------------------------
	const RENDER_FAST = 8; // скорость «догонки» до начала сегмента
	const RENDER_SEEK_TIMEOUT_MS = 30000;
	let render = null;

	function renderSend(extra) {
		const it = render && render.items[render.i];
		conn.send({
			type: 'renderProgress',
			index: render ? render.i : null,
			total: render ? render.items.length : 0,
			name: it ? it.name : null,
			phase: render ? render.phase : 'idle',
			tick: safe(() => mirv.getDemoTick(), null),
			...extra
		});
	}

	function renderStart(msg) {
		const items = (Array.isArray(msg.items) ? msg.items : [])
			.map((x, i) => ({
				name: String(x.name || 'segment_' + (i + 1)).replace(/[^A-Za-z0-9_\-.]/g, '_'),
				from: Math.max(0, Math.floor(Number(x.from))),
				in: Math.floor(Number(x.in)),
				out: Math.floor(Number(x.out)),
				camera: x.camera === true,
				fast: x.fast === true,
				pov: typeof x.pov === 'string' ? x.pov.replace(/"/g, '').trim() : ''
			}))
			.filter((x) => Number.isFinite(x.in) && Number.isFinite(x.out) && x.out > x.in && x.from <= x.in);
		if (items.length === 0) {
			conn.send({ type: 'renderDone', ok: false, error: 'нет сегментов' });
			return;
		}
		const st = msg.settings || {};
		if (st.recordName) exec('mirv_streams record name "' + String(st.recordName).replace(/"/g, '') + '"');
		if (st.fps) exec('mirv_streams record fps ' + Math.max(1, Number(st.fps) || 60));
		exec('mirv_streams record screen enabled 1');
		if (st.preset) exec('mirv_streams record screen settings ' + String(st.preset).replace(/[^A-Za-z0-9_]/g, ''));
		exec('mirv_streams record startMovieWav ' + (st.wav ? 1 : 0));
		render = { items, i: 0, phase: 'seek', phaseAt: nowMs(), cameraBefore: camera.enabled, recorded: 0 };
		renderSend();
	}

	function renderFinish(ok, error) {
		if (!render) return;
		if (render.phase === 'recording') exec('mirv_streams record end');
		exec('demo_timescale 1');
		exec('demo_pause');
		camera.enabled = render.cameraBefore;
		const recorded = render.recorded;
		render = null;
		conn.send({ type: 'renderDone', ok, recorded, error: error || null });
	}

	function setPhase(phase) {
		render.phase = phase;
		render.phaseAt = nowMs();
		renderSend();
	}

	function updateRender() {
		if (!render) return;
		const it = render.items[render.i];
		const tick = safe(() => mirv.getDemoTick(), null);
		switch (render.phase) {
			case 'seek':
				exec('mirv_skip tick to ' + it.from);
				if (it.pov) exec('spec_player "' + it.pov + '"');
				exec('demo_resume');
				exec('demo_timescale ' + (it.fast ? RENDER_FAST : 1));
				setPhase('seeking');
				break;
			case 'seeking':
				if (nowMs() - render.phaseAt > RENDER_SEEK_TIMEOUT_MS) {
					renderFinish(false, 'не удалось перемотать к сегменту ' + it.name);
					return;
				}
				if (tick !== null && tick >= it.from - 256 && tick < it.in) setPhase('approach');
				else if (tick !== null && tick >= it.in && tick < it.in + 32 && Math.abs(tick - it.from) < 300) setPhase('approach');
				break;
			case 'approach':
				if (tick === null) return;
				if (it.fast && tick >= it.in - 96) exec('demo_timescale 1');
				if (tick >= it.in) {
					// после перемотки наблюдение могло сброситься — повторяем
					if (it.pov) exec('spec_player "' + it.pov + '"');
					camera.enabled = it.camera;
					exec('mirv_streams record take "' + it.name + '"');
					exec('mirv_streams record start');
					setPhase('recording');
				}
				break;
			case 'recording':
				if (tick !== null && tick >= it.out) {
					exec('mirv_streams record end');
					render.recorded++;
					if (render.i + 1 >= render.items.length) {
						render.phase = 'done';
						renderFinish(true);
					} else {
						render.i++;
						setPhase('seek');
					}
				}
				break;
		}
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
			case 'native':
				// Вызов нативного моста; ответ — по reqId
				conn.send({ type: 'nativeResult', reqId: msg.reqId, call: msg.call, result: nativeCall(msg.call, msg.args) });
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
			case 'effects':
				effectsSet(msg);
				break;
			case 'render':
				if (msg.cmd === 'start') {
					if (render) renderFinish(false, 'перезапуск');
					prime = null;
					renderStart(msg);
				} else if (msg.cmd === 'cancel') renderFinish(false, 'остановлено');
				break;
			case 'camera':
				if (msg.cmd === 'set') cameraSet(msg);
				else if (msg.cmd === 'captureKey') captureKey();
				else if (msg.cmd === 'drawPath') drawPath(msg.enabled !== false, msg.step);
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
	mirv.events.cViewRenderSetupView.off(ID);

	mirv.events.cViewRenderSetupView.on(ID, (e) => {
		if (globalThis[globalKey] !== bridge) return undefined;
		const cv = e.currentView;
		lastUserView = { x: cv.x, y: cv.y, z: cv.z, pitch: cv.rX, yaw: cv.rY, roll: cv.rZ, fov: cv.fov };
		const dt = safe(() => mirv.getDemoTime(), null);
		if (dt === null) return undefined;
		timeOffset = e.curTime - dt;
		const t = dt * TICKRATE;
		const frameSec = prevAbsTime === null ? 0 : Math.min(0.5, Math.max(0, e.absTime - prevAbsTime));
		prevAbsTime = e.absTime;
		const camActive =
			camera.enabled &&
			camera.prepared &&
			camera.prepared.keys.length > 0 &&
			(camera.holdEnds || (t >= camera.range.start && t <= camera.range.end));
		let v = null;
		if (camActive) v = applyLookAt(CameraEval.evaluatePrepared(camera.prepared, t), frameSec);
		else if (effects.shakeOnGame && (effects.shakeOn || effects.dolly)) {
			// Эффекты поверх любой камеры: берём вид игры / свободной камеры
			v = { ...lastUserView };
			if (effects.dolly) {
				const keepAngles = { pitch: v.pitch, yaw: v.yaw };
				applyLookAt(v, frameSec); // обновит цель; углы оставим как есть
				v.pitch = keepAngles.pitch;
				v.yaw = keepAngles.yaw;
			}
		}
		if (!v) {
			lastOutView = lastUserView;
			effects.dollyRef = null;
			return undefined;
		}
		if (effects.dolly && camera.lookAt) applyDolly(v, t);
		applyShake(v, t);
		lastOutView = v;
		return { x: v.x, y: v.y, z: v.z, rX: v.pitch, rY: v.yaw, rZ: v.roll, fov: v.fov };
	});

	// Консольные команды
	if (previous && previous.commands) {
		for (const c of previous.commands) {
			try {
				c.unregister();
			} catch (e) {
				// ignore
			}
		}
	}
	bridge.commands = [];
	if (typeof AdvancedfxConCommand !== 'undefined') {
		const keyCmd = new AdvancedfxConCommand(() => captureKey());
		keyCmd.register('mvm_cam_key', 'cs2-mvm-tool: поставить ключ камеры');
		const toggleCmd = new AdvancedfxConCommand(() => {
			camera.enabled = !camera.enabled;
			conn.send({ type: 'cameraState', enabled: camera.enabled });
			mirv.message('[cs2-mvm-tool] Камера ' + (camera.enabled ? 'включена' : 'выключена') + '\n');
		});
		toggleCmd.register('mvm_cam_toggle', 'cs2-mvm-tool: включить / выключить камеру');
		bridge.commands.push(keyCmd, toggleCmd);
	}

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
				updateRender();
				updateSpeed();
				maybeSendState();
				// Текущий вид (для панелей «Свободная камера» и «Секвенсор»), ~10 раз в секунду
				if (lastUserView && nowMs() - lastViewSent >= 100) {
					lastViewSent = nowMs();
					conn.send({ type: 'view', user: lastUserView, out: lastOutView });
				}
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
