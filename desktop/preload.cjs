// Мост между окном интерфейса и Electron: только нужные функции, без доступа к Node.
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mvmDesktop', {
	getState: () => ipcRenderer.invoke('desktop:get'),
	setTop: (on) => ipcRenderer.send('desktop:top', !!on),
	setOpacity: (v) => ipcRenderer.send('desktop:opacity', Number(v)),
	setCompact: (on) => ipcRenderer.send('desktop:compact', !!on),
	hideAll: () => ipcRenderer.send('desktop:hideAll'),
	hideMain: () => ipcRenderer.send('desktop:hideMain'),
	onState: (cb) => {
		const fn = (_e, s) => cb(s);
		ipcRenderer.on('desktop:state', fn);
		return () => ipcRenderer.removeListener('desktop:state', fn);
	}
});
