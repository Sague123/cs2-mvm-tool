// Проверки расчёта камеры (app/public/camera-eval.js). Запуск: node tools/test-camera-eval.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app', 'public', 'camera-eval.js');
vm.runInThisContext(fs.readFileSync(SRC, 'utf8'));
const C = globalThis.CameraEval;
const k = (t, x, yaw, extra={}) => ({ t, x, y: 0, z: 0, pitch: 0, yaw, roll: 0, fov: 90, ...extra });
let keys = [k(0, 0, 0), k(64, 100, 90), k(128, 100, 180), k(192, 0, 90)];
const p = C.prepare(keys);
let ok = true; const assert = (c, m) => { if (!c) { ok = false; console.log('FAIL', m); } };
assert(C.evaluatePrepared(p, -5).x === 0 && C.evaluatePrepared(p, 500).x === 0, 'края держат значения');
for (const kk of keys) assert(Math.abs(C.evaluatePrepared(p, kk.t).x - kk.x) < 1e-9, 'проходит через ключ ' + kk.t);
// непрерывность и гладкость
let prev = null, maxJump = 0;
for (let t = 0; t <= 192; t += 0.25) { const v = C.evaluatePrepared(p, t).x; if (prev !== null) maxJump = Math.max(maxJump, Math.abs(v - prev)); prev = v; }
assert(maxJump < 1, 'нет скачков, max шаг ' + maxJump.toFixed(3));
// монотонность yaw (без перелёта): 0 -> 90 -> 180 должен не превышать 180 между 64 и 128
let yawMax = -1e9; for (let t = 64; t <= 128; t += 0.5) yawMax = Math.max(yawMax, C.evaluatePrepared(p, t).yaw);
assert(yawMax <= 180 + 1e-9, 'yaw без перелёта ' + yawMax);
// hold / linear
keys = [k(0, 0, 0, { interp: 'hold' }), k(10, 10, 0, { interp: 'linear' }), k(20, 30, 0)];
const q = C.prepare(keys);
assert(C.evaluatePrepared(q, 9.9).x === 0, 'hold');
assert(Math.abs(C.evaluatePrepared(q, 15).x - 20) < 1e-9, 'linear');
// user tangent
keys = [k(0, 0, 0, { tan: { x: { mode: 'user', in: 0, out: 5 } } }), k(10, 10, 0)];
const r = C.prepare(keys);
assert(Math.abs(C.slopes(r.keys, 'x')[0].out - 5) < 1e-9, 'user тангент');
assert(C.unwrapAngle(350, 10) === -10 && C.unwrapAngle(-170, 170) === 190, 'unwrap');
// без перелёта при неравномерных ключах: x не выходит за соседние ключи
{
	const kk = [k(0, 0, 0), k(30, 100, 0), k(200, 120, 0), k(230, 400, 0)];
	const pp = C.prepare(kk);
	let bad = 0;
	for (let i = 0; i < kk.length - 1; i++)
		for (let t = kk[i].t; t <= kk[i + 1].t; t += 0.5) {
			const v = C.evaluatePrepared(pp, t).x;
			if (v < Math.min(kk[i].x, kk[i + 1].x) - 1e-6 || v > Math.max(kk[i].x, kk[i + 1].x) + 1e-6) bad++;
		}
	assert(bad === 0, 'позиция без перелёта между ключами');
}
// равномерная скорость: скорость по пути почти постоянна, концы совпадают с ключами
keys = [k(0, 0, 0), k(30, 100, 0), k(200, 120, 0), k(230, 400, 0)];
const cs = C.prepare(keys, { constantSpeed: true });
const speeds = [];
for (let t = 0; t < 230; t += 1) speeds.push(Math.abs(C.evaluatePrepared(cs, t + 1).x - C.evaluatePrepared(cs, t).x));
const avg = speeds.reduce((a, b) => a + b, 0) / speeds.length;
const dev = Math.max(...speeds.map((v) => Math.abs(v - avg))) / avg;
assert(dev < 0.05, 'равномерная скорость, отклонение ' + (dev * 100).toFixed(1) + '%');
assert(Math.abs(C.evaluatePrepared(cs, 0).x) < 1e-9 && Math.abs(C.evaluatePrepared(cs, 230).x - 400) < 1e-9, 'концы пути');
const plain = C.prepare(keys);
const sp2 = [];
for (let t = 0; t < 230; t += 1) sp2.push(Math.abs(C.evaluatePrepared(plain, t + 1).x - C.evaluatePrepared(plain, t).x));
assert(Math.max(...sp2) / Math.min(...sp2.filter((v) => v > 0)) > 3, 'без режима скорость неравномерная (контроль)');

// дорожки эффектов
{
	const tr = C.prepareTrack([{ t: 0, v: 1 }, { t: 64, v: 0.25, interp: 'linear' }, { t: 128, v: 0.25 }]);
	assert(C.evalTrack(tr, -10, 9) === 1 && C.evalTrack(tr, 200, 9) === 0.25, 'дорожка: края');
	assert(C.evalTrack(C.prepareTrack([]), 50, 9) === 9, 'дорожка без ключей = значение по умолчанию');
	// фаза: при постоянной частоте 2 Гц за 1 с (64 тика) — 2 оборота
	const pt = C.buildPhaseTable(C.prepareTrack([]), 2, 64, 6400);
	assert(Math.abs(C.phaseAt(pt, 64) - 2) < 1e-9 && Math.abs(C.phaseAt(pt, 6400 + 64) - 202) < 1e-9, 'фаза при постоянной частоте');
	// при смене частоты фаза непрерывна (нет скачков)
	const pf = C.buildPhaseTable(C.prepareTrack([{ t: 0, v: 1 }, { t: 640, v: 10 }]), 1, 64, 2000);
	let jump = 0;
	for (let t = 1; t < 1500; t += 0.5) jump = Math.max(jump, Math.abs(C.phaseAt(pf, t) - C.phaseAt(pf, t - 0.5)));
	assert(jump < 0.1, 'фаза без скачков, max шаг ' + jump.toFixed(4));
	// шум: ограничен амплитудой и детерминирован
	const a = C.shakeOffsets(12.34, 3);
	const b = C.shakeOffsets(12.34, 3);
	assert(JSON.stringify(a) === JSON.stringify(b) && Math.abs(a.x) <= 3 && Math.abs(a.pitch) <= 3 * 0.35, 'шейк детерминирован и в пределах');
	assert(Object.values(C.shakeOffsets(5, 0)).every((v) => v === 0), 'шейк 0 при силе 0');
}

console.log(ok ? 'camera-eval: все проверки пройдены' : 'есть ошибки');
process.exit(ok ? 0 : 1);
