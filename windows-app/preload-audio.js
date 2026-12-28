const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ScBgAudioIpc', {
    onPlay: (cb) => ipcRenderer.on('bg-audio-play', (_e, data) => cb(data)),
    onToggle: (cb) => ipcRenderer.on('bg-audio-toggle', () => cb()),
    onStop: (cb) => ipcRenderer.on('bg-audio-stop', () => cb()),
    onSeek: (cb) => ipcRenderer.on('bg-audio-seek', (_e, sec) => cb(sec)),
    onVolume: (cb) => ipcRenderer.on('bg-audio-volume', (_e, vol) => cb(vol)),
    sendState: (st) => ipcRenderer.send('bg-audio-state', st)
});
