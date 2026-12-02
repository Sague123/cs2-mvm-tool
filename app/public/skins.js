// Панель «Скины»: список скинов демки, правка, сохранение новой демки (tools/demo-tool).
'use strict';

(() => {
	const skins = {
		path: null,
		items: [], // из demo-tool skins --json
		edits: new Map(), // индекс строки -> { kit, seed, wear, stattrak }
		kits: [], // [{id, name}]
		kitsById: new Map()
	};

	function requestKits() {
		if (skins.kits.length === 0 && app.ws && app.ws.readyState === WebSocket.OPEN) send({ type: 'kits' });
	}

	bus.addEventListener('tabShown', (e) => {
		if (e.detail === 'skins') requestKits();
	});

	bus.addEventListener('snapshot', () => {
		if (app.isPanelVisible && app.isPanelVisible('skins')) requestKits();
	});

	bus.addEventListener('kits', (e) => {
		skins.kits = e.detail.kits || [];
		skins.kitsById = new Map(skins.kits.map((k) => [k.id, k.name]));
		const dl = $('kitsList');
		dl.textContent = '';
		const frag = document.createDocumentFragment();
		for (const k of skins.kits) {
			const o = document.createElement('option');
			o.value = `${k.name} (#${k.id})`;
			frag.append(o);
		}
		dl.append(frag);
	});

	// "Dragon Lore (#344)" / "344" / "Dragon Lore" -> номер или ошибка
	function parseKit(text) {
		const t = (text || '').trim();
		if (!t) return { none: true };
		const m = t.match(/#(\d+)\)?\s*$/) || t.match(/^(\d+)$/);
		if (m) return { id: Number(m[1]) };
		const q = t.toLowerCase();
		const found = skins.kits.filter((k) => k.name.toLowerCase() === q);
		if (found.length === 1) return { id: found[0].id };
		if (found.length > 1) return { error: `«${t}»: несколько скинов (${found.map((k) => k.id).join(', ')}) — выберите из списка` };
		return { error: `скин «${t}» не найден` };
	}

	function kitLabel(id) {
		if (id == null) return '—';
		const n = skins.kitsById.get(id);
		return n ? `${n} (#${id})` : `#${id}`;
	}

	$('skinsLoad').addEventListener('click', () => {
		const p = currentDemoPath();
		if (!p) {
			log('Укажите путь к демке сверху', 'err');
			return;
		}
		requestKits();
		$('skinsInfo').textContent = 'чтение…';
		send({ type: 'skinsList', path: p });
	});

	bus.addEventListener('skins', (e) => {
		skins.path = e.detail.path;
		skins.items = e.detail.items || [];
		skins.edits = new Map();
		$('skinsInfo').textContent = `${skins.items.length} предметов со скинами`;
		$('skinsResult').textContent = '';
		fillBulkWeapons();
		render();
	});

	bus.addEventListener('error', (e) => {
		if (e.detail.context === 'skinsList') $('skinsInfo').textContent = '';
		if (e.detail.context === 'skinsPatch') $('skinsResult').textContent = `Ошибка: ${e.detail.message}`;
	});

	function fillBulkWeapons() {
		const sel = $('bulkWeapon');
		sel.textContent = '';
		const weapons = [...new Set(skins.items.map((i) => i.weapon).filter(Boolean))].sort();
		sel.add(new Option('любое оружие', ''));
		sel.add(new Option('все ножи', '__knife'));
		for (const w of weapons) sel.add(new Option(w, w));
	}

	function isKnife(name) {
		return /knife|bayonet|karambit|daggers|kukri/i.test(name || '');
	}

	function cell(content) {
		const td = document.createElement('td');
		if (content instanceof Node) td.append(content);
		else td.textContent = content;
		return td;
	}

	function input(cls, value, placeholder, onInput, attrs = {}) {
		const i = document.createElement('input');
		i.className = cls;
		i.value = value;
		i.placeholder = placeholder;
		for (const [k, v] of Object.entries(attrs)) i.setAttribute(k, v);
		i.addEventListener('input', () => onInput(i.value));
		return i;
	}

	function editOf(idx) {
		if (!skins.edits.has(idx)) skins.edits.set(idx, { kit: '', seed: '', wear: '', stattrak: '' });
		return skins.edits.get(idx);
	}

	function isEdited(ed) {
		return ed && (ed.kit || ed.seed !== '' || ed.wear !== '' || ed.stattrak !== '');
	}

	function render() {
		const tbody = $('skinsTable').querySelector('tbody');
		tbody.textContent = '';
		skins.items.forEach((it, idx) => {
			const ed = skins.edits.get(idx) || { kit: '', seed: '', wear: '', stattrak: '' };
			const tr = document.createElement('tr');
			tr.classList.toggle('edited', !!isEdited(ed));
			const mark = () => tr.classList.toggle('edited', !!isEdited(editOf(idx)));
			tr.append(cell(it.owner_name || it.owner_steamid || '?'));
			tr.append(cell(it.weapon || `#${it.weapon_id}`));
			const cur = document.createElement('span');
			cur.className = 'cur';
			cur.textContent = `${it.paint_kit_name || ''} #${it.paint_kit} · ${it.seed != null ? Math.round(it.seed) : '—'} · ${
				it.wear != null ? it.wear.toFixed(4) : '—'
			}${it.stattrak != null ? ' · ST ' + it.stattrak : ''}`;
			tr.append(cell(cur));
			tr.append(
				cell(
					input('kit', ed.kit, 'без изменений', (v) => {
						editOf(idx).kit = v;
						mark();
					}, { list: 'kitsList' })
				)
			);
			tr.append(
				cell(
					input('num', ed.seed, Math.round(it.seed ?? 0), (v) => {
						editOf(idx).seed = v;
						mark();
					}, { type: 'number', min: '0', max: '1000', step: '1' })
				)
			);
			tr.append(
				cell(
					input('num', ed.wear, (it.wear ?? 0).toFixed(3), (v) => {
						editOf(idx).wear = v;
						mark();
					}, { type: 'number', min: '0', max: '1', step: '0.001' })
				)
			);
			const st = input('num', ed.stattrak, it.stattrak ?? '—', (v) => {
				editOf(idx).stattrak = v;
				mark();
			}, { type: 'number', min: '0', step: '1' });
			if (it.stattrak == null) {
				st.disabled = true;
				st.title = 'Не StatTrak — счётчик добавить нельзя';
			}
			tr.append(cell(st));
			const reset = document.createElement('button');
			reset.textContent = '✕';
			reset.title = 'Сбросить изменения строки';
			reset.addEventListener('click', () => {
				skins.edits.delete(idx);
				render();
			});
			tr.append(cell(reset));
			tbody.append(tr);
		});
	}

	$('bulkApply').addEventListener('click', () => {
		const w = $('bulkWeapon').value;
		const kit = $('bulkKit').value.trim();
		if (!kit) return;
		let n = 0;
		skins.items.forEach((it, idx) => {
			const match = w === '' || (w === '__knife' ? isKnife(it.weapon) : it.weapon === w);
			if (match) {
				editOf(idx).kit = kit;
				n++;
			}
		});
		render();
		log(`Скин «${kit}» назначен ${n} строкам`, 'out');
	});

	function buildRules() {
		const rules = [];
		const errors = [];
		skins.items.forEach((it, idx) => {
			const ed = skins.edits.get(idx);
			if (!isEdited(ed)) return;
			const rule = { player: it.owner_steamid, weapon: it.weapon_id };
			if (ed.kit) {
				const k = parseKit(ed.kit);
				if (k.error) errors.push(`${it.owner_name || it.owner_steamid}, ${it.weapon}: ${k.error}`);
				else if (!k.none) rule.paint_kit = k.id;
			}
			if (ed.seed !== '') rule.seed = Math.max(0, Math.round(Number(ed.seed)));
			if (ed.wear !== '') rule.wear = Math.min(1, Math.max(0, Number(ed.wear)));
			if (ed.stattrak !== '' && it.stattrak != null) rule.stattrak = Math.max(0, Math.round(Number(ed.stattrak)));
			if (Object.keys(rule).length > 2) rules.push(rule);
		});
		return { rules, errors };
	}

	$('skinsSave').addEventListener('click', () => {
		if (!skins.path) {
			$('skinsResult').textContent = 'Сначала прочитайте скины демки.';
			return;
		}
		const { rules, errors } = buildRules();
		if (errors.length) {
			$('skinsResult').textContent = errors.join('; ');
			return;
		}
		if (rules.length === 0) {
			$('skinsResult').textContent = 'Нет изменений.';
			return;
		}
		$('skinsResult').textContent = 'запись…';
		send({ type: 'skinsPatch', path: skins.path, rules, output: $('skinsOutput').value.trim() || undefined });
	});

	bus.addEventListener('skinsPatched', (e) => {
		const r = e.detail;
		const box = $('skinsResult');
		box.textContent = `Готово: ${r.output} — изменено значений ${r.values_changed} (кадров ${r.frames_changed})${
			r.values_skipped ? `, пропущено ${r.values_skipped}` : ''
		}. `;
		const rel = relativeToGame(r.output);
		if (rel) {
			const b = document.createElement('button');
			b.textContent = 'Открыть в игре';
			b.title = `playdemo ${rel}`;
			b.addEventListener('click', () => {
				if (send({ type: 'exec', cmd: `playdemo "${rel}"` })) log(`> playdemo "${rel}"`);
			});
			box.append(b);
		} else {
			box.append(document.createTextNode('Чтобы открыть в игре, положите файл в папку игры (csgo) и выполните playdemo.'));
		}
		log(`Демка со скинами: ${r.output}`, 'out');
	});

	// Путь относительно папки игры (для playdemo), если файл лежит внутри неё.
	function relativeToGame(p) {
		const dir = app.hello && app.hello.gameDir;
		if (!dir || !p) return null;
		const norm = (x) => x.replace(/\//g, '\\').toLowerCase();
		const d = norm(dir).replace(/\\+$/, '') + '\\';
		if (!norm(p).startsWith(d)) return null;
		return p.slice(d.length).replace(/\\/g, '/');
	}
})();
