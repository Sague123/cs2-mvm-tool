// Копирует app/public/camera-eval.js в hlae/bridge.js (между метками camera-eval),
// чтобы интерфейс и игра считали камеру одним и тем же кодом.
//
//   node tools/sync-camera-eval.mjs          — обновить bridge.js
//   node tools/sync-camera-eval.mjs --check  — только проверить (код выхода 1, если не совпадает)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'app', 'public', 'camera-eval.js');
const BRIDGE = path.join(ROOT, 'hlae', 'bridge.js');
const BEGIN = '\t// <camera-eval> — сгенерировано tools/sync-camera-eval.mjs из app/public/camera-eval.js, не редактировать\n';
const END = '\t// </camera-eval>\n';

const src = fs.readFileSync(SRC, 'utf8');
const indented = src
	.split('\n')
	.map((l) => (l.length ? '\t' + l : l))
	.join('\n')
	.replace(/\n*$/, '\n');
const bridge = fs.readFileSync(BRIDGE, 'utf8');
const i = bridge.indexOf(BEGIN);
const j = bridge.indexOf(END);
if (i < 0 || j < 0 || j < i) {
	console.error('В bridge.js нет меток <camera-eval> … </camera-eval>');
	process.exit(2);
}
const updated = bridge.slice(0, i + BEGIN.length) + indented + bridge.slice(j);
if (process.argv.includes('--check')) {
	if (updated !== bridge) {
		console.error('hlae/bridge.js не совпадает с app/public/camera-eval.js — выполните: node tools/sync-camera-eval.mjs');
		process.exit(1);
	}
	console.log('camera-eval: bridge.js синхронизирован');
} else {
	fs.writeFileSync(BRIDGE, updated);
	console.log(updated === bridge ? 'camera-eval: без изменений' : 'camera-eval: bridge.js обновлён');
}
