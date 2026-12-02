// Панель «Движок»: нативный мост SourceMVM_adv (mirv.mvmCall через bridge.js).
// app.nativeCall(call, args) -> Promise<result>; в обычном HLAE — { error }.
'use strict';

(() => {
	const pending = new Map();
	let reqSeq = 0;

	app.native = null; // { api, fork, runtime, calls } или null

	app.nativeCall = (call, args) =>
		new Promise((resolve) => {
			const reqId = ++reqSeq;
			const timer = setTimeout(() => {
				pending.delete(reqId);
				resolve({ error: 'игра не ответила' });
			}, 5000);
			pending.set(reqId, (result) => {
				clearTimeout(timer);
				resolve(result);
			});
			if (!send({ type: 'native', reqId, call, args })) {
				clearTimeout(timer);
				pending.delete(reqId);
				resolve({ error: 'нет связи с сервером' });
			}
		});

	bus.addEventListener('nativeResult', (e) => {
		const fn = pending.get(e.detail.reqId);
		if (!fn) return;
		pending.delete(e.detail.reqId);
		fn(e.detail.result || { error: 'пустой ответ' });
	});

	// Ссылки берём сразу: скрытые вкладки dockview не лежат в документе, querySelector их не найдёт.
	const controls = [$('engCmd'), $('engCatalogBtn'), $('engCmdForm').querySelector('button'), ...$('engQuick').querySelectorAll('button')];

	// --- Статус ---
	function renderStatus() {
		const st = $('engStatus');
		const n = app.native;
		if (!app.hlaeConnected) {
			st.textContent = 'Игра не подключена';
			st.className = 'engine-status muted';
		} else if (n && n.api) {
			st.textContent = `${n.fork || 'движок'} · ${n.runtime || '?'} · API ${n.api} · вызовов: ${(n.calls || []).length}`;
			st.className = 'engine-status ok';
		} else {
			st.textContent = 'Обычный HLAE — нативные функции недоступны';
			st.className = 'engine-status warn';
		}
		const on = !!(app.hlaeConnected && n && n.api);
		for (const el of controls) el.disabled = !on;
	}

	function onHello() {
		app.native = (app.hello && app.hello.native && !app.hello.native.error && app.hello.native) || null;
		renderStatus();
	}
	bus.addEventListener('snapshot', onHello);
	bus.addEventListener('hello', onHello);
	bus.addEventListener('hlae', renderStatus);

	// --- Команды mirv_filmmaker ---
	async function runLine(line) {
		line = line.trim();
		if (!line) return;
		const out = $('engOut');
		out.textContent = `> mirv_filmmaker ${line}\n…`;
		const r = await app.nativeCall('cmd', { line });
		if (r.error) {
			out.textContent = `> mirv_filmmaker ${line}\nОшибка: ${r.error}`;
			return;
		}
		out.textContent = `> mirv_filmmaker ${line}\n${r.output || ''}${r.warnings ? `\n[!] ${r.warnings}` : ''}`.trimEnd();
	}
	$('engCmdForm').addEventListener('submit', (e) => {
		e.preventDefault();
		runLine($('engCmd').value);
	});
	for (const b of $('engQuick').querySelectorAll('button')) b.addEventListener('click', () => runLine(b.dataset.line));

	// --- Каталог анимируемых параметров (Scene Keys) ---
	let catalog = [];
	function renderCatalog() {
		const box = $('engCatalog');
		box.textContent = '';
		const q = $('engCatalogFind').value.trim().toLowerCase();
		const items = catalog.filter((c) => !q || `${c.id} ${c.label} ${c.family} ${c.group}`.toLowerCase().includes(q));
		if (items.length === 0) {
			box.textContent = catalog.length ? 'Ничего не найдено' : '—';
			return;
		}
		let family = null;
		for (const c of items) {
			if (c.family !== family) {
				family = c.family;
				const h = document.createElement('div');
				h.className = 'eng-family';
				h.textContent = family || '—';
				box.append(h);
			}
			const row = document.createElement('div');
			row.className = 'eng-chan';
			const range = c.type === 'colour' ? 'цвет' : c.type === 'bool' ? 'вкл/выкл' : c.type === 'asset' ? 'ассет' : `${c.min}…${c.max}`;
			row.innerHTML = '<span class="eng-label"></span><span class="eng-id"></span><span class="eng-range"></span>';
			row.children[0].textContent = c.label;
			row.children[1].textContent = c.id;
			row.children[2].textContent = range;
			row.title = `${c.group || ''} · ${c.type}`;
			box.append(row);
		}
	}
	$('engCatalogBtn').addEventListener('click', async () => {
		$('engCatalog').textContent = 'Загрузка…';
		const r = await app.nativeCall('state', { part: 'scenekeys' });
		if (r.error) {
			$('engCatalog').textContent = `Ошибка: ${r.error}`;
			return;
		}
		catalog = Array.isArray(r.catalog) ? r.catalog : [];
		renderCatalog();
	});
	$('engCatalogFind').addEventListener('input', renderCatalog);

	renderStatus();
})();
