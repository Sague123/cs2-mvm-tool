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
console.log(ok ? 'camera-eval: все проверки пройдены' : 'есть ошибки');
process.exit(ok ? 0 : 1);
