// Панель «Мир»: скайбокс (mirv_sky), флешки (mirv_noflash), слои сцены (__mirv_scene_filter).
'use strict';

(() => {
	function run(cmd) {
		if (send({ type: 'exec', cmd })) log(`> ${cmd}`);
	}

	// --- Скайбокс ---------------------------------------------------------
	$('skyApply').addEventListener('click', () => {
		const m = $('skyMaterial').value.trim();
		if (!m) return;
		// Кавычки — на случай пробелов в пути.
		run(`mirv_sky material "${m.replace(/"/g, '')}"`);
	});
	$('skyDefault').addEventListener('click', () => run('mirv_sky material default'));

	function hexToRgb(hex) {
		const n = parseInt(hex.slice(1), 16);
		return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
	}
	$('skyColorApply').addEventListener('click', () => {
		const [r, g, b] = hexToRgb($('skyColor').value);
		run(`mirv_sky color ${r} ${g} ${b} ${$('skyAlpha').value}`);
	});
	$('skyColorDefault').addEventListener('click', () => run('mirv_sky color default'));
	$('skyClouds').addEventListener('change', () => run(`mirv_sky clouds draw ${$('skyClouds').checked ? 1 : 0}`));

	// --- HUD ----------------------------------------------------------------
	for (const cb of document.querySelectorAll('[data-cvar]')) {
		cb.addEventListener('change', () => run(`${cb.dataset.cvar} ${cb.checked ? cb.dataset.on : cb.dataset.off}`));
	}
	$('cvarUnlock').addEventListener('click', () => {
		run('mirv_cvar_unhide_all');
		run('mirv_cvar_unlock_sv_cheats');
	});

	// --- Флешки -----------------------------------------------------------
	let noflashTimer = null;
	$('noflash').addEventListener('input', () => {
		const v = Number($('noflash').value);
		$('noflashValue').textContent = `${Math.round(v * 100)}%`;
		clearTimeout(noflashTimer);
		noflashTimer = setTimeout(() => run(`mirv_noflash ${v}`), 200);
	});

	// --- Слои сцены -------------------------------------------------------
	const LAYERS = [
		['players', 'Игроки', ['draw', 'hide', 'zonly']],
		['weapons', 'Оружие', ['draw', 'hide', 'zonly']],
		['viewModel', 'Руки (viewmodel)', ['draw', 'hide', 'zonly']],
		['firstPersonLegs', 'Ноги от первого лица', ['draw', 'hide', 'zonly']],
		['world', 'Мир', ['draw', 'hide', 'zonly']],
		['sky', '3D-скайбокс', ['draw', 'hide', 'zonly']],
		['particles', 'Частицы', ['draw', 'hide', 'zonly']],
		['smoke', 'Дым', ['draw', 'hide']],
		['overlays', 'Оверлеи', ['draw', 'hide']]
	];
	const MODE_LABEL = { draw: 'показать', hide: 'скрыть', zonly: 'только глубина' };

	const box = $('sceneLayers');
	for (const [key, label, modes] of LAYERS) {
		const row = document.createElement('div');
		row.className = 'layer';
		const l = document.createElement('span');
		l.textContent = label;
		const sel = document.createElement('select');
		for (const m of modes) sel.add(new Option(MODE_LABEL[m], m));
		sel.addEventListener('change', () => run(`__mirv_scene_filter ${key} ${sel.value}`));
		row.append(l, sel);
		box.append(row);
	}
})();
