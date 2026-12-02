// cs2-mvm-tool — локальный сервер.
// - отдаёт веб-интерфейс (public/) на http://127.0.0.1:31337
// - принимает WebSocket от HLAE (/mirv?hlae=1) и от интерфейса (/ui)
// - пересылает команды UI -> HLAE и данные HLAE -> UI
// - хранит текущее состояние и собранные события, чтобы новый UI сразу их получил
// - запускает tools/demo-tool: полный таймлайн из файла демки, скины

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { allKits, demoToolAvailable, demoToolPath, listSkins, loadTimeline, patchSkins } from './demo-tool.js';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 31337;
const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const BRIDGE_PATH = path.resolve(APP_DIR, '..', 'hlae', 'bridge.js');
// Сторонние файлы для интерфейса (из node_modules)
const VENDOR = {
	'/vendor/dockview-core.min.js': path.join(APP_DIR, 'node_modules', 'dockview-core', 'dist', 'dockview-core.min.js')
};
const MAX_EVENTS = 20000;

// Команды, которые UI может отправить в игру.
const UI_TO_HLAE = new Set([
	'exec',
	'seek',
	'seekPrimed',
	'skip',
	'pause',
	'resume',
	'togglePause',
	'timescale',
	'ping',
	'hello',
	'config',
	'camera',
	'render',
	'effects',
	'native'
]);

const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon'
};

// ---------------------------------------------------------------------------
// Состояние
// ---------------------------------------------------------------------------
let hlae = null;
let hello = null;
let state = null;
let events = [];
let eventKeys = new Set();
// Откуда таймлайн: 'live' — собирается из игры, 'file' — разобран из файла демки.
let timeline = { source: 'live', path: null, map: null, players: [], lastTick: null, tickrate: 64 };
let loadingPath = null;

function resetEvents() {
	events = [];
	eventKeys = new Set();
	timeline = { source: 'live', path: null, map: null, players: [], lastTick: null, tickrate: 64 };
}

function snapshot() {
	return {
		type: 'snapshot',
		hlaeConnected: !!hlae,
		hello,
		state,
		events,
		timeline,
		demoTool: { available: demoToolAvailable(), path: demoToolPath() },
		bridgePath: BRIDGE_PATH
	};
}

async function loadTimelineFromFile(demoPath, requester) {
	if (loadingPath === demoPath) return;
	loadingPath = demoPath;
	broadcastUi({ type: 'timelineLoading', path: demoPath });
	try {
		const t = await loadTimeline(demoPath);
		events = [];
		eventKeys = new Set();
		for (const ev of t.events) addEvent({ type: 'gameEvent', ...ev });
		timeline = { source: 'file', path: t.path, map: t.map, players: t.players, lastTick: t.last_tick, tickrate: t.tickrate };
		console.log(`[demo-tool] таймлайн: ${t.path} (${events.length} событий)`);
		broadcastUi(snapshot());
	} catch (e) {
		const msg = `Таймлайн из файла: ${e.message}`;
		console.warn('[demo-tool]', msg);
		if (requester) sendTo(requester, { type: 'error', message: msg });
		else broadcastUi({ type: 'error', message: msg });
		broadcastUi({ type: 'timelineLoading', path: null });
	} finally {
		loadingPath = null;
	}
}

// При перемотке назад игра присылает те же события ещё раз — убираем дубли.
function addEvent(ev) {
	const key = `${ev.name}|${ev.tick}|${JSON.stringify(ev.data)}`;
	if (eventKeys.has(key)) return false;
	eventKeys.add(key);
	events.push(ev);
	if (events.length > MAX_EVENTS) {
		const removed = events.shift();
		eventKeys.delete(`${removed.name}|${removed.tick}|${JSON.stringify(removed.data)}`);
	}
	return true;
}

// ---------------------------------------------------------------------------
// HTTP: статика
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
	const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
	let rel = decodeURIComponent(url.pathname);
	if (rel === '/') rel = '/index.html';
	const filePath = VENDOR[rel] || path.normalize(path.join(PUBLIC_DIR, rel));
	if (!VENDOR[rel] && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
		res.writeHead(403).end();
		return;
	}
	fs.readFile(filePath, (err, data) => {
		if (err) {
			res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
			return;
		}
		res.writeHead(200, {
			'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
			'Cache-Control': 'no-store'
		}).end(data);
	});
});

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
const wssHlae = new WebSocketServer({ noServer: true });
const wssUi = new WebSocketServer({ noServer: true });

// Любой сайт в браузере может открыть WebSocket на localhost, поэтому UI-подключения
// принимаем только со своей страницы. Иначе чужая страница могла бы слать команды в игру.
function isAllowedUiOrigin(origin) {
	if (!origin) return false;
	try {
		const u = new URL(origin);
		return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number(u.port) === PORT;
	} catch {
		return false;
	}
}

server.on('upgrade', (req, socket, head) => {
	const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
	if (url.pathname === '/mirv' && url.searchParams.has('hlae') && !req.headers.origin) {
		wssHlae.handleUpgrade(req, socket, head, (ws) => wssHlae.emit('connection', ws, req));
	} else if (url.pathname === '/ui' && isAllowedUiOrigin(req.headers.origin)) {
		wssUi.handleUpgrade(req, socket, head, (ws) => wssUi.emit('connection', ws, req));
	} else {
		socket.destroy();
	}
});

function broadcastUi(obj) {
	const text = JSON.stringify(obj);
	for (const client of wssUi.clients) {
		if (client.readyState === WebSocket.OPEN) client.send(text);
	}
}

// Проект (камера и т.п.) хранится рядом с демкой: <демка>.mvm.json
function projectFile(demoPath) {
	if (typeof demoPath !== 'string' || !demoPath.toLowerCase().endsWith('.dem')) throw new Error('нужен путь к .dem');
	const full = path.resolve(demoPath);
	if (!fs.existsSync(full)) throw new Error('демка не найдена — проект сохраняется рядом с файлом демки');
	return full + '.mvm.json';
}

function loadProject(demoPath) {
	const file = projectFile(demoPath);
	if (!fs.existsSync(file)) return { file, data: null };
	return { file, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

function saveProject(demoPath, data) {
	const file = projectFile(demoPath);
	const tmp = file + '.tmp';
	fs.writeFileSync(tmp, JSON.stringify(data, null, '\t'));
	fs.renameSync(tmp, file);
	return file;
}

function sendTo(ws, obj) {
	if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function sendHlae(obj) {
	if (hlae && hlae.readyState === WebSocket.OPEN) {
		hlae.send(JSON.stringify(obj));
		return true;
	}
	return false;
}

wssHlae.on('connection', (ws) => {
	// Новое подключение (например, после перезагрузки скрипта) заменяет старое.
	if (hlae && hlae !== ws) hlae.close(1000, 'replaced');
	hlae = ws;
	console.log('[hlae] подключено');
	broadcastUi({ type: 'hlae', connected: true });

	ws.on('message', (raw) => {
		let msg;
		try {
			msg = JSON.parse(raw.toString());
		} catch {
			return;
		}
		switch (msg.type) {
			case 'hello': {
				const changed = !hello || hello.demoPath !== msg.demoPath;
				hello = msg;
				console.log(`[hlae] bridge ${msg.bridge}, демка: ${msg.demoPath || '—'}`);
				const filePath = msg.demoPathResolved || msg.demoPath;
				if (changed && timeline.path !== filePath) resetEvents();
				broadcastUi(snapshot());
				// Если файл демки доступен этому компьютеру — сразу строим полный таймлайн.
				if (filePath && timeline.path !== filePath && demoToolAvailable() && fs.existsSync(filePath)) {
					loadTimelineFromFile(filePath, null);
				}
				break;
			}
			case 'state':
				state = msg;
				broadcastUi(msg);
				break;
			case 'gameEvent':
				// Если таймлайн разобран из файла, живые события из игры не нужны (там уже всё есть).
				if (timeline.source === 'file') break;
				if (addEvent(msg)) broadcastUi(msg);
				break;
			default:
				broadcastUi(msg);
		}
	});

	ws.on('close', () => {
		if (hlae === ws) {
			hlae = null;
			console.log('[hlae] отключено');
			broadcastUi({ type: 'hlae', connected: false });
		}
	});
	ws.on('error', (e) => console.error('[hlae] ошибка:', e.message));
});

wssUi.on('connection', (ws) => {
	ws.send(JSON.stringify(snapshot()));

	ws.on('message', async (raw) => {
		let msg;
		try {
			msg = JSON.parse(raw.toString());
		} catch {
			return;
		}
		// Команды, которые выполняет сам сервер
		try {
			switch (msg.type) {
				case 'clearEvents':
					resetEvents();
					broadcastUi(snapshot());
					return;
				case 'loadDemo':
					await loadTimelineFromFile(msg.path, ws);
					return;
				case 'skinsList':
					sendTo(ws, { type: 'skins', ...(await listSkins(msg.path)) });
					return;
				case 'kits':
					sendTo(ws, { type: 'kits', kits: await allKits() });
					return;
				case 'skinsPatch':
					sendTo(ws, { type: 'skinsPatched', ...(await patchSkins(msg.path, msg.rules, msg.output)) });
					return;
				case 'projectLoad': {
					let res;
					try {
						res = loadProject(msg.path);
					} catch {
						res = { file: null, data: null }; // демка недоступна серверу — проекта нет
					}
					sendTo(ws, { type: 'project', path: msg.path, ...res });
					return;
				}
				case 'projectSave':
					try {
						saveProject(msg.path, msg.data);
					} catch {
						// демка недоступна серверу — молча пропускаем (ключи остаются в интерфейсе)
					}
					return;
			}
		} catch (e) {
			sendTo(ws, { type: 'error', message: e.message, context: msg.type });
			return;
		}
		if (!UI_TO_HLAE.has(msg.type)) {
			ws.send(JSON.stringify({ type: 'error', message: `неизвестная команда: ${msg.type}` }));
			return;
		}
		if (!sendHlae(msg)) {
			ws.send(JSON.stringify({ type: 'error', message: 'HLAE не подключён' }));
		}
	});
});

// Запуск из десктоп-окна: родитель закрыл stdin (вышел или упал) — выходим тоже.
if (process.env.MVM_EXIT_WITH_PARENT) {
	process.stdin.on('end', () => process.exit(0));
	process.stdin.on('error', () => process.exit(0));
	process.stdin.resume();
}

server.listen(PORT, HOST, () => {
	console.log(`cs2-mvm-tool: интерфейс на http://${HOST}:${PORT}`);
	console.log(`В игре: mirv_script_load "${BRIDGE_PATH}"`);
	console.log(
		demoToolAvailable()
			? `demo-tool: ${demoToolPath()}`
			: `demo-tool не собран (${demoToolPath()}) — таймлайн из файла и скины недоступны`
	);
});
