// Вкладка «Сегменты»: отрезки демки для записи, авто-сегменты по киллам, очередь рендера.
'use strict';

(() => {
	const seg = {
		items: [], // { id, name, in, out, camera }
		nextId: 1,
		pendingIn: null,
		rendering: false
	};
	app.segments = seg;

	function sortItems() {
		seg.items.sort((a, b) => a.in - b.in);
	}

	function changed(save = true) {
		sortItems();
		if (save) app.saveProjectSoon();
		render();
		drawTimeline();
	}
	seg.changed = changed;
	seg.setEdge = (s, edge, tick) => {
		tick = Math.round(tick);
		if (edge === 'in') s.in = Math.max(0, Math.min(tick, s.out - 8));
		else s.out = Math.max(tick, s.in + 8);
	};

	function currentTick() {
		return app.state && app.state.tick != null ? app.state.tick : null;
	}

	function defaultName(i) {
		return `seg_${String(i).padStart(2, '0')}`;
	}

	function addSegment(a, b, name) {
		const s = {
			id: seg.nextId++,
			name: name || defaultName(seg.items.length + 1),
			in: Math.round(Math.min(a, b)),
			out: Math.round(Math.max(a, b)),
			camera: false,
			pov: ''
		};
		if (s.out - s.in < 8) {
			log('Сегмент слишком короткий', 'err');
			return null;
		}
		seg.items.push(s);
		return s;
	}

	// ---------------------------------------------------------------------
	// Проект
	// ---------------------------------------------------------------------
	app.projectParts.segments = {
		get: () => ({
			items: seg.items.map(({ name, in: a, out: b, camera, pov }) => ({ name, in: a, out: b, camera, pov })),
			record: {
				name: $('recName').value,
				fps: Number($('recFps').value) || 60,
				preset: $('recPreset').value,
				wav: $('recWav').checked,
				prime: $('recPrime').checked
			}
		}),
		set: (data) => {
			seg.items = [];
			seg.nextId = 1;
			for (const x of (data && data.items) || []) {
				if (Number.isFinite(x.in) && Number.isFinite(x.out) && x.out > x.in) {
					seg.items.push({
						id: seg.nextId++,
						name: String(x.name || defaultName(seg.nextId)),
						in: x.in,
						out: x.out,
						camera: !!x.camera,
						pov: typeof x.pov === 'string' ? x.pov : ''
					});
				}
			}
			const r = data && data.record;
			if (r) {
				if (typeof r.name === 'string') $('recName').value = r.name;
				if (r.fps) $('recFps').value = r.fps;
				if (r.preset) $('recPreset').value = r.preset;
				$('recWav').checked = r.wav !== false;
				$('recPrime').checked = !!r.prime;
			}
			changed(false);
		}
	};
	for (const id of ['recName', 'recFps', 'recPreset', 'recWav', 'recPrime']) $(id).addEventListener('change', () => app.saveProjectSoon());

	// ---------------------------------------------------------------------
	// Ручное создание: I / O
	// ---------------------------------------------------------------------
	function markIn() {
		const t = currentTick();
		if (t === null) return;
		seg.pendingIn = t;
		render();
		drawTimeline();
	}

	function markOut() {
		const t = currentTick();
		if (t === null) return;
		if (seg.pendingIn === null) {
			log('Сначала отметьте начало (I)', 'err');
			return;
		}
		const s = addSegment(seg.pendingIn, t);
		seg.pendingIn = null;
		if (s) {
			log(`Сегмент ${s.name}: ${s.in}–${s.out}`, 'out');
			changed();
		} else render();
	}

	$('segIn').addEventListener('click', markIn);
	$('segOut').addEventListener('click', markOut);
	window.addEventListener('keydown', (ev) => {
		const t = ev.target;
		if (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || ev.ctrlKey || ev.metaKey) return;
		if (ev.code === 'KeyI') markIn();
		else if (ev.code === 'KeyO') markOut();
	});

	let clearArmed = 0;
	$('segClear').addEventListener('click', () => {
		if (Date.now() - clearArmed > 2000) {
			clearArmed = Date.now();
			log('Нажмите «Очистить» ещё раз, чтобы удалить все сегменты', 'err');
			return;
		}
		seg.items = [];
		changed();
	});

	// ---------------------------------------------------------------------
	// Авто: киллы игрока -> сегменты (авто-POV)
	// ---------------------------------------------------------------------
	function refreshPlayers() {
		const dl = $('segPovList');
		if (dl) {
			const names = playerNames();
			if ([...dl.options].map((o) => o.value).join('\n') !== names.join('\n')) {
				dl.textContent = '';
				for (const n of names) dl.append(new Option(n, n));
			}
		}
		const sel = $('segAutoPlayer');
		const cur = sel.value;
		const names = playerNames();
		const existing = [...sel.options].slice(1).map((o) => o.value).join('\n');
		if (existing === names.join('\n')) return;
		sel.length = 1;
		for (const n of names) sel.add(new Option(n, n));
		if (names.includes(cur)) sel.value = cur;
	}
	for (const t of ['snapshot', 'gameEvent', 'tabShown']) bus.addEventListener(t, refreshPlayers);
	$('playerFilter').addEventListener('change', () => {
		if ($('playerFilter').value) $('segAutoPlayer').value = $('playerFilter').value;
	});

	$('segAuto').addEventListener('click', () => {
		const player = $('segAutoPlayer').value;
		if (!player) {
			log('Выберите игрока', 'err');
			return;
		}
		const rate = tickRate();
		const before = Math.max(0, Number($('segBefore').value) || 0) * rate;
		const after = Math.max(0, Number($('segAfter').value) || 0) * rate;
		const kills = sortedEvents().filter((e) => {
			if (e.name !== 'player_death' || !e.data) return false;
			const a = e.data.attacker_info;
			const v = e.data.victim_info;
			if (!a || a.name !== player) return false;
			if (v && v.name === player) return false; // самоубийство
			if ($('segHsOnly').checked && !e.data.headshot) return false;
			return true;
		});
		if (kills.length === 0) {
			log(`У игрока ${player} нет киллов в таймлайне`, 'err');
			return;
		}
		// Отрезки вокруг киллов; близкие (пересекающиеся) склеиваем.
		const ranges = [];
		for (const k of kills) {
			const r = { in: Math.max(0, k.tick - before), out: k.tick + after, kills: 1 };
			const last = ranges[ranges.length - 1];
			if ($('segMerge').checked && last && r.in <= last.out) {
				last.out = Math.max(last.out, r.out);
				last.kills++;
			} else ranges.push(r);
		}
		const base = player.replace(/[^A-Za-z0-9_\-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '') || 'player';
		let n = 0;
		for (const r of ranges) {
			n++;
			const sgm = addSegment(r.in, r.out, `${base}_${String(n).padStart(2, '0')}${r.kills > 1 ? '_' + r.kills + 'k' : ''}`);
			if (sgm) sgm.pov = player;
		}
		log(`Создано сегментов: ${ranges.length} (киллов: ${kills.length})`, 'out');
		changed();
	});

	// Мультикиллы -> сегменты: один сегмент на серию игрока в раунде
	function multikillSeries() {
		const min = Number($('segMkMin').value) || 3;
		const only = $('segMkPlayerOnly').checked ? $('segAutoPlayer').value : '';
		return computeMultikills(annotateRounds(sortedEvents())).series.filter(
			(s) => s.kills.length >= min && (!only || s.player === only)
		);
	}
	function updateMkInfo() {
		const n = multikillSeries().length;
		$('segMkInfo').textContent = n ? `найдено серий: ${n}` : 'серий нет';
	}
	for (const id of ['segMkMin', 'segMkPlayerOnly', 'segAutoPlayer']) $(id).addEventListener('change', updateMkInfo);
	for (const t of ['snapshot', 'tabShown']) bus.addEventListener(t, updateMkInfo);

	$('segMk').addEventListener('click', () => {
		const series = multikillSeries();
		if (series.length === 0) {
			log('Подходящих мультикиллов нет', 'err');
			return;
		}
		const rate = tickRate();
		const before = Math.max(0, Number($('segBefore').value) || 0) * rate;
		const after = Math.max(0, Number($('segAfter').value) || 0) * rate;
		for (const sr of series) {
			const first = sr.kills[0].tick;
			const last = sr.kills[sr.kills.length - 1].tick;
			const base = sr.player.replace(/[^A-Za-z0-9_\-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '') || 'player';
			const label = sr.kills.length >= 5 ? 'ACE' : `${sr.kills.length}K`;
			const sgm = addSegment(first - before, last + after, `${base}_R${sr.round}_${label}`);
			if (sgm) sgm.pov = sr.player;
		}
		log(`Сегменты из мультикиллов: ${series.length}`, 'out');
		changed();
	});

	// ---------------------------------------------------------------------
	// Таблица
	// ---------------------------------------------------------------------
	function render() {
		$('segCount').textContent = seg.items.length ? String(seg.items.length) : '';
		$('segPending').textContent = seg.pendingIn !== null ? `начало: тик ${seg.pendingIn} — теперь «Конец» (O)` : '';
		const tbody = $('segTable').querySelector('tbody');
		if (document.activeElement && tbody.contains(document.activeElement)) return;
		tbody.textContent = '';
		seg.items.forEach((s, i) => {
			const tr = document.createElement('tr');
			if (seg.rendering && seg.renderIndex === i) tr.classList.add('selected');
			const td = (n) => {
				const c = document.createElement('td');
				if (n instanceof Node) c.append(n);
				else c.textContent = n;
				tr.append(c);
			};
			const inp = (value, type, onChange) => {
				const x = document.createElement('input');
				x.type = type;
				x.value = value;
				x.className = type === 'number' ? 'cam-num' : '';
				x.addEventListener('change', () => onChange(x.value));
				return x;
			};
			td(String(i + 1));
			td(
				inp(s.name, 'text', (v) => {
					s.name = v.trim() || defaultName(i + 1);
					changed();
				})
			);
			td(
				inp(s.in, 'number', (v) => {
					const n = Math.round(Number(v));
					if (Number.isFinite(n) && n < s.out) s.in = Math.max(0, n);
					changed();
				})
			);
			td(
				inp(s.out, 'number', (v) => {
					const n = Math.round(Number(v));
					if (Number.isFinite(n) && n > s.in) s.out = n;
					changed();
				})
			);
			td(fmtTime(tickToTime(s.out - s.in)));
			const pov = inp(s.pov || '', 'text', (v) => {
				s.pov = v.trim();
				changed();
			});
			pov.placeholder = '—';
			pov.setAttribute('list', 'segPovList');
			td(pov);
			const cb = document.createElement('input');
			cb.type = 'checkbox';
			cb.checked = s.camera;
			cb.addEventListener('change', () => {
				s.camera = cb.checked;
				changed();
			});
			td(cb);
			const go = document.createElement('button');
			go.textContent = '▶';
			go.title = 'Перейти к началу сегмента';
			go.addEventListener('click', () => seek(s.in));
			td(go);
			const del = document.createElement('button');
			del.textContent = '✕';
			del.addEventListener('click', () => {
				seg.items = seg.items.filter((x) => x !== s);
				changed();
			});
			td(del);
			tbody.append(tr);
		});
	}

	// ---------------------------------------------------------------------
	// Очередь рендера
	// ---------------------------------------------------------------------
	$('recStart').addEventListener('click', () => {
		if (!app.hlaeConnected) {
			log('HLAE не подключён', 'err');
			return;
		}
		if (seg.items.length === 0) {
			log('Нет сегментов', 'err');
			return;
		}
		const rate = tickRate();
		const prime = $('recPrime').checked;
		const items = seg.items.map((s) => {
			// Без догонки — 2 с разгона перед сегментом; с догонкой — с начала раунда на ×8.
			let from = Math.max(0, s.in - 2 * rate);
			let fast = false;
			if (prime) {
				const rs = roundStartBefore(s.in);
				if (rs !== null && rs < s.in) {
					from = rs;
					fast = true;
				}
			}
			return { name: s.name, from, in: s.in, out: s.out, camera: s.camera, fast, pov: s.pov || '' };
		});
		if (prime && app.killfeedActive !== true) log('Подсказка: настройте киллфид во вкладке «Киллфид»', 'out');
		const settings = {
			recordName: $('recName').value.trim(),
			fps: Number($('recFps').value) || 60,
			preset: $('recPreset').value,
			wav: $('recWav').checked
		};
		if (send({ type: 'render', cmd: 'start', items, settings })) {
			seg.rendering = true;
			$('recStatus').textContent = 'запуск…';
			log(`Запись: ${items.length} сегментов`, 'out');
		}
	});
	$('recCancel').addEventListener('click', () => send({ type: 'render', cmd: 'cancel' }));

	const PHASE = { seek: 'перемотка', seeking: 'перемотка', approach: 'разгон', recording: 'запись', done: 'готово' };
	bus.addEventListener('renderProgress', (e) => {
		const d = e.detail;
		seg.rendering = true;
		seg.renderIndex = d.index;
		$('recStatus').textContent = `${d.index + 1}/${d.total} ${d.name || ''} — ${PHASE[d.phase] || d.phase}${d.tick != null ? ' · тик ' + d.tick : ''}`;
		render();
	});
	bus.addEventListener('renderDone', (e) => {
		const d = e.detail;
		seg.rendering = false;
		seg.renderIndex = null;
		$('recStatus').textContent = d.ok ? `Готово: записано ${d.recorded}` : `Остановлено (${d.error || 'ошибка'}), записано ${d.recorded}`;
		log(d.ok ? `Запись завершена: ${d.recorded} сегментов` : `Запись остановлена: ${d.error || ''}`, d.ok ? 'out' : 'err');
		render();
	});

	bus.addEventListener('tabShown', (e) => {
		if (e.detail === 'segments') render();
	});
	render();
})();
