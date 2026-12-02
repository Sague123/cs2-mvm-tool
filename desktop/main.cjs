// cs2-mvm-tool — десктоп-окно поверх CS2.
// - запускает сервер (app/server.js) встроенным Node из Electron, если он ещё не запущен
// - главное окно и вынесенные панели могут держаться поверх игры (CS2 — в режиме
//   «Полноэкранный в окне» / borderless; поверх эксклюзивного полноэкранного окна нельзя)
// - компактный режим: маленькое окно внизу экрана только с таймлайном
// - глобальные клавиши: Ctrl+Shift+O поверх игры, Ctrl+Shift+M скрыть/показать, Ctrl+Shift+C компакт
'use strict';

const { app, BrowserWindow, globalShortcut, ipcMain, Menu, screen, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 31337;
const ORIGIN = `http://${HOST}:${PORT}`;
const APP_DIR = path.resolve(__dirname, '..', 'app');
const SERVER_JS = path.join(APP_DIR, 'server.js');
const TOP_LEVEL = 'screen-saver'; // выше окон игры в режиме borderless
const BG = '#14161a';

if (!app.requestSingleInstanceLock()) {
	app.quit();
	process.exit(0);
}

// -------------------------------------------------------------------------
// Настройки окна (запоминаются между запусками)
// -------------------------------------------------------------------------
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'desktop.json');
const settings = {
	top: true,
	opacity: 1,
	compact: false,
	bounds: null,
	compactBounds: null
};
function loadSettings() {
	try {
		Object.assign(settings, JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')));
	} catch {
		// первый запуск
	}
	settings.opacity = clamp(Number(settings.opacity) || 1, 0.3, 1);
}
let saveTimer = null;
function saveSettings() {
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => {
		try {
			fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
			fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(settings, null, '\t'));
		} catch (e) {
			console.error('Не удалось сохранить настройки окна:', e.message);
		}
	}, 300);
}
function clamp(v, a, b) {
	return Math.min(b, Math.max(a, v));
}

// -------------------------------------------------------------------------
// Сервер
// -------------------------------------------------------------------------
let serverProc = null;

function ping() {
	return new Promise((resolve) => {
		const req = http.get(`${ORIGIN}/`, { timeout: 800 }, (res) => {
			res.resume();
			resolve(res.statusCode === 200);
		});
		req.on('error', () => resolve(false));
		req.on('timeout', () => {
			req.destroy();
			resolve(false);
		});
	});
}

async function ensureServer() {
	if (await ping()) {
		console.log(`Сервер уже запущен: ${ORIGIN}`);
		return true;
	}
	if (!fs.existsSync(path.join(APP_DIR, 'node_modules'))) {
		console.error('Нет app/node_modules — выполните npm install в папке app (или запустите start-desktop.bat).');
	}
	// Встроенный Node из Electron — отдельная установка Node.js не нужна.
	serverProc = spawn(process.execPath, [SERVER_JS], {
		cwd: APP_DIR,
		// MVM_EXIT_WITH_PARENT: сервер завершится, когда закроется stdin (окно убито / упало)
		env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOST, PORT: String(PORT), MVM_EXIT_WITH_PARENT: '1' },
		stdio: ['pipe', 'pipe', 'pipe'],
		windowsHide: true
	});
	const logFile = fs.createWriteStream(path.join(app.getPath('userData'), 'server.log'), { flags: 'w' });
	for (const s of [serverProc.stdout, serverProc.stderr]) {
		s.on('data', (d) => {
			process.stdout.write(d);
			logFile.write(d);
		});
	}
	serverProc.on('exit', (code) => {
		console.log(`Сервер завершился (код ${code})`);
		serverProc = null;
	});
	for (let i = 0; i < 60; i++) {
		if (await ping()) return true;
		if (!serverProc) break;
		await new Promise((r) => setTimeout(r, 250));
	}
	return false;
}

function stopServer() {
	if (serverProc) {
		serverProc.kill();
		serverProc = null;
	}
}

// -------------------------------------------------------------------------
// Окна
// -------------------------------------------------------------------------
let main = null;
const popouts = new Set();

function allWindows() {
	return [main, ...popouts].filter((w) => w && !w.isDestroyed());
}

function applyTop(w) {
	if (settings.top) w.setAlwaysOnTop(true, TOP_LEVEL);
	else w.setAlwaysOnTop(false);
}

function applyWindowState() {
	for (const w of allWindows()) {
		applyTop(w);
		w.setOpacity(settings.opacity);
	}
}

function publicState() {
	return {
		top: settings.top,
		opacity: settings.opacity,
		compact: settings.compact,
		popouts: popouts.size,
		platform: process.platform,
		// для автотестов: MVM_DESKTOP_DEBUG=1
		windows: process.env.MVM_DESKTOP_DEBUG
			? allWindows().map((w) => ({ top: w.isAlwaysOnTop(), visible: w.isVisible(), bounds: w.getBounds() }))
			: undefined
	};
}

function broadcast() {
	if (main && !main.isDestroyed()) main.webContents.send('desktop:state', publicState());
}

function compactDefaultBounds() {
	const wa = screen.getPrimaryDisplay().workArea;
	const width = Math.min(1100, wa.width - 40);
	const height = 340;
	return { x: wa.x + Math.round((wa.width - width) / 2), y: wa.y + wa.height - height - 20, width, height };
}

// Границы видимы хотя бы на одном мониторе — иначе окно потеряется за краем.
function visibleBounds(b) {
	if (!b) return null;
	const ok = screen.getAllDisplays().some((d) => {
		const a = d.workArea;
		return b.x + 80 > a.x && b.x < a.x + a.width - 80 && b.y + 40 > a.y && b.y < a.y + a.height - 40;
	});
	return ok ? b : null;
}

function rememberBounds() {
	if (!main || main.isDestroyed() || main.isMinimized() || main.isMaximized()) return;
	if (settings.compact) settings.compactBounds = main.getBounds();
	else settings.bounds = main.getBounds();
	saveSettings();
}

function setCompact(on) {
	if (!main || settings.compact === on) return;
	rememberBounds();
	settings.compact = on;
	if (main.isMaximized()) main.unmaximize();
	const b = on ? visibleBounds(settings.compactBounds) || compactDefaultBounds() : visibleBounds(settings.bounds);
	if (b) main.setBounds(b);
	else if (!on) {
		main.setSize(1600, 1000);
		main.center();
	}
	saveSettings();
	broadcast();
}

function setTop(on) {
	settings.top = on;
	applyWindowState();
	saveSettings();
	broadcast();
}

function setOpacity(v) {
	settings.opacity = clamp(Number(v) || 1, 0.3, 1);
	applyWindowState();
	saveSettings();
	broadcast();
}

let hiddenAll = false;
function toggleAll() {
	const wins = allWindows();
	if (!hiddenAll && wins.some((w) => w.isVisible() && !w.isMinimized())) {
		for (const w of wins) w.hide();
		hiddenAll = true;
	} else {
		for (const w of wins) w.showInactive();
		if (main) main.show();
		hiddenAll = false;
	}
}

function hideMain() {
	// Оставить только вынесенные панели. Если их нет — просто свернуть.
	if (!main) return;
	if (popouts.size === 0) main.minimize();
	else main.hide();
}

function createMain() {
	const b = settings.compact
		? visibleBounds(settings.compactBounds) || compactDefaultBounds()
		: visibleBounds(settings.bounds) || { width: 1600, height: 1000 };
	main = new BrowserWindow({
		...b,
		minWidth: 520,
		minHeight: 200,
		title: 'CS2 MVM',
		backgroundColor: BG,
		autoHideMenuBar: true,
		show: false,
		webPreferences: {
			preload: path.join(__dirname, 'preload.cjs'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			// таймлайн и камера должны обновляться, даже когда окно не в фокусе / свёрнуто
			backgroundThrottling: false
		}
	});
	applyTop(main);
	main.setOpacity(settings.opacity);

	main.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith(ORIGIN)) {
			// Вынесенная панель dockview: то же происхождение, отдельное окно поверх игры.
			return {
				action: 'allow',
				overrideBrowserWindowOptions: {
					title: 'CS2 MVM — панель',
					backgroundColor: BG,
					autoHideMenuBar: true,
					alwaysOnTop: settings.top,
					// sandbox как у главного окна — иначе Electron создаст окно в другом процессе
					// и window.open вернёт null (dockview не сможет перенести туда панель)
					webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false }
				}
			};
		}
		shell.openExternal(url);
		return { action: 'deny' };
	});
	main.webContents.on('did-create-window', (w) => {
		popouts.add(w);
		applyTop(w);
		w.setOpacity(settings.opacity);
		w.setMenuBarVisibility(false);
		w.on('closed', () => {
			popouts.delete(w);
			broadcast();
		});
		broadcast();
	});
	main.webContents.on('will-navigate', (e, url) => {
		if (!url.startsWith(ORIGIN)) {
			e.preventDefault();
			shell.openExternal(url);
		}
	});

	main.on('resize', rememberBounds);
	main.on('move', rememberBounds);
	main.on('show', () => (hiddenAll = false));
	main.on('closed', () => {
		main = null;
		for (const w of [...popouts]) if (!w.isDestroyed()) w.close();
	});
	main.once('ready-to-show', () => main.show());
	loadUi();
}

async function loadUi() {
	for (let i = 0; i < 40 && main; i++) {
		try {
			await main.loadURL(`${ORIGIN}/`);
			return;
		} catch {
			await new Promise((r) => setTimeout(r, 500));
		}
	}
	if (main) {
		main.loadURL(
			'data:text/html;charset=utf-8,' +
				encodeURIComponent(
					`<body style="background:${BG};color:#ddd;font:14px sans-serif;padding:24px">` +
						`<h3>Сервер не запустился</h3><p>Проверьте, что в папке app выполнен <code>npm install</code>. ` +
						`Лог: ${path.join(app.getPath('userData'), 'server.log')}</p></body>`
				)
		);
		main.show();
	}
}

function registerShortcuts() {
	const keys = {
		'CommandOrControl+Shift+O': () => setTop(!settings.top),
		'CommandOrControl+Shift+M': toggleAll,
		'CommandOrControl+Shift+C': () => setCompact(!settings.compact)
	};
	for (const [acc, fn] of Object.entries(keys)) {
		if (!globalShortcut.register(acc, fn)) console.warn(`Клавиша ${acc} занята другой программой`);
	}
}

// -------------------------------------------------------------------------
// IPC
// -------------------------------------------------------------------------
ipcMain.handle('desktop:get', () => publicState());
ipcMain.on('desktop:top', (_e, on) => setTop(!!on));
ipcMain.on('desktop:opacity', (_e, v) => setOpacity(v));
ipcMain.on('desktop:compact', (_e, on) => setCompact(!!on));
ipcMain.on('desktop:hideAll', () => {
	hiddenAll = false;
	toggleAll();
});
ipcMain.on('desktop:hideMain', hideMain);

// -------------------------------------------------------------------------
// Запуск
// -------------------------------------------------------------------------
app.on('second-instance', () => {
	if (!main) return;
	for (const w of allWindows()) w.showInactive();
	if (main.isMinimized()) main.restore();
	main.show();
	main.focus();
});

app.whenReady().then(async () => {
	loadSettings();
	Menu.setApplicationMenu(null);
	const ok = await ensureServer();
	if (!ok) console.error('Сервер не отвечает');
	createMain();
	registerShortcuts();
});

app.on('will-quit', () => {
	globalShortcut.unregisterAll();
	stopServer();
});
app.on('window-all-closed', () => app.quit());
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.quit());
