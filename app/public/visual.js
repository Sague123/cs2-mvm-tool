// Панель «Визуал»: свет и тени (cvars), ReShade, потоки для композа, эффекты камеры.
// Небо и слои сцены обслуживает world.js (элементы в этой же панели).
'use strict';

(() => {
	function run(cmd) {
		if (send({ type: 'exec', cmd })) log(`> ${cmd}`);
	}

	// --- Свет и тени ---------------------------------------------------------
	const LIGHT = ['r_shadows', 'r_rendersun', 'r_directlighting', 'r_indirectlighting', 'r_csgo_enable_high_precision_lighting'];
	const lightBox = (cvar) => document.querySelector(`[data-light="${cvar}"]`);
	for (const cvar of LIGHT) {
		const cb = lightBox(cvar);
		cb.addEventListener('change', () => run(`${cvar} ${cb.checked ? 1 : 0}`));
	}
	const PRESETS = {
		default: { r_shadows: 1, r_rendersun: 1, r_directlighting: 1, r_indirectlighting: 1, r_csgo_enable_high_precision_lighting: 0 },
		noshadows: { r_shadows: 0 },
		nosun: { r_rendersun: 0 },
		flat: { r_directlighting: 0, r_shadows: 0 },
		ambient: { r_directlighting: 0, r_rendersun: 0, r_shadows: 0, r_indirectlighting: 1 }
	};
	$('lightPreset').addEventListener('change', () => {
		const p = PRESETS[$('lightPreset').value];
		$('lightPreset').value = '';
		if (!p) return;
		for (const [cvar, v] of Object.entries(p)) {
			run(`${cvar} ${v}`);
			lightBox(cvar).checked = !!v;
		}
	});
	$('lightUnlock').addEventListener('click', () => {
		run('mirv_cvar_unhide_all');
		run('mirv_cvar_unlock_sv_cheats');
	});
	$('cvarFindBtn').addEventListener('click', () => {
		const q = $('cvarFind').value.trim();
		if (q) run(`find ${q}`);
	});
	$('cvarSetBtn').addEventListener('click', () => {
		const c = $('cvarSet').value.trim();
		if (c) run(c);
	});

	// --- ReShade ----------------------------------------------------------------
	$('rsEnabled').addEventListener('change', () => run(`mirv_reshade enabled ${$('rsEnabled').checked ? 1 : 0}`));
	$('rsSmoke').addEventListener('change', () => run(`mirv_reshade depthCompositeSmoke ${$('rsSmoke').checked ? 1 : 0}`));
	$('rsFullResSmoke').addEventListener('change', () => run(`mirv_reshade forceFullResSmoke ${$('rsFullResSmoke').checked ? 1 : 0}`));

	// --- Потоки для композа ---------------------------------------------------------
	const STREAM_NAMES = {
		depth: 'depth',
		playersMatte: 'matte_players',
		weaponsMatte: 'matte_weapons',
		viewModelMatte: 'matte_viewmodel',
		world: 'world',
		hudBlack: 'hud'
	};
	const added = new Set();
	for (const b of document.querySelectorAll('[data-stream]')) {
		const type = b.dataset.stream;
		const name = STREAM_NAMES[type];
		const label = b.textContent.replace(/^\+\s*/, '');
		b.addEventListener('click', () => {
			if (added.has(name)) {
				run(`mirv_streams remove ${name}`);
				added.delete(name);
				b.textContent = '+ ' + label;
				b.classList.remove('primary');
			} else {
				run(`mirv_streams add ${type} ${name}`);
				added.add(name);
				b.textContent = '✓ ' + label;
				b.classList.add('primary');
			}
		});
	}
	$('streamsPrint').addEventListener('click', () => run('mirv_streams print'));

	// --- Эффекты камеры (общая модель с секвенсором: app.effects) ----------------------
	const fx = app.effects;
	function bindSlider(id, track) {
		const s = $(id);
		const v = $(id + 'V');
		s.addEventListener('input', () => {
			v.textContent = s.value;
			fx.setValue(track, Number(s.value));
		});
	}
	bindSlider('fxShakeAmp', 'shakeAmp');
	bindSlider('fxShakeFreq', 'shakeFreq');
	const flags = { fxShake: 'shakeEnabled', fxOnGame: 'shakeOnGame', fxSpeed: 'speedEnabled', fxDolly: 'dolly' };
	for (const [id, key] of Object.entries(flags)) {
		$(id).addEventListener('change', () => {
			fx[key] = $(id).checked;
			if (key === 'dolly' && fx.dolly && !(app.camera && app.camera.lookAt)) log('Dolly zoom: выберите цель «Смотреть на» в панели «Камера»', 'err');
			fx.changed();
		});
	}

	// Значения ползунков — по курсору (если у дорожки есть ключи, ползунок ставит ключ)
	function syncUi() {
		const s = app.state;
		const t = s ? (s.time != null ? s.time * 64 : s.tick || 0) : 0;
		for (const [id, track] of [
			['fxShakeAmp', 'shakeAmp'],
			['fxShakeFreq', 'shakeFreq']
		]) {
			const el = $(id);
			if (el === el.ownerDocument.activeElement) continue;
			const val = fx.valueAt(track, t);
			el.value = val;
			$(id + 'V').textContent = val.toFixed(1) + (fx.tracks[track].keys.length ? ' (ключи)' : '');
		}
		for (const [id, key] of Object.entries(flags)) $(id).checked = !!fx[key];
	}
	bus.addEventListener('effectsChanged', syncUi);
	bus.addEventListener('state', () => {
		if (app.isPanelVisible && app.isPanelVisible('visual')) syncUi();
	});
	syncUi();
})();
