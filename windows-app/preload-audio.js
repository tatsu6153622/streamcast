const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ScBgAudioIpc', {
    onPlay: (cb) => ipcRenderer.on('bg-audio-play', (_e, data) => cb(data)),
    onToggle: (cb) => ipcRenderer.on('bg-audio-toggle', () => cb()),
    onSetPlaying: (cb) => ipcRenderer.on('bg-audio-set-playing', (_e, playing) => cb(Boolean(playing))),
    onStop: (cb) => ipcRenderer.on('bg-audio-stop', () => cb()),
    onSeek: (cb) => ipcRenderer.on('bg-audio-seek', (_e, sec) => cb(sec)),
    onRate: (cb) => ipcRenderer.on('bg-audio-rate', (_e, rate) => cb(rate)),
    onVolume: (cb) => ipcRenderer.on('bg-audio-volume', (_e, vol) => cb(vol)),
    onDspUpdate: (cb) => ipcRenderer.on('bg-audio-dsp-update', (_e, cfg) => cb(cfg)),
    sendState: (st) => ipcRenderer.send('bg-audio-state', st)
});
