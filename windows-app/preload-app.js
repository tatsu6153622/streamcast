const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ScApp', {
    api: (method, apiPath, body = null, headers = null) => ipcRenderer.invoke('app:api', { method, path: apiPath, body, headers }),
    testConnection: (url) => ipcRenderer.invoke('app:test-connection', url),
    // ローカル 127.0.0.1 ストリーム＆画像プロキシ (Sec-Fetch-Site・認証サムネイル問題を根本解決)
    getProxyBase: () => ipcRenderer.invoke('app:get-proxy-base'),
    prepareStreamProxy: (streamHeaders, upstreamUrl) => ipcRenderer.invoke('app:prepare-stream-proxy', { streamHeaders, upstreamUrl }),
    proxyUrl: (upstreamUrl) => ipcRenderer.invoke('app:proxy-url', upstreamUrl),
    // アプリバージョン・自動アップデート
    getVersion: () => ipcRenderer.invoke('app:get-version'),
    checkUpdate: () => ipcRenderer.invoke('app:check-update'),
    downloadAndInstallUpdate: (payload) => ipcRenderer.invoke('app:download-and-install-update', payload),
    onUpdateProgress: (cb) => ipcRenderer.on('app:update-progress', (_e, p) => cb(p)),
    getConfig: () => ipcRenderer.invoke('desktop:get-config'),
    saveConfig: (cfg) => ipcRenderer.invoke('desktop:save-config', cfg),
    // ネイティブファイル選択＆動画アップロード (Studio用)
    pickVideoFile: () => ipcRenderer.invoke('studio:pick-video'),
    uploadVideoFile: (payload) => ipcRenderer.invoke('studio:upload-video', payload),
    onUploadProgress: (cb) => ipcRenderer.on('studio:upload-progress', (_e, p) => cb(p)),
    // audio.m4a バックグラウンド音声
    startBgAudio: (payload) => ipcRenderer.invoke('desktop:start-bg-audio', payload),
    audioToggle: () => ipcRenderer.send('shell:audio-toggle'),
    audioStop: () => ipcRenderer.send('shell:audio-stop'),
    audioSeek: (sec) => ipcRenderer.send('shell:audio-seek', sec),
    audioVolume: (vol) => ipcRenderer.send('shell:audio-volume', vol),
    // PC オフライン保存・再生
    offlineList: () => ipcRenderer.invoke('offline:list'),
    offlineDownload: (payload) => ipcRenderer.invoke('offline:download', payload),
    offlineDelete: (videoId) => ipcRenderer.invoke('offline:delete', videoId),
    offlineClearAll: () => ipcRenderer.invoke('offline:clear-all'),
    offlineGetPaths: (videoId) => ipcRenderer.invoke('offline:get-paths', videoId),
    onOfflineUpdated: (cb) => ipcRenderer.on('offline:updated', (_e, list) => cb(list)),
    // ウィンドウ・TVモード制御・Node WS TVレシーバー (Origin: file:// 403回避)
    copyText: (txt) => ipcRenderer.send('app:copy-text', txt),
    openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
    consumePendingDeepLink: () => ipcRenderer.invoke('app:consume-deep-link'),
    onDeepLink: (cb) => ipcRenderer.on('app:deep-link', (_e, url) => cb(url)),
    toggleMini: () => ipcRenderer.send('desktop:toggle-mini'),
    setFullscreen: (flag) => ipcRenderer.send('desktop:set-fullscreen', Boolean(flag)),
    getTvDeviceInfo: () => ipcRenderer.invoke('desktop:get-tv-device-info'),
    tvWsStart: () => ipcRenderer.invoke('tv:ws-start'),
    tvWsStop: () => ipcRenderer.send('tv:ws-stop'),
    tvWsPublishState: (st) => ipcRenderer.send('tv:ws-state', st),
    onTvPinState: (cb) => ipcRenderer.on('tv:pin-state', (_e, d) => cb(d)),
    onTvCommand: (cb) => ipcRenderer.on('tv:command', (_e, m) => cb(m)),
    // Watch Party (Node WS ブリッジ + ローカルQR生成)
    wpConnect: () => ipcRenderer.invoke('wp:connect'),
    wpSend: (msg) => ipcRenderer.send('wp:send', msg),
    wpDisconnect: () => ipcRenderer.send('wp:disconnect'),
    wpMakeQr: (text) => ipcRenderer.invoke('wp:make-qr', text),
    onWpEvent: (cb) => ipcRenderer.on('wp:event', (_e, ev) => cb(ev)),
    // Windows Hello 生体認証 & システムブラウザ Google ログイン
    authBioStatus: () => ipcRenderer.invoke('auth:bio-status'),
    authBioRegister: (payload) => ipcRenderer.invoke('auth:bio-register', payload),
    authBioUnregister: () => ipcRenderer.invoke('auth:bio-unregister'),
    authBioLogin: () => ipcRenderer.invoke('auth:bio-login'),
    authGoogleLogin: () => ipcRenderer.invoke('auth:google-login'),
    winMinimize: () => ipcRenderer.send('win:minimize'),
    winToggleMax: () => ipcRenderer.send('win:toggle-max'),
    winClose: () => ipcRenderer.send('win:close'),
    onAudioState: (cb) => ipcRenderer.on('shell:audio-state', (_e, st) => cb(st)),
    onConfigUpdated: (cb) => ipcRenderer.on('app:config-updated', (_e, cfg) => cb(cfg)),
    onMiniChanged: (cb) => ipcRenderer.on('app:mini-changed', (_e, mini) => cb(mini)),
    onToggleTvMode: (cb) => ipcRenderer.on('app:toggle-tv-mode', () => cb()),
    onOpenSettingsView: (cb) => ipcRenderer.on('app:open-settings-view', () => cb()),
    onStopVideoOnHide: (cb) => ipcRenderer.on('app:stop-video-on-hide', () => cb())
});
