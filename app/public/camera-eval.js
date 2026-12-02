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
				// внутри — Catmull-Rom; для углов и FOV — без перелёта (монотонно).
				var m = 0;
				if (dPrev !== null && dNext !== null) {
					m = (ks[i + 1][ch] - ks[i - 1][ch]) / Math.max(1e-6, ks[i + 1].t - ks[i - 1].t);
					if (!POSITION[ch]) {
						if (sign(dPrev) !== sign(dNext) || dPrev === 0 || dNext === 0) m = 0;
						else m = sign(m) * Math.min(Math.abs(m), 3 * Math.abs(dPrev), 3 * Math.abs(dNext));
					}
				}
				res[i] = { in: m, out: m };
			}
		}
		return res;
	}

	function prepare(keys) {
		var ks = sortKeys(keys || []);
		var sl = {};
		for (var c = 0; c < CHANNELS.length; c++) sl[CHANNELS[c]] = slopes(ks, CHANNELS[c]);
		return { keys: ks, slopes: sl };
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

	root.CameraEval = {
		CHANNELS: CHANNELS,
		prepare: prepare,
		evaluatePrepared: evaluatePrepared,
		evalChannelPrepared: evalChannelPrepared,
		evaluate: function (keys, t) {
			return evaluatePrepared(prepare(keys), t);
		},
		slopes: slopes,
		range: range,
		unwrapAngle: unwrapAngle
	};
})(typeof globalThis !== 'undefined' ? globalThis : this);
