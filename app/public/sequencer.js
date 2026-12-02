// Секвенсор (как в Unreal): дорожки по свойствам, значения на курсоре, ключи ◆.
// Группы: «Камера» (X/Y/Z, pitch/yaw/roll, FOV — ключи камеры), «Эффекты» (шейк, скорость демки,
// dolly zoom), «Демка» (сегменты, киллы). Масштаб по времени общий с таймлайном.
'use strict';

(() => {
	const CE = window.CameraEval;
	const CH = CE.CHANNELS;
	const CH_LABEL = { x: 'Позиция X', y: 'Позиция Y', z: 'Позиция Z', pitch: 'Pitch', yaw: 'Yaw', roll: 'Roll', fov: 'FOV' };
	const CH_COLOR = { x: '#ff6b6b', y: '#51cf66', z: '#4dabf7', pitch: '#fcc419', yaw: '#cc5de8', roll: '#ff922b', fov: '#adb5bd' };
	const ROW = 24;
	const PADL = 8;
	const PADR = 12;

	// ---------------------------------------------------------------------
	// Эффекты (дорожки) — общая модель, её же использует панель «Визуал»
	// ---------------------------------------------------------------------
	const fx = {
		tracks: {
			shakeAmp: { label: 'Шейк: сила', min: 0, max: 10, step: 0.1, def: 0, digits: 1, color: '#ff8787', keys: [] },
			shakeFreq: { label: 'Шейк: частота, Гц', min: 0.1, max: 12, step: 0.1, def: 1.5, digits: 1, color: '#ffa94d', keys: [] },
			timescale: { label: 'Скорость демки', min: 0.05, max: 4, step: 0.05, def: 1, digits: 2, color: '#69db7c', keys: [] }
		},
		shakeEnabled: true,
		shakeOnGame: false,
		speedEnabled: true,
		dolly: false,
		nextId: 1,
		selected: new Set() // 'track:id'
	};
	app.effects = fx;

	function tNow() {
		const s = app.state;
		if (!s) return 0;
		return s.time != null ? s.time * 64 : s.tick || 0;
	}

	function trackValue(name, t) {
		const tr = fx.tracks[name];
		return CE.evalTrack(CE.prepareTrack(tr.keys), t, tr.def);
	}
	fx.valueAt = trackValue;

	function setTrackKey(name, t, v) {
		const tr = fx.tracks[name];
		v = Math.min(tr.max, Math.max(tr.min, v));
		const k = tr.keys.find((x) => Math.abs(x.t - t) < 0.5);
		if (k) k.v = v;
		else tr.keys.push({ id: fx.nextId++, t, v, interp: 'bezier' });
		tr.keys.sort((a, b) => a.t - b.t);
	}

	// Изменить значение дорожки «на курсоре»: если у дорожки есть ключи — авто-ключ, иначе — постоянное значение.
	fx.setValue = (name, v) => {
		const tr = fx.tracks[name];
		if (tr.keys.length) setTrackKey(name, tNow(), v);
		else tr.def = Math.min(tr.max, Math.max(tr.min, v));
		fx.changed();
	};
	fx.addKey = (name) => {
		setTrackKey(name, tNow(), trackValue(name, tNow()));
		fx.changed();
	};

	let syncTimer = null;
	fx.changed = (opts = {}) => {
		clearTimeout(syncTimer);
		syncTimer = setTimeout(syncToGame, 40);
		if (!opts.noSave) app.saveProjectSoon();
		bus.dispatchEvent(new CustomEvent('effectsChanged'));
		render();
	};

	function plainKeys(name) {
		return fx.tracks[name].keys.map((k) => ({ t: k.t, v: k.v, interp: k.interp }));
	}

	function syncToGame() {
		if (!app.hlaeConnected || !app.ws || app.ws.readyState !== WebSocket.OPEN) return;
		app.ws.send(
			JSON.stringify({
				type: 'effects',
				shake: {
					enabled: fx.shakeEnabled,
					onGame: fx.shakeOnGame,
					amp: fx.tracks.shakeAmp.def,
					freq: fx.tracks.shakeFreq.def,
					ampKeys: plainKeys('shakeAmp'),
					freqKeys: plainKeys('shakeFreq')
				},
				speed: { enabled: fx.speedEnabled, keys: plainKeys('timescale') },
				dolly: { enabled: fx.dolly }
			})
		);
	}
	bus.addEventListener('hlae', (e) => {
		if (e.detail.connected) setTimeout(syncToGame, 400);
	});

	app.projectParts.effects = {
		get: () => ({
			tracks: Object.fromEntries(Object.entries(fx.tracks).map(([n, tr]) => [n, { def: tr.def, keys: plainKeys(n) }])),
			shakeEnabled: fx.shakeEnabled,
			shakeOnGame: fx.shakeOnGame,
			speedEnabled: fx.speedEnabled,
			dolly: fx.dolly
		}),
		set: (data) => {
			fx.selected.clear();
			for (const [n, tr] of Object.entries(fx.tracks)) {
				const d = data && data.tracks && data.tracks[n];
				tr.keys = [];
				if (d) {
					if (typeof d.def === 'number') tr.def = d.def;
					for (const k of d.keys || []) if (Number.isFinite(k.t) && Number.isFinite(k.v)) tr.keys.push({ id: fx.nextId++, t: k.t, v: k.v, interp: k.interp || 'bezier' });
				}
			}
			fx.shakeEnabled = !data || data.shakeEnabled !== false;
			fx.shakeOnGame = !!(data && data.shakeOnGame);
			fx.speedEnabled = !data || data.speedEnabled !== false;
			fx.dolly = !!(data && data.dolly);
			fx.changed({ noSave: true });
		}
	};

	// ---------------------------------------------------------------------
	// Строки
	// ---------------------------------------------------------------------
	const collapsed = { camera: false, effects: false, demo: false };

	function buildRows() {
		const rows = [{ type: 'ruler' }];
		rows.push({ type: 'group', id: 'camera', label: 'Камера' });
		if (!collapsed.camera) for (const c of CH) rows.push({ type: 'cam', ch: c });
		rows.push({ type: 'group', id: 'effects', label: 'Эффекты' });
		if (!collapsed.effects) {
			for (const n of Object.keys(fx.tracks)) rows.push({ type: 'fx', track: n });
			rows.push({ type: 'flag', key: 'dolly', label: 'Dolly zoom (по цели look-at)' });
		}
		rows.push({ type: 'group', id: 'demo', label: 'Демка' });
		if (!collapsed.demo) {
			rows.push({ type: 'segments', label: 'Сегменты' });
			rows.push({ type: 'events', label: 'Киллы и раунды' });
		}
		return rows;
	}

	let rows = buildRows();
	const head = $('seqHead');
	const cv = $('seqCanvas');
	const ctx = cv.getContext('2d');
	const inputs = new Map(); // ключ строки -> input значения

	function rowKey(r) {
		return r.type === 'cam' ? 'cam:' + r.ch : r.type === 'fx' ? 'fx:' + r.track : r.type + ':' + (r.id || r.key || '');
	}

	function el(tag, cls, text) {
		const n = document.createElement(tag);
		if (cls) n.className = cls;
		if (text != null) n.textContent = text;
		return n;
	}

	function keyButton(title, onClick) {
		const b = el('button', '', '◆');
		b.title = title;
		b.addEventListener('click', onClick);
		return b;
	}

	function buildHead() {
		head.textContent = '';
		inputs.clear();
		for (const r of rows) {
			const row = el('div', 'seq-row');
			if (r.type === 'ruler') {
				row.classList.add('ruler');
				row.append(el('span', 'name', 'Свойство'), el('span', '', 'на курсоре'));
			} else if (r.type === 'group') {
				row.classList.add('group');
				row.append(el('span', '', collapsed[r.id] ? '▸' : '▾'), el('span', 'name', r.label));
				row.addEventListener('click', (e) => {
					if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON') return;
					collapsed[r.id] = !collapsed[r.id];
					rows = buildRows();
					buildHead();
					render();
				});
				if (r.id === 'camera') {
					const cb = el('input');
					cb.type = 'checkbox';
					cb.title = 'Камера включена';
					cb.checked = !!(app.camera && app.camera.enabled);
					cb.dataset.role = 'camEnabled';
					cb.addEventListener('change', () => {
						$('camEnabled').checked = cb.checked;
						$('camEnabled').dispatchEvent(new Event('change'));
					});
					row.append(cb, keyButton('Ключ камеры из игры (K)', () => send({ type: 'camera', cmd: 'captureKey' })));
				}
			} else if (r.type === 'cam') {
				row.classList.add('child');
				const sw = el('span', 'swatch');
				sw.style.background = CH_COLOR[r.ch];
				const inp = el('input');
				inp.type = 'number';
				inp.step = r.ch === 'x' || r.ch === 'y' || r.ch === 'z' ? '1' : '0.1';
				inp.addEventListener('change', () => {
					const v = Number(inp.value);
					if (Number.isFinite(v) && app.camera) app.camera.setChannelAt(tNow(), r.ch, v);
				});
				inputs.set(rowKey(r), inp);
				row.append(sw, el('span', 'name', CH_LABEL[r.ch]), inp, keyButton('Ключ на курсоре', () => app.camera && app.camera.addKeyAt(tNow())));
			} else if (r.type === 'fx') {
				const tr = fx.tracks[r.track];
				row.classList.add('child');
				const cb = el('input');
				cb.type = 'checkbox';
				cb.dataset.role = r.track === 'timescale' ? 'speedEnabled' : 'shakeEnabled';
				cb.title = 'Включить';
				cb.addEventListener('change', () => {
					fx[cb.dataset.role] = cb.checked;
					fx.changed();
				});
				const sw = el('span', 'swatch');
				sw.style.background = tr.color;
				const inp = el('input');
				inp.type = 'number';
				inp.step = String(tr.step);
				inp.min = String(tr.min);
				inp.max = String(tr.max);
				inp.addEventListener('change', () => {
					const v = Number(inp.value);
					if (Number.isFinite(v)) fx.setValue(r.track, v);
				});
				inputs.set(rowKey(r), inp);
				row.append(cb, sw, el('span', 'name', tr.label), inp, keyButton('Ключ на курсоре', () => fx.addKey(r.track)));
			} else if (r.type === 'flag') {
				row.classList.add('child');
				const cb = el('input');
				cb.type = 'checkbox';
				cb.dataset.role = 'dolly';
				cb.addEventListener('change', () => {
					fx.dolly = cb.checked;
					fx.changed();
				});
				row.append(cb, el('span', 'name', r.label));
			} else {
				row.classList.add('child');
				row.append(el('span', 'name', r.label));
			}
			head.append(row);
		}
		updateValues();
	}

	function fmtVal(v, digits) {
		return Number.isFinite(v) ? v.toFixed(digits) : '';
	}

	// Значения на курсоре (не трогаем поле, которое сейчас редактируют)
	function updateValues() {
		const t = tNow();
		const pose = app.camera ? app.camera.poseAt(t) : null;
		for (const r of rows) {
			const inp = inputs.get(rowKey(r));
			if (!inp || inp === inp.ownerDocument.activeElement) continue;
			if (r.type === 'cam') inp.value = pose ? fmtVal(pose[r.ch], r.ch === 'x' || r.ch === 'y' || r.ch === 'z' ? 1 : 2) : '';
			else if (r.type === 'fx') inp.value = fmtVal(trackValue(r.track, t), fx.tracks[r.track].digits);
		}
		for (const cb of head.querySelectorAll('input[type=checkbox][data-role]')) {
			const role = cb.dataset.role;
			cb.checked = role === 'camEnabled' ? !!(app.camera && app.camera.enabled) : !!fx[role];
		}
	}

	// ---------------------------------------------------------------------
	// Холст дорожек
	// ---------------------------------------------------------------------
	function X(t, r, w) {
		return PADL + ((t - r.start) / (r.end - r.start)) * (w - PADL - PADR);
	}
	function T(x, r, w) {
		return r.start + ((x - PADL) / (w - PADL - PADR)) * (r.end - r.start);
	}

	let hits = []; // { x, y, kind: 'cam'|'fx', key, track? }
	let queued = false;
	function render() {
		if (queued) return;
		queued = true;
		scheduleFrame(cv, () => {
			queued = false;
			draw();
			updateValues();
		});
	}
	fx.render = render;

	function diamond(x, y, size, fill) {
		ctx.fillStyle = fill;
		ctx.beginPath();
		ctx.moveTo(x, y - size);
		ctx.lineTo(x + size, y);
		ctx.lineTo(x, y + size);
		ctx.lineTo(x - size, y);
		ctx.closePath();
		ctx.fill();
	}

	function draw() {
		const dpr = window.devicePixelRatio || 1;
		const w = cv.parentElement.clientWidth;
		const h = rows.length * ROW;
		if (!w) return;
		cv.style.height = h + 'px';
		if (cv.width !== w * dpr || cv.height !== h * dpr) {
			cv.width = w * dpr;
			cv.height = h * dpr;
		}
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, w, h);
		const r = range();
		hits = [];
		ctx.font = '11px system-ui, sans-serif';
		ctx.textBaseline = 'middle';

		// сетка времени
		const secs = (r.end - r.start) / 64;
		const step = [0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600].find((s) => secs / s <= 10) || 1200;
		for (let s = Math.ceil(r.start / 64 / step) * step; s * 64 <= r.end; s += step) {
			const x = X(s * 64, r, w);
			ctx.strokeStyle = '#1c2029';
			ctx.beginPath();
			ctx.moveTo(x, ROW);
			ctx.lineTo(x, h);
			ctx.stroke();
			ctx.fillStyle = '#6a7282';
			ctx.fillText(fmtTime(s).replace(/\.0$/, ''), x + 3, ROW / 2);
		}

		const cam = app.camera;
		const camKeys = cam ? cam.keys : [];
		const camP = camKeys.length ? CE.prepare(camKeys, { constantSpeed: cam.constantSpeed }) : null;

		rows.forEach((row, i) => {
			const y0 = i * ROW;
			const yc = y0 + ROW / 2;
			ctx.strokeStyle = '#1a1e26';
			ctx.beginPath();
			ctx.moveTo(0, y0 + ROW - 0.5);
			ctx.lineTo(w, y0 + ROW - 0.5);
			ctx.stroke();
			if (row.type === 'group') {
				ctx.fillStyle = '#171b23';
				ctx.fillRect(0, y0, w, ROW - 1);
				if (row.id === 'camera') {
					for (const k of camKeys) diamond(X(k.t, r, w), yc, 5, cam.selected.has(k.id) ? '#fff' : cam.enabled ? '#ff5a36' : '#9aa3b5');
				} else if (row.id === 'effects') {
					for (const [n, tr] of Object.entries(fx.tracks)) for (const k of tr.keys) diamond(X(k.t, r, w), yc, 4, fx.selected.has(n + ':' + k.id) ? '#fff' : tr.color);
				}
			} else if (row.type === 'cam' && camP) {
				// кривая канала (нормализованная по высоте строки) и ключи
				let lo = Infinity;
				let hi = -Infinity;
				for (const k of camKeys) {
					lo = Math.min(lo, k[row.ch]);
					hi = Math.max(hi, k[row.ch]);
				}
				if (hi - lo < 1e-6) {
					lo -= 1;
					hi += 1;
				}
				const Y = (v) => y0 + ROW - 4 - ((v - lo) / (hi - lo)) * (ROW - 8);
				ctx.strokeStyle = CH_COLOR[row.ch] + '88';
				ctx.beginPath();
				for (let x = PADL; x <= w - PADR; x += 3) {
					const v = CE.evalChannelPrepared(camP, row.ch, T(x, r, w));
					if (x === PADL) ctx.moveTo(x, Y(v));
					else ctx.lineTo(x, Y(v));
				}
				ctx.stroke();
				for (const k of camKeys) {
					const x = X(k.t, r, w);
					diamond(x, yc, 5, cam.selected.has(k.id) ? '#fff' : CH_COLOR[row.ch]);
					hits.push({ x, y: yc, kind: 'cam', key: k });
				}
			} else if (row.type === 'fx') {
				const tr = fx.tracks[row.track];
				const Y = (v) => y0 + ROW - 4 - ((v - tr.min) / (tr.max - tr.min)) * (ROW - 8);
				const on = row.track === 'timescale' ? fx.speedEnabled : fx.shakeEnabled;
				if (tr.keys.length) {
					const p = CE.prepareTrack(tr.keys);
					ctx.strokeStyle = on ? tr.color : tr.color + '55';
					ctx.beginPath();
					for (let x = PADL; x <= w - PADR; x += 3) {
						const v = CE.evalTrack(p, T(x, r, w), tr.def);
						if (x === PADL) ctx.moveTo(x, Y(v));
						else ctx.lineTo(x, Y(v));
					}
					ctx.stroke();
					for (const k of tr.keys) {
						const x = X(k.t, r, w);
						diamond(x, yc, 5, fx.selected.has(row.track + ':' + k.id) ? '#fff' : tr.color);
						hits.push({ x, y: yc, kind: 'fx', key: k, track: row.track });
					}
				} else {
					ctx.strokeStyle = on ? tr.color + '88' : tr.color + '33';
					ctx.setLineDash([4, 4]);
					ctx.beginPath();
					ctx.moveTo(PADL, Y(tr.def));
					ctx.lineTo(w - PADR, Y(tr.def));
					ctx.stroke();
					ctx.setLineDash([]);
				}
			} else if (row.type === 'flag' && fx.dolly && camKeys.length) {
				const x1 = X(camKeys[0].t, r, w);
				const x2 = X(camKeys[camKeys.length - 1].t, r, w);
				ctx.fillStyle = '#cc5de866';
				ctx.fillRect(x1, y0 + 6, Math.max(2, x2 - x1), ROW - 12);
			} else if (row.type === 'segments' && app.segments) {
				for (const sg of app.segments.items) {
					const x1 = X(sg.in, r, w);
					const x2 = X(sg.out, r, w);
					ctx.fillStyle = '#3fb95055';
					ctx.fillRect(x1, y0 + 5, Math.max(2, x2 - x1), ROW - 10);
					if (x2 - x1 > 40) {
						ctx.fillStyle = '#c9f7d2';
						ctx.fillText(sg.name, x1 + 3, yc);
					}
				}
			} else if (row.type === 'events') {
				for (const e of app.events) {
					if (e.tick == null) continue;
					const x = X(e.tick, r, w);
					if (x < 0 || x > w) continue;
					if (e.name === 'round_start') {
						ctx.fillStyle = '#3a4150';
						ctx.fillRect(x, y0 + 2, 1, ROW - 4);
					} else if (e.name === 'player_death') {
						const team = e.data && e.data.attacker_info && e.data.attacker_info.team;
						ctx.fillStyle = team === TEAM_T ? '#e0a040' : team === TEAM_CT ? '#5aa0e0' : '#aaa';
						ctx.fillRect(x - 1, y0 + 6, 2, ROW - 12);
					}
				}
			}
		});

		// курсор воспроизведения
		const px = X(tNow(), r, w);
		if (px >= 0 && px <= w) {
			ctx.strokeStyle = '#ff5a36';
			ctx.lineWidth = 2;
			ctx.beginPath();
			ctx.moveTo(px, 0);
			ctx.lineTo(px, h);
			ctx.stroke();
			ctx.lineWidth = 1;
		}
	}

	// ---------------------------------------------------------------------
	// Мышь
	// ---------------------------------------------------------------------
	function localXY(ev) {
		const rect = cv.getBoundingClientRect();
		return [ev.clientX - rect.left, ev.clientY - rect.top];
	}

	function hitAt(x, y) {
		let best = null;
		let bestD = 49;
		for (const h of hits) {
			const d = (h.x - x) ** 2 + (h.y - y) ** 2;
			if (d < bestD) {
				bestD = d;
				best = h;
			}
		}
		return best;
	}

	// Привязка: к киллам/раундам и ключам камеры (Shift — без привязки)
	function snap(t, w, r, exclude) {
		let best = null;
		let bestD = 7;
		const tx = X(t, r, w);
		const consider = (tick) => {
			const d = Math.abs(X(tick, r, w) - tx);
			if (d < bestD) {
				bestD = d;
				best = tick;
			}
		};
		for (const e of app.events) if (e.tick != null && (e.name === 'player_death' || e.name === 'round_start')) consider(e.tick);
		if (app.camera) for (const k of app.camera.keys) if (!exclude || !exclude.has(k)) consider(k.t);
		return best !== null ? best : t;
	}

	let drag = null;
	cv.addEventListener('pointerdown', (ev) => {
		if (ev.button !== 0) return;
		cv.setPointerCapture(ev.pointerId);
		const [mx, my] = localXY(ev);
		const hit = hitAt(mx, my);
		const additive = ev.ctrlKey || ev.metaKey;
		if (hit && hit.kind === 'cam') {
			const cam = app.camera;
			if (!cam.selected.has(hit.key.id) || additive) cam.select(hit.key.id, additive);
			const orig = new Map(cam.keys.filter((k) => cam.selected.has(k.id)).map((k) => [k.id, k.t]));
			drag = { kind: 'cam', x0: mx, orig, key: hit.key, moved: false };
			return;
		}
		if (hit && hit.kind === 'fx') {
			const id = hit.track + ':' + hit.key.id;
			if (!fx.selected.has(id) || additive) {
				if (!additive) fx.selected.clear();
				if (fx.selected.has(id)) fx.selected.delete(id);
				else fx.selected.add(id);
			}
			const orig = [];
			for (const [n, tr] of Object.entries(fx.tracks)) for (const k of tr.keys) if (fx.selected.has(n + ':' + k.id)) orig.push([k, k.t]);
			drag = { kind: 'fx', x0: mx, orig, key: hit.key, moved: false };
			render();
			return;
		}
		drag = { kind: 'pan', x0: mx, view0: { ...range() }, moved: false };
	});

	cv.addEventListener('pointermove', (ev) => {
		if (!drag) return;
		const [mx] = localXY(ev);
		const w = cv.clientWidth;
		const r = range();
		const dx = mx - drag.x0;
		if (Math.abs(dx) > 2) drag.moved = true;
		if (!drag.moved) return;
		if (drag.kind === 'pan') {
			const v = drag.view0;
			const dt = (dx / (w - PADL - PADR)) * (v.end - v.start);
			app.view = { start: v.start - dt, end: v.end - dt };
			drawTimeline();
			render();
			return;
		}
		let dt = (dx / (w - PADL - PADR)) * (r.end - r.start);
		if (drag.kind === 'cam') {
			if (drag.orig.size === 1 && !ev.shiftKey) dt = snap(drag.orig.get(drag.key.id) + dt, w, r, new Set([drag.key])) - drag.orig.get(drag.key.id);
			app.camera.moveKeysTo(drag.orig, Math.round(dt * 4) / 4);
			app.camera.changed({ noSave: true });
		} else {
			if (drag.orig.length === 1 && !ev.shiftKey) dt = snap(drag.orig[0][1] + dt, w, r) - drag.orig[0][1];
			for (const [k, t0] of drag.orig) k.t = Math.max(0, t0 + Math.round(dt * 4) / 4);
			for (const tr of Object.values(fx.tracks)) tr.keys.sort((a, b) => a.t - b.t);
			fx.changed({ noSave: true });
		}
	});

	cv.addEventListener('pointerup', (ev) => {
		if (!drag) return;
		const d = drag;
		drag = null;
		if (d.kind === 'pan') {
			if (!d.moved) {
				const [mx] = localXY(ev);
				seek(Math.round(T(mx, range(), cv.clientWidth)));
				fx.selected.clear();
				render();
			}
			return;
		}
		if (d.moved) {
			if (d.kind === 'cam') app.camera.changed();
			else fx.changed();
		}
	});

	cv.addEventListener(
		'wheel',
		(ev) => {
			ev.preventDefault();
			const [mx] = localXY(ev);
			zoomView(T(mx, range(), cv.clientWidth), ev.deltaY > 0 ? 1.25 : 0.8);
		},
		{ passive: false }
	);

	function deleteSelectedFx() {
		if (fx.selected.size === 0) return false;
		for (const [n, tr] of Object.entries(fx.tracks)) tr.keys = tr.keys.filter((k) => !fx.selected.has(n + ':' + k.id));
		fx.selected.clear();
		fx.changed();
		return true;
	}
	$('seqDelete').addEventListener('click', () => {
		deleteSelectedFx();
		if (app.camera && app.camera.selected.size) {
			app.camera.keys = app.camera.keys.filter((k) => !app.camera.selected.has(k.id));
			app.camera.selected.clear();
			app.camera.changed();
		}
	});
	$('seqKeyAll').addEventListener('click', () => send({ type: 'camera', cmd: 'captureKey' }));
	window.addEventListener('keydown', (ev) => {
		const t = ev.target;
		if (isTypingTarget(t)) return;
		if ((ev.code === 'Delete' || ev.code === 'Backspace') && fx.selected.size) {
			ev.preventDefault();
			deleteSelectedFx();
		}
	});

	// Перерисовка
	for (const t of ['state', 'viewChanged', 'cameraChanged', 'segmentsChanged', 'snapshot', 'gameEvent', 'view']) bus.addEventListener(t, render);
	bus.addEventListener('tabShown', (e) => {
		if (e.detail === 'sequencer') render();
	});
	watchSize(cv.parentElement, render);
	buildHead();
	render();
})();
