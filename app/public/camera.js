// Вкладка «Камера»: ключи, graph editor, вид сверху; синхронизация с игрой и сохранение проекта.
'use strict';

(() => {
	const CE = window.CameraEval;
	const CH = CE.CHANNELS;
	const CH_LABEL = { x: 'X', y: 'Y', z: 'Z', pitch: 'Pitch', yaw: 'Yaw', roll: 'Roll', fov: 'FOV' };
	const CH_COLOR = { x: '#ff6b6b', y: '#51cf66', z: '#4dabf7', pitch: '#fcc419', yaw: '#cc5de8', roll: '#ff922b', fov: '#adb5bd' };
	const ANGLES = ['pitch', 'yaw', 'roll'];

	const cam = {
		keys: [],
		enabled: false,
		holdEnds: false,
		drawPath: false,
		selected: new Set(),
		nextId: 1,
		visible: new Set(['x', 'y', 'z']),
		lookAt: null, // { steamId, name, part, offsetZ, smooth }
		constantSpeed: false,
		graphView: null, // { start, end } в тиках; null = авто
	};
	app.camera = cam;

	// ---------------------------------------------------------------------
	// Данные
	// ---------------------------------------------------------------------
	function sortKeys() {
		cam.keys.sort((a, b) => a.t - b.t);
	}

	function plainKeys() {
		return cam.keys.map((k) => {
			const o = { id: k.id, t: k.t, interp: k.interp || 'bezier' };
			for (const c of CH) o[c] = k[c];
			if (k.tan) o.tan = k.tan;
			return o;
		});
	}

	function keyById(id) {
		return cam.keys.find((k) => k.id === id);
	}

	function prepared() {
		return CE.prepare(cam.keys, { constantSpeed: cam.constantSpeed });
	}

	let syncTimer = null;
	let pathTimer = null;

	// Вызывать после любого изменения ключей / настроек.
	cam.changed = (opts = {}) => {
		sortKeys();
		clearTimeout(syncTimer);
		syncTimer = setTimeout(syncToGame, 30);
		if (cam.drawPath) {
			clearTimeout(pathTimer);
			pathTimer = setTimeout(() => send({ type: 'camera', cmd: 'drawPath', enabled: true, step: 4 }), 300);
		}
		if (!opts.noSave) app.saveProjectSoon();
		render();
	};

	function syncToGame() {
		if (!app.hlaeConnected) return;
		app.ws &&
			app.ws.readyState === WebSocket.OPEN &&
			app.ws.send(
				JSON.stringify({
					type: 'camera',
					cmd: 'set',
					keys: plainKeys(),
					enabled: cam.enabled,
					holdEnds: cam.holdEnds,
					lookAt: cam.lookAt,
					constantSpeed: cam.constantSpeed
				})
			);
	}

	cam.select = (id, additive) => {
		if (!additive) cam.selected.clear();
		if (id != null) {
			if (additive && cam.selected.has(id)) cam.selected.delete(id);
			else cam.selected.add(id);
		}
		render();
	};

	function addKey(tick, view) {
		sortKeys();
		// Соседний ключ (ближайший по времени) — для «разворота» углов коротким путём.
		let ref = null;
		for (const k of cam.keys) if (k.t <= tick) ref = k;
		if (!ref && cam.keys.length) ref = cam.keys[0];
		const v = { ...view };
		if (ref) for (const a of ANGLES) v[a] = CE.unwrapAngle(v[a], ref[a]);
		const existing = cam.keys.find((k) => Math.abs(k.t - tick) < 0.5);
		if (existing) {
			for (const c of CH) existing[c] = v[c];
			cam.select(existing.id);
			log(`Ключ на тике ${tick.toFixed(1)} обновлён`, 'out');
		} else {
			const k = { id: cam.nextId++, t: tick, interp: 'bezier' };
			for (const c of CH) k[c] = v[c];
			cam.keys.push(k);
			cam.select(k.id);
			log(`Ключ камеры: тик ${tick.toFixed(1)}`, 'out');
		}
		cam.changed();
	}

	function loadKeys(keys) {
		cam.keys = [];
		cam.selected.clear();
		cam.nextId = 1;
		for (const k of keys || []) {
			if (typeof k.t !== 'number' || !CH.every((c) => typeof k[c] === 'number')) continue;
			const nk = { id: cam.nextId++, t: k.t, interp: k.interp || 'bezier' };
			for (const c of CH) nk[c] = k[c];
			if (k.tan) nk.tan = k.tan;
			cam.keys.push(nk);
		}
		cam.graphView = null;
	}

	// --- API для секвенсора и свободной камеры -----------------------------
	cam.liveView = null; // текущий вид в игре (от моста), { x, y, z, pitch, yaw, roll, fov }
	cam.outView = null; // итоговый вид после нашей камеры и эффектов

	// Поза на момент t: по ключам, а если ключей нет — живой вид.
	cam.poseAt = (t) => {
		if (cam.keys.length) return CE.evaluatePrepared(prepared(), t);
		return cam.liveView ? { ...cam.liveView } : null;
	};

	// Поставить ключ на момент t (поза по кривой — форма пути не меняется).
	cam.addKeyAt = (t, pose) => {
		const v = pose || cam.poseAt(t);
		if (!v) return null;
		const existing = cam.keys.find((k) => Math.abs(k.t - t) < 0.5);
		if (existing) {
			for (const c of CH) existing[c] = v[c];
			cam.select(existing.id);
			cam.changed();
			return existing;
		}
		const k = { id: cam.nextId++, t, interp: 'bezier' };
		for (const c of CH) k[c] = v[c];
		cam.keys.push(k);
		cam.select(k.id);
		cam.changed();
		return k;
	};

	// Значение одного канала на момент t: правит ключ на курсоре или создаёт новый (авто-ключ).
	cam.setChannelAt = (t, ch, value) => {
		let k = cam.keys.find((x) => Math.abs(x.t - t) < 0.5);
		if (!k) k = cam.addKeyAt(t);
		if (!k) return;
		k[ch] = value;
		cam.changed();
	};

	bus.addEventListener('view', (e) => {
		cam.liveView = e.detail.user || null;
		cam.outView = e.detail.out || null;
	});

	cam.moveKeysTo = (origTimes, dt) => {
		for (const [id, t0] of origTimes) {
			const k = keyById(id);
			if (k) k.t = Math.max(0, t0 + dt);
		}
	};

	// ---------------------------------------------------------------------
	// Проект (сохранение — app.js)
	// ---------------------------------------------------------------------
	app.projectParts.camera = {
		get: () => ({ keys: plainKeys(), holdEnds: cam.holdEnds, lookAt: cam.lookAt, constantSpeed: cam.constantSpeed }),
		set: (data) => {
			loadKeys((data && data.keys) || []);
			cam.holdEnds = !!(data && data.holdEnds);
			$('camHold').checked = cam.holdEnds;
			cam.lookAt = (data && data.lookAt) || null;
			cam.constantSpeed = !!(data && data.constantSpeed);
			$('camConstSpeed').checked = cam.constantSpeed;
			renderLookAt();
			cam.changed({ noSave: true });
		}
	};

	// ---------------------------------------------------------------------
	// Look-at
	// ---------------------------------------------------------------------
	function lookAtPlayers() {
		const map = new Map();
		for (const p of app.timeline.players || []) if (p.steamid && p.steamid !== '0') map.set(p.steamid, p.name);
		for (const e of app.events) {
			if (e.name !== 'player_death' || !e.data) continue;
			for (const k of ['attacker_info', 'victim_info']) {
				const i = e.data[k];
				if (i && i.steamId && i.steamId !== '0' && !map.has(i.steamId)) map.set(i.steamId, i.name || i.steamId);
			}
		}
		return [...map.entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
	}

	function renderLookAt() {
		const sel = $('camLookAt');
		const list = lookAtPlayers();
		const want = cam.lookAt ? cam.lookAt.steamId : '';
		const existing = [...sel.options].slice(1).map((o) => o.value).join(',');
		if (existing !== list.map((p) => p[0]).join(',')) {
			sel.length = 1;
			for (const [id, name] of list) sel.add(new Option(name, id));
			if (want && !list.some((p) => p[0] === want)) sel.add(new Option(cam.lookAt.name || want, want));
		}
		sel.value = want;
		if (cam.lookAt) {
			$('camLookPart').value = cam.lookAt.part || 'eyes';
			$('camLookZ').value = cam.lookAt.offsetZ || 0;
			$('camLookSmooth').value = cam.lookAt.smooth != null ? cam.lookAt.smooth : 0.2;
		}
	}

	function lookAtFromUi() {
		const id = $('camLookAt').value;
		cam.lookAt = id
			? {
					steamId: id,
					name: $('camLookAt').selectedOptions[0] ? $('camLookAt').selectedOptions[0].textContent : id,
					part: $('camLookPart').value,
					offsetZ: Number($('camLookZ').value) || 0,
					smooth: Number($('camLookSmooth').value) || 0
				}
			: null;
		cam.changed();
	}
	for (const id of ['camLookAt', 'camLookPart', 'camLookZ', 'camLookSmooth']) $(id).addEventListener('change', lookAtFromUi);
	for (const t of ['snapshot', 'tabShown']) bus.addEventListener(t, renderLookAt);

	bus.addEventListener('hlae', (e) => {
		if (e.detail.connected) setTimeout(syncToGame, 300);
	});

	// ---------------------------------------------------------------------
	// Сообщения из игры
	// ---------------------------------------------------------------------
	bus.addEventListener('cameraKey', (e) => addKey(e.detail.tick, e.detail.view));
	bus.addEventListener('cameraState', (e) => {
		cam.enabled = !!e.detail.enabled;
		$('camEnabled').checked = cam.enabled;
		render();
	});

	// ---------------------------------------------------------------------
	// Панель
	// ---------------------------------------------------------------------
	$('camCapture').addEventListener('click', () => {
		if (!app.hlaeConnected) {
			log('HLAE не подключён', 'err');
			return;
		}
		send({ type: 'camera', cmd: 'captureKey' });
	});
	$('camEnabled').addEventListener('change', () => {
		cam.enabled = $('camEnabled').checked;
		cam.changed({ noSave: true });
	});
	$('camHold').addEventListener('change', () => {
		cam.holdEnds = $('camHold').checked;
		cam.changed();
	});
	$('camConstSpeed').addEventListener('change', () => {
		cam.constantSpeed = $('camConstSpeed').checked;
		cam.changed();
	});
	$('camDrawPath').addEventListener('change', () => {
		cam.drawPath = $('camDrawPath').checked;
		send({ type: 'camera', cmd: 'drawPath', enabled: cam.drawPath, step: 4 });
	});
	$('camClear').addEventListener('click', () => {
		if (cam.keys.length && !confirmClear()) return;
		cam.keys = [];
		cam.selected.clear();
		cam.changed();
	});
	// confirm() блокирует страницу — используем двойной клик по кнопке за 2 секунды.
	let clearArmed = 0;
	function confirmClear() {
		const now = Date.now();
		if (now - clearArmed < 2000) return true;
		clearArmed = now;
		log('Нажмите «Очистить» ещё раз, чтобы удалить все ключи', 'err');
		return false;
	}

	function deleteSelected() {
		if (cam.selected.size === 0) return;
		cam.keys = cam.keys.filter((k) => !cam.selected.has(k.id));
		cam.selected.clear();
		cam.changed();
	}
	$('camDelete').addEventListener('click', deleteSelected);
	$('camGoto').addEventListener('click', () => {
		const k = cam.keys.find((x) => cam.selected.has(x.id));
		if (k) seek(Math.round(k.t));
	});
	$('camInterp').addEventListener('change', () => {
		const v = $('camInterp').value;
		$('camInterp').value = '';
		if (!v) return;
		for (const k of cam.keys) if (cam.selected.has(k.id)) k.interp = v;
		cam.changed();
	});
	$('camTangent').addEventListener('change', () => {
		const v = $('camTangent').value;
		$('camTangent').value = '';
		if (!v) return;
		for (const k of cam.keys) {
			if (!cam.selected.has(k.id)) continue;
			k.tan = k.tan || {};
			for (const c of cam.visible) k.tan[c] = { mode: v };
		}
		cam.changed();
	});

	$('camExport').addEventListener('click', () => {
		const blob = new Blob([JSON.stringify({ version: 1, camera: { keys: plainKeys(), holdEnds: cam.holdEnds } }, null, 2)], {
			type: 'application/json'
		});
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = 'camera.mvm.json';
		a.click();
		setTimeout(() => URL.revokeObjectURL(a.href), 1000);
	});
	$('camImport').addEventListener('click', () => $('camImportFile').click());
	$('camImportFile').addEventListener('change', async () => {
		const f = $('camImportFile').files[0];
		$('camImportFile').value = '';
		if (!f) return;
		try {
			const d = JSON.parse(await f.text());
			const keys = (d.camera && d.camera.keys) || d.keys;
			if (!Array.isArray(keys)) throw new Error('нет ключей');
			loadKeys(keys);
			log(`Импортировано ключей: ${cam.keys.length}`, 'out');
			cam.changed();
		} catch (err) {
			log(`Импорт: ${err.message}`, 'err');
		}
	});

	// Буфер: выделенные ключи со временем относительно первого
	let clipboard = null;
	function copySelected() {
		const sel = cam.keys.filter((k) => cam.selected.has(k.id));
		if (sel.length === 0) return;
		const t0 = sel[0].t;
		clipboard = sel.map((k) => {
			const o = JSON.parse(JSON.stringify(k));
			o.t -= t0;
			delete o.id;
			return o;
		});
		log(`Скопировано ключей: ${clipboard.length}`, 'out');
	}
	function pasteAtPlayhead() {
		if (!clipboard || !app.state || app.state.tick == null) return;
		const base = app.state.time != null ? app.state.time * 64 : app.state.tick;
		cam.selected.clear();
		for (const c of clipboard) {
			const k = { ...JSON.parse(JSON.stringify(c)), id: cam.nextId++, t: base + c.t };
			cam.keys.push(k);
			cam.selected.add(k.id);
		}
		log(`Вставлено ключей: ${clipboard.length} на тик ${base.toFixed(1)}`, 'out');
		cam.changed();
	}

	window.addEventListener('keydown', (ev) => {
		const t = ev.target;
		if (isTypingTarget(t)) return;
		if ((ev.ctrlKey || ev.metaKey) && ev.code === 'KeyC' && cam.selected.size) {
			ev.preventDefault();
			copySelected();
			return;
		}
		if ((ev.ctrlKey || ev.metaKey) && ev.code === 'KeyV' && clipboard) {
			ev.preventDefault();
			pasteAtPlayhead();
			return;
		}
		if ((ev.ctrlKey || ev.metaKey) && ev.code === 'KeyA' && (app.isPanelVisible('camera') || app.isPanelVisible('graph'))) {
			ev.preventDefault();
			for (const k of cam.keys) cam.selected.add(k.id);
			render();
			return;
		}
		if ((ev.code === 'Delete' || ev.code === 'Backspace') && cam.selected.size) {
			ev.preventDefault();
			deleteSelected();
		} else if (ev.code === 'KeyK' && !ev.ctrlKey && !ev.metaKey) {
			send({ type: 'camera', cmd: 'captureKey' });
		}
	});

	// Переключатели каналов graph editor
	for (const c of CH) {
		const l = document.createElement('label');
		l.className = 'check';
		const i = document.createElement('input');
		i.type = 'checkbox';
		i.checked = cam.visible.has(c);
		i.addEventListener('change', () => {
			if (i.checked) cam.visible.add(c);
			else cam.visible.delete(c);
			render();
		});
		const sw = document.createElement('span');
		sw.className = 'chan-swatch';
		sw.style.background = CH_COLOR[c];
		l.append(i, sw, document.createTextNode(CH_LABEL[c]));
		$('camChannels').append(l);
	}

	// ---------------------------------------------------------------------
	// Таблица ключей
	// ---------------------------------------------------------------------
	function fmt(v, d) {
		return Number.isFinite(v) ? v.toFixed(d) : '';
	}

	function renderTable() {
		const tbody = $('camTable').querySelector('tbody');
		const focused = document.activeElement;
		if (focused && tbody.contains(focused)) return; // не мешаем вводу
		tbody.textContent = '';
		cam.keys.forEach((k, i) => {
			const tr = document.createElement('tr');
			tr.classList.toggle('selected', cam.selected.has(k.id));
			tr.addEventListener('click', (ev) => {
				if (ev.target.tagName === 'INPUT' || ev.target.tagName === 'SELECT' || ev.target.tagName === 'BUTTON') return;
				cam.select(k.id, ev.ctrlKey || ev.metaKey || ev.shiftKey);
			});
			const td = (n) => {
				const c = document.createElement('td');
				if (n instanceof Node) c.append(n);
				else c.textContent = n;
				tr.append(c);
			};
			const num = (field, digits) => {
				const inp = document.createElement('input');
				inp.className = 'cam-num';
				inp.type = 'number';
				inp.step = field === 't' ? '1' : digits >= 2 ? '0.01' : '0.1';
				inp.value = fmt(k[field], digits);
				inp.addEventListener('change', () => {
					const v = Number(inp.value);
					if (!Number.isFinite(v)) return;
					k[field] = field === 't' ? Math.max(0, v) : v;
					cam.changed();
				});
				return inp;
			};
			td(String(i + 1));
			td(num('t', 1));
			td(fmtTime(tickToTime(k.t)));
			for (const c of ['x', 'y', 'z']) td(num(c, 1));
			for (const c of ['pitch', 'yaw', 'roll', 'fov']) td(num(c, 2));
			const sel = document.createElement('select');
			for (const [v, l] of [
				['bezier', 'плавно'],
				['linear', 'линейно'],
				['hold', 'стоп']
			])
				sel.add(new Option(l, v));
			sel.value = k.interp || 'bezier';
			sel.addEventListener('change', () => {
				k.interp = sel.value;
				cam.changed();
			});
			td(sel);
			const del = document.createElement('button');
			del.textContent = '✕';
			del.title = 'Удалить ключ';
			del.addEventListener('click', () => {
				cam.keys = cam.keys.filter((x) => x !== k);
				cam.selected.delete(k.id);
				cam.changed();
			});
			td(del);
			$('camTable').querySelector('tbody').append(tr);
		});
	}

	// ---------------------------------------------------------------------
	// Graph editor
	// ---------------------------------------------------------------------
	const gc = $('camGraph');
	const gctx = gc.getContext('2d');
	const G = { padL: 48, padR: 12, padT: 10, padB: 20 };
	let gdrag = null;
	let ghover = null;

	function graphRange() {
		if (cam.graphView) return cam.graphView;
		const r = CE.range(cam.keys);
		if (!r) {
			const t = (app.state && app.state.tick) || 0;
			return { start: Math.max(0, t - 320), end: t + 320 };
		}
		const span = Math.max(64, r.end - r.start);
		return { start: r.start - span * 0.08, end: r.end + span * 0.08 };
	}

	// Диапазон значений канала (с запасом)
	function valueRange(c, p) {
		let lo = Infinity;
		let hi = -Infinity;
		for (const k of cam.keys) {
			lo = Math.min(lo, k[c]);
			hi = Math.max(hi, k[c]);
		}
		// учесть перелёты кривой
		if (p && cam.keys.length > 1) {
			const r = CE.range(cam.keys);
			const n = 200;
			for (let i = 0; i <= n; i++) {
				const v = CE.evalChannelPrepared(p, c, r.start + ((r.end - r.start) * i) / n);
				lo = Math.min(lo, v);
				hi = Math.max(hi, v);
			}
		}
		if (!Number.isFinite(lo)) return { lo: 0, hi: 1 };
		if (hi - lo < 1e-3) {
			lo -= 1;
			hi += 1;
		}
		const pad = (hi - lo) * 0.1;
		return { lo: lo - pad, hi: hi + pad };
	}

	function gx(t, r, w) {
		return G.padL + ((t - r.start) / (r.end - r.start)) * (w - G.padL - G.padR);
	}
	function gt(x, r, w) {
		return r.start + ((x - G.padL) / (w - G.padL - G.padR)) * (r.end - r.start);
	}
	function gy(v, vr, h) {
		return G.padT + (1 - (v - vr.lo) / (vr.hi - vr.lo)) * (h - G.padT - G.padB);
	}
	function gv(y, vr, h) {
		return vr.lo + (1 - (y - G.padT) / (h - G.padT - G.padB)) * (vr.hi - vr.lo);
	}

	// Ручки тангентов выделенного ключа (если выделен один)
	function handlesFor(p, ranges, w, h) {
		if (cam.selected.size !== 1) return [];
		const k = cam.keys.find((x) => cam.selected.has(x.id));
		if (!k) return [];
		const idx = p.keys.indexOf(p.keys.find((x) => x.id === k.id));
		if (idx < 0) return [];
		const r = graphRange();
		const res = [];
		const prev = p.keys[idx - 1];
		const next = p.keys[idx + 1];
		for (const c of cam.visible) {
			const sl = p.slopes[c][idx];
			const vr = ranges[c];
			const kx = gx(k.t, r, w);
			const ky = gy(k[c], vr, h);
			const dtIn = prev ? (k.t - prev.t) / 3 : 32;
			const dtOut = next ? (next.t - k.t) / 3 : 32;
			res.push({ c, side: 'in', kx, ky, x: gx(k.t - dtIn, r, w), y: gy(k[c] - sl.in * dtIn, vr, h), key: k });
			res.push({ c, side: 'out', kx, ky, x: gx(k.t + dtOut, r, w), y: gy(k[c] + sl.out * dtOut, vr, h), key: k });
		}
		return res;
	}

	function renderGraph() {
		const dpr = window.devicePixelRatio || 1;
		const w = gc.clientWidth;
		const h = gc.clientHeight;
		if (!w || !h) return;
		if (gc.width !== w * dpr || gc.height !== h * dpr) {
			gc.width = w * dpr;
			gc.height = h * dpr;
		}
		gctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		gctx.clearRect(0, 0, w, h);
		const r = graphRange();
		const p = prepared();
		const vis = CH.filter((c) => cam.visible.has(c));
		const ranges = {};
		for (const c of vis) ranges[c] = valueRange(c, p);

		// сетка времени
		gctx.font = '11px system-ui, sans-serif';
		gctx.textBaseline = 'top';
		const secs = (r.end - r.start) / 64;
		const step = [0.25, 0.5, 1, 2, 5, 10, 30, 60].find((s) => secs / s <= 10) || 120;
		for (let s = Math.ceil(r.start / 64 / step) * step; s * 64 <= r.end; s += step) {
			const x = gx(s * 64, r, w);
			gctx.strokeStyle = '#1f242e';
			gctx.beginPath();
			gctx.moveTo(x, G.padT);
			gctx.lineTo(x, h - G.padB);
			gctx.stroke();
			gctx.fillStyle = '#566';
			gctx.fillText(fmtTime(s).replace(/\.0$/, ''), x + 2, h - G.padB + 4);
		}
		// шкала значений — когда показан один канал
		if (vis.length === 1) {
			const vr = ranges[vis[0]];
			gctx.textBaseline = 'middle';
			for (let i = 0; i <= 4; i++) {
				const v = vr.lo + ((vr.hi - vr.lo) * i) / 4;
				const y = gy(v, vr, h);
				gctx.strokeStyle = '#1a1e26';
				gctx.beginPath();
				gctx.moveTo(G.padL, y);
				gctx.lineTo(w - G.padR, y);
				gctx.stroke();
				gctx.fillStyle = '#566';
				gctx.fillText(v.toFixed(Math.abs(vr.hi - vr.lo) < 10 ? 2 : 0), 4, y);
			}
		} else if (vis.length > 1) {
			gctx.fillStyle = '#4a5160';
			gctx.textBaseline = 'top';
			gctx.fillText('каждый канал', 4, G.padT);
			gctx.fillText('в своём', 4, G.padT + 13);
			gctx.fillText('масштабе', 4, G.padT + 26);
		}

		// активный отрезок камеры
		const kr = CE.range(cam.keys);
		if (kr) {
			gctx.fillStyle = cam.enabled ? '#ff5a3612' : '#ffffff08';
			gctx.fillRect(gx(kr.start, r, w), G.padT, gx(kr.end, r, w) - gx(kr.start, r, w), h - G.padT - G.padB);
		}

		// кривые
		if (cam.keys.length) {
			for (const c of vis) {
				const vr = ranges[c];
				gctx.strokeStyle = CH_COLOR[c];
				gctx.lineWidth = 1.5;
				gctx.beginPath();
				for (let x = G.padL; x <= w - G.padR; x += 2) {
					const v = CE.evalChannelPrepared(p, c, gt(x, r, w));
					const y = gy(v, vr, h);
					if (x === G.padL) gctx.moveTo(x, y);
					else gctx.lineTo(x, y);
				}
				gctx.stroke();
				gctx.lineWidth = 1;
				for (const k of p.keys) {
					const x = gx(k.t, r, w);
					const y = gy(k[c], vr, h);
					const sel = cam.selected.has(k.id);
					gctx.fillStyle = sel ? '#fff' : CH_COLOR[c];
					gctx.beginPath();
					if ((k.interp || 'bezier') === 'hold') gctx.rect(x - 4, y - 4, 8, 8);
					else gctx.arc(x, y, sel ? 5 : 4, 0, Math.PI * 2);
					gctx.fill();
					if (ghover && ghover.type === 'key' && ghover.key.id === k.id && ghover.c === c) {
						gctx.strokeStyle = '#fff';
						gctx.beginPath();
						gctx.arc(x, y, 8, 0, Math.PI * 2);
						gctx.stroke();
					}
				}
			}
			// ручки тангентов
			for (const hd of handlesFor(p, ranges, w, h)) {
				gctx.strokeStyle = '#ffffff88';
				gctx.beginPath();
				gctx.moveTo(hd.kx, hd.ky);
				gctx.lineTo(hd.x, hd.y);
				gctx.stroke();
				gctx.fillStyle = CH_COLOR[hd.c];
				gctx.beginPath();
				gctx.arc(hd.x, hd.y, 3.5, 0, Math.PI * 2);
				gctx.fill();
			}
		} else {
			gctx.fillStyle = '#566';
			gctx.textBaseline = 'middle';
			gctx.fillText('Нет ключей. Поставьте ключ из игры (кнопка, клавиша K или bind … mvm_cam_key).', G.padL + 8, h / 2);
		}

		// курсор воспроизведения
		if (app.state && app.state.tick != null) {
			const x = gx(app.state.tick, r, w);
			if (x >= G.padL && x <= w - G.padR) {
				gctx.strokeStyle = '#ff5a36';
				gctx.lineWidth = 2;
				gctx.beginPath();
				gctx.moveTo(x, G.padT);
				gctx.lineTo(x, h - G.padB);
				gctx.stroke();
				gctx.lineWidth = 1;
			}
		}
		if (gdrag && gdrag.type === 'box') {
			gctx.strokeStyle = '#ffffffaa';
			gctx.setLineDash([4, 3]);
			gctx.strokeRect(gdrag.x0, gdrag.y0, gdrag.x1 - gdrag.x0, gdrag.y1 - gdrag.y0);
			gctx.setLineDash([]);
		}
		gctx._cache = { r, p, ranges, w, h };
	}

	function graphHit(mx, my) {
		const cache = gctx._cache;
		if (!cache) return null;
		const { r, p, ranges, w, h } = cache;
		for (const hd of handlesFor(p, ranges, w, h)) {
			if ((hd.x - mx) ** 2 + (hd.y - my) ** 2 < 49) return { type: 'handle', ...hd };
		}
		let best = null;
		let bestD = 81;
		for (const c of CH.filter((x) => cam.visible.has(x))) {
			for (const k of p.keys) {
				const d = (gx(k.t, r, w) - mx) ** 2 + (gy(k[c], ranges[c], h) - my) ** 2;
				if (d < bestD) {
					bestD = d;
					best = { type: 'key', key: cam.keys.find((x) => x.id === k.id), c };
				}
			}
		}
		return best;
	}

	function gXY(ev) {
		const rect = gc.getBoundingClientRect();
		return [ev.clientX - rect.left, ev.clientY - rect.top];
	}

	gc.addEventListener('pointerdown', (ev) => {
		if (ev.button !== 0) return;
		gc.setPointerCapture(ev.pointerId);
		const [ox, oy] = gXY(ev);
		ev = { offsetX: ox, offsetY: oy, shiftKey: ev.shiftKey, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey };
		const hit = graphHit(ev.offsetX, ev.offsetY);
		const cache = gctx._cache;
		if (!cache) return;
		if (hit && hit.type === 'handle') {
			gdrag = { type: 'handle', hit, ranges: cache.ranges, r: cache.r };
		} else if (hit && hit.type === 'key') {
			if (!cam.selected.has(hit.key.id)) cam.select(hit.key.id, ev.ctrlKey || ev.metaKey);
			const origTimes = new Map(cam.keys.filter((k) => cam.selected.has(k.id)).map((k) => [k.id, k.t]));
			gdrag = {
				type: 'key',
				hit,
				x0: ev.offsetX,
				y0: ev.offsetY,
				origTimes,
				origValue: hit.key[hit.c],
				ranges: cache.ranges,
				r: cache.r,
				moved: false
			};
		} else if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
			gdrag = { type: 'box', x0: ev.offsetX, y0: ev.offsetY, x1: ev.offsetX, y1: ev.offsetY, additive: ev.ctrlKey || ev.metaKey };
		} else {
			gdrag = { type: 'pan', x0: ev.offsetX, view0: { ...graphRange() }, moved: false };
		}
	});

	gc.addEventListener('pointermove', (ev) => {
		if (!gdrag) {
			graphHover(ev);
			return;
		}
		const [mx, my] = gXY(ev);
		const w = gc.clientWidth;
		const h = gc.clientHeight;
		if (gdrag.type === 'box') {
			gdrag.x1 = mx;
			gdrag.y1 = my;
			renderGraph();
			return;
		}
		if (gdrag.type === 'pan') {
			const dx = mx - gdrag.x0;
			if (Math.abs(dx) > 3) gdrag.moved = true;
			if (gdrag.moved) {
				const v = gdrag.view0;
				const dt = (dx / (w - G.padL - G.padR)) * (v.end - v.start);
				cam.graphView = { start: v.start - dt, end: v.end - dt };
				renderGraph();
			}
			return;
		}
		if (gdrag.type === 'handle') {
			const { hit, ranges, r } = gdrag;
			const k = hit.key;
			const t = gt(mx, r, w);
			const v = gv(my, ranges[hit.c], h);
			const dtt = t - k.t;
			if ((hit.side === 'out' && dtt <= 0.5) || (hit.side === 'in' && dtt >= -0.5)) return;
			const slope = (v - k[hit.c]) / dtt;
			k.tan = k.tan || {};
			k.tan[hit.c] = { mode: 'user', in: slope, out: slope };
			cam.changed({ noSave: true });
			gdrag.dirty = true;
			return;
		}
		// перетаскивание ключа
		let dx = mx - gdrag.x0;
		let dy = my - gdrag.y0;
		if (Math.abs(dx) > 2 || Math.abs(dy) > 2) gdrag.moved = true;
		if (!gdrag.moved) return;
		if (ev.shiftKey) {
			if (Math.abs(dx) > Math.abs(dy)) dy = 0;
			else dx = 0;
		}
		const r = gdrag.r;
		const dt = (dx / (w - G.padL - G.padR)) * (r.end - r.start);
		cam.moveKeysTo(gdrag.origTimes, Math.round(dt * 4) / 4);
		const vr = gdrag.ranges[gdrag.hit.c];
		const dv = (-dy / (h - G.padT - G.padB)) * (vr.hi - vr.lo);
		gdrag.hit.key[gdrag.hit.c] = gdrag.origValue + dv;
		gdrag.dirty = true;
		cam.changed({ noSave: true });
	});

	gc.addEventListener('pointerup', (ev) => {
		if (!gdrag) return;
		const d = gdrag;
		gdrag = null;
		const [upX, upY] = gXY(ev);
		ev = { offsetX: upX, offsetY: upY, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey, target: gc };
		if (d.type === 'box') {
			const cache = gctx._cache;
			const [xa, xb] = [Math.min(d.x0, d.x1), Math.max(d.x0, d.x1)];
			const [ya, yb] = [Math.min(d.y0, d.y1), Math.max(d.y0, d.y1)];
			if (!d.additive) cam.selected.clear();
			if (cache) {
				for (const k of cam.keys) {
					const x = gx(k.t, cache.r, cache.w);
					if (x < xa || x > xb) continue;
					for (const c of CH.filter((q) => cam.visible.has(q))) {
						const y = gy(k[c], cache.ranges[c], cache.h);
						if (y >= ya && y <= yb) {
							cam.selected.add(k.id);
							break;
						}
					}
				}
			}
			render();
			return;
		}
		if (d.type === 'pan' && !d.moved && ev.target === gc) {
			const cache = gctx._cache;
			if (cache) seek(Math.round(gt(ev.offsetX, cache.r, cache.w)));
			return;
		}
		if (d.type === 'key' && !d.moved) {
			cam.select(d.hit.key.id, ev.ctrlKey || ev.metaKey);
			return;
		}
		if (d.dirty) cam.changed();
	});

	function graphHover(pev) {
		const [hx, hy] = gXY(pev);
		const hit = graphHit(hx, hy);
		const prev = ghover;
		ghover = hit;
		gc.style.cursor = hit ? 'pointer' : 'crosshair';
		if ((prev && prev.key) !== (hit && hit.key) || (prev && prev.c) !== (hit && hit.c)) renderGraph();
	}

	gc.addEventListener(
		'wheel',
		(ev) => {
			ev.preventDefault();
			const w = gc.clientWidth;
			const r = graphRange();
			const at = gt(ev.offsetX, r, w);
			const k = ev.deltaY > 0 ? 1.25 : 0.8;
			const start = at - (at - r.start) * k;
			const end = at + (r.end - at) * k;
			if (end - start < 16) return;
			cam.graphView = { start, end };
			renderGraph();
		},
		{ passive: false }
	);
	gc.addEventListener('dblclick', () => {
		cam.graphView = null;
		renderGraph();
	});

	// ---------------------------------------------------------------------
	// Вид сверху
	// ---------------------------------------------------------------------
	const tc = $('camTop');
	const tctx = tc.getContext('2d');

	function renderTop() {
		const dpr = window.devicePixelRatio || 1;
		const w = tc.clientWidth;
		const h = tc.clientHeight;
		if (!w || !h) return;
		if (tc.width !== w * dpr || tc.height !== h * dpr) {
			tc.width = w * dpr;
			tc.height = h * dpr;
		}
		tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		tctx.clearRect(0, 0, w, h);
		if (cam.keys.length === 0) {
			$('camSpeedInfo').textContent = '';
			return;
		}
		const p = prepared();
		const kr = CE.range(cam.keys);
		const pts = [];
		const n = Math.min(600, Math.max(2, Math.ceil((kr.end - kr.start) / 2)));
		for (let i = 0; i <= n; i++) pts.push(CE.evaluatePrepared(p, kr.start + ((kr.end - kr.start) * i) / n));
		let x0 = Infinity,
			x1 = -Infinity,
			y0 = Infinity,
			y1 = -Infinity;
		for (const q of pts) {
			x0 = Math.min(x0, q.x);
			x1 = Math.max(x1, q.x);
			y0 = Math.min(y0, q.y);
			y1 = Math.max(y1, q.y);
		}
		const span = Math.max(x1 - x0, y1 - y0, 100) * 1.15;
		const cx = (x0 + x1) / 2;
		const cy = (y0 + y1) / 2;
		const s = Math.min(w, h) / span;
		const X = (x) => w / 2 + (x - cx) * s;
		const Y = (y) => h / 2 - (y - cy) * s; // в Source ось Y направлена «вверх» на карте
		// Скорость (ед./с) между соседними точками — цвет от синего (медленно) к красному (быстро).
		const dtSec = (kr.end - kr.start) / n / 64;
		const speeds = [];
		for (let i = 1; i < pts.length; i++) {
			const a = pts[i - 1];
			const b = pts[i];
			speeds.push(dtSec > 0 ? Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) / dtSec : 0);
		}
		const vmax = Math.max(1, ...speeds);
		tctx.lineWidth = 2;
		for (let i = 1; i < pts.length; i++) {
			const f = speeds[i - 1] / vmax;
			tctx.strokeStyle = `hsl(${Math.round(210 - 210 * f)}, 75%, 58%)`;
			tctx.beginPath();
			tctx.moveTo(X(pts[i - 1].x), Y(pts[i - 1].y));
			tctx.lineTo(X(pts[i].x), Y(pts[i].y));
			tctx.stroke();
		}
		tctx.lineWidth = 1;
		$('camSpeedInfo').textContent = `(макс. ${Math.round(vmax)} ед./с)`;
		for (const k of p.keys) {
			tctx.fillStyle = cam.selected.has(k.id) ? '#fff' : '#9aa3b5';
			tctx.beginPath();
			tctx.arc(X(k.x), Y(k.y), 3.5, 0, Math.PI * 2);
			tctx.fill();
		}
		// текущая камера
		if (app.state && app.state.tick != null) {
			const v = CE.evaluatePrepared(p, app.state.tick);
			const yaw = (v.yaw * Math.PI) / 180;
			const px = X(v.x);
			const py = Y(v.y);
			tctx.fillStyle = '#ff5a36';
			tctx.beginPath();
			tctx.moveTo(px + Math.cos(yaw) * 10, py - Math.sin(yaw) * 10);
			tctx.lineTo(px + Math.cos(yaw + 2.5) * 6, py - Math.sin(yaw + 2.5) * 6);
			tctx.lineTo(px + Math.cos(yaw - 2.5) * 6, py - Math.sin(yaw - 2.5) * 6);
			tctx.closePath();
			tctx.fill();
		}
		tctx.fillStyle = '#566';
		tctx.font = '11px system-ui, sans-serif';
		tctx.fillText(`${Math.round(span / 1.15)} ед.`, 6, h - 8);
	}

	// ---------------------------------------------------------------------
	function render() {
		$('camCount').textContent = cam.keys.length ? String(cam.keys.length) : '';
		const sel = cam.keys.filter((k) => cam.selected.has(k.id));
		$('camInfo').textContent = sel.length
			? `выделено: ${sel.length}`
			: cam.keys.length
				? `${cam.keys.length} ключей, ${fmtTime(tickToTime((CE.range(cam.keys).end - CE.range(cam.keys).start)))}`
				: '';
		renderTable();
		renderGraph();
		renderTop();
		drawTimeline();
		bus.dispatchEvent(new CustomEvent('cameraChanged'));
	}
	cam.render = render;

	bus.addEventListener('state', () => {
		renderGraph();
		renderTop();
	});
	bus.addEventListener('tabShown', (e) => {
		if (e.detail === 'camera') render();
	});
	watchSize(gc, renderGraph);
	watchSize(tc, renderTop);
	render();
})();
