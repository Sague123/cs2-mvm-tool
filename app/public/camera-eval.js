// cs2-mvm-tool: расчёт камеры по ключам.
//
// ОДИН И ТОТ ЖЕ КОД работает в интерфейсе (превью, graph editor) и в игре
// (hlae/bridge.js содержит копию между метками camera-eval). После правки этого
// файла выполните: node tools/sync-camera-eval.mjs
//
// Ключ: { id, t (тик, дробный), x, y, z, pitch, yaw, roll, fov,
//         interp: 'bezier' | 'linear' | 'hold'   — как идти к СЛЕДУЮЩЕМУ ключу,
//         tan: { <канал>: { mode: 'auto' | 'flat' | 'linear' | 'user', in, out } } }
// Каждый канал — отдельная кривая значения от времени (как в graph editor UE / AE).
// Наклоны тангентов — в единицах канала за тик.

(function (root) {
	'use strict';

	var CHANNELS = ['x', 'y', 'z', 'pitch', 'yaw', 'roll', 'fov'];
	var POSITION = { x: true, y: true, z: true };

	function sortKeys(keys) {
		var ks = keys.slice();
		ks.sort(function (a, b) {
			return a.t - b.t;
		});
		return ks;
	}

	function tanOf(k, ch) {
		return (k.tan && k.tan[ch]) || null;
	}

	function sign(v) {
		return v > 0 ? 1 : v < 0 ? -1 : 0;
	}

	// Наклоны (in/out) каждого ключа для канала.
	function slopes(ks, ch) {
		var n = ks.length;
		var res = new Array(n);
		for (var i = 0; i < n; i++) {
			var k = ks[i];
			var tm = tanOf(k, ch);
			var mode = (tm && tm.mode) || 'auto';
			var dPrev = i > 0 ? (k[ch] - ks[i - 1][ch]) / Math.max(1e-6, k.t - ks[i - 1].t) : null;
			var dNext = i < n - 1 ? (ks[i + 1][ch] - k[ch]) / Math.max(1e-6, ks[i + 1].t - k.t) : null;
			if (mode === 'user') {
				var sin = typeof tm.in === 'number' ? tm.in : 0;
				var sout = typeof tm.out === 'number' ? tm.out : sin;
				res[i] = { in: sin, out: sout };
			} else if (mode === 'flat' || n < 2) {
				res[i] = { in: 0, out: 0 };
			} else if (mode === 'linear') {
				res[i] = {
					in: dPrev !== null ? dPrev : dNext,
					out: dNext !== null ? dNext : dPrev
				};
			} else {
				// auto: на краях — плавный старт/остановка (наклон 0);
				// внутри — Catmull-Rom без перелёта (монотонный, как Smart Auto в UE):
				// камера не проскакивает мимо ключа, даже если ключи стоят неравномерно.
				var m = 0;
				if (dPrev !== null && dNext !== null) {
					m = (ks[i + 1][ch] - ks[i - 1][ch]) / Math.max(1e-6, ks[i + 1].t - ks[i - 1].t);
					if (sign(dPrev) !== sign(dNext) || dPrev === 0 || dNext === 0) m = 0;
					else m = sign(m) * Math.min(Math.abs(m), 3 * Math.abs(dPrev), 3 * Math.abs(dNext));
				}
				res[i] = { in: m, out: m };
			}
		}
		return res;
	}

	// opts.constantSpeed — равномерная скорость по пути: позиция (X/Y/Z) перепараметризуется
	// по длине траектории, углы и FOV остаются по времени ключей.
	function prepare(keys, opts) {
		var ks = sortKeys(keys || []);
		var sl = {};
		for (var c = 0; c < CHANNELS.length; c++) sl[CHANNELS[c]] = slopes(ks, CHANNELS[c]);
		var p = { keys: ks, slopes: sl, arc: null };
		if (opts && opts.constantSpeed && ks.length >= 2 && ks[ks.length - 1].t > ks[0].t) p.arc = buildArc(p);
		return p;
	}

	// Таблица длины пути: T[i] — время, L[i] — пройденный путь к этому времени.
	function buildArc(p) {
		var t0 = p.keys[0].t;
		var t1 = p.keys[p.keys.length - 1].t;
		var n = Math.max(200, Math.min(4000, Math.ceil((t1 - t0) * 2)));
		var T = new Array(n + 1);
		var L = new Array(n + 1);
		var prev = null;
		var len = 0;
		for (var i = 0; i <= n; i++) {
			var t = t0 + ((t1 - t0) * i) / n;
			var q = [baseEval(p, 'x', t), baseEval(p, 'y', t), baseEval(p, 'z', t)];
			if (prev) len += Math.sqrt((q[0] - prev[0]) * (q[0] - prev[0]) + (q[1] - prev[1]) * (q[1] - prev[1]) + (q[2] - prev[2]) * (q[2] - prev[2]));
			T[i] = t;
			L[i] = len;
			prev = q;
		}
		return { t0: t0, t1: t1, T: T, L: L, total: len };
	}

	// Время на исходной кривой, где пройдена та же доля пути, что и доля времени t.
	function arcTime(arc, t) {
		if (arc.total <= 1e-6) return t;
		var s = ((t - arc.t0) / (arc.t1 - arc.t0)) * arc.total;
		var L = arc.L;
		var lo = 0;
		var hi = L.length - 1;
		while (lo < hi - 1) {
			var mid = (lo + hi) >> 1;
			if (L[mid] <= s) lo = mid;
			else hi = mid;
		}
		var span = L[hi] - L[lo];
		var f = span > 1e-9 ? (s - L[lo]) / span : 0;
		return arc.T[lo] + (arc.T[hi] - arc.T[lo]) * f;
	}

	// Индекс ключа i такой, что keys[i].t <= t < keys[i+1].t
	function segmentIndex(ks, t) {
		var lo = 0;
		var hi = ks.length - 1;
		while (lo < hi - 1) {
			var mid = (lo + hi) >> 1;
			if (ks[mid].t <= t) lo = mid;
			else hi = mid;
		}
		return lo;
	}

	function evalChannelPrepared(p, ch, t) {
		if (p.arc && POSITION[ch] && t > p.arc.t0 && t < p.arc.t1) return baseEval(p, ch, arcTime(p.arc, t));
		return baseEval(p, ch, t);
	}

	function baseEval(p, ch, t) {
		var ks = p.keys;
		var n = ks.length;
		if (n === 0) return null;
		if (n === 1 || t <= ks[0].t) return ks[0][ch];
		if (t >= ks[n - 1].t) return ks[n - 1][ch];
		var i = segmentIndex(ks, t);
		var a = ks[i];
		var b = ks[i + 1];
		var dt = b.t - a.t;
		if (dt <= 0) return b[ch];
		var s = (t - a.t) / dt;
		var interp = a.interp || 'bezier';
		if (interp === 'hold') return a[ch];
		if (interp === 'linear') return a[ch] + (b[ch] - a[ch]) * s;
		var m0 = p.slopes[ch][i].out * dt;
		var m1 = p.slopes[ch][i + 1].in * dt;
		var s2 = s * s;
		var s3 = s2 * s;
		return (2 * s3 - 3 * s2 + 1) * a[ch] + (s3 - 2 * s2 + s) * m0 + (-2 * s3 + 3 * s2) * b[ch] + (s3 - s2) * m1;
	}

	function evaluatePrepared(p, t) {
		if (p.keys.length === 0) return null;
		var out = {};
		for (var c = 0; c < CHANNELS.length; c++) out[CHANNELS[c]] = evalChannelPrepared(p, CHANNELS[c], t);
		return out;
	}

	function range(keys) {
		if (!keys || keys.length === 0) return null;
		var lo = Infinity;
		var hi = -Infinity;
		for (var i = 0; i < keys.length; i++) {
			if (keys[i].t < lo) lo = keys[i].t;
			if (keys[i].t > hi) hi = keys[i].t;
		}
		return { start: lo, end: hi };
	}

	// Привести угол к ближайшему к reference (чтобы поворот шёл коротким путём).
	function unwrapAngle(value, reference) {
		var v = value;
		while (v - reference > 180) v -= 360;
		while (v - reference < -180) v += 360;
		return v;
	}

	// ---------------------------------------------------------------------
	// Одномерные дорожки (эффекты): ключи { t, v, interp }
	// ---------------------------------------------------------------------
	function prepareTrack(keys) {
		var ks = sortKeys(
			(keys || []).filter(function (k) {
				return k && typeof k.t === 'number' && typeof k.v === 'number';
			})
		);
		return { keys: ks, slopes: { v: slopes(ks, 'v') }, arc: null };
	}

	function evalTrack(p, t, def) {
		if (!p || p.keys.length === 0) return def;
		return baseEval(p, 'v', t);
	}

	// Фаза шейка = интеграл частоты по времени (в оборотах). Таблица по тикам, чтобы при
	// перемотке и повторной записи шум был тем же самым, а смена частоты не давала скачков.
	var PHASE_STEP = 4; // тиков

	function buildPhaseTable(freqTrack, defFreq, tickrate, endTick) {
		var n = Math.max(2, Math.ceil(endTick / PHASE_STEP) + 1);
		var table = new Array(n);
		var acc = 0;
		table[0] = 0;
		for (var i = 1; i < n; i++) {
			var tMid = (i - 0.5) * PHASE_STEP;
			acc += (evalTrack(freqTrack, tMid, defFreq) * PHASE_STEP) / tickrate;
			table[i] = acc;
		}
		return { table: table, defFreq: defFreq, freqTrack: freqTrack, tickrate: tickrate };
	}

	function phaseAt(pt, tTicks) {
		if (tTicks <= 0) return (tTicks / pt.tickrate) * evalTrack(pt.freqTrack, 0, pt.defFreq);
		var f = tTicks / PHASE_STEP;
		var i = Math.floor(f);
		var last = pt.table.length - 1;
		if (i >= last) {
			var tail = ((tTicks - last * PHASE_STEP) / pt.tickrate) * evalTrack(pt.freqTrack, tTicks, pt.defFreq);
			return pt.table[last] + tail;
		}
		return pt.table[i] + (pt.table[i + 1] - pt.table[i]) * (f - i);
	}

	// Плавный шум «ручной камеры»: сумма синусов с некратными частотами, своя для каждого канала.
	var SHAKE = {
		x: [1.0, 0.13, 2.31, 1.7, 4.73, 0.4],
		y: [0.93, 2.9, 2.07, 0.25, 5.11, 3.3],
		z: [1.11, 1.3, 2.53, 4.1, 3.97, 2.2],
		pitch: [1.07, 0.7, 2.19, 5.2, 4.41, 1.9],
		yaw: [0.97, 3.6, 1.89, 2.4, 4.97, 0.8],
		roll: [0.89, 4.4, 2.41, 1.1, 3.83, 5.9]
	};
	var SHAKE_SCALE = { x: 1, y: 1, z: 0.7, pitch: 0.35, yaw: 0.35, roll: 0.2 };

	function shakeOffsets(phase, amp) {
		var out = {};
		var TAU = Math.PI * 2;
		for (var c in SHAKE) {
			var q = SHAKE[c];
			var n = 0.5 * Math.sin(TAU * q[0] * phase + q[1]) + 0.3 * Math.sin(TAU * q[2] * phase + q[3]) + 0.2 * Math.sin(TAU * q[4] * phase + q[5]);
			out[c] = n * amp * SHAKE_SCALE[c];
		}
		return out;
	}

	root.CameraEval = {
		prepareTrack: prepareTrack,
		evalTrack: evalTrack,
		buildPhaseTable: buildPhaseTable,
		phaseAt: phaseAt,
		shakeOffsets: shakeOffsets,
		CHANNELS: CHANNELS,
		prepare: prepare,
		evaluatePrepared: evaluatePrepared,
		evalChannelPrepared: evalChannelPrepared,
		evaluate: function (keys, t, opts) {
			return evaluatePrepared(prepare(keys, opts), t);
		},
		slopes: slopes,
		range: range,
		unwrapAngle: unwrapAngle
	};
})(typeof globalThis !== 'undefined' ? globalThis : this);
