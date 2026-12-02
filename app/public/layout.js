// Модульный интерфейс: панели dockview (как в After Effects / Unreal).
// Каждая панель — блок из #panelSources. Панели можно перетаскивать, ставить вкладками
// и сплитами, делать плавающими или выносить в отдельное окно (в десктоп-версии такие
// окна держатся поверх игры). Раскладка сохраняется; есть готовые рабочие пространства.
'use strict';

(() => {
	const DV = window['dockview-core'];
	const LAYOUT_KEY = 'cs2mvm.layout.v1';
	const WORKSPACE_KEY = 'cs2mvm.workspace.v1';

	const sources = $('panelSources');
	const PANELS = [...sources.querySelectorAll(':scope > [data-panel]')].map((el) => ({
		id: el.dataset.panel,
		title: el.dataset.title,
		badge: el.dataset.badge || null,
		el
	}));
	const byId = new Map(PANELS.map((p) => [p.id, p]));

	function storageGet(key) {
		try {
			return localStorage.getItem(key);
		} catch {
			return null;
		}
	}
	function storageSet(key, value) {
		try {
			localStorage.setItem(key, value);
		} catch {
			// хранилище недоступно — раскладка просто не запомнится
		}
	}

	// ---------------------------------------------------------------------
	// Dockview
	// ---------------------------------------------------------------------
	const api = DV.createDockview($('dock'), {
		theme: DV.themeAbyss,
		className: 'mvm-dock',
		popoutUrl: '/popout.html',
		createComponent: (opts) => {
			const p = byId.get(opts.name);
			const wrap = document.createElement('div');
			wrap.className = 'pwrap';
			return {
				element: wrap,
				init: () => {
					if (p) wrap.appendChild(p.el);
				},
				dispose: () => {
					// Вернуть содержимое на место, чтобы панель можно было открыть снова.
					if (p && p.el.parentElement === wrap) sources.appendChild(p.el);
				}
			};
		},
		getTabContextMenuItems: ({ panel, group }) => {
			const loc = group.api.location.type;
			return [
				{ label: 'Плавающее окно', disabled: loc === 'floating', action: () => api.addFloatingGroup(panel) },
				{
					label: app.desktop ? 'В отдельное окно (поверх игры)' : 'В отдельное окно',
					disabled: loc === 'popout',
					action: () => popout(panel)
				},
				{ label: 'Развернуть / вернуть', action: () => (panel.api.isMaximized() ? panel.api.exitMaximized() : panel.api.maximize()) },
				'separator',
				{ label: 'Закрыть панель', action: () => panel.api.close() }
			];
		}
	});
	app.dock = api;

	function popout(panel) {
		const r = panel.group.element.getBoundingClientRect();
		api.addPopoutGroup(panel, {
			popoutUrl: '/popout.html',
			position: {
				left: window.screenX + r.left + 40,
				top: window.screenY + r.top + 40,
				width: Math.max(360, r.width),
				height: Math.max(240, r.height)
			}
		});
	}

	// Вынесенные окна: клавиши пересылаем в основное окно (горячие клавиши работают везде).
	api.onDidAddPopoutGroup((pg) => {
		const w = pg.window;
		if (!w) return;
		w.addEventListener('keydown', (e) => {
			const t = e.target;
			if (isTypingTarget(t)) return;
			const copy = new KeyboardEvent('keydown', {
				key: e.key,
				code: e.code,
				ctrlKey: e.ctrlKey,
				shiftKey: e.shiftKey,
				altKey: e.altKey,
				metaKey: e.metaKey,
				cancelable: true
			});
			window.dispatchEvent(copy);
			if (copy.defaultPrevented) e.preventDefault();
		});
		w.document.body.classList.add('popout-body');
	});

	// ---------------------------------------------------------------------
	// Панели: добавление, видимость, заголовки со счётчиками
	// ---------------------------------------------------------------------
	const watched = new Set();
	function watchPanel(panel) {
		if (watched.has(panel.id)) return;
		watched.add(panel.id);
		panel.api.onDidVisibilityChange((e) => {
			if (e.isVisible) bus.dispatchEvent(new CustomEvent('tabShown', { detail: panel.id }));
		});
		updateTitle(panel.id);
	}
	api.onDidAddPanel((panel) => {
		watchPanel(panel);
		setTimeout(() => {
			if (panel.api.isVisible) bus.dispatchEvent(new CustomEvent('tabShown', { detail: panel.id }));
		}, 0);
		renderPanelsMenu();
	});
	api.onDidRemovePanel((panel) => {
		watched.delete(panel.id);
		renderPanelsMenu();
	});

	app.isPanelVisible = (id) => {
		const p = api.getPanel(id);
		return !!(p && p.api.isVisible);
	};

	// Показать панель (если закрыта — открыть рядом с активной группой).
	app.showPanel = (id) => {
		let p = api.getPanel(id);
		if (!p) {
			const def = byId.get(id);
			if (!def) return;
			const ref = api.activePanel;
			p = api.addPanel({
				id,
				component: id,
				title: def.title,
				position: ref ? { referencePanel: ref.id, direction: 'within' } : undefined
			});
		}
		p.api.setActive();
	};

	function updateTitle(id) {
		const def = byId.get(id);
		const p = api.getPanel(id);
		if (!def || !p) return;
		const badge = def.badge ? $(def.badge).textContent.trim() : '';
		p.api.setTitle(badge ? `${def.title} ${badge}` : def.title);
	}
	for (const def of PANELS) {
		if (!def.badge) continue;
		new MutationObserver(() => updateTitle(def.id)).observe($(def.badge), {
			childList: true,
			characterData: true,
			subtree: true
		});
	}

	// ---------------------------------------------------------------------
	// Рабочие пространства
	// ---------------------------------------------------------------------
	function add(id, position, extra = {}) {
		const def = byId.get(id);
		return api.addPanel({ id, component: id, title: def.title, position, ...extra });
	}

	const WORKSPACES = {
		standard() {
			add('timeline');
			add('events', { referencePanel: 'timeline', direction: 'below' });
			for (const id of ['segments', 'skins', 'killfeed']) add(id, { referencePanel: 'events', direction: 'within' });
			add('sequencer', { referencePanel: 'events', direction: 'right' });
			for (const id of ['camera', 'freecam', 'visual', 'engine', 'hud']) add(id, { referencePanel: 'sequencer', direction: 'within' });
			add('console', { referencePanel: 'sequencer', direction: 'right' });
			api.getPanel('events').api.setActive();
			api.getPanel('sequencer').api.setActive();
			sizeGroup('timeline', { height: 340 });
			sizeGroup('console', { width: 300 });
		},
		camera() {
			add('timeline');
			add('sequencer', { referencePanel: 'timeline', direction: 'below' });
			add('graph', { referencePanel: 'sequencer', direction: 'below' });
			add('camera', { referencePanel: 'graph', direction: 'right' });
			add('topview', { referencePanel: 'camera', direction: 'right' });
			add('freecam', { referencePanel: 'topview', direction: 'within' });
			add('visual', { referencePanel: 'topview', direction: 'within' });
			add('engine', { referencePanel: 'topview', direction: 'within' });
			add('console', { referencePanel: 'camera', direction: 'within' });
			api.getPanel('camera').api.setActive();
			api.getPanel('topview').api.setActive();
			sizeGroup('timeline', { height: 320 });
			sizeGroup('sequencer', { height: 240 });
		},
		compact() {
			add('timeline');
			add('freecam', { referencePanel: 'timeline', direction: 'within' });
			add('sequencer', { referencePanel: 'timeline', direction: 'within' });
			api.getPanel('timeline').api.setActive();
		}
	};

	function sizeGroup(panelId, size) {
		const p = api.getPanel(panelId);
		if (p) p.group.api.setSize(size);
	}

	function applyWorkspace(name) {
		api.clear();
		(WORKSPACES[name] || WORKSPACES.standard)();
		$('workspace').value = name;
		storageSet(WORKSPACE_KEY, name);
		saveLayout();
	}
	app.applyWorkspace = applyWorkspace;

	let saveTimer = null;
	function saveLayout() {
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => {
			try {
				storageSet(LAYOUT_KEY, JSON.stringify(api.toJSON()));
			} catch {
				// не сериализуется (например, во время закрытия окна) — пропускаем
			}
		}, 300);
	}
	api.onDidLayoutChange(saveLayout);

	$('workspace').addEventListener('change', () => applyWorkspace($('workspace').value));
	$('layoutReset').addEventListener('click', () => applyWorkspace($('workspace').value === 'custom' ? 'standard' : $('workspace').value));

	// ---------------------------------------------------------------------
	// Меню «Панели»
	// ---------------------------------------------------------------------
	function renderPanelsMenu() {
		const menu = $('panelsMenu');
		menu.textContent = '';
		for (const def of PANELS) {
			const l = document.createElement('label');
			l.className = 'check';
			const cb = document.createElement('input');
			cb.type = 'checkbox';
			cb.checked = !!api.getPanel(def.id);
			cb.addEventListener('change', () => {
				const p = api.getPanel(def.id);
				if (cb.checked && !p) app.showPanel(def.id);
				else if (!cb.checked && p) p.api.close();
			});
			l.append(cb, document.createTextNode(def.title));
			menu.append(l);
		}
	}
	$('panelsBtn').addEventListener('click', (e) => {
		e.stopPropagation();
		$('panelsMenu').classList.toggle('hidden');
	});
	document.addEventListener('click', (e) => {
		if (!$('panelsMenu').contains(e.target)) $('panelsMenu').classList.add('hidden');
	});

	// ---------------------------------------------------------------------
	// Запуск: сохранённая раскладка или стандартная
	// ---------------------------------------------------------------------
	const savedWs = storageGet(WORKSPACE_KEY) || 'standard';
	const saved = storageGet(LAYOUT_KEY);
	let restored = false;
	if (saved) {
		try {
			api.fromJSON(JSON.parse(saved));
			restored = api.panels.length > 0;
		} catch {
			restored = false;
		}
	}
	if (!restored) applyWorkspace(savedWs);
	else $('workspace').value = savedWs in WORKSPACES ? savedWs : 'standard';
	for (const p of api.panels) watchPanel(p);
	renderPanelsMenu();
	// Первичная отрисовка панелей, которые сейчас видны
	setTimeout(() => {
		for (const p of api.panels) if (p.api.isVisible) bus.dispatchEvent(new CustomEvent('tabShown', { detail: p.id }));
		drawTimeline();
	}, 50);

	// ---------------------------------------------------------------------
	// Компактный режим (десктоп): запомнить раскладку и вернуть её после
	// ---------------------------------------------------------------------
	const PRE_COMPACT_KEY = 'cs2mvm.precompact.v1';
	function afterRestore() {
		for (const p of api.panels) watchPanel(p);
		renderPanelsMenu();
		setTimeout(() => {
			for (const p of api.panels) if (p.api.isVisible) bus.dispatchEvent(new CustomEvent('tabShown', { detail: p.id }));
			drawTimeline();
		}, 50);
	}
	app.enterCompact = () => {
		if ($('workspace').value === 'compact') return;
		storageSet(PRE_COMPACT_KEY, JSON.stringify({ ws: $('workspace').value, layout: api.toJSON() }));
		applyWorkspace('compact');
	};
	app.exitCompact = () => {
		let prev = null;
		try {
			prev = JSON.parse(storageGet(PRE_COMPACT_KEY));
		} catch {
			prev = null;
		}
		const ws = prev && prev.ws in WORKSPACES ? prev.ws : 'standard';
		if (!prev || !prev.layout) return applyWorkspace(ws);
		try {
			api.fromJSON(prev.layout);
		} catch {
			return applyWorkspace(ws);
		}
		if (api.panels.length === 0) return applyWorkspace(ws);
		$('workspace').value = ws;
		storageSet(WORKSPACE_KEY, ws);
		saveLayout();
		afterRestore();
	};

	// Окно браузера меняет размер — dockview подстраивается сам; холсты — через watchSize.
})();
