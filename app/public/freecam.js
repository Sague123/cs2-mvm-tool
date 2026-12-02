// Панель «Свободная камера»: полёт по миру через HLAE mirv_input camera.
// Скорость, мышь, сглаживание, поворот в локальных осях; текущий вид (можно поправить
// и применить); сохранённые точки (в проекте).
'use strict';

(() => {
	const PREFS_KEY = 'cs2mvm.freecam.v1';
	const fc = { enabled: false, points: [] };
	app.freecam = fc;

	function run(cmd) {
		if (send({ type: 'exec', cmd })) log(`> ${cmd}`);
	}
	function runQuiet(cmd) {
		send({ type: 'exec', cmd });
	}

	// --- Вкл / выкл --------------------------------------------------------
	function setEnabled(on) {
		fc.enabled = on;
		$('fcEnabled').checked = on;
		run(on ? 'mirv_input camera' : 'mirv_input end');
		if (on) applySettings();
	}
	$('fcEnabled').addEventListener('change', () => setEnabled($('fcEnabled').checked));
	$('fcKey').addEventListener('click', () => send({ type: 'camera', cmd: 'captureKey' }));

	// --- Настройки (ползунки) ----------------------------------------------
	const SLIDERS = {
		fcSpeed: (v) => ['kForwardSpeed', 'kBackwardSpeed', 'kLeftSpeed', 'kRightSpeed', 'kUpSpeed', 'kDownSpeed', 'mForwardSpeed', 'mBackwardSpeed', 'mLeftSpeed', 'mRightSpeed', 'mUpSpeed', 'mDownSpeed'].map((k) => `mirv_input cfg ${k} ${v}`),
		fcStep: (v) => [`mirv_input cfg stepFactor ${v}`],
		fcMsens: (v) => [`mirv_input cfg msens ${v}`],
		fcRot: (v) => ['kPitchPositiveSpeed', 'kPitchNegativeSpeed', 'kYawPositiveSpeed', 'kYawNegativeSpeed', 'kRollPositiveSpeed', 'kRollNegativeSpeed'].map((k) => `mirv_input cfg ${k} ${v}`),
		fcFovSpeed: (v) => [`mirv_input cfg kFovPositiveSpeed ${v}`, `mirv_input cfg kFovNegativeSpeed ${v}`],
		fcSmoothVec: (v) => [`mirv_input cfg smooth halfTimeVec ${v}`],
		fcSmoothAng: (v) => [`mirv_input cfg smooth halfTimeAng ${v}`],
		fcSmoothFov: (v) => [`mirv_input cfg smooth halfTimeFov ${v}`]
	};
	const CHECKS = {
		fcLocal: (on) => [`mirv_input cfg rotLocalSpace ${on ? 1 : 0}`],
		fcSmooth: (on) => [`mirv_input cfg smooth enabled ${on ? 1 : 0}`]
	};

	function loadPrefs() {
		try {
			return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
		} catch {
			return {};
		}
	}
	function savePrefs() {
		const p = {};
		for (const id of Object.keys(SLIDERS)) p[id] = Number($(id).value);
		for (const id of Object.keys(CHECKS)) p[id] = $(id).checked;
		try {
			localStorage.setItem(PREFS_KEY, JSON.stringify(p));
		} catch {
			// не страшно
		}
	}

	function showValue(id) {
		const v = $(id + 'V');
		if (v) v.textContent = $(id).value;
	}

	const timers = {};
	for (const [id, cmds] of Object.entries(SLIDERS)) {
		$(id).addEventListener('input', () => {
			showValue(id);
			clearTimeout(timers[id]);
			timers[id] = setTimeout(() => {
				for (const c of cmds($(id).value)) runQuiet(c);
				log(`Свободная камера: ${$(id).closest('label').firstChild.textContent.trim()} = ${$(id).value}`, 'out');
				savePrefs();
			}, 150);
		});
	}
	for (const [id, cmds] of Object.entries(CHECKS)) {
		$(id).addEventListener('change', () => {
			for (const c of cmds($(id).checked)) run(c);
			savePrefs();
		});
	}

	function applySettings() {
		for (const [id, cmds] of Object.entries(SLIDERS)) for (const c of cmds($(id).value)) runQuiet(c);
		for (const [id, cmds] of Object.entries(CHECKS)) for (const c of cmds($(id).checked)) runQuiet(c);
	}

	const prefs = loadPrefs();
	for (const id of Object.keys(SLIDERS)) {
		if (typeof prefs[id] === 'number') $(id).value = prefs[id];
		showValue(id);
	}
	for (const id of Object.keys(CHECKS)) if (typeof prefs[id] === 'boolean') $(id).checked = prefs[id];

	// После (пере)подключения игры настройки HLAE сброшены — применяем заново.
	bus.addEventListener('hlae', (e) => {
		if (e.detail.connected) setTimeout(applySettings, 500);
		else fc.enabled = false;
	});

	// --- Текущий вид ---------------------------------------------------------
	const fields = [...document.querySelectorAll('[data-fc]')];
	// Пока пользователь правит поля — живые значения из игры их не перезаписывают.
	let editing = false;
	for (const f of fields) f.addEventListener('input', () => (editing = true));
	function showView(v) {
		if (!v || editing) return;
		for (const f of fields) {
			if (f === f.ownerDocument.activeElement) continue;
			const k = f.dataset.fc;
			f.value = (k === 'x' || k === 'y' || k === 'z' ? v[k].toFixed(1) : v[k].toFixed(2));
		}
	}
	bus.addEventListener('view', (e) => showView(e.detail.user));

	function viewFromFields() {
		const v = {};
		for (const f of fields) v[f.dataset.fc] = Number(f.value);
		return v;
	}

	// mirv_input angles: порядок pitch, roll, yaw
	function setGameView(v) {
		if (!fc.enabled) setEnabled(true);
		run(`mirv_input position ${v.x} ${v.y} ${v.z}`);
		run(`mirv_input angles ${v.pitch} ${v.roll} ${v.yaw}`);
		run(`mirv_input fov ${v.fov}`);
	}
	fc.setGameView = setGameView;
	$('fcApply').addEventListener('click', () => {
		const v = viewFromFields();
		if (Object.values(v).every(Number.isFinite)) setGameView(v);
		editing = false;
	});
	// Esc в поле — отменить правку и снова показывать живые значения
	for (const f of fields)
		f.addEventListener('keydown', (e) => {
			if (e.key === 'Escape') {
				editing = false;
				f.blur();
			}
		});

	// --- Точки -------------------------------------------------------------------
	function renderPoints() {
		const box = $('fcPoints');
		box.textContent = '';
		fc.points.forEach((p, i) => {
			const row = document.createElement('div');
			row.className = 'point';
			const name = document.createElement('span');
			name.className = 'name';
			name.textContent = `${p.name}  ·  ${Math.round(p.view.x)} ${Math.round(p.view.y)} ${Math.round(p.view.z)}  ·  FOV ${Math.round(p.view.fov)}`;
			const go = document.createElement('button');
			go.textContent = 'Перейти';
			go.addEventListener('click', () => setGameView(p.view));
			const key = document.createElement('button');
			key.textContent = '◆ ключ';
			key.title = 'Ключ камеры на курсоре с этим видом';
			key.addEventListener('click', () => {
				const s = app.state;
				const t = s ? (s.time != null ? s.time * 64 : s.tick) : 0;
				if (app.camera) app.camera.addKeyAt(t, { ...p.view });
			});
			const del = document.createElement('button');
			del.textContent = '✕';
			del.addEventListener('click', () => {
				fc.points.splice(i, 1);
				renderPoints();
				app.saveProjectSoon();
			});
			row.append(name, go, key, del);
			box.append(row);
		});
	}

	$('fcPointSave').addEventListener('click', () => {
		const v = (app.camera && app.camera.liveView) || viewFromFields();
		if (!v || !Object.values(v).every(Number.isFinite)) {
			log('Нет текущего вида — подключите игру', 'err');
			return;
		}
		const name = $('fcPointName').value.trim() || `Точка ${fc.points.length + 1}`;
		fc.points.push({ name, view: { ...v } });
		$('fcPointName').value = '';
		renderPoints();
		app.saveProjectSoon();
	});

	app.projectParts.freecam = {
		get: () => ({ points: fc.points }),
		set: (data) => {
			fc.points = (data && Array.isArray(data.points) ? data.points : []).filter((p) => p && p.view);
			renderPoints();
		}
	};
	renderPoints();
})();
