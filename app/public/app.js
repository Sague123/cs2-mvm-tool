// cs2-mvm-tool — веб-интерфейс.
'use strict';

const TEAM_T = 2;
const TEAM_CT = 3;
const KILL_EVENTS = new Set(['player_death']);
const ROUND_EVENTS = new Set(['round_start', 'round_end', 'begin_new_match']);
const BOMB_EVENTS = new Set(['bomb_planted', 'bomb_defused', 'bomb_exploded']);

// ---------------------------------------------------------------------------
// Состояние
// ---------------------------------------------------------------------------
const app = {
	ws: null,
	hlaeConnected: false,
	hello: null,
	state: null,
	events: [],
	view: null, // { start, end } в тиках; null = вся демка
	hoverEvent: null,
	timeline: { source: 'live', path: null, players: [], lastTick: null, tickrate: 64 },
	demoTool: { available: false },
	primeEnabled: () => false
};

// Шина сообщений от сервера: панели (skins.js, killfeed.js, world.js, …) подписываются на типы.
const bus = new EventTarget();

// ---------------------------------------------------------------------------
// Проект: <демка>.dem.mvm.json рядом с демкой (через сервер).
// Модули регистрируют свои части: app.projectParts.camera = { get(), set(data) }.
// ---------------------------------------------------------------------------
app.projectParts = {};
let projectLoadedFor = null;
let projectSaveTimer = null;

function projectDemoPath() {
	return (app.timeline && app.timeline.path) || (app.hello && (app.hello.demoPathResolved || app.hello.demoPath)) || null;
}

// История изменений (undo / redo): снимки всех частей проекта.
const history = { stack: [], index: -1, applying: false };

function projectSnapshot() {
	const d = {};
	for (const [name, part] of Object.entries(app.projectParts)) d[name] = part.get();
	return JSON.stringify(d);
}

function recordHistory() {
	if (history.applying) return;
	const snap = projectSnapshot();
	if (history.stack[history.index] === snap) return;
	history.stack = history.stack.slice(0, history.index + 1);
	history.stack.push(snap);
	if (history.stack.length > 200) history.stack.shift();
	history.index = history.stack.length - 1;
}

function resetHistory() {
	history.stack = [projectSnapshot()];
	history.index = 0;
}

function applySnapshot(snap) {
	history.applying = true;
	try {
		const d = JSON.parse(snap);
		for (const [name, part] of Object.entries(app.projectParts)) part.set(d[name] || null);
	} finally {
		history.applying = false;
	}
	saveProjectSoon({ noHistory: true });
}

function undo() {
	if (history.index <= 0) return log('Нечего отменять', 'out');
	history.index--;
	applySnapshot(history.stack[history.index]);
	log('Отменено', 'out');
}

function redo() {
	if (history.index >= history.stack.length - 1) return log('Нечего повторять', 'out');
	history.index++;
	applySnapshot(history.stack[history.index]);
	log('Повторено', 'out');
}

window.addEventListener('keydown', (ev) => {
	const t = ev.target;
	if (isTypingTarget(t)) return;
	if (!(ev.ctrlKey || ev.metaKey)) return;
	if (ev.code === 'KeyZ' && !ev.shiftKey) {
		ev.preventDefault();
		undo();
	} else if ((ev.code === 'KeyZ' && ev.shiftKey) || ev.code === 'KeyY') {
		ev.preventDefault();
		redo();
	}
});

function saveProjectSoon(opts = {}) {
	if (!opts.noHistory) recordHistory();
	clearTimeout(projectSaveTimer);
	projectSaveTimer = setTimeout(() => {
		const p = projectDemoPath();
		if (!p || projectLoadedFor !== p) return; // не перезаписываем проект, пока он не загружен
		const data = { version: 1 };
		for (const [name, part] of Object.entries(app.projectParts)) data[name] = part.get();
		send({ type: 'projectSave', path: p, data });
	}, 800);
}
app.saveProjectSoon = saveProjectSoon;

function maybeLoadProject() {
	const p = projectDemoPath();
	if (!p || projectLoadedFor === p) return;
	send({ type: 'projectLoad', path: p });
}

bus.addEventListener('snapshot', maybeLoadProject);
bus.addEventListener('project', (e) => {
	const d = e.detail;
	if (d.path !== projectDemoPath()) return;
	projectLoadedFor = d.path;
	const data = d.data || {};
	history.applying = true;
	for (const [name, part] of Object.entries(app.projectParts)) part.set(data[name] || null);
	history.applying = false;
	resetHistory();
	if (d.data) log(`Проект загружен: ${d.file}`, 'out');
});

// Элементы с id запоминаются при запуске: панели переносятся между окнами
// (вынесенные панели), а ссылки на элементы остаются рабочими.
const ELEMENTS = new Map();
for (const el of document.querySelectorAll('[id]')) ELEMENTS.set(el.id, el);
const $ = (id) => ELEMENTS.get(id) || document.getElementById(id);

// Фокус в поле ввода текста/чисел — горячие клавиши не перехватываем
// (чекбоксы, кнопки и ползунки не мешают горячим клавишам).
const TYPING_INPUTS = new Set(['text', 'number', 'search', 'password', 'email', 'url', 'tel']);
function isTypingTarget(t) {
	if (!t || !t.tagName) return false;
	if (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable) return true;
	return t.tagName === 'INPUT' && TYPING_INPUTS.has((t.type || 'text').toLowerCase());
}

// Отрисовка: requestAnimationFrame окна, где сейчас холст (у вынесенной панели — своё окно),
// а если окно скрыто — таймер.
function scheduleFrame(el, fn) {
	const win = (el && el.ownerDocument && el.ownerDocument.defaultView) || window;
	if (win.document.hidden) setTimeout(fn, 16);
	else win.requestAnimationFrame(fn);
}

// Следить за размером элемента (панели меняют размер, ResizeObserver не видит другие окна).
const sizeWatchers = [];
function watchSize(el, fn) {
	sizeWatchers.push({ el, fn, w: el.clientWidth, h: el.clientHeight });
}
setInterval(() => {
	for (const s of sizeWatchers) {
		const w = s.el.clientWidth;
		const h = s.el.clientHeight;
		if (w !== s.w || h !== s.h) {
			s.w = w;
			s.h = h;
			s.fn();
		}
	}
}, 200);

// ---------------------------------------------------------------------------
// Связь с сервером
// ---------------------------------------------------------------------------
function connect() {
	const ws = new WebSocket(`ws://${location.host}/ui`);
	app.ws = ws;
	ws.onopen = () => {
		setPill($('appStatus'), true, 'Сервер: ок');
		log('Подключено к серверу', 'out');
	};
	ws.onclose = () => {
		setPill($('appStatus'), false, 'Сервер: нет связи');
		setHlae(false);
		setTimeout(connect, 1000);
	};
	ws.onmessage = (e) => {
		let msg;
		try {
			msg = JSON.parse(e.data);
		} catch {
			return;
		}
		handle(msg);
	};
}

function send(obj) {
	if (app.ws && app.ws.readyState === WebSocket.OPEN) {
		app.ws.send(JSON.stringify(obj));
		return true;
	}
	log('Нет связи с сервером', 'err');
	return false;
}

function handle(msg) {
	switch (msg.type) {
		case 'snapshot':
			if (msg.bridgePath) {
				app.bridgePath = msg.bridgePath;
				$('loadCmd').textContent = loadCommand();
			}
			setHlae(msg.hlaeConnected);
			app.hello = msg.hello;
			app.state = msg.state;
			app.events = msg.events || [];
			if (msg.timeline) app.timeline = msg.timeline;
			if (msg.demoTool) app.demoTool = msg.demoTool;
			app.view = null;
			onEventsChanged(true);
			renderHello();
			renderState();
			renderTimelineStatus();
			break;
		case 'timelineLoading':
			renderTimelineStatus(msg.path);
			break;
		case 'hlae':
			setHlae(msg.connected);
			log(msg.connected ? 'HLAE подключился' : 'HLAE отключился', msg.connected ? 'out' : 'err');
			break;
		case 'hello':
			app.hello = msg.hello;
			app.events = msg.events || [];
			renderHello();
			onEventsChanged(true);
			break;
		case 'state':
			app.state = msg;
			renderState();
			drawTimeline();
			break;
		case 'cameraState':
			log(msg.enabled ? 'Камера включена (из игры)' : 'Камера выключена (из игры)', 'out');
			break;
		case 'gameEvent':
			app.events.push(msg);
			onEventsChanged(false);
			break;
		case 'error':
			log(msg.message, 'err');
			break;
		case 'pong':
			log(`pong (${Date.now() - msg.t} мс)`, 'out');
			break;
		case 'primed':
			log(msg.ok ? `Догонка завершена на тике ${msg.tick}` : 'Догонка прервана по таймауту', msg.ok ? 'out' : 'err');
			break;
	}
	bus.dispatchEvent(new CustomEvent(msg.type, { detail: msg }));
}

// ---------------------------------------------------------------------------
// Время
// ---------------------------------------------------------------------------
function tickRate() {
	if (app.timeline && app.timeline.source === 'file' && app.timeline.tickrate) return app.timeline.tickrate;
	const s = app.state;
	if (s && s.tick > 0 && s.time > 0) {
		const r = s.tick / s.time;
		if (r > 16 && r < 256) return r;
	}
	return 64;
}

function fmtTime(seconds) {
	if (seconds == null || !isFinite(seconds)) return '—';
	const sign = seconds < 0 ? '-' : '';
	seconds = Math.abs(seconds);
	const m = Math.floor(seconds / 60);
	const s = seconds - m * 60;
	return `${sign}${m}:${s.toFixed(1).padStart(4, '0')}`;
}

function tickToTime(tick) {
	return tick / tickRate();
}

// ---------------------------------------------------------------------------
// Рендер шапки и транспорта
// ---------------------------------------------------------------------------
function setPill(el, on, text) {
	el.classList.toggle('on', on);
	el.classList.toggle('off', !on);
	el.textContent = text;
}

function setHlae(on) {
	app.hlaeConnected = on;
	setPill($('hlaeStatus'), on, on ? 'HLAE: подключён' : 'HLAE: нет связи');
	$('onboarding').classList.toggle('hidden', on || !app.bridgePath);
}

function loadCommand() {
	return `mirv_script_load "${app.bridgePath || '<путь>\\hlae\\bridge.js'}"`;
}

$('copyLoadCmd').addEventListener('click', async () => {
	try {
		await navigator.clipboard.writeText(loadCommand());
		log('Команда скопирована', 'out');
	} catch {
		log('Не удалось скопировать — выделите команду вручную', 'err');
	}
});

let autoDemoPath = '';
function renderHello() {
	const input = $('demoPath');
	const p = (app.timeline && app.timeline.path) || (app.hello && (app.hello.demoPathResolved || app.hello.demoPath)) || '';
	// Подставляем путь, только если пользователь не вписал свой.
	if (p && (input.value === '' || input.value === autoDemoPath)) {
		input.value = p;
		autoDemoPath = p;
	}
}

function currentDemoPath() {
	return $('demoPath').value.trim();
}

function renderTimelineStatus(loadingPath) {
	const el = $('timelineStatus');
	el.classList.remove('file', 'on', 'off');
	if (loadingPath) {
		el.textContent = 'Таймлайн: разбор демки…';
		return;
	}
	if (app.timeline.source === 'file') {
		el.classList.add('file');
		el.textContent = `Таймлайн: весь файл${app.timeline.map ? ' · ' + app.timeline.map : ''}`;
		el.title = app.timeline.path || '';
		$('timelineHint').textContent = 'Клик — перейти к моменту · колесо — масштаб · перетаскивание — сдвиг.';
	} else {
		$('timelineHint').textContent =
			'Клик — перейти к моменту · колесо — масштаб · перетаскивание — сдвиг. События собираются по ходу проигрывания — «Открыть» разберёт файл целиком.';
		el.textContent = 'Таймлайн: по ходу';
		el.title = app.demoTool.available
			? 'События собираются по мере проигрывания. Нажмите «Открыть», чтобы разобрать файл целиком.'
			: 'demo-tool не собран — доступен только сбор событий по ходу проигрывания.';
	}
}

function renderState() {
	const s = app.state;
	if (!s || !s.playing || s.tick == null) {
		$('tickLabel').textContent = '—';
		$('timeLabel').textContent = s && !s.playing ? 'демка не проигрывается' : '—';
		$('pausedLabel').textContent = '';
		return;
	}
	$('tickLabel').textContent = `Тик ${s.tick}`;
	$('timeLabel').textContent = fmtTime(s.time);
	$('pausedLabel').textContent = s.paused ? 'ПАУЗА' : '';
	$('btnPlay').textContent = s.paused ? '▶' : '❚❚';
}

// ---------------------------------------------------------------------------
// События: раунды, фильтры, список
// ---------------------------------------------------------------------------
function sortedEvents() {
	return app.events.filter((e) => e.tick != null).sort((a, b) => a.tick - b.tick);
}

// Номер раунда для каждого события: считаем round_start после последнего begin_new_match.
// Раунды до begin_new_match — разминка (метка W).
function annotateRounds(list) {
	let round = 0;
	let matchStarted = !list.some((e) => e.name === 'begin_new_match');
	for (const e of list) {
		if (e.name === 'begin_new_match') {
			round = 0;
			matchStarted = true;
		}
		if (e.name === 'round_start' && matchStarted) round++;
		e._round = matchStarted ? round : 'W';
	}
	return list;
}

// Мультикиллы: киллы одного игрока за раунд (без тимкиллов и самоубийств).
// Возвращает Map: событие -> { n, total, first, last } и список серий.
function computeMultikills(list) {
	const byKey = new Map();
	for (const e of list) {
		if (e.name !== 'player_death' || !e.data || e._round === 'W' || !e._round) continue;
		const a = e.data.attacker_info;
		const v = e.data.victim_info;
		if (!a || !a.name || (v && v.name === a.name)) continue;
		if (a.team != null && v && v.team != null && a.team === v.team) continue; // тимкилл
		const key = `${e._round}|${a.steamId || a.name}`;
		if (!byKey.has(key)) byKey.set(key, { player: a.name, steamId: a.steamId, round: e._round, kills: [] });
		byKey.get(key).kills.push(e);
	}
	const marks = new Map();
	const series = [];
	for (const s of byKey.values()) {
		if (s.kills.length < 2) continue;
		series.push(s);
		s.kills.forEach((e, i) => marks.set(e, { n: i + 1, total: s.kills.length }));
	}
	series.sort((x, y) => x.kills[0].tick - y.kills[0].tick);
	return { marks, series };
}

function multikillLabel(n) {
	return n >= 5 ? 'ACE' : `${n}K`;
}

function roundLabel(r) {
	if (r === 'W') return 'W';
	return r ? `R${r}` : '';
}

function filters() {
	return {
		player: $('playerFilter').value,
		deaths: $('fDeaths').checked,
		kills: $('fKills').checked,
		rounds: $('fRounds').checked,
		bomb: $('fBomb').checked,
		hsOnly: $('fHs').checked
	};
}

function passes(e, f) {
	if (KILL_EVENTS.has(e.name)) {
		if (!f.kills) return false;
		const d = e.data || {};
		if (f.hsOnly && !d.headshot) return false;
		if (f.player) {
			const a = d.attacker_info && d.attacker_info.name;
			const v = d.victim_info && d.victim_info.name;
			if (a !== f.player && !(f.deaths && v === f.player)) return false;
		}
		return true;
	}
	if (ROUND_EVENTS.has(e.name)) return f.rounds;
	if (BOMB_EVENTS.has(e.name)) return f.bomb;
	return false;
}

function playerNames() {
	const names = new Set((app.timeline.players || []).map((p) => p.name).filter(Boolean));
	for (const e of app.events) {
		if (e.name !== 'player_death' || !e.data) continue;
		for (const k of ['attacker_info', 'victim_info']) {
			const n = e.data[k] && e.data[k].name;
			if (n) names.add(n);
		}
	}
	return [...names].sort((a, b) => a.localeCompare(b));
}

function refreshPlayerFilter() {
	const sel = $('playerFilter');
	const current = sel.value;
	const names = playerNames();
	const existing = [...sel.options].slice(1).map((o) => o.value);
	if (existing.join('\n') === names.join('\n')) return;
	sel.length = 1;
	for (const n of names) sel.add(new Option(n, n));
	sel.value = names.includes(current) ? current : '';
}

let listTimer = null;
function onEventsChanged(immediate) {
	refreshPlayerFilter();
	drawTimeline();
	// Список перерисовываем с небольшой задержкой: при перемотке события приходят пачками.
	clearTimeout(listTimer);
	listTimer = setTimeout(renderEventList, immediate ? 0 : 150);
}

function teamClass(team) {
	return team === TEAM_T ? 't' : team === TEAM_CT ? 'ct' : '';
}

function el(tag, cls, text) {
	const n = document.createElement(tag);
	if (cls) n.className = cls;
	if (text != null) n.textContent = text;
	return n;
}

function describe(e) {
	const d = e.data || {};
	switch (e.name) {
		case 'round_start':
			return e._round === 'W' ? 'Разминка' : `Начало раунда ${e._round}`;
		case 'round_end': {
			const w = d.winner === TEAM_T ? 'T' : d.winner === TEAM_CT ? 'CT' : '?';
			return `Конец раунда — победа ${w}`;
		}
		case 'begin_new_match':
			return 'Начало матча';
		case 'bomb_planted':
			return 'Бомба заложена';
		case 'bomb_defused':
			return 'Бомба обезврежена';
		case 'bomb_exploded':
			return 'Бомба взорвалась';
		default:
			return e.name;
	}
}

function killTags(d) {
	const tags = [];
	if (d.headshot) tags.push(['HS', 'hs']);
	if (d.penetrated) tags.push(['прострел', '']);
	if (d.noscope) tags.push(['ноускоп', '']);
	if (d.thrusmoke) tags.push(['смок', '']);
	if (d.attackerinair) tags.push(['в прыжке', '']);
	if (d.attackerblind) tags.push(['слепой', '']);
	return tags;
}

function renderEventList() {
	const f = filters();
	const all = annotateRounds(sortedEvents());
	const mk = computeMultikills(all).marks;
	const list = all.filter((e) => passes(e, f));
	const box = $('eventList');
	const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
	box.textContent = '';
	const frag = document.createDocumentFragment();
	for (const e of list) {
		const row = el('div', 'ev');
		row.dataset.tick = e.tick;
		row.append(el('span', 'r', roundLabel(e._round)));
		row.append(el('span', 'tm', fmtTime(tickToTime(e.tick))));
		row.append(el('span', 'tk', String(e.tick)));
		const main = el('span', 'main');
		if (e.name === 'player_death') {
			const d = e.data || {};
			const a = d.attacker_info || {};
			const v = d.victim_info || {};
			main.append(el('span', teamClass(a.team), a.name || 'мир'));
			main.append(document.createTextNode(` [${d.weapon || '?'}] → `));
			main.append(el('span', teamClass(v.team), v.name || '?'));
			for (const [t, c] of killTags(d)) main.append(el('span', `tag ${c}`, t));
			const m = mk.get(e);
			if (m) main.append(el('span', 'tag mk', `${multikillLabel(m.total)} · ${m.n}/${m.total}`));
		} else {
			row.classList.add('round');
			main.textContent = describe(e);
		}
		row.append(main);
		frag.append(row);
	}
	box.append(frag);
	$('eventCount').textContent = `${list.length} / ${app.events.length}`;
	if (atBottom) box.scrollTop = box.scrollHeight;
}

$('eventList').addEventListener('click', (ev) => {
	const row = ev.target.closest('.ev');
	if (row) seekWithPreroll(Number(row.dataset.tick));
});

// ---------------------------------------------------------------------------
// Таймлайн
// ---------------------------------------------------------------------------
const canvas = $('timeline');
const ctx = canvas.getContext('2d');
const LANES = { rounds: 22, kills: 64, bomb: 104, camera: 146 };
const PAD_L = 56; // место под подписи дорожек
const PAD_R = 12;

function fullRange() {
	let max = 64 * 60;
	if (app.timeline.source === 'file' && app.timeline.lastTick) max = Math.max(max, app.timeline.lastTick);
	if (app.state && app.state.tick) max = Math.max(max, app.state.tick);
	for (const e of app.events) if (e.tick > max) max = e.tick;
	return { start: 0, end: Math.ceil(max * 1.03) };
}

function range() {
	return app.view || fullRange();
}

function xOf(tick, r, w) {
	return PAD_L + ((tick - r.start) / (r.end - r.start)) * (w - PAD_L - PAD_R);
}

function tickOf(x, r, w) {
	return r.start + ((x - PAD_L) / (w - PAD_L - PAD_R)) * (r.end - r.start);
}

let drawQueued = false;
function drawTimeline() {
	if (drawQueued) return;
	drawQueued = true;
	scheduleFrame(canvas, () => {
		drawQueued = false;
		draw();
	});
}

function draw() {
	const dpr = window.devicePixelRatio || 1;
	const w = canvas.clientWidth;
	const h = canvas.clientHeight;
	if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
		canvas.width = w * dpr;
		canvas.height = h * dpr;
	}
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	ctx.clearRect(0, 0, w, h);

	const r = range();
	const f = filters();
	const list = annotateRounds(sortedEvents());
	app.drawn = [];

	// Подписи дорожек
	ctx.font = '11px system-ui, sans-serif';
	ctx.textBaseline = 'middle';
	ctx.fillStyle = '#5a6272';
	ctx.fillText('раунды', 6, LANES.rounds);
	ctx.fillText('киллы', 6, LANES.kills);
	ctx.fillText('бомба', 6, LANES.bomb);
	ctx.fillText('камера', 6, LANES.camera);

	// Всё, что левее PAD_L, обрезаем — там подписи дорожек
	ctx.save();
	ctx.beginPath();
	ctx.rect(PAD_L - 8, 0, w - PAD_L + 8, h);
	ctx.clip();

	// Сетка времени
	const secs = (r.end - r.start) / tickRate();
	const steps = [1, 5, 10, 30, 60, 120, 300, 600];
	const step = steps.find((s) => secs / s <= 12) || 1200;
	ctx.font = '11px system-ui, sans-serif';
	ctx.textBaseline = 'top';
	const firstSec = Math.ceil(tickToTime(r.start) / step) * step;
	for (let s = firstSec; s * tickRate() <= r.end; s += step) {
		const x = xOf(s * tickRate(), r, w);
		ctx.strokeStyle = '#1f242e';
		ctx.beginPath();
		ctx.moveTo(x, 0);
		ctx.lineTo(x, h);
		ctx.stroke();
		ctx.fillStyle = '#566';
		ctx.fillText(fmtTime(s).replace(/\.0$/, ''), x + 3, h - 14);
	}

	ctx.textBaseline = 'middle';

	// Сегменты: фон, полоска снизу и название
	app.segHits = [];
	if (app.segments) {
		for (const sg of app.segments.items) {
			const x1 = xOf(sg.in, r, w);
			const x2 = xOf(sg.out, r, w);
			if (x2 < 0 || x1 > w) continue;
			app.segHits.push({ x: x1, seg: sg, edge: 'in' }, { x: x2, seg: sg, edge: 'out' });
			const active = app.segments.rendering && app.segments.items[app.segments.renderIndex] === sg;
			ctx.fillStyle = active ? '#ff5a3622' : '#3fb95012';
			ctx.fillRect(x1, 0, Math.max(1, x2 - x1), h - 20);
			ctx.fillStyle = active ? '#ff5a36' : '#3fb950aa';
			ctx.fillRect(x1, h - 22, Math.max(2, x2 - x1), 3);
			if (x2 - x1 > 46) {
				ctx.fillStyle = '#3fb950';
				ctx.fillText(sg.name, x1 + 3, 40);
			}
		}
		if (app.segments.pendingIn != null) {
			const x = xOf(app.segments.pendingIn, r, w);
			ctx.strokeStyle = '#3fb950';
			ctx.setLineDash([4, 3]);
			ctx.beginPath();
			ctx.moveTo(x, 0);
			ctx.lineTo(x, h - 20);
			ctx.stroke();
			ctx.setLineDash([]);
		}
	}

	// Раунды: заливка от round_start до round_end цветом победителя
	if (f.rounds) {
		let open = null;
		for (const e of list) {
			if (e.name === 'round_start') open = e;
			if (e.name === 'round_end' && open) {
				const x1 = xOf(open.tick, r, w);
				const x2 = xOf(e.tick, r, w);
				const winner = e.data && e.data.winner;
				ctx.fillStyle = winner === TEAM_T ? '#e0a04022' : winner === TEAM_CT ? '#5aa0e022' : '#ffffff10';
				ctx.fillRect(x1, LANES.rounds - 6, x2 - x1, 12);
				open = null;
			}
		}
		let lastLabelX = -Infinity;
		for (const e of list) {
			if (e.name !== 'round_start' || !passes(e, f)) continue;
			const x = xOf(e.tick, r, w);
			if (x < 0 || x > w) continue;
			ctx.strokeStyle = '#3a4150';
			ctx.beginPath();
			ctx.moveTo(x, LANES.rounds - 8);
			ctx.lineTo(x, h - 18);
			ctx.stroke();
			// подписи раундов не должны налезать друг на друга
			if (x - lastLabelX >= 26) {
				ctx.fillStyle = '#9aa3b5';
				ctx.fillText(roundLabel(e._round), x + 3, LANES.rounds);
				lastLabelX = x;
			}
			app.drawn.push({ x, y: LANES.rounds, e });
		}
	}

	// Мультикиллы: подпись над последним киллом серии
	const mkInfo = computeMultikills(list);
	ctx.font = 'bold 10px system-ui, sans-serif';
	for (const sr of mkInfo.series) {
		const last = sr.kills[sr.kills.length - 1];
		if (!passes(last, f)) continue;
		const x = xOf(last.tick, r, w);
		if (x < 0 || x > w) continue;
		const n = sr.kills.length;
		ctx.fillStyle = n >= 5 ? '#ff5a36' : n >= 4 ? '#f0883e' : n >= 3 ? '#e3b341' : '#8b949e';
		ctx.fillText(multikillLabel(n), x - 8, LANES.kills - 16);
	}
	ctx.font = '11px system-ui, sans-serif';

	// Киллы
	for (const e of list) {
		if (e.name !== 'player_death' || !passes(e, f)) continue;
		const x = xOf(e.tick, r, w);
		if (x < -5 || x > w + 5) continue;
		const d = e.data || {};
		const team = d.attacker_info && d.attacker_info.team;
		const isDeath = f.player && d.attacker_info && d.attacker_info.name !== f.player;
		ctx.fillStyle = isDeath ? '#f85149' : team === TEAM_T ? '#e0a040' : team === TEAM_CT ? '#5aa0e0' : '#aaa';
		ctx.beginPath();
		ctx.arc(x, LANES.kills, 5, 0, Math.PI * 2);
		ctx.fill();
		if (d.headshot) {
			ctx.strokeStyle = '#fff';
			ctx.lineWidth = 1.5;
			ctx.beginPath();
			ctx.arc(x, LANES.kills, 7.5, 0, Math.PI * 2);
			ctx.stroke();
			ctx.lineWidth = 1;
		}
		app.drawn.push({ x, y: LANES.kills, e });
	}

	// Бомба
	if (f.bomb) {
		for (const e of list) {
			if (!BOMB_EVENTS.has(e.name)) continue;
			const x = xOf(e.tick, r, w);
			if (x < -5 || x > w + 5) continue;
			ctx.fillStyle =
				e.name === 'bomb_planted' ? '#f85149' : e.name === 'bomb_defused' ? '#5aa0e0' : '#e0a040';
			ctx.fillRect(x - 4, LANES.bomb - 4, 8, 8);
			app.drawn.push({ x, y: LANES.bomb, e });
		}
	}

	// Камера: отрезок и ключи
	app.camHits = [];
	if (app.camera && app.camera.keys.length) {
		const ks = app.camera.keys;
		const x1 = xOf(ks[0].t, r, w);
		const x2 = xOf(ks[ks.length - 1].t, r, w);
		ctx.fillStyle = app.camera.enabled ? '#ff5a3640' : '#ffffff18';
		ctx.fillRect(x1, LANES.camera - 3, Math.max(1, x2 - x1), 6);
		for (const k of ks) {
			const x = xOf(k.t, r, w);
			if (x < -8 || x > w + 8) continue;
			const sel = app.camera.selected.has(k.id);
			ctx.fillStyle = sel ? '#fff' : app.camera.enabled ? '#ff5a36' : '#9aa3b5';
			ctx.beginPath();
			ctx.moveTo(x, LANES.camera - 7);
			ctx.lineTo(x + 6, LANES.camera);
			ctx.lineTo(x, LANES.camera + 7);
			ctx.lineTo(x - 6, LANES.camera);
			ctx.closePath();
			ctx.fill();
			app.camHits.push({ x, y: LANES.camera, key: k });
		}
	}

	// Курсор воспроизведения
	if (app.state && app.state.tick != null) {
		const x = xOf(app.state.tick, r, w);
		ctx.strokeStyle = '#ff5a36';
		ctx.lineWidth = 2;
		ctx.beginPath();
		ctx.moveTo(x, 0);
		ctx.lineTo(x, h);
		ctx.stroke();
		ctx.lineWidth = 1;
	}

	// Подсветка наведённого
	if (app.hoverEvent) {
		ctx.strokeStyle = '#fff';
		ctx.beginPath();
		ctx.arc(app.hoverEvent.x, app.hoverEvent.y, 10, 0, Math.PI * 2);
		ctx.stroke();
	}
	ctx.restore();
}

function nearestDrawn(x, y) {
	let best = null;
	let bestD = 100; // 10 px
	for (const it of app.drawn || []) {
		const d = (it.x - x) ** 2 + (it.y - y) ** 2;
		if (d < bestD) {
			bestD = d;
			best = it;
		}
	}
	return best;
}

function tooltipText(e) {
	if (e.name === 'player_death') {
		const d = e.data || {};
		const tags = killTags(d)
			.map((t) => t[0])
			.join(', ');
		return `${roundLabel(e._round)} ${fmtTime(tickToTime(e.tick))} · ${(d.attacker_info && d.attacker_info.name) || 'мир'} [${d.weapon}] → ${(d.victim_info && d.victim_info.name) || '?'}${tags ? ' · ' + tags : ''}`;
	}
	return `${fmtTime(tickToTime(e.tick))} · ${describe(e)}`;
}

function camKeyAt(x, y) {
	let best = null;
	let bestD = 81;
	for (const h of app.camHits || []) {
		const d = (h.x - x) ** 2 + (h.y - y) ** 2;
		if (d < bestD) {
			bestD = d;
			best = h.key;
		}
	}
	return best;
}

// Края сегментов: хватать за полоску внизу таймлайна.
function segEdgeAt(x, y) {
	const h = canvas.clientHeight;
	if (y < h - 30 || y > h - 12) return null;
	let best = null;
	let bestD = 7;
	for (const it of app.segHits || []) {
		const d = Math.abs(it.x - x);
		if (d < bestD) {
			bestD = d;
			best = it;
		}
	}
	return best;
}

function snapTick(tick, r, w, shift) {
	if (shift) return tick;
	const tx = xOf(tick, r, w);
	let snap = null;
	let bestD = 7;
	for (const it of app.drawn || []) {
		const d = Math.abs(it.x - tx);
		if (d < bestD) {
			bestD = d;
			snap = it.e.tick;
		}
	}
	return snap !== null ? snap : tick;
}

// Мышь на таймлайне: pointer-события с захватом — работают и в вынесенном окне панели.
let drag = null; // { type: 'pan' | 'key' | 'seg', ... }

function localXY(ev) {
	const rect = canvas.getBoundingClientRect();
	return [ev.clientX - rect.left, ev.clientY - rect.top];
}

canvas.addEventListener('pointerdown', (ev) => {
	if (ev.button !== 0) return;
	const [mx, my] = localXY(ev);
	canvas.setPointerCapture(ev.pointerId);
	const se = app.segments && segEdgeAt(mx, my);
	if (se) {
		drag = { type: 'seg', ...se, moved: false };
		return;
	}
	const ck = app.camera && camKeyAt(mx, my);
	if (ck) {
		if (!app.camera.selected.has(ck.id) || ev.ctrlKey || ev.metaKey) app.camera.select(ck.id, ev.ctrlKey || ev.metaKey);
		const origTimes = new Map(app.camera.keys.filter((k) => app.camera.selected.has(k.id)).map((k) => [k.id, k.t]));
		drag = { type: 'key', x0: mx, origTimes, key: ck, orig: ck.t, moved: false };
		return;
	}
	drag = { type: 'pan', x0: mx, view0: { ...range() }, moved: false };
});

canvas.addEventListener('pointermove', (ev) => {
	const [mx, my] = localXY(ev);
	const w = canvas.clientWidth;
	const r = range();
	if (drag && drag.type === 'seg') {
		const t = snapTick(tickOf(mx, r, w), r, w, ev.shiftKey);
		drag.moved = true;
		app.segments.setEdge(drag.seg, drag.edge, t);
		app.segments.changed(false);
		return;
	}
	if (drag && drag.type === 'key') {
		// Ключи камеры по времени; одиночный ключ липнет к событиям (Shift — без привязки).
		const dx = mx - drag.x0;
		if (Math.abs(dx) > 2) drag.moved = true;
		if (!drag.moved) return;
		let dt = (dx / (w - PAD_L - PAD_R)) * (r.end - r.start);
		if (drag.origTimes.size === 1 && !ev.shiftKey) dt = snapTick(drag.orig + dt, r, w, false) - drag.orig;
		app.camera.moveKeysTo(drag.origTimes, Math.round(dt * 4) / 4);
		app.camera.changed({ noSave: true });
		return;
	}
	if (drag && drag.type === 'pan') {
		const dx = mx - drag.x0;
		if (Math.abs(dx) > 3) drag.moved = true;
		if (drag.moved) {
			const v = drag.view0;
			const dt = (dx / (w - PAD_L - PAD_R)) * (v.end - v.start);
			app.view = { start: v.start - dt, end: v.end - dt };
			drawTimeline();
			bus.dispatchEvent(new CustomEvent('viewChanged'));
		}
		return;
	}
	hoverTimeline(mx, my, w);
});

canvas.addEventListener('pointerup', (ev) => {
	if (!drag) return;
	const d = drag;
	drag = null;
	const [mx, my] = localXY(ev);
	if (d.type === 'seg') {
		if (d.moved) app.segments.changed(true);
		return;
	}
	if (d.type === 'key') {
		if (d.moved) app.camera.changed();
		return;
	}
	if (d.moved) return;
	const hit = nearestDrawn(mx, my);
	if (hit) seekWithPreroll(hit.e.tick);
	else seek(Math.round(tickOf(mx, range(), canvas.clientWidth)));
});

function hoverTimeline(mx, my, w) {
	const tip = $('tooltip');
	const se = app.segments && segEdgeAt(mx, my);
	if (se) {
		canvas.style.cursor = 'col-resize';
		tip.textContent = `${se.seg.name}: ${se.edge === 'in' ? 'начало' : 'конец'} — тянуть (Shift — без привязки)`;
		tip.classList.remove('hidden');
		const half = tip.offsetWidth / 2;
		tip.style.left = `${Math.min(Math.max(se.x, half + 2), w - half - 2)}px`;
		tip.style.top = `${canvas.clientHeight - 24}px`;
		return;
	}
	const ck = app.camera && camKeyAt(mx, my);
	const hit = ck ? null : nearestDrawn(mx, my);
	app.hoverEvent = hit;
	canvas.style.cursor = ck ? 'ew-resize' : 'crosshair';
	if (ck) {
		const idx = app.camera.keys.indexOf(ck) + 1;
		tip.textContent = `Ключ камеры ${idx} · тик ${ck.t.toFixed(1)} · ${fmtTime(tickToTime(ck.t))} — тянуть по времени`;
		tip.classList.remove('hidden');
		const half = tip.offsetWidth / 2;
		tip.style.left = `${Math.min(Math.max(xOf(ck.t, range(), w), half + 2), w - half - 2)}px`;
		tip.style.top = `${LANES.camera}px`;
	} else if (hit) {
		tip.textContent = tooltipText(hit.e);
		tip.classList.remove('hidden');
		const half = tip.offsetWidth / 2;
		tip.style.left = `${Math.min(Math.max(hit.x, half + 2), w - half - 2)}px`;
		tip.style.top = `${hit.y}px`;
	} else {
		tip.classList.add('hidden');
	}
	drawTimeline();
}

canvas.addEventListener('pointerleave', () => {
	if (drag) return;
	app.hoverEvent = null;
	$('tooltip').classList.add('hidden');
	drawTimeline();
});

// Масштаб колесом (общий для таймлайна и секвенсора)
function zoomView(atTick, factor) {
	const r = range();
	const start = atTick - (atTick - r.start) * factor;
	const end = atTick + (r.end - atTick) * factor;
	if (end - start < 64) return; // не меньше секунды
	const full = fullRange();
	app.view = end - start >= full.end - full.start ? null : { start, end };
	drawTimeline();
	bus.dispatchEvent(new CustomEvent('viewChanged'));
}

canvas.addEventListener(
	'wheel',
	(ev) => {
		ev.preventDefault();
		const [mx] = localXY(ev);
		zoomView(tickOf(mx, range(), canvas.clientWidth), ev.deltaY > 0 ? 1.25 : 0.8);
	},
	{ passive: false }
);
// Размер холста меняется вместе с панелью.
watchSize(canvas, drawTimeline);

// ---------------------------------------------------------------------------
// Управление демкой
// ---------------------------------------------------------------------------
function seek(tick) {
	tick = Math.max(0, Math.round(tick));
	if (send({ type: 'seek', tick })) log(`→ тик ${tick}`, 'out');
}

function roundStartBefore(tick) {
	let best = null;
	for (const e of app.events) {
		if (e.name === 'round_start' && e.tick <= tick && (best === null || e.tick > best)) best = e.tick;
	}
	return best;
}

function seekWithPreroll(tick) {
	const pre = Math.max(0, Number($('preroll').value) || 0);
	const target = Math.max(0, Math.round(tick - pre * tickRate()));
	// «Догонка» для киллфида: от начала раунда быстро до нужного момента.
	if (app.primeEnabled()) {
		const rs = roundStartBefore(target);
		if (rs !== null && rs < target) {
			const speed = Number($('speed').value) || 1;
			if (send({ type: 'seekPrimed', fromTick: rs, toTick: target, speed, pause: true })) {
				log(`→ тик ${target} (догонка с начала раунда, тик ${rs})`, 'out');
			}
			return;
		}
	}
	seek(target);
}

for (const b of document.querySelectorAll('[data-skip]')) {
	b.addEventListener('click', () => send({ type: 'skip', ticks: Math.round(Number(b.dataset.skip) * tickRate()) }));
}
$('btnPlay').addEventListener('click', () => send({ type: 'togglePause' }));
$('gotoForm').addEventListener('submit', (ev) => {
	ev.preventDefault();
	const v = $('gotoTick').value;
	if (v !== '') seek(Number(v));
});
$('speed').addEventListener('change', () => send({ type: 'timescale', value: Number($('speed').value) }));
$('btnFit').addEventListener('click', () => {
	app.view = null;
	drawTimeline();
});
$('btnClear').addEventListener('click', () => send({ type: 'clearEvents' }));
$('demoForm').addEventListener('submit', (ev) => {
	ev.preventDefault();
	const p = currentDemoPath();
	if (!p) return;
	autoDemoPath = '';
	if (send({ type: 'loadDemo', path: p })) log(`Разбор демки: ${p}`, 'out');
});

for (const id of ['playerFilter', 'fDeaths', 'fKills', 'fRounds', 'fBomb', 'fHs']) {
	$(id).addEventListener('change', () => onEventsChanged(true));
}

window.addEventListener('keydown', (ev) => {
	const t = ev.target;
	// В текстовых полях и списках клавиши работают как обычно; чекбоксы не перехватывают пробел.
	if (isTypingTarget(t)) return;
	if (ev.code === 'Space') {
		ev.preventDefault();
		send({ type: 'togglePause' });
	} else if (ev.code === 'ArrowLeft') {
		send({ type: 'skip', ticks: -Math.round((ev.shiftKey ? 10 : 1) * tickRate()) });
	} else if (ev.code === 'ArrowRight') {
		send({ type: 'skip', ticks: Math.round((ev.shiftKey ? 10 : 1) * tickRate()) });
	}
});

// ---------------------------------------------------------------------------
// Консоль
// ---------------------------------------------------------------------------
function log(text, cls) {
	const box = $('log');
	const line = el('div', cls || '', `${new Date().toLocaleTimeString()}  ${text}`);
	box.append(line);
	while (box.childNodes.length > 300) box.firstChild.remove();
	box.scrollTop = box.scrollHeight;
}

$('consoleForm').addEventListener('submit', (ev) => {
	ev.preventDefault();
	const cmd = $('consoleCmd').value.trim();
	if (!cmd) return;
	if (send({ type: 'exec', cmd })) log(`> ${cmd}`);
	$('consoleCmd').value = '';
});

connect();
drawTimeline();
// Начальная точка истории — после загрузки всех панелей.
setTimeout(resetHistory, 0);
