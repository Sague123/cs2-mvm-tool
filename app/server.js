// cs2-mvm-tool — локальный сервер.
// - отдаёт веб-интерфейс (public/) на http://127.0.0.1:31337
// - принимает WebSocket от HLAE (/mirv?hlae=1) и от интерфейса (/ui)
// - пересылает команды UI -> HLAE и данные HLAE -> UI
// - хранит текущее состояние и собранные события, чтобы новый UI сразу их получил

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 31337;
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const MAX_EVENTS = 20000;

// Команды, которые UI может отправить в игру.
const UI_TO_HLAE = new Set(['exec', 'seek', 'skip', 'pause', 'resume', 'togglePause', 'timescale', 'ping', 'hello']);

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

function resetEvents() {
	events = [];
	eventKeys = new Set();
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
	const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
	if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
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
			case 'hello':
				if (!hello || hello.demoPath !== msg.demoPath) resetEvents();
				hello = msg;
				console.log(`[hlae] bridge ${msg.bridge}, демка: ${msg.demoPath || '—'}`);
				broadcastUi({ type: 'hello', hello, events });
				break;
			case 'state':
				state = msg;
				broadcastUi(msg);
				break;
			case 'gameEvent':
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
	ws.send(JSON.stringify({ type: 'snapshot', hlaeConnected: !!hlae, hello, state, events }));

	ws.on('message', (raw) => {
		let msg;
		try {
			msg = JSON.parse(raw.toString());
		} catch {
			return;
		}
		if (msg.type === 'clearEvents') {
			resetEvents();
			broadcastUi({ type: 'snapshot', hlaeConnected: !!hlae, hello, state, events });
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

server.listen(PORT, HOST, () => {
	console.log(`cs2-mvm-tool: интерфейс на http://${HOST}:${PORT}`);
	console.log(`В игре: mirv_script_load "<путь к репозиторию>\\hlae\\bridge.js"`);
});
