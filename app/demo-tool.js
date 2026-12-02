// Запуск утилиты tools/demo-tool (Rust) из сервера.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXE = process.platform === 'win32' ? 'demo-tool.exe' : 'demo-tool';

export function demoToolPath() {
	if (process.env.DEMO_TOOL) return process.env.DEMO_TOOL;
	return path.join(APP_DIR, '..', 'tools', 'demo-tool', 'target', 'release', EXE);
}

export function demoToolAvailable() {
	try {
		fs.accessSync(demoToolPath(), fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function run(args) {
	return new Promise((resolve, reject) => {
		if (!demoToolAvailable()) {
			reject(
				new Error(
					`demo-tool не найден: ${demoToolPath()}. Соберите его: cd tools/demo-tool && cargo build --release`
				)
			);
			return;
		}
		execFile(demoToolPath(), args, { maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
			if (err) {
				const msg = (stderr || '').split('\n').find((l) => l.startsWith('ошибка:')) || stderr || err.message;
				reject(new Error(msg.replace(/^ошибка:\s*/, '').trim()));
				return;
			}
			resolve({ stdout, stderr });
		});
	});
}

function checkDemoPath(p) {
	if (typeof p !== 'string' || !p.trim()) throw new Error('не указан путь к демке');
	const full = path.resolve(p.trim());
	if (!full.toLowerCase().endsWith('.dem')) throw new Error('нужен файл .dem');
	if (!fs.existsSync(full)) throw new Error(`файл не найден: ${full}`);
	return full;
}

export async function loadTimeline(demoPath) {
	const full = checkDemoPath(demoPath);
	const { stdout } = await run(['events', full]);
	const t = JSON.parse(stdout);
	return { ...t, path: full };
}

export async function listSkins(demoPath) {
	const full = checkDemoPath(demoPath);
	const { stdout } = await run(['skins', full, '--json']);
	return { path: full, items: JSON.parse(stdout) };
}

let kitsCache = null;
export async function allKits() {
	if (kitsCache) return kitsCache;
	const { stdout } = await run(['kits', '', '--json']);
	kitsCache = JSON.parse(stdout);
	return kitsCache;
}

export async function patchSkins(demoPath, rules, outputPath) {
	const full = checkDemoPath(demoPath);
	if (!Array.isArray(rules) || rules.length === 0) throw new Error('нет правил');
	const rulesFile = path.join(os.tmpdir(), `cs2mvm-rules-${process.pid}-${Date.now()}.json`);
	fs.writeFileSync(rulesFile, JSON.stringify({ rules }));
	try {
		const args = ['patch', full, rulesFile, '--json'];
		if (outputPath) args.push('-o', path.resolve(outputPath));
		const { stdout } = await run(args);
		const line = stdout.trim().split('\n').pop();
		return JSON.parse(line);
	} finally {
		fs.rmSync(rulesFile, { force: true });
	}
}
