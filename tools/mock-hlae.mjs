// Эмулятор HLAE для разработки без CS2.
//
// Создаёт поддельный глобальный объект `mirv` (тот же API, что в HLAE для CS2),
// симулирует проигрывание демки с раундами и киллами и запускает настоящий
// hlae/bridge.js. Так можно проверить мост, сервер и интерфейс без игры.
//
// Запуск (сначала сервер: cd app && npm start):
//   cd app && npm run mock
// Параметры окружения: MOCK_SPEED=4 — ускорить «демку»;
// MOCK_DEMO=путь/к/файлу.dem — сообщать этот путь как открытую демку
// (сервер разберёт настоящий файл через demo-tool).

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'app', 'package.json'));
const WebSocket = require('ws');

const TICKRATE = 64;
const SPEED = Number(process.env.MOCK_SPEED) || 1;
const STRICT_DELAY_MS = 2; // имитация асинхронности HLAE

// ---------------------------------------------------------------------------
// Симулированная демка
// ---------------------------------------------------------------------------
const PLAYERS = [
	['s1mple', 2],
	['b1t', 2],
	['jL', 2],
	['iM', 2],
	['Aleksib', 2],
	['ZywOo', 3],
	['apEX', 3],
	['ropz', 3],
	['flameZ', 3],
	['mezii', 3]
].map(([name, team], i) => ({ userId: i, name, team, steamId: 76561198000000000n + BigInt(i * 7919) }));

const WEAPONS = ['ak47', 'm4a1_silencer', 'awp', 'deagle', 'usp_silencer', 'glock', 'galilar', 'famas', 'mp9', 'hegrenade'];

let seed = 1337;
function rnd() {
	seed = (seed * 1103515245 + 12345) & 0x7fffffff;
	return seed / 0x7fffffff;
}
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

function teamOf(p, round) {
	// смена сторон после 12-го раунда
	return round > 12 ? (p.team === 2 ? 3 : 2) : p.team;
}

function buildDemo() {
	const events = [];
	let tick = 200;
	events.push({ tick, name: 'begin_new_match', data: {} });
	for (let round = 1; round <= 24; round++) {
		tick += 64;
		events.push({ tick, name: 'round_start', data: { timelimit: 115, fraglimit: 0, objective: 'BOMB TARGET' } });
		tick += 15 * TICKRATE;
		events.push({ tick, name: 'round_freeze_end', data: {} });
		const alive = new Set(PLAYERS.map((p) => p.userId));
		const kills = 4 + Math.floor(rnd() * 5);
		let t = tick;
		let planted = false;
		for (let k = 0; k < kills; k++) {
			t += Math.floor((3 + rnd() * 12) * TICKRATE);
			const aliveArr = [...alive];
			const attacker = PLAYERS[pick(aliveArr)];
			const enemies = aliveArr.filter((id) => teamOf(PLAYERS[id], round) !== teamOf(attacker, round));
			if (enemies.length === 0) break;
			const victim = PLAYERS[pick(enemies)];
			alive.delete(victim.userId);
			const weapon = pick(WEAPONS);
			events.push({
				tick: t,
				name: 'player_death',
				data: {
					userid: victim.userId,
					attacker: attacker.userId,
					assister: rnd() < 0.3 ? pick(aliveArr) : 65535,
					assistedflash: false,
					weapon,
					headshot: weapon !== 'hegrenade' && rnd() < 0.45,
					penetrated: rnd() < 0.1 ? 1 : 0,
					noscope: weapon === 'awp' && rnd() < 0.2,
					thrusmoke: rnd() < 0.08,
					attackerblind: false,
					attackerinair: rnd() < 0.05
				}
			});
			if (!planted && k === 2 && rnd() < 0.6) {
				planted = true;
				t += 5 * TICKRATE;
				events.push({ tick: t, name: 'bomb_planted', data: { site: 1 } });
			}
		}
		t += 6 * TICKRATE;
		if (planted) events.push({ tick: t, name: rnd() < 0.5 ? 'bomb_exploded' : 'bomb_defused', data: {} });
		const winner = rnd() < 0.5 ? 2 : 3;
		t += 64;
		events.push({ tick: t, name: 'round_end', data: { winner, reason: 1, message: '' } });
		tick = t + 7 * TICKRATE;
		events.push({ tick, name: 'round_officially_ended', data: {} });
	}
	return { events, lastTick: tick + 5 * TICKRATE };
}

const demo = buildDemo();
const sim = { tick: 0, paused: false, timescale: 1, acc: 0, currentRound: 0 };
// Запись (mirv_streams): что и на каких тиках «записали»
const rec = { recording: false, take: null, startTick: null, takes: [], settings: {} };

// ---------------------------------------------------------------------------
// Поддельный mirv
// ---------------------------------------------------------------------------
class EventSource {
	constructor() {
		this.listeners = new Map();
	}
	on(name, cb) {
		const old = this.listeners.get(name);
		this.listeners.set(name, cb);
		return old;
	}
	off(name) {
		const old = this.listeners.get(name);
		this.listeners.delete(name);
		return old;
	}
	dispatch(e) {
		for (const cb of [...this.listeners.values()]) cb(e);
	}
}

const events = {
	clientFrameStageNotify: new EventSource(),
	gameEvent: new EventSource(),
	cViewRenderSetupView: new EventSource()
};

// Строгая эмуляция: как в HLAE, новая асинхронная операция во время незавершённой -> ошибка.
function strictOps(label) {
	let pending = false;
	return async (fn) => {
		if (pending) throw new Error(`${label}: asynchronous ordering voided`);
		pending = true;
		try {
			await new Promise((r) => setTimeout(r, STRICT_DELAY_MS));
			return await fn();
		} finally {
			pending = false;
		}
	};
}

function connect_async(address) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(address);
		const queue = [];
		const waiters = [];
		let closed = false;
		ws.on('message', (data) => {
			const s = data.toString();
			if (waiters.length) waiters.shift()(s);
			else queue.push(s);
		});
		ws.on('close', () => {
			closed = true;
			while (waiters.length) waiters.shift()(null);
		});
		ws.on('error', (e) => reject(e));
		ws.on('open', () => {
			const inOps = strictOps('WsIn');
			const outOps = strictOps('WsOut');
			const outbox = [];
			resolve({
				in: {
					next: () =>
						inOps(
							() =>
								new Promise((r) => {
									if (queue.length) r(queue.shift());
									else if (closed) r(null);
									else waiters.push(r);
								})
						),
					drop: () => {}
				},
				out: {
					feed: (msg) => outOps(() => outbox.push(msg)),
					flush: () =>
						outOps(() => {
							while (outbox.length) ws.send(outbox.shift());
						}),
					send: (msg) => outOps(() => ws.send(msg)),
					close: () => outOps(() => ws.close()),
					drop: () => {}
				}
			});
		});
	});
}

// --- Консольные команды скриптов (AdvancedfxConCommand) ---------------------
const conCommands = new Map();
globalThis.AdvancedfxConCommand = class {
	constructor(cb) {
		this.cb = cb;
		this.name = null;
	}
	register(name) {
		this.name = name;
		conCommands.set(name, this);
	}
	unregister() {
		if (this.name && conCommands.get(this.name) === this) conCommands.delete(this.name);
	}
};

// --- Математика и campath HLAE (минимально, для отрисовки пути) -------------
globalThis.AdvancedfxMathVector3 = class {
	constructor(x, y, z) {
		Object.assign(this, { x, y, z });
	}
};
globalThis.AdvancedfxMathQEulerAngles = class {
	constructor(pitch, yaw, roll) {
		Object.assign(this, { pitch, yaw, roll });
	}
};
globalThis.AdvancedfxMathQREulerAngles = class {
	static fromQEulerAngles(q) {
		return q;
	}
};
globalThis.AdvancedfxMathQuaternion = class {
	static fromQREulerAngles(e) {
		return { w: 1, x: 0, y: 0, z: 0, euler: e };
	}
};
globalThis.AdvancedfxCampathValue = class {
	constructor(pos, rot, fov, selected) {
		Object.assign(this, { pos, rot, fov, selected });
	}
};
const mainCampath = {
	enabled: true,
	points: [],
	add(time, value) {
		this.points.push({ time, value });
	},
	clear() {
		this.points = [];
	}
};

// --- Вид камеры: «свободная камера» пользователя медленно облетает точку -----
const sim2 = { renderedView: null, overridden: false };
// Свободная камера HLAE (mirv_input camera): своя позиция, если задана
const freecam = { on: false, view: null, cfg: {} };
globalThis.__mockPawnEye = (userId) => pawn(userId).getRenderEyeOrigin();
function userView() {
	if (freecam.on && freecam.view) return { ...freecam.view };
	const a = sim.tick / 640;
	return { x: 500 * Math.cos(a), y: 500 * Math.sin(a), z: 200, rX: 10, rY: ((a * 180) / Math.PI + 180) % 360, rZ: 0, fov: 90 };
}

// Пешка игрока: ходит по кругу вокруг своей точки.
function pawn(userId) {
	const p = PLAYERS[userId];
	if (!p) return null;
	const pos = () => {
		const a = sim.tick / 200 + userId;
		return [300 * Math.cos(a) + userId * 50, 300 * Math.sin(a), 0];
	};
	return {
		isPlayerController: () => false,
		getOrigin: () => pos(),
		getRenderEyeOrigin: () => {
			const q = pos();
			return [q[0], q[1], q[2] + 64];
		}
	};
}

function controller(userId) {
	const p = PLAYERS[userId];
	if (!p) return null;
	return {
		getPlayerPawnHandle: () => 5000 + userId,
		isPlayerController: () => true,
		getSanitizedPlayerName: () => p.name,
		getPlayerName: () => p.name,
		getSteamId: () => p.steamId,
		getTeam: () => teamOf(p, sim.currentRound)
	};
}

function fireEventsBetween(fromTick, toTick) {
	for (const e of demo.events) {
		if (e.tick > fromTick && e.tick <= toTick) {
			// как в игре: во время события текущий тик демки = тик события
			sim.tick = e.tick;
			if (e.name === 'round_start') sim.currentRound++;
			if (e.name === 'begin_new_match') sim.currentRound = 0;
			events.gameEvent.dispatch({ id: 0, name: e.name, data: JSON.stringify(e.data) });
		}
	}
}

function roundAt(tick) {
	return demo.events.filter((e) => e.name === 'round_start' && e.tick <= tick).length;
}

function seekTo(tick) {
	tick = Math.max(0, Math.min(demo.lastTick, Math.round(tick)));
	if (tick > sim.tick) {
		fireEventsBetween(sim.tick, tick);
	} else {
		// назад: игра перезагружает демку и проходит её заново — события приходят повторно
		sim.currentRound = 0;
		fireEventsBetween(-1, tick);
	}
	sim.tick = tick;
	sim.currentRound = roundAt(tick);
}

function exec(cmd) {
	console.log(`[mock-hlae] exec: ${cmd}`);
	const parts = cmd.trim().split(/\s+/);
	switch (parts[0]) {
		case 'demo_pause':
			sim.paused = true;
			break;
		case 'demo_resume':
			sim.paused = false;
			break;
		case 'demo_togglepause':
			sim.paused = !sim.paused;
			break;
		case 'demo_timescale':
			sim.timescale = Number(parts[1]) || 1;
			break;
		case 'mirv_input': {
			const v = freecam.view || { ...userView() };
			if (parts[1] === 'camera') freecam.on = true;
			else if (parts[1] === 'end') freecam.on = false;
			else if (parts[1] === 'position') freecam.view = { ...v, x: +parts[2], y: +parts[3], z: +parts[4] };
			else if (parts[1] === 'angles') freecam.view = { ...v, rX: +parts[2], rZ: +parts[3], rY: +parts[4] };
			else if (parts[1] === 'fov') freecam.view = { ...v, fov: +parts[2] };
			else if (parts[1] === 'cfg') freecam.cfg[parts.slice(2, -1).join(' ')] = parts[parts.length - 1];
			break;
		}
		case 'mirv_streams':
			if (parts[1] === 'record') {
				if (parts[2] === 'start') {
					rec.recording = true;
					rec.startTick = sim.tick;
				} else if (parts[2] === 'end' && rec.recording) {
					rec.recording = false;
					rec.takes.push({ take: rec.take, start: rec.startTick, end: sim.tick });
				} else if (parts[2] === 'take') rec.take = parts.slice(3).join(' ').replace(/"/g, '');
				else rec.settings[parts.slice(2, -1).join(' ')] = parts[parts.length - 1];
			}
			break;
		case 'mirv_skip':
			if (parts[1] === 'tick' && parts[2] === 'to') seekTo(Number(parts[3]));
			else if (parts[1] === 'tick') seekTo(sim.tick + Number(parts[2]));
			break;
	}
}

// ---------------------------------------------------------------------------
// Эмуляция нативного моста SourceMVM_adv (MOCK_NATIVE=1): mirv.mvmCall(name, argsJson)
// Ответы повторяют форму настоящих вызовов (Docs/features/tool-bridge.md в SourceMVM_adv).
// ---------------------------------------------------------------------------
const nativeSim = {
	lens: { dof: false, focus: 300, aperture: 2.8, flare: false },
	env: { enabled: false, exposure: 1, timeOfDay: 12 },
	log: []
};
const NATIVE_CALLS = ['cmd', 'list', 'state', 'version'];
const NATIVE_CATALOG = [
	{ id: 'exposure', label: 'Exposure', family: 'Lighting', group: 'Sun', groupId: 'sun', type: 'float', components: 1, min: 0, max: 4 },
	{ id: 'lightDirection.yaw', label: 'Sun rotate', family: 'Lighting', group: 'Sun', groupId: 'sun', type: 'angle', components: 1, min: -180, max: 180 },
	{ id: 'env.timeOfDay', label: 'Time of day', family: 'Environment', group: 'Sky', groupId: 'sky', type: 'float', components: 1, min: 0, max: 24 },
	{ id: 'env.vignette', label: 'Vignette', family: 'Environment', group: 'Looks', groupId: 'looks', type: 'float', components: 1, min: 0, max: 1 },
	{ id: 'lens.focus', label: 'Focus distance', family: 'Lens', group: 'Depth of field', groupId: 'dof', type: 'float', components: 1, min: 1, max: 8192 },
	{ id: 'lens.aperture', label: 'Aperture', family: 'Lens', group: 'Depth of field', groupId: 'dof', type: 'float', components: 1, min: 0.7, max: 32 },
	{ id: 'skyColor', label: 'Sky tint colour', family: 'Weather', group: 'Sky', groupId: 'sky', type: 'colour', components: 3, min: 0, max: 1 }
];

function nativeCmd(line) {
	const parts = line.trim().split(/\s+/);
	const sub = (parts[0] || '').toLowerCase();
	nativeSim.log.push(line);
	if (sub === 'health') return { output: 'mirv_filmmaker health (эмулятор): render pump ok, main pump ok\n', warnings: '' };
	if (sub === 'lens') {
		if (parts[1] === 'state') return { output: `[lens][state] ${JSON.stringify(nativeSim.lens)}\n`, warnings: '' };
		if (parts[1] === 'dof' || parts[1] === 'flare') {
			nativeSim.lens[parts[1]] = parts[2] === 'on' || parts[2] === '1';
			return { output: `lens ${parts[1]} ${nativeSim.lens[parts[1]] ? 'on' : 'off'}\n`, warnings: '' };
		}
		if (parts[1] === 'set' && parts[2] in nativeSim.lens) {
			nativeSim.lens[parts[2]] = Number(parts[3]);
			return { output: `lens ${parts[2]} = ${parts[3]}\n`, warnings: '' };
		}
	}
	return { output: '', warnings: `mirv_filmmaker: неизвестная команда эмулятора: ${line}\n` };
}

function mvmCall(name, argsJson) {
	if (!NATIVE_CALLS.includes(name)) return undefined;
	let args = null;
	if (argsJson !== undefined && argsJson !== '') {
		try {
			args = JSON.parse(argsJson);
		} catch {
			return JSON.stringify({ error: 'malformed args JSON' });
		}
	}
	switch (name) {
		case 'version':
			return JSON.stringify({ api: 1, fork: 'SourceMVM_adv', runtime: 'эмулятор', calls: NATIVE_CALLS });
		case 'list':
			return JSON.stringify(NATIVE_CALLS.map((n) => ({ name: n, help: '' })));
		case 'cmd':
			if (!args || !args.line) return JSON.stringify({ error: 'usage: {"line":"<mirv_filmmaker arguments>"}' });
			return JSON.stringify(nativeCmd(String(args.line)));
		case 'state': {
			const part = args && args.part;
			if (part === 'config') return JSON.stringify({ enabled: false, demo: true, lens: nativeSim.lens, env: nativeSim.env });
			if (part === 'editor') return JSON.stringify({ enabled: false });
			if (part === 'scenekeys') return JSON.stringify({ catalog: NATIVE_CATALOG, armed: {}, byField: {}, rev: 0 });
			if (part === 'channels') return JSON.stringify([]);
			return JSON.stringify({ error: 'part must be config, editor, scenekeys or channels' });
		}
	}
	return undefined;
}

globalThis.mirv = {
	...(process.env.MOCK_NATIVE ? { mvmCall } : {}),
	events,
	connect_async,
	exec,
	message: (s) => process.stdout.write(`[game] ${s}`),
	warning: (s) => process.stdout.write(`[game:warn] ${s}`),
	run_jobs: () => {},
	run_jobs_async: () => {},
	isPlayingDemo: () => true,
	isDemoPaused: () => sim.paused,
	getDemoTick: () => sim.tick,
	getDemoTime: () => (sim.tick + Math.min(0.999, sim.acc)) / TICKRATE,
	getMainCampath: () => mainCampath,
	getDemoFilePath: () => process.env.MOCK_DEMO || 'replays/mock-match-de_mirage.dem',
	resolveGamePath: (p) => (path.isAbsolute(p) ? p : `C:\\CS2\\game\\csgo\\${p.replace(/\//g, '\\')}`),
	getGameDirectory: () => (process.env.MOCK_DEMO ? path.dirname(process.env.MOCK_DEMO) : 'C:\\CS2\\game\\csgo'),
	getEntityFromIndex: (i) => (i >= 101 && i <= 110 ? pawn(i - 101) : controller(i - 1)),
	getHighestEntityIndex: () => 110,
	isHandleValid: (h) => h >= 5000 && h < 5000 + PLAYERS.length,
	getHandleEntryIndex: (h) => 101 + (h - 5000)
};

// ---------------------------------------------------------------------------
// Запуск bridge.js и цикл кадров
// ---------------------------------------------------------------------------
const bridgePath = path.join(ROOT, 'hlae', 'bridge.js');
function loadBridge() {
	vm.runInThisContext(fs.readFileSync(bridgePath, 'utf8'), { filename: bridgePath });
}
loadBridge();

// Ввести "r" + Enter — перезагрузить bridge.js (как повторный mirv_script_load в игре).
process.stdin.setEncoding('utf8');
// Также: "key" — команда mvm_cam_key, "toggle" — mvm_cam_toggle, "view" — показать текущий вид.
process.stdin.on('data', (chunk) => {
	for (const line of chunk.split('\n').map((l) => l.trim()).filter(Boolean)) {
		if (line === 'r') {
			console.log('[mock-hlae] перезагрузка bridge.js');
			loadBridge();
		} else if (line === 'key' || line === 'toggle') {
			const c = conCommands.get(line === 'key' ? 'mvm_cam_key' : 'mvm_cam_toggle');
			if (c) c.cb({ argC: () => 1, argV: () => '' });
		} else if (line === 'view') {
			console.log('[mock-hlae] вид:', JSON.stringify(sim2), 'campath точек:', mainCampath.points.length);
		}
	}
});

// Для автотестов: состояние в файл раз в 200 мс (MOCK_STATE_FILE).
if (process.env.MOCK_STATE_FILE) {
	setInterval(() => {
		fs.writeFileSync(
			process.env.MOCK_STATE_FILE,
			JSON.stringify({
				tick: sim.tick,
				paused: sim.paused,
				timescale: sim.timescale,
				view: sim2.renderedView,
				overridden: sim2.overridden,
				campathPoints: mainCampath.points.length,
				freecam,
				pawnEye0: pawn(0).getRenderEyeOrigin(),
				rec,
				native: process.env.MOCK_NATIVE ? nativeSim : null
			})
		);
	}, 200);
}

console.log(`[mock-hlae] демка: ${demo.events.length} событий, ${demo.lastTick} тиков, скорость ×${SPEED}`);

setInterval(() => {
	if (!sim.paused && sim.tick < demo.lastTick) {
		sim.acc += sim.timescale * SPEED;
		const whole = Math.floor(sim.acc);
		if (whole > 0) {
			sim.acc -= whole;
			const next = Math.min(demo.lastTick, sim.tick + whole);
			fireEventsBetween(sim.tick, next);
			sim.tick = next;
		}
	}
	events.clientFrameStageNotify.dispatch({ curStage: 0, isBefore: true });
	// Хук вида: как в HLAE, результат последнего обработчика подменяет камеру.
	const cv = userView();
	let result;
	for (const cb of [...events.cViewRenderSetupView.listeners.values()]) {
		const r = cb({ curTime: 1000 + sim.tick / TICKRATE, absTime: Date.now() / 1000, lastAbsTime: 1 / TICKRATE, currentView: cv, gameView: cv, lastView: cv, width: 1920, height: 1080 });
		if (r !== undefined) result = r;
	}
	sim2.overridden = result !== undefined;
	sim2.renderedView = result ? { ...cv, ...result } : cv;
	events.clientFrameStageNotify.dispatch({ curStage: 12, isBefore: true });
}, 1000 / TICKRATE);
