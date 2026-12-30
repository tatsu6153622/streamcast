const { app, BrowserWindow, ipcMain, Menu, Tray, globalShortcut, nativeImage, clipboard, dialog, shell, safeStorage, screen, desktopCapturer, Notification } = require('electron');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const WebSocket = require('ws');
let QRCode = null;
try { QRCode = require('qrcode'); } catch (e) { console.error('[StreamCast] qrcode load failed:', e && e.message); }

const APP_UA = 'StreamCastDesktop/2.0.0';
const PROXY_SECRET = crypto.randomBytes(16).toString('hex');

const DEFAULT_CONFIG = {
    serverUrl: 'https://marumaru.tailbef534.ts.net',
    authToken: '',
    cachedUser: null,
    remoteTargetDeviceId: '',
    remoteGrantToken: '',
    tvDeviceId: '',
    startInTvMode: false,
    minimizeToTray: false,
    maxQualityHeight: 0,
    defaultSpeed: 1.0,
    seekSeconds: 10,
    autoPlayNext: true,
    autoSkipIntro: false,
    defaultSubtitles: true,
    offlineQuality: '720p',
    alwaysOnTop: false,
    notifySound: true
};

let mainWin = null;
let bgAudioWin = null;
let tray = null;
let isQuitting = false;
let pendingDeepLinkUrl = '';
let isMiniPiPMode = false;
let savedPreMiniBounds = null;
let savedPreMiniMaximized = false;

function extractDeepLinkFromArgv(argv) {
    if (!Array.isArray(argv)) return '';
    for (const arg of argv) {
        const s = String(arg || '').trim().replace(/^["']|["']$/g, '');
        if (/^streamcast:\/\//i.test(s)) return s;
    }
    return '';
}

function bringMainWindowToFront() {
    if (!mainWin || mainWin.isDestroyed()) return;
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    const wasTop = mainWin.isAlwaysOnTop();
    if (!wasTop) {
        try {
            mainWin.setAlwaysOnTop(true);
            mainWin.focus();
            setTimeout(() => {
                if (mainWin && !mainWin.isDestroyed()) mainWin.setAlwaysOnTop(false);
            }, 180);
        } catch {
            mainWin.focus();
        }
    } else {
        mainWin.focus();
    }
}

function dispatchDeepLinkToRenderer(rawUrl) {
    const u = String(rawUrl || '').trim();
    if (!u) return;
    pendingDeepLinkUrl = u;
    if (mainWin && !mainWin.isDestroyed() && !mainWin.webContents.isLoading()) {
        pendingDeepLinkUrl = '';
        mainWin.webContents.send('app:deep-link', u);
    }
}

pendingDeepLinkUrl = extractDeepLinkFromArgv(process.argv);

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', (_ev, argv) => {
        bringMainWindowToFront();
        const dl = extractDeepLinkFromArgv(argv);
        if (dl) dispatchDeepLinkToRenderer(dl);
    });
}

// Node側 TVレシーバー WebSocket (Origin: file:// を送らずサーバーのセキュリティチェックを正規通過)
let tvWs = null;
let tvWsActive = false;
let tvWsPingTimer = null;
let tvWsReconnTimer = null;
let tvWsCurrentPin = '------';

let wpWs = null;
let wpWsActive = false;
let wpWsReconnTimer = null;
let wpWsReconnAttempts = 0;

let streamProxyServer = null;
let streamProxyPort = 0;
let activeStreamHeaders = {};
let activeAudioHeaders = {};
let currentBgAudio = {
    active: false, playing: false, videoId: '', title: '', artist: '',
    thumbnailUrl: '', currentTime: 0, duration: 0, volume: 1
};

function configPath() {
    return path.join(app.getPath('userData'), 'streamcast-desktop-config.json');
}

function offlineBaseDir() {
    const dir = path.join(app.getPath('userData'), 'offline');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function offlineIndexPath() {
    return path.join(offlineBaseDir(), 'index.json');
}

function loadOfflineIndex() {
    try { return JSON.parse(fs.readFileSync(offlineIndexPath(), 'utf8')) || []; } catch { return []; }
}

function saveOfflineIndex(items) {
    fs.writeFileSync(offlineIndexPath(), JSON.stringify(items, null, 2), 'utf8');
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('offline:updated', items);
}

function upsertOfflineItem(item) {
    const list = loadOfflineIndex().filter(x => x.videoId !== item.videoId);
    list.unshift(item);
    saveOfflineIndex(list);
}

function cleanToken(tok) {
    const t = String(tok || '').trim();
    return (!t || t === 'cookie-session' || t === 'cookie' || t === 'null' || t === 'undefined') ? '' : t;
}

function compareSemver(a, b) {
    const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) > (pb[i] || 0)) return 1;
        if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    }
    return 0;
}

function loadConfig() {
    try {
        const raw = fs.readFileSync(configPath(), 'utf8');
        const parsed = { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
        parsed.authToken = cleanToken(parsed.authToken);
        return parsed;
    } catch {
        return { ...DEFAULT_CONFIG };
    }
}

function saveConfig(cfg) {
    const merged = { ...loadConfig(), ...cfg };
    merged.authToken = cleanToken(merged.authToken);
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(merged, null, 2), 'utf8');
    return merged;
}

const APP_SESSION_ID = 'winsess_' + crypto.randomBytes(6).toString('hex');

function getOrCreateWinDeviceId(cfg) {
    const cur = cfg && String(cfg.desktopDeviceId || '').trim();
    if (cur) return cur;
    const created = 'win_' + crypto.randomBytes(6).toString('hex');
    try { saveConfig({ desktopDeviceId: created }); } catch {}
    return created;
}

function authHeaders(cfg, extra = {}) {
    const devId = getOrCreateWinDeviceId(cfg);
    const h = {
        'User-Agent': APP_UA,
        'X-SC-Client': 'native_app',
        'X-SC-Device-Id': devId,
        'X-SC-Session-Id': APP_SESSION_ID,
        ...extra
    };
    const tok = cleanToken(cfg.authToken);
    if (tok) {
        h['Authorization'] = `Bearer ${tok}`;
        const existingCookie = String(h['Cookie'] || h['cookie'] || '').trim();
        delete h['cookie'];
        h['Cookie'] = existingCookie ? `${existingCookie}; sc_auth=${tok}` : `sc_auth=${tok}`;
    }
    return h;
}

function extractScAuthCookie(setCookieHeaders) {
    const arr = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
    for (const sc of arr) {
        const m = String(sc).match(/(?:^|;\s*)sc_auth=([^;]+)/);
        if (m && m[1]) {
            try { return decodeURIComponent(m[1]).trim(); } catch { return m[1].trim(); }
        }
    }
    return '';
}

function fetchJson(urlStr, method = 'GET', headers = {}, bodyObj = null) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const mod = u.protocol === 'https:' ? https : http;
        const payload = bodyObj !== null && bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
        const req = mod.request({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method,
            headers: {
                'User-Agent': APP_UA,
                ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
                ...headers
            }
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let data = raw;
                try { data = JSON.parse(raw); } catch {}
                resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: res.headers, data });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function downloadFileToDisk(urlStr, headers, destPath, onProgress) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.get({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            headers: { 'User-Agent': APP_UA, ...headers }
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                return downloadFileToDisk(new URL(res.headers.location, urlStr).toString(), headers, destPath, onProgress).then(resolve, reject);
            }
            if (res.statusCode < 200 || res.statusCode >= 300) {
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode}`));
            }
            const total = Number(res.headers['content-length'] || 0);
            const tmp = `${destPath}.part`;
            const ws = fs.createWriteStream(tmp);
            let readBytes = 0;
            res.on('data', (chunk) => {
                readBytes += chunk.length;
                if (onProgress) onProgress(readBytes, total);
            });
            res.pipe(ws);
            ws.on('finish', () => {
                ws.close(() => {
                    if (readBytes <= 0) {
                        try { fs.unlinkSync(tmp); } catch {}
                        return reject(new Error('0バイトのデータでした'));
                    }
                    try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
                    fs.renameSync(tmp, destPath);
                    resolve(readBytes);
                });
            });
            ws.on('error', (err) => { try { fs.unlinkSync(tmp); } catch {} reject(err); });
        });
        req.on('error', reject);
    });
}

/**
 * ローカル 127.0.0.1 専用ストリームエンジンプロキシ
 * Electron (file://) からの Sec-Fetch-Site: cross-site を一切送らず、
 * playback-bundle と完全一致する User-Agent + StreamGuard native_app ヘッダーで
 * HLS (.m3u8 / .ts / .m4s)・字幕 (.vtt)・音声 (audio.m4a)・ライブHLSを安定配信します。
 */
function startLocalStreamProxy() {
    return new Promise((resolve) => {
        if (streamProxyServer && streamProxyPort > 0) return resolve(streamProxyPort);
        streamProxyServer = http.createServer((req, res) => {
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Headers', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
            if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

            const videoPrefix = `/p/${PROXY_SECRET}`;
            const audioPrefix = `/a/${PROXY_SECRET}`;
            let isAudio = false;
            let upstreamPath = '';
            if (req.url.startsWith(videoPrefix)) {
                upstreamPath = req.url.slice(videoPrefix.length);
            } else if (req.url.startsWith(audioPrefix)) {
                isAudio = true;
                upstreamPath = req.url.slice(audioPrefix.length);
            } else {
                res.writeHead(403); res.end('Forbidden'); return;
            }

            const cfg = loadConfig();
            let initialUrl;
            try { initialUrl = new URL(upstreamPath, cfg.serverUrl); } catch { res.writeHead(400); res.end(); return; }

            const isStaticImage = /\.(?:jpg|jpeg|png|webp|gif|svg|ico)$/i.test(initialUrl.pathname)
                || /^\/video\/(?:uploads\/|default_thumb\.jpg)/i.test(initialUrl.pathname);

            let activeUpReq = null;
            let clientAborted = false;
            res.on('close', () => {
                if (!res.writableEnded) {
                    clientAborted = true;
                    try { if (activeUpReq) activeUpReq.destroy(); } catch {}
                }
            });

            const forward = (targetUrl, hopsLeft, triedThumbFallback, retriesLeft = 1, forceClose = false) => {
                if (clientAborted || res.writableEnded || res.destroyed) return;
                const mod = targetUrl.protocol === 'https:' ? https : http;
                // 画像・サムネイルには動画再生用の X-SC-Stream-Key 等を付与しない（別動画キーによる403/不整合を防止）
                const extraHdrs = isStaticImage ? {} : (isAudio ? activeAudioHeaders : activeStreamHeaders);
                const upHdrs = authHeaders(cfg, extraHdrs);
                if (req.headers.range && !isStaticImage) upHdrs['Range'] = req.headers.range;
                if (forceClose) upHdrs['Connection'] = 'close';

                const upReq = mod.request({
                    hostname: targetUrl.hostname,
                    port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
                    path: targetUrl.pathname + targetUrl.search,
                    method: req.method,
                    headers: upHdrs,
                    family: 4,
                    timeout: isStaticImage ? 12000 : 30000
                }, (upRes) => {
                    if (clientAborted || res.writableEnded || res.destroyed) {
                        upRes.resume();
                        return;
                    }
                    const code = upRes.statusCode || 502;
                    // 301/302/307/308 リダイレクト追従
                    if ([301, 302, 307, 308].includes(code) && upRes.headers.location && hopsLeft > 0) {
                        upRes.resume();
                        try {
                            const nextUrl = new URL(upRes.headers.location, targetUrl);
                            return forward(nextUrl, hopsLeft - 1, triedThumbFallback, retriesLeft, false);
                        } catch {}
                    }
                    // thumb_sm.webp が未生成(404)の場合は自動で thumbnail.jpg へフォールバック
                    if (isStaticImage && code === 404 && !triedThumbFallback && /\/thumb_sm\.webp$/i.test(targetUrl.pathname)) {
                        upRes.resume();
                        try {
                            const fbUrl = new URL(targetUrl.href);
                            fbUrl.pathname = fbUrl.pathname.replace(/\/thumb_sm\.webp$/i, '/thumbnail.jpg');
                            return forward(fbUrl, hopsLeft, true, retriesLeft, false);
                        } catch {}
                    }
                    const outHdrs = { ...upRes.headers, 'access-control-allow-origin': '*' };
                    delete outHdrs['set-cookie'];
                    delete outHdrs['cross-origin-resource-policy'];
                    if (isStaticImage && code === 200 && !outHdrs['cache-control']) {
                        outHdrs['cache-control'] = 'private, max-age=300';
                    }
                    if (!res.headersSent) res.writeHead(code, outHdrs);
                    // ヘッダ受信後、長時間ストリーミング (direct.mp4 / compat リマックス / 音声等) は無通信タイムアウトで誤切断されないよう解除
                    if (!isStaticImage && code >= 200 && code < 300) {
                        try { upReq.setTimeout(0); } catch {}
                        try { if (upReq.socket) upReq.socket.setTimeout(0); } catch {}
                    }
                    if (code >= 400 && !isStaticImage) {
                        queueWinClientError({
                            category: 'http',
                            level: code >= 500 ? 'error' : 'warn',
                            message: `StreamProxy HTTP ${code} ${req.method} ${targetUrl.pathname}`,
                            url: targetUrl.href,
                            httpMethod: req.method,
                            httpStatus: code
                        });
                    }
                    upRes.pipe(res);
                });
                activeUpReq = upReq;
                upReq.on('timeout', () => {
                    if (clientAborted || res.writableEnded || res.destroyed) return;
                    if (res.headersSent) return; // すでに配信開始済みのストリームは強制切断しない
                    if (retriesLeft > 0) {
                        try { upReq.destroy(); } catch {}
                        return forward(targetUrl, hopsLeft, triedThumbFallback, retriesLeft - 1, true);
                    }
                    if (!isStaticImage) {
                        queueWinClientError({ category: 'network', level: 'warn', message: `StreamProxy timeout ${targetUrl.pathname}`, url: targetUrl.href, httpMethod: req.method });
                    }
                    try { upReq.destroy(new Error('timeout')); } catch {}
                });
                upReq.on('error', (err) => {
                    if (clientAborted || res.writableEnded || res.destroyed) return;
                    const errMsg = err && err.message ? String(err.message) : '';
                    const isTransient = /socket hang up|ECONNRESET|EPIPE|ETIMEDOUT/i.test(errMsg) || (err && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(err.code));
                    if (!res.headersSent && retriesLeft > 0 && isTransient) {
                        return forward(targetUrl, hopsLeft, triedThumbFallback, retriesLeft - 1, true);
                    }
                    if (!isStaticImage) {
                        queueWinClientError({ category: 'network', level: 'error', message: `StreamProxy error ${targetUrl.pathname}: ${errMsg}`, url: targetUrl.href, httpMethod: req.method });
                    }
                    if (!res.headersSent) res.writeHead(502);
                    try { res.end(); } catch {}
                });
                upReq.end();
            };

            forward(initialUrl, 3, false, 1, false);
        });
        streamProxyServer.listen(0, '127.0.0.1', () => {
            streamProxyPort = streamProxyServer.address().port;
            resolve(streamProxyPort);
        });
    });
}

function toProxiedUrl(upstreamUrl, isAudio = false) {
    if (!upstreamUrl || !streamProxyPort) return upstreamUrl || '';
    try {
        const u = new URL(upstreamUrl, loadConfig().serverUrl);
        const prefix = isAudio ? `/a/${PROXY_SECRET}` : `/p/${PROXY_SECRET}`;
        return `http://127.0.0.1:${streamProxyPort}${prefix}${u.pathname}${u.search}`;
    } catch {
        return upstreamUrl;
    }
}

function getAppIcon() {
    const icoPath = path.join(__dirname, 'assets', 'icon.ico');
    const pngPath = path.join(__dirname, 'assets', 'icon.png');
    if (process.platform === 'win32' && fs.existsSync(icoPath)) {
        const img = nativeImage.createFromPath(icoPath);
        if (!img.isEmpty()) return img;
    }
    if (fs.existsSync(pngPath)) {
        const img = nativeImage.createFromPath(pngPath);
        if (!img.isEmpty()) return img;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#00a8e1"/><polygon points="13,10 23,16 13,22" fill="#090d16"/></svg>`;
    return nativeImage.createFromDataURL('data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'));
}

function rebuildTrayMenu() {
    if (!tray) return;
    const cfg = loadConfig();
    const audioLine = currentBgAudio.active
        ? `${currentBgAudio.playing ? '再生中' : '一時停止'}: ${currentBgAudio.title.slice(0, 28)}`
        : 'バックグラウンド音声: 停止中';
    const menu = Menu.buildFromTemplate([
        { label: audioLine, enabled: false },
        {
            label: currentBgAudio.playing ? '音声を一時停止' : '音声を再生',
            enabled: currentBgAudio.active,
            click: () => { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.webContents.send('bg-audio-toggle'); }
        },
        {
            label: 'バックグラウンド音声を停止',
            enabled: currentBgAudio.active,
            click: () => { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.webContents.send('bg-audio-stop'); }
        },
        { type: 'separator' },
        { label: 'ウィンドウを表示', click: () => { if (mainWin) { mainWin.show(); mainWin.focus(); } } },
        {
            label: 'TVモード切替 (F11)',
            click: () => {
                if (mainWin && !mainWin.isDestroyed()) {
                    mainWin.show(); mainWin.focus();
                    mainWin.webContents.send('app:toggle-tv-mode');
                }
            }
        },
        {
            label: '最前面ミニモード切替 (Ctrl+Shift+M)',
            type: 'checkbox',
            checked: Boolean(isMiniPiPMode),
            click: () => toggleMiniAlwaysOnTop()
        },
        {
            label: 'アプリ設定を開く',
            click: () => {
                if (mainWin) {
                    mainWin.show(); mainWin.focus();
                    mainWin.webContents.send('app:open-settings-view');
                }
            }
        },
        { type: 'separator' },
        { label: '終了', click: () => { isQuitting = true; app.quit(); } }
    ]);
    tray.setContextMenu(menu);
    tray.setToolTip(currentBgAudio.active ? `StreamCast - ${currentBgAudio.title}` : 'StreamCast');
}

function toggleMiniAlwaysOnTop(forceState = null) {
    if (!mainWin || mainWin.isDestroyed()) return;
    const next = typeof forceState === 'boolean' ? forceState : !isMiniPiPMode;
    isMiniPiPMode = next;

    const applyMiniGeometry = () => {
        if (!mainWin || mainWin.isDestroyed()) return;
        const curBounds = mainWin.getBounds();
        const disp = screen.getDisplayMatching(curBounds) || screen.getPrimaryDisplay();
        const wa = disp.workArea || { x: 0, y: 0, width: 1280, height: 720 };
        const miniW = Math.min(480, Math.max(360, Math.round(wa.width * 0.28)));
        const miniH = Math.round((miniW * 9) / 16) + 28; // 28px ミニタイトルバー + 16:9 映像
        const x = Math.max(wa.x + 8, wa.x + wa.width - miniW - 20);
        const y = Math.max(wa.y + 8, wa.y + wa.height - miniH - 20);
        mainWin.setMinimumSize(320, 208);
        mainWin.setBounds({ x, y, width: miniW, height: miniH }, false);
        mainWin.setAlwaysOnTop(true, 'floating');
        mainWin.show();
    };

    if (next) {
        savedPreMiniMaximized = mainWin.isMaximized();
        if (!savedPreMiniMaximized && !mainWin.isFullScreen()) {
            savedPreMiniBounds = mainWin.getBounds();
        } else if (!savedPreMiniBounds) {
            savedPreMiniBounds = { width: 1340, height: 860 };
        }
        if (mainWin.isFullScreen()) {
            mainWin.setFullScreen(false);
        }
        if (mainWin.isMaximized()) {
            mainWin.unmaximize();
            setTimeout(applyMiniGeometry, 60);
        } else {
            applyMiniGeometry();
        }
    } else {
        mainWin.setAlwaysOnTop(false);
        mainWin.setMinimumSize(440, 300);
        const restore = savedPreMiniBounds || { width: 1340, height: 860 };
        if (typeof restore.x === 'number' && typeof restore.y === 'number') {
            mainWin.setBounds(restore, false);
        } else {
            mainWin.setSize(restore.width || 1340, restore.height || 860);
            mainWin.center();
        }
        if (savedPreMiniMaximized) {
            setTimeout(() => {
                if (mainWin && !mainWin.isDestroyed() && !isMiniPiPMode) mainWin.maximize();
            }, 40);
        }
    }
    // 再起動時に常に最前面へ固定され続けないよう、設定ファイルには永続化しない
    saveConfig({ alwaysOnTop: false });
    mainWin.webContents.send('app:mini-changed', next);
    rebuildTrayMenu();
}

function createBgAudioWindow() {
    if (bgAudioWin && !bgAudioWin.isDestroyed()) return bgAudioWin;
    bgAudioWin = new BrowserWindow({
        show: false,
        width: 300,
        height: 120,
        webPreferences: {
            preload: path.join(__dirname, 'preload-audio.js'),
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false
        }
    });
    bgAudioWin.loadFile(path.join(__dirname, 'bg-audio.html'));
    return bgAudioWin;
}

function ensureBgAudioWindowReady() {
    const win = createBgAudioWindow();
    if (!win || win.isDestroyed()) return Promise.resolve(null);
    if (!win.webContents.isLoading()) return Promise.resolve(win);
    return new Promise((resolve) => {
        const done = () => resolve(win);
        win.webContents.once('did-finish-load', done);
        win.webContents.once('did-fail-load', done);
        setTimeout(done, 4000);
    });
}

function createMainWindow() {
    const cfg = loadConfig();
    if (cfg.alwaysOnTop) {
        saveConfig({ alwaysOnTop: false });
    }
    mainWin = new BrowserWindow({
        width: 1340,
        height: 860,
        minWidth: 440,
        minHeight: 300,
        frame: false,
        backgroundColor: '#05080f',
        title: 'StreamCast',
        icon: getAppIcon(),
        alwaysOnTop: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload-app.js'),
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: false
        }
    });
    mainWin.setAlwaysOnTop(false);

    Menu.setApplicationMenu(null);
    mainWin.on('close', (e) => {
        const curCfg = loadConfig();
        if (!isQuitting && curCfg.minimizeToTray) {
            e.preventDefault();
            try { mainWin.webContents.send('app:stop-video-on-hide'); } catch {}
            mainWin.hide();
            return;
        }
        isQuitting = true;
        try { mainWin.webContents.send('app:stop-video-on-hide'); } catch {}
        if (bgAudioWin && !bgAudioWin.isDestroyed()) {
            try { bgAudioWin.webContents.send('bg-audio-stop'); } catch {}
            try { bgAudioWin.destroy(); } catch {}
            bgAudioWin = null;
        }
        app.quit();
    });

    mainWin.loadFile(path.join(__dirname, 'app.html'));
}

// ─── Native App REST API Proxy ───
ipcMain.handle('app:api', async (_ev, { method = 'GET', path: apiPath = '', body = null, headers: extraHdrs = null }) => {
    try {
        const cfg = loadConfig();
        const url = `${cfg.serverUrl}/video${apiPath}`;
        const resp = await fetchJson(url, method, authHeaders(cfg, extraHdrs || {}), body);
        if (apiPath === '/api/login' && resp.ok && resp.data && !resp.data.requireTotp && !resp.data.mustChangePassword) {
            const jwtFromBody = cleanToken(resp.data && resp.data.accessToken);
            const jwtFromCookie = cleanToken(extractScAuthCookie(resp.headers && resp.headers['set-cookie']));
            const jwt = jwtFromBody || jwtFromCookie || cleanToken(resp.data && resp.data.token);
            if (jwt) saveConfig({ authToken: jwt });
        }
        if (apiPath === '/api/users/me/password' && resp.ok) {
            const newJwt = cleanToken(extractScAuthCookie(resp.headers && resp.headers['set-cookie']));
            if (newJwt) saveConfig({ authToken: newJwt });
        }
        // トークン失効 (token_version 更新・パスワード変更・ログアウト等) を検知したら即座に無効セッションを破棄してUIへ通知
        if (resp.status === 401 && cleanToken(cfg.authToken) && apiPath !== '/api/login' && resp.data && resp.data.requireLoginModal) {
            saveConfig({ authToken: '', cachedUser: null });
            stopPresenceWs();
            stopMainTvWs();
            if (mainWin && !mainWin.isDestroyed()) {
                mainWin.webContents.send('app:auth-expired', { path: apiPath });
            }
        }
        return { ok: resp.ok, status: resp.status, data: resp.data };
    } catch (e) {
        return { ok: false, status: 0, error: e.message };
    }
});

ipcMain.handle('app:get-proxy-base', async () => {
    await startLocalStreamProxy();
    return `http://127.0.0.1:${streamProxyPort}/p/${PROXY_SECRET}`;
});

ipcMain.handle('app:get-version', () => app.getVersion());

ipcMain.handle('app:check-update', async () => {
    try {
        const cfg = loadConfig();
        const resp = await fetchJson(`${cfg.serverUrl}/video/api/app/updates/latest`, 'GET', authHeaders(cfg));
        if (!resp.ok || !resp.data || !resp.data.windows) {
            return { ok: false, hasUpdate: false, currentVersion: app.getVersion(), error: '更新情報を取得できませんでした' };
        }
        const win = resp.data.windows;
        const currentVersion = app.getVersion();
        const latestVersion = String(win.version || '').trim();
        const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
        const dlUrl = (isPortable && win.portableUrl) ? win.portableUrl : (win.downloadUrl || '');
        const hasUpdate = Boolean(latestVersion && dlUrl && compareSemver(latestVersion, currentVersion) > 0);
        return {
            ok: true,
            hasUpdate,
            isPortable,
            currentVersion,
            latestVersion,
            downloadUrl: dlUrl,
            notes: resp.data.notes || ''
        };
    } catch (e) {
        return { ok: false, hasUpdate: false, currentVersion: app.getVersion(), error: e.message };
    }
});

function verifyDownloadedExe(filePath) {
    if (!fs.existsSync(filePath)) return { ok: false, error: '更新ファイルが見つかりません' };
    const st = fs.statSync(filePath);
    if (st.size < 10 * 1024 * 1024) {
        return { ok: false, error: `ダウンロードサイズが異常です (${(st.size / (1024 * 1024)).toFixed(1)} MB)` };
    }
    const fd = fs.openSync(filePath, 'r');
    try {
        const hdr = Buffer.alloc(2);
        fs.readSync(fd, hdr, 0, 2, 0);
        if (hdr[0] !== 0x4D || hdr[1] !== 0x5A) {
            return { ok: false, error: '更新ファイルの署名が不正です (PEヘッダ不一致)' };
        }
    } finally {
        fs.closeSync(fd);
    }
    return { ok: true, size: st.size };
}

function psSingleQuote(s) {
    return "'" + String(s || '').replace(/'/g, "''") + "'";
}

ipcMain.handle('app:download-and-install-update', async (_ev, { downloadUrl, version, isPortable }) => {
    try {
        if (!downloadUrl) return { ok: false, error: 'ダウンロードURLが不正です' };
        const cfg = loadConfig();
        const safeVer = String(version || 'latest').replace(/[^0-9A-Za-z._-]/g, '');
        const portableExe = process.env.PORTABLE_EXECUTABLE_FILE || '';
        const portableMode = Boolean(isPortable || portableExe);
        const dest = portableMode
            ? path.join(os.tmpdir(), `StreamCast-Portable-${safeVer}-x64.exe`)
            : path.join(os.tmpdir(), `StreamCast-Setup-${safeVer}-x64.exe`);

        const emitProgress = (payload) => {
            if (mainWin && !mainWin.isDestroyed()) {
                mainWin.webContents.send('app:update-progress', payload);
            }
        };

        let lastEmit = 0;
        let lastBytes = 0;
        let lastTs = Date.now();
        emitProgress({ stage: 'downloading', pct: 1, readBytes: 0, totalBytes: 0, speedBps: 0 });
        await downloadFileToDisk(downloadUrl, authHeaders(cfg), dest, (readBytes, totalBytes) => {
            const now = Date.now();
            if (now - lastEmit < 160 && readBytes < totalBytes) return;
            const dtSec = Math.max(0.05, (now - lastTs) / 1000);
            const speedBps = Math.max(0, Math.round((readBytes - lastBytes) / dtSec));
            lastEmit = now;
            lastBytes = readBytes;
            lastTs = now;
            const pct = totalBytes > 0 ? Math.min(88, Math.round((readBytes * 88) / totalBytes)) : 45;
            emitProgress({ stage: 'downloading', pct, readBytes, totalBytes, speedBps });
        });

        emitProgress({ stage: 'verifying', pct: 92, readBytes: 1, totalBytes: 1, speedBps: 0 });
        const check = verifyDownloadedExe(dest);
        if (!check.ok) {
            try { fs.unlinkSync(dest); } catch {}
            return { ok: false, error: check.error };
        }

        emitProgress({ stage: 'applying', pct: 97, readBytes: check.size, totalBytes: check.size, speedBps: 0 });
        const currentPid = process.pid;
        const currentExe = app.getPath('exe');
        const stamp = `${Date.now()}_${currentPid}`;
        const ps1Self = path.join(os.tmpdir(), `sc_upd_${stamp}.ps1`);
        const vbsSelf = path.join(os.tmpdir(), `sc_upd_${stamp}.vbs`);

        if (portableExe && fs.existsSync(portableExe)) {
            // ポータブル版: 外部ウィンドウ一切なしで現在のEXEをその場で置換＆自動再起動
            const psScript = [
                `$ErrorActionPreference = 'SilentlyContinue'`,
                `$oldPid = ${currentPid}`,
                `$dlExe = ${psSingleQuote(dest)}`,
                `$targetExe = ${psSingleQuote(portableExe)}`,
                `$vbsSelf = ${psSingleQuote(vbsSelf)}`,
                `for ($i = 0; $i -lt 40; $i++) {`,
                `  if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }`,
                `  Start-Sleep -Milliseconds 250`,
                `}`,
                `if (Get-Process -Id $oldPid -ErrorAction SilentlyContinue) { Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 400 }`,
                `Start-Sleep -Milliseconds 400`,
                `$replaced = $false`,
                `for ($r = 0; $r -lt 20; $r++) {`,
                `  try {`,
                `    Copy-Item -LiteralPath $dlExe -Destination $targetExe -Force -ErrorAction Stop`,
                `    $replaced = $true`,
                `    break`,
                `  } catch {`,
                `    Start-Sleep -Milliseconds 350`,
                `  }`,
                `}`,
                `if ($replaced) {`,
                `  Remove-Item -LiteralPath $dlExe -Force -ErrorAction SilentlyContinue`,
                `  Start-Process -FilePath $targetExe`,
                `} else {`,
                `  $fallbackExe = Join-Path (Split-Path -Parent $targetExe) ('StreamCast-Portable-' + ${psSingleQuote(safeVer)} + '-x64.exe')`,
                `  Copy-Item -LiteralPath $dlExe -Destination $fallbackExe -Force -ErrorAction SilentlyContinue`,
                `  if (Test-Path -LiteralPath $fallbackExe) { Start-Process -FilePath $fallbackExe } else { Start-Process -FilePath $dlExe }`,
                `}`,
                `Remove-Item -LiteralPath $vbsSelf -Force -ErrorAction SilentlyContinue`,
                `Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue`
            ].join('\r\n');
            fs.writeFileSync(ps1Self, '\uFEFF' + psScript, 'utf8');
            const vbsCmd = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ""${ps1Self}""`;
            fs.writeFileSync(vbsSelf, `CreateObject("WScript.Shell").Run "${vbsCmd}", 0, False\r\n`, 'utf8');
            const wscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
            const child = spawn(wscriptExe, ['//B', '//Nologo', vbsSelf], { detached: true, stdio: 'ignore', windowsHide: true });
            child.unref();
        } else {
            // インストール版: 外部ウィザード画面を一切表示せず NSIS サイレント更新 (/S) で完全自動更新＆再起動
            const psScript = [
                `$ErrorActionPreference = 'SilentlyContinue'`,
                `$oldPid = ${currentPid}`,
                `$dlExe = ${psSingleQuote(dest)}`,
                `$launchExe = ${psSingleQuote(currentExe)}`,
                `$vbsSelf = ${psSingleQuote(vbsSelf)}`,
                `for ($i = 0; $i -lt 40; $i++) {`,
                `  if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }`,
                `  Start-Sleep -Milliseconds 250`,
                `}`,
                `if (Get-Process -Id $oldPid -ErrorAction SilentlyContinue) { Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500 }`,
                `Start-Sleep -Milliseconds 400`,
                `$proc = Start-Process -FilePath $dlExe -ArgumentList '/S' -WindowStyle Hidden -PassThru -Wait`,
                `Start-Sleep -Milliseconds 900`,
                `$alreadyRunning = Get-Process -Name 'StreamCast' -ErrorAction SilentlyContinue`,
                `if (-not $alreadyRunning) {`,
                `  if (Test-Path -LiteralPath $launchExe) {`,
                `    Start-Process -FilePath $launchExe`,
                `  } else {`,
                `    $defExe = Join-Path $env:LOCALAPPDATA 'Programs\\StreamCast\\StreamCast.exe'`,
                `    if (Test-Path -LiteralPath $defExe) { Start-Process -FilePath $defExe }`,
                `  }`,
                `}`,
                `Remove-Item -LiteralPath $dlExe -Force -ErrorAction SilentlyContinue`,
                `Remove-Item -LiteralPath $vbsSelf -Force -ErrorAction SilentlyContinue`,
                `Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue`
            ].join('\r\n');
            fs.writeFileSync(ps1Self, '\uFEFF' + psScript, 'utf8');
            const vbsCmd = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ""${ps1Self}""`;
            fs.writeFileSync(vbsSelf, `CreateObject("WScript.Shell").Run "${vbsCmd}", 0, False\r\n`, 'utf8');
            const wscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
            const child = spawn(wscriptExe, ['//B', '//Nologo', vbsSelf], { detached: true, stdio: 'ignore', windowsHide: true });
            child.unref();
        }

        emitProgress({ stage: 'restarting', pct: 100, readBytes: check.size, totalBytes: check.size, speedBps: 0 });
        isQuitting = true;
        setTimeout(() => {
            try { stopMainTvWs(); } catch {}
            try { stopWatchPartyWs(); } catch {}
            try { if (streamProxyServer) streamProxyServer.close(); } catch {}
            try { if (tray) { tray.destroy(); tray = null; } } catch {}
            try { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.destroy(); } catch {}
            try { if (mainWin && !mainWin.isDestroyed()) mainWin.destroy(); } catch {}
            app.exit(0);
        }, 650);
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

ipcMain.handle('app:test-connection', async (_ev, urlOverride) => {
    try {
        const base = String(urlOverride || loadConfig().serverUrl).trim().replace(/\/+$/, '');
        const resp = await fetchJson(`${base}/video/api/app/bootstrap`, 'GET', { 'X-SC-Client': 'native_app' });
        return resp.ok ? { ok: true, message: `接続成功 (HTTP ${resp.status})` } : { ok: false, message: `応答エラー (HTTP ${resp.status})` };
    } catch (e) {
        return { ok: false, message: `接続失敗: ${e.message}` };
    }
});

ipcMain.handle('app:prepare-stream-proxy', async (_ev, { streamHeaders, upstreamUrl }) => {
    await startLocalStreamProxy();
    activeStreamHeaders = { 'X-SC-Client': 'native_app', ...(streamHeaders || {}) };
    return toProxiedUrl(upstreamUrl, false);
});

ipcMain.handle('app:proxy-url', async (_ev, upstreamUrl) => {
    await startLocalStreamProxy();
    return toProxiedUrl(upstreamUrl, false);
});

// ─── Native Studio Video File Picker & Multipart Upload ───
ipcMain.handle('studio:pick-video', async () => {
    const res = await dialog.showOpenDialog(mainWin, {
        title: 'アップロードする動画ファイルを選択',
        properties: ['openFile'],
        filters: [{ name: '動画ファイル', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'ts'] }, { name: 'すべてのファイル', extensions: ['*'] }]
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return null;
    const fp = res.filePaths[0];
    const st = fs.statSync(fp);
    return { path: fp, name: path.basename(fp), size: st.size };
});

ipcMain.handle('studio:upload-video', async (_ev, payload) => {
    const { filePath, title, description, visibility, category, rating } = payload || {};
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: 'ファイルが見つかりません' };
    const cfg = loadConfig();
    const filename = path.basename(filePath);
    const fileSize = fs.statSync(filePath).size;

    const fields = {
        title: title || path.parse(filename).name,
        description: description || '',
        visibility: visibility || 'public',
        category: category || 'movie',
        rating: rating || 'G'
    };

    // 25MB以上はチャンク分割アップロード (最大50GB・自動リトライ対応)
    if (fileSize >= 25 * 1024 * 1024) {
        try {
            const chunkSize = fileSize >= 2 * 1024 * 1024 * 1024 ? 16 * 1024 * 1024 : 8 * 1024 * 1024;
            const totalChunks = Math.ceil(fileSize / chunkSize);
            const initResp = await fetchJson(
                `${cfg.serverUrl}/video/api/upload/chunk/init`,
                'POST',
                authHeaders(cfg),
                { filename, totalSize: fileSize, totalChunks }
            );
            if (!initResp.ok || !initResp.data || !initResp.data.uploadId) {
                return { ok: false, error: (initResp.data && initResp.data.error) || `チャンク初期化失敗 (HTTP ${initResp.status})` };
            }
            const uploadId = initResp.data.uploadId;
            const fh = await fs.promises.open(filePath, 'r');
            let sentBytes = 0;
            try {
                for (let idx = 0; idx < totalChunks; idx++) {
                    const offset = idx * chunkSize;
                    const len = Math.min(chunkSize, fileSize - offset);
                    const buf = Buffer.allocUnsafe(len);
                    await fh.read(buf, 0, len, offset);

                    let uploaded = false;
                    let lastErr = '';
                    for (let attempt = 1; attempt <= 4; attempt++) {
                        try {
                            const bnd = '----ScChunk' + crypto.randomBytes(6).toString('hex');
                            const partHead = Buffer.from(
                                `--${bnd}\r\nContent-Disposition: form-data; name="chunkIndex"\r\n\r\n${idx}\r\n` +
                                `--${bnd}\r\nContent-Disposition: form-data; name="totalChunks"\r\n\r\n${totalChunks}\r\n` +
                                `--${bnd}\r\nContent-Disposition: form-data; name="chunk"; filename="part_${idx}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
                                'utf8'
                            );
                            const partTail = Buffer.from(`\r\n--${bnd}--\r\n`, 'utf8');
                            const totalPartLen = partHead.length + buf.length + partTail.length;
                            const u = new URL(`${cfg.serverUrl}/video/api/upload/chunk/${encodeURIComponent(uploadId)}`);
                            const mod = u.protocol === 'https:' ? https : http;
                            const r = await new Promise((resP, rejP) => {
                                const cReq = mod.request({
                                    hostname: u.hostname,
                                    port: u.port || (u.protocol === 'https:' ? 443 : 80),
                                    path: u.pathname + u.search,
                                    method: 'POST',
                                    headers: {
                                        ...authHeaders(cfg),
                                        'Content-Type': `multipart/form-data; boundary=${bnd}`,
                                        'Content-Length': totalPartLen
                                    },
                                    timeout: 120000
                                }, (cRes) => {
                                    const ch = [];
                                    cRes.on('data', d => ch.push(d));
                                    cRes.on('end', () => {
                                        const raw = Buffer.concat(ch).toString('utf8');
                                        let j = {};
                                        try { j = JSON.parse(raw); } catch {}
                                        resP({ ok: cRes.statusCode >= 200 && cRes.statusCode < 300, status: cRes.statusCode, data: j });
                                    });
                                });
                                cReq.on('timeout', () => { try { cReq.destroy(new Error('timeout')); } catch {} });
                                cReq.on('error', rejP);
                                cReq.write(partHead);
                                cReq.write(buf);
                                cReq.end(partTail);
                            });
                            if (r.ok) { uploaded = true; break; }
                            lastErr = (r.data && r.data.error) || `HTTP ${r.status}`;
                        } catch (ce) {
                            lastErr = ce && ce.message ? ce.message : '通信エラー';
                        }
                        if (attempt < 4) await new Promise(r => setTimeout(r, 1200 * attempt));
                    }
                    if (!uploaded) return { ok: false, error: `チャンク #${idx + 1}/${totalChunks} 送信失敗: ${lastErr}` };
                    sentBytes += len;
                    const pct = Math.min(99, Math.round((sentBytes * 100) / fileSize));
                    if (mainWin && !mainWin.isDestroyed()) {
                        mainWin.webContents.send('studio:upload-progress', { pct, sent: sentBytes, total: fileSize });
                    }
                }
            } finally {
                await fh.close();
            }

            const compResp = await fetchJson(
                `${cfg.serverUrl}/video/api/upload/chunk/${encodeURIComponent(uploadId)}/complete`,
                'POST',
                authHeaders(cfg),
                { totalChunks, ...fields }
            );
            if (!compResp.ok) {
                return { ok: false, error: (compResp.data && compResp.data.error) || `結合失敗 (HTTP ${compResp.status})` };
            }
            if (mainWin && !mainWin.isDestroyed()) {
                mainWin.webContents.send('studio:upload-progress', { pct: 100, sent: fileSize, total: fileSize });
            }
            return { ok: true, status: compResp.status, data: compResp.data };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : 'アップロードエラー' };
        }
    }

    const boundary = '----StreamCastBoundary' + crypto.randomBytes(8).toString('hex');
    const headChunks = [];
    for (const [k, v] of Object.entries(fields)) {
        headChunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
    }
    headChunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${filename.replace(/"/g, '_')}"\r\nContent-Type: application/octet-stream\r\n\r\n`, 'utf8'));
    const headBuf = Buffer.concat(headChunks);
    const tailBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const totalLen = headBuf.length + fileSize + tailBuf.length;

    return new Promise((resolve) => {
        const u = new URL(`${cfg.serverUrl}/video/api/upload`);
        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.request({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'POST',
            headers: {
                ...authHeaders(cfg),
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': totalLen
            }
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let data = {};
                try { data = JSON.parse(raw); } catch {}
                resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data, error: data.error });
            });
        });
        req.on('error', (err) => resolve({ ok: false, error: err.message }));

        req.write(headBuf);
        const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
        let sent = 0;
        let lastEmit = 0;
        rs.on('data', (chunk) => {
            sent += chunk.length;
            const now = Date.now();
            if (now - lastEmit > 250 || sent >= fileSize) {
                lastEmit = now;
                const pct = fileSize > 0 ? Math.min(99, Math.round((sent * 100) / fileSize)) : 50;
                if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('studio:upload-progress', { pct, sent, total: fileSize });
            }
        });
        rs.on('end', () => {
            req.write(tailBuf);
            req.end();
        });
        rs.on('error', (err) => { req.destroy(); resolve({ ok: false, error: err.message }); });
        rs.pipe(req, { end: false });
    });
});

// ─── PC オフライン保存・再生マネージャー ───
ipcMain.handle('offline:list', () => loadOfflineIndex());

function findOfflineAudioPath(videoId, item) {
    const dir = path.join(offlineBaseDir(), String(videoId || ''));
    const candidates = [];
    if (item && item.audioFilename) candidates.push(path.join(dir, path.basename(String(item.audioFilename))));
    candidates.push(
        path.join(dir, 'audio.flac'),
        path.join(dir, 'audio.mp4'),
        path.join(dir, 'audio.webm'),
        path.join(dir, 'audio.m4a')
    );
    for (const f of candidates) {
        try {
            if (fs.existsSync(f) && fs.statSync(f).size > 1024) return f;
        } catch {}
    }
    return '';
}

ipcMain.handle('offline:get-paths', (_ev, videoId) => {
    const dir = path.join(offlineBaseDir(), String(videoId || ''));
    const videoFile = path.join(dir, 'video.mp4');
    const thumbFile = path.join(dir, 'thumb.jpg');
    const item = loadOfflineIndex().find(x => x.videoId === videoId) || null;
    const audioFile = findOfflineAudioPath(videoId, item);
    const subs = (item && Array.isArray(item.subtitleFiles) ? item.subtitleFiles : [])
        .map(fn => ({ filename: fn, url: pathToFileURL(path.join(dir, fn)).href }))
        .filter(s => fs.existsSync(path.join(dir, s.filename)));
    return {
        item,
        videoUrl: fs.existsSync(videoFile) ? pathToFileURL(videoFile).href : '',
        audioUrl: audioFile ? pathToFileURL(audioFile).href : '',
        thumbUrl: fs.existsSync(thumbFile) ? pathToFileURL(thumbFile).href : '',
        subtitles: subs
    };
});

ipcMain.handle('offline:delete', (_ev, videoId) => {
    const dir = path.join(offlineBaseDir(), String(videoId || ''));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    saveOfflineIndex(loadOfflineIndex().filter(x => x.videoId !== videoId));
    return { ok: true };
});

ipcMain.handle('offline:clear-all', () => {
    try { fs.rmSync(offlineBaseDir(), { recursive: true, force: true }); offlineBaseDir(); } catch {}
    saveOfflineIndex([]);
    return { ok: true };
});

ipcMain.handle('offline:download', async (_ev, payload) => {
    const { videoId, title, uploaderName, thumbUrl, durationSec, mode, quality: reqQuality, audioQuality: reqAudioQ } = payload || {};
    if (!videoId) return { ok: false, message: '動画IDが不正です' };
    const cfg = loadConfig();
    const dlMode = mode === 'audio' ? 'audio' : 'video';
    const quality = reqQuality || cfg.offlineQuality || '720p';
    const audioQuality = reqAudioQ || cfg.audioQuality || 'opus_hi';
    const dir = path.join(offlineBaseDir(), videoId);
    fs.mkdirSync(dir, { recursive: true });

    const baseMeta = {
        videoId,
        title: title || videoId,
        uploaderName: uploaderName || '',
        durationSec: Number(durationSec || 0),
        mediaType: dlMode,
        quality: dlMode === 'audio' ? audioQuality : quality,
        audioQuality,
        audioFilename: 'audio.m4a',
        audioCodec: '',
        audioLabel: '',
        audioBitrateKbps: 0,
        audioSampleRate: 0,
        audioChannels: 2,
        subtitleFiles: [],
        savedAt: Date.now()
    };

    upsertOfflineItem({ ...baseMeta, status: 'downloading', progress: 2, sizeBytes: 0 });

    (async () => {
        try {
            const pkgUrl = `${cfg.serverUrl}/video/api/app/videos/${encodeURIComponent(videoId)}/offline-package?q=${encodeURIComponent(quality)}&mode=${encodeURIComponent(dlMode)}&audioQuality=${encodeURIComponent(audioQuality)}`;
            const pkgResp = await fetchJson(pkgUrl, 'GET', authHeaders(cfg));
            if (!pkgResp.ok || !pkgResp.data) {
                const msg = (pkgResp.data && pkgResp.data.error) || `HTTP ${pkgResp.status}`;
                throw new Error(pkgResp.status === 401 ? 'ログインが必要です' : msg);
            }
            const pkg = pkgResp.data;
            const dlHeaders = authHeaders(cfg, pkg.headers || {});
            const audioFilename = path.basename(String(pkg.audioFilename || 'audio.m4a'));
            const enrichedMeta = {
                ...baseMeta,
                quality: dlMode === 'audio' ? (pkg.audioLabel || audioQuality) : quality,
                audioQuality: pkg.audioQuality || audioQuality,
                audioFilename,
                audioCodec: pkg.audioCodec || '',
                audioLabel: pkg.audioLabel || '',
                audioBitrateKbps: Number(pkg.audioBitrateKbps || 0),
                audioSampleRate: Number(pkg.audioSampleRate || 0),
                audioChannels: Number(pkg.audioChannels || 2)
            };
            let totalSize = 0;

            if (thumbUrl) {
                try { await downloadFileToDisk(thumbUrl, authHeaders(cfg), path.join(dir, 'thumb.jpg')); } catch {}
            }

            if (dlMode === 'audio') {
                if (!pkg.audioDownloadUrl) throw new Error('音声ダウンロードURLが空です');
                let lastEmit = 0;
                totalSize += await downloadFileToDisk(pkg.audioDownloadUrl, dlHeaders, path.join(dir, audioFilename), (readB, totalB) => {
                    const now = Date.now();
                    if (now - lastEmit < 350) return;
                    lastEmit = now;
                    const pct = totalB > 0 ? Math.min(99, Math.max(5, Math.floor((readB * 98) / totalB))) : Math.min(95, 10 + Math.floor(readB / (256 * 1024)));
                    upsertOfflineItem({ ...enrichedMeta, status: 'downloading', progress: pct, sizeBytes: readB });
                });
                upsertOfflineItem({ ...enrichedMeta, status: 'done', progress: 100, sizeBytes: totalSize });
                return;
            }

            const savedSubs = [];
            for (const s of (pkg.subtitles || [])) {
                if (s && s.url && s.filename) {
                    try { await downloadFileToDisk(s.url, dlHeaders, path.join(dir, s.filename)); savedSubs.push(s.filename); } catch {}
                }
            }
            enrichedMeta.subtitleFiles = savedSubs;

            if (pkg.audioDownloadUrl) {
                try { totalSize += await downloadFileToDisk(pkg.audioDownloadUrl, dlHeaders, path.join(dir, audioFilename)); } catch {}
            }
            upsertOfflineItem({ ...enrichedMeta, status: 'downloading', progress: 15, sizeBytes: totalSize });

            if (!pkg.videoDownloadUrl) throw new Error('動画ダウンロードURLが空です');
            let lastEmit = 0;
            totalSize += await downloadFileToDisk(pkg.videoDownloadUrl, dlHeaders, path.join(dir, 'video.mp4'), (readB, totalB) => {
                const now = Date.now();
                if (now - lastEmit < 500) return;
                lastEmit = now;
                const pct = totalB > 0 ? Math.min(99, 15 + Math.floor((readB * 84) / totalB)) : Math.min(95, 15 + Math.floor(readB / (1024 * 1024)));
                upsertOfflineItem({ ...enrichedMeta, status: 'downloading', progress: pct, sizeBytes: totalSize + readB });
            });

            upsertOfflineItem({ ...enrichedMeta, status: 'done', progress: 100, sizeBytes: totalSize });
        } catch (err) {
            upsertOfflineItem({ ...baseMeta, status: 'error', error: err.message || 'エラー', progress: 0, sizeBytes: 0 });
        }
    })();

    return {
        ok: true,
        message: dlMode === 'audio' ? `音楽のみダウンロードを開始しました` : `オフライン保存を開始しました (${quality})`
    };
});

ipcMain.on('app:copy-text', (_ev, txt) => clipboard.writeText(String(txt || '')));
ipcMain.handle('app:open-external', async (_ev, rawUrl) => {
    try {
        const u = new URL(String(rawUrl || '').trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            return { ok: false, error: 'http / https 以外のリンクは開けません' };
        }
        await shell.openExternal(u.href);
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e.message || '無効なURLです' };
    }
});
ipcMain.on('win:minimize', () => { if (mainWin) mainWin.minimize(); });
ipcMain.on('win:toggle-max', () => {
    if (!mainWin) return;
    if (mainWin.isMaximized()) mainWin.unmaximize(); else mainWin.maximize();
});
ipcMain.on('win:close', () => { if (mainWin) mainWin.close(); });

ipcMain.on('shell:audio-toggle', () => { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.webContents.send('bg-audio-toggle'); });
ipcMain.on('shell:audio-set-playing', (_ev, playing) => { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.webContents.send('bg-audio-set-playing', Boolean(playing)); });
ipcMain.on('shell:audio-stop', () => { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.webContents.send('bg-audio-stop'); });
ipcMain.on('shell:audio-seek', (_ev, sec) => { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.webContents.send('bg-audio-seek', Number(sec)); });
ipcMain.on('shell:audio-rate', (_ev, rate) => { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.webContents.send('bg-audio-rate', Number(rate)); });
ipcMain.on('shell:audio-volume', (_ev, vol) => { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.webContents.send('bg-audio-volume', Number(vol)); });
ipcMain.on('shell:audio-dsp-update', (_ev, dspCfg) => { if (bgAudioWin && !bgAudioWin.isDestroyed()) bgAudioWin.webContents.send('bg-audio-dsp-update', dspCfg); });

// ─── Background & Music Player Audio (オフライン優先 + マルチコーデック・ハイレゾ対応) ───
ipcMain.handle('desktop:start-bg-audio', async (_ev, payloadIn) => {
    try {
        const p = typeof payloadIn === 'string' ? JSON.parse(payloadIn) : payloadIn;
        if (!p || !p.videoId) return { ok: false };
        const cfg = loadConfig();

        const offItem = loadOfflineIndex().find(x => x.videoId === p.videoId && x.status === 'done') || null;
        const localAudio = !p.forceOnline ? findOfflineAudioPath(p.videoId, offItem) : '';
        const localThumb = path.join(offlineBaseDir(), p.videoId, 'thumb.jpg');
        if (localAudio) {
            await ensureBgAudioWindowReady();
            const fmtLabel = (offItem && offItem.audioLabel) ? `${offItem.audioLabel} · オフライン` : 'オフライン音声';
            currentBgAudio = {
                ...currentBgAudio, active: true, playing: true, videoId: p.videoId,
                title: p.title || (offItem && offItem.title) || '音声再生',
                artist: p.artist || (offItem && offItem.uploaderName) || 'StreamCast',
                thumbnailUrl: fs.existsSync(localThumb) ? pathToFileURL(localThumb).href : (p.thumbnailUrl || ''),
                formatLabel: fmtLabel,
                currentTime: Number(p.positionSec || 0),
                offline: true
            };
            bgAudioWin.webContents.send('bg-audio-play', {
                videoId: p.videoId, audioUrl: pathToFileURL(localAudio).href,
                title: currentBgAudio.title, artist: currentBgAudio.artist,
                thumbnailUrl: currentBgAudio.thumbnailUrl, formatLabel: fmtLabel,
                offline: true, positionSec: Number(p.positionSec || 0),
                autoPlay: p.autoPlay !== false,
                dspConfig: p.dspConfig || null
            });
            if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('shell:audio-state', currentBgAudio);
            rebuildTrayMenu();
            return { ok: true, offline: true, formatLabel: fmtLabel };
        }

        const audioProfile = p.audioProfile || (p.dspConfig && p.dspConfig.audioQuality) || 'auto';
        const resp = await fetchJson(
            `${cfg.serverUrl}/video/api/app/videos/${encodeURIComponent(p.videoId)}/playback-bundle`,
            'POST',
            authHeaders(cfg),
            { deviceId: getOrCreateWinDeviceId(cfg), audioProfile, supportsAtmos: Boolean(p.supportsAtmos) }
        );
        const pb = resp && resp.data && resp.data.playback;
        if (!pb || !pb.audioOnlyUrl) return { ok: false };

        await startLocalStreamProxy();
        activeAudioHeaders = { 'X-SC-Client': 'native_app', ...(pb.headers || {}) };
        let fallbackAudioUrl = pb.audioOnlyUrl;
        let targetAudioUrl = pb.audioOnlyHlsUrl || pb.audioOnlyUrl;
        let fmtLabel = pb.audioOnlyLabel || 'AAC 192k';
        if (p.tierHlsUrl || p.tierUrl) {
            targetAudioUrl = p.tierHlsUrl || p.tierUrl;
            fallbackAudioUrl = p.tierUrl || pb.audioOnlyUrl;
            if (p.formatLabel) fmtLabel = p.formatLabel;
        }
        const proxiedAudioUrl = toProxiedUrl(targetAudioUrl, true);
        const proxiedFallbackUrl = (fallbackAudioUrl && fallbackAudioUrl !== targetAudioUrl)
            ? toProxiedUrl(fallbackAudioUrl, true)
            : '';
        await ensureBgAudioWindowReady();
        currentBgAudio = {
            ...currentBgAudio, active: true, playing: true, videoId: p.videoId,
            title: p.title || '音声再生', artist: p.artist || 'StreamCast',
            thumbnailUrl: p.thumbnailUrl || '',
            formatLabel: fmtLabel,
            currentTime: Number(p.positionSec || 0),
            offline: false
        };
        bgAudioWin.webContents.send('bg-audio-play', {
            videoId: p.videoId, audioUrl: proxiedAudioUrl, fallbackAudioUrl: proxiedFallbackUrl,
            title: currentBgAudio.title, artist: currentBgAudio.artist,
            thumbnailUrl: currentBgAudio.thumbnailUrl, formatLabel: fmtLabel,
            offline: false, positionSec: Number(p.positionSec || 0),
            autoPlay: p.autoPlay !== false,
            dspConfig: p.dspConfig || null
        });
        if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('shell:audio-state', currentBgAudio);
        rebuildTrayMenu();
        return { ok: true, formatLabel: fmtLabel, audioMeta: pb.audioMeta || null, audioStreams: pb.audioStreams || [] };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

ipcMain.on('bg-audio-state', (_ev, st) => {
    currentBgAudio = { ...currentBgAudio, ...st };
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('shell:audio-state', currentBgAudio);
    rebuildTrayMenu();
});

ipcMain.handle('desktop:get-config', () => loadConfig());
ipcMain.handle('desktop:save-config', (_ev, next) => {
    const saved = saveConfig(next);
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('app:config-updated', saved);
    rebuildTrayMenu();
    return saved;
});
function getOrCreateTvDeviceInfo() {
    const cfg = loadConfig();
    let tvId = cfg.tvDeviceId;
    if (!tvId) {
        tvId = 'wintv_' + crypto.randomBytes(6).toString('hex');
        saveConfig({ tvDeviceId: tvId });
    }
    return {
        deviceId: tvId,
        deviceName: `StreamCast Windows TV (${os.hostname()})`,
        startInTvMode: Boolean(cfg.startInTvMode || process.argv.includes('--tv'))
    };
}

function emitTvPinState(payload) {
    if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('tv:pin-state', payload);
    }
}

function stopMainTvWs() {
    tvWsActive = false;
    clearInterval(tvWsPingTimer); tvWsPingTimer = null;
    clearTimeout(tvWsReconnTimer); tvWsReconnTimer = null;
    if (tvWs) {
        const ws = tvWs;
        tvWs = null;
        try {
            if (ws.readyState === WebSocket.OPEN) {
                const cfg = loadConfig();
                const info = getOrCreateTvDeviceInfo();
                ws.send(JSON.stringify({
                    type: 'device_unregister',
                    deviceId: info.deviceId,
                    ...(cfg.authToken ? { token: cfg.authToken } : {})
                }));
            }
            ws.close();
        } catch {}
    }
}

function startMainTvWs() {
    tvWsActive = true;
    clearTimeout(tvWsReconnTimer); tvWsReconnTimer = null;
    const cfg = loadConfig();
    const tok = cleanToken(cfg.authToken);
    if (!tok) {
        emitTvPinState({ online: false, pin: '------', needLogin: true, error: 'ログインすると6桁PINが表示されます' });
        return { ok: false, needLogin: true };
    }
    if (tvWs && (tvWs.readyState === WebSocket.OPEN || tvWs.readyState === WebSocket.CONNECTING)) {
        if (tvWs.readyState === WebSocket.OPEN && tvWsCurrentPin !== '------') {
            emitTvPinState({ online: true, pin: tvWsCurrentPin, needLogin: false });
        }
        return { ok: true };
    }
    emitTvPinState({ online: false, pin: tvWsCurrentPin, needLogin: false });

    const info = getOrCreateTvDeviceInfo();
    const wsUrl = `${cfg.serverUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:')}/video/ws`;
    const ws = new WebSocket(wsUrl, {
        headers: authHeaders(cfg)
    });
    tvWs = ws;

    ws.on('open', () => {
        if (!tvWsActive || tvWs !== ws) return;
        ws.send(JSON.stringify({
            type: 'device_register',
            deviceId: info.deviceId,
            name: info.deviceName,
            deviceType: 'windows_tv',
            platform: 'windows',
            appVersion: app.getVersion(),
            token: tok
        }));
        clearInterval(tvWsPingTimer);
        tvWsPingTimer = setInterval(() => {
            if (tvWs && tvWs.readyState === WebSocket.OPEN) {
                const c = loadConfig();
                tvWs.send(JSON.stringify({
                    type: 'device_ping',
                    deviceId: info.deviceId,
                    ...(c.authToken ? { token: c.authToken } : {})
                }));
            }
        }, 20000);
    });

    ws.on('message', (rawBuf) => {
        if (tvWs !== ws) return;
        try {
            const m = JSON.parse(rawBuf.toString('utf8'));
            if (m.type === 'device_registered' && m.device) {
                tvWsCurrentPin = m.device.pairingPin || '------';
                emitTvPinState({ online: true, pin: tvWsCurrentPin, needLogin: false });
            } else if (m.type === 'device_pong') {
                if (m.pairingPin) tvWsCurrentPin = m.pairingPin;
                emitTvPinState({ online: true, pin: tvWsCurrentPin, needLogin: false });
            } else if (m.type === 'tv_error') {
                emitTvPinState({ online: false, pin: '------', needLogin: /認証/.test(String(m.error || '')), error: m.error || '接続エラー' });
            } else if (m.type === 'tv_command') {
                if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('tv:command', m);
            }
        } catch {}
    });

    const scheduleReconn = () => {
        if (tvWs === ws) tvWs = null;
        clearInterval(tvWsPingTimer); tvWsPingTimer = null;
        if (!tvWsActive) return;
        emitTvPinState({ online: false, pin: tvWsCurrentPin, needLogin: false });
        clearTimeout(tvWsReconnTimer);
        tvWsReconnTimer = setTimeout(() => { if (tvWsActive) startMainTvWs(); }, 3500);
    };
    ws.on('close', scheduleReconn);
    ws.on('error', () => { try { ws.close(); } catch {} });
    return { ok: true };
}

function emitWpEvent(ev) {
    if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('wp:event', ev);
    }
}

function stopWatchPartyWs() {
    wpWsActive = false;
    wpWsReconnAttempts = 0;
    clearTimeout(wpWsReconnTimer);
    wpWsReconnTimer = null;
    if (wpWs) {
        const old = wpWs;
        wpWs = null;
        try { old.close(1000, 'leave'); } catch {}
    }
}

function connectWatchPartyWs() {
    wpWsActive = true;
    clearTimeout(wpWsReconnTimer);
    wpWsReconnTimer = null;
    if (wpWs) {
        const old = wpWs;
        wpWs = null;
        try { old.close(1000, 'reconnect'); } catch {}
    }
    const cfg = loadConfig();
    const wsUrl = `${cfg.serverUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:')}/video/ws`;
    const headers = {
        ...authHeaders(cfg),
        Origin: cfg.serverUrl
    };
    const ws = new WebSocket(wsUrl, { headers });
    wpWs = ws;

    ws.on('open', () => {
        if (wpWs !== ws || !wpWsActive) {
            try { ws.close(); } catch {}
            return;
        }
        wpWsReconnAttempts = 0;
        emitWpEvent({ kind: 'open' });
    });

    ws.on('message', (rawBuf) => {
        if (wpWs !== ws || !wpWsActive) return;
        try {
            const msg = JSON.parse(rawBuf.toString('utf8'));
            emitWpEvent({ kind: 'message', data: msg });
        } catch {}
    });

    const handleDrop = () => {
        if (wpWs !== ws) return;
        wpWs = null;
        emitWpEvent({ kind: 'close' });
        if (!wpWsActive) return;
        wpWsReconnAttempts++;
        const delayMs = Math.min(7000, 1400 * Math.pow(1.5, Math.min(wpWsReconnAttempts - 1, 4)));
        clearTimeout(wpWsReconnTimer);
        wpWsReconnTimer = setTimeout(() => {
            wpWsReconnTimer = null;
            if (wpWsActive && !wpWs) connectWatchPartyWs();
        }, delayMs);
    };
    ws.on('close', handleDrop);
    ws.on('error', () => { try { ws.close(); } catch {} });
    return { ok: true };
}

ipcMain.handle('wp:connect', () => connectWatchPartyWs());
ipcMain.on('wp:send', (_ev, payload) => {
    if (!wpWs || wpWs.readyState !== WebSocket.OPEN) return;
    try {
        const cfg = loadConfig();
        const out = { ...(payload || {}) };
        if (out.type === 'party_join' && cfg.authToken && !out.token) {
            out.token = cfg.authToken;
        }
        wpWs.send(JSON.stringify(out));
    } catch {}
});
ipcMain.on('wp:disconnect', () => stopWatchPartyWs());
ipcMain.handle('wp:make-qr', async (_ev, text) => {
    try {
        const svg = await QRCode.toString(String(text || ''), {
            type: 'svg',
            margin: 2,
            width: 220,
            color: { dark: '#000000', light: '#ffffff' }
        });
        return { ok: true, svg };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

// ─── Windows Hello 生体認証 + システムブラウザ Google OAuth ログイン ───
function bioMetaPath() {
    return path.join(app.getPath('userData'), 'biometric-meta.json');
}
function bioKeyPath() {
    return path.join(app.getPath('userData'), 'biometric-key.bin');
}
function loadBioMeta() {
    try {
        if (!fs.existsSync(bioMetaPath()) || !fs.existsSync(bioKeyPath())) return null;
        const m = JSON.parse(fs.readFileSync(bioMetaPath(), 'utf8'));
        return (m && m.credentialId) ? m : null;
    } catch { return null; }
}

function runWindowsHelloPrompt(promptMsg = 'StreamCast の本人確認を行ってください') {
    return new Promise((resolve) => {
        const safeMsg = String(promptMsg || 'StreamCast').replace(/'/g, "''");
        const ps = [
            `Add-Type -AssemblyName System.Runtime.WindowsRuntime`,
            `$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]`,
            `function Await($WinRtTask, $ResultType) { $asTask = $asTaskGeneric.MakeGenericMethod($ResultType); $netTask = $asTask.Invoke($null, @($WinRtTask)); $netTask.Wait(-1) | Out-Null; $netTask.Result }`,
            `[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null`,
            `$avail = Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])`,
            `if ($avail -ne 'Available') { Write-Output ('UNAVAILABLE:' + $avail); exit 0 }`,
            `$res = Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync('${safeMsg}')) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])`,
            `Write-Output ('RESULT:' + $res)`
        ].join('; ');
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
            windowsHide: true
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        child.on('error', (err) => resolve({ ok: false, error: err.message }));
        child.on('close', () => {
            const txt = out.trim();
            if (txt.includes('RESULT:Verified')) return resolve({ ok: true });
            if (txt.includes('RESULT:Canceled')) return resolve({ ok: false, canceled: true, error: 'キャンセルされました' });
            if (txt.includes('UNAVAILABLE:')) return resolve({ ok: false, error: 'このPCでは Windows Hello（PIN・指紋・顔認証）が有効になっていません' });
            return resolve({ ok: false, error: 'Windows Hello 本人確認に失敗しました' });
        });
    });
}

ipcMain.handle('auth:bio-status', () => {
    const m = loadBioMeta();
    return { registered: Boolean(m), username: (m && m.username) || '', credentialId: (m && m.credentialId) || '' };
});

ipcMain.handle('auth:bio-register', async (_ev, { username } = {}) => {
    try {
        const cfg = loadConfig();
        if (!cleanToken(cfg.authToken)) return { ok: false, error: '先にログインしてください' };
        if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'この環境では安全な鍵暗号化が利用できません' };
        const hello = await runWindowsHelloPrompt('StreamCast に Windows Hello 生体認証を登録します');
        if (!hello.ok) return hello;

        const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
        const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString('utf8');
        const credId = 'win_' + crypto.randomBytes(12).toString('hex');
        const deviceName = `Windows Hello (${os.hostname()})`;

        const resp = await fetchJson(
            `${cfg.serverUrl}/video/api/auth/biometric/register`,
            'POST',
            authHeaders(cfg),
            { credentialId: credId, publicKeySpkiB64: spkiDer.toString('base64'), deviceName, kind: 'windows_hello' }
        );
        if (!resp.ok) return { ok: false, error: (resp.data && resp.data.error) || 'サーバー登録に失敗しました' };

        const encBuf = safeStorage.encryptString(privPem);
        fs.writeFileSync(bioKeyPath(), encBuf);
        fs.writeFileSync(bioMetaPath(), JSON.stringify({ credentialId: credId, username: String(username || ''), deviceName, createdAt: Date.now() }, null, 2), 'utf8');
        return { ok: true, message: 'Windows Hello 生体認証を登録しました' };
    } catch (e) {
        return { ok: false, error: e.message || '登録エラー' };
    }
});

ipcMain.handle('auth:bio-unregister', () => {
    try { if (fs.existsSync(bioKeyPath())) fs.unlinkSync(bioKeyPath()); } catch {}
    try { if (fs.existsSync(bioMetaPath())) fs.unlinkSync(bioMetaPath()); } catch {}
    return { ok: true };
});

ipcMain.handle('auth:bio-login', async () => {
    try {
        const m = loadBioMeta();
        if (!m) return { ok: false, error: 'Windows Hello 生体認証はまだ登録されていません' };
        if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: '安全な鍵復号が利用できません' };
        const cfg = loadConfig();

        const chResp = await fetchJson(
            `${cfg.serverUrl}/video/api/auth/biometric/challenge`,
            'POST',
            { 'X-SC-Client': 'native_app' },
            { credentialId: m.credentialId }
        );
        if (!chResp.ok || !chResp.data || !chResp.data.challenge) {
            return { ok: false, error: (chResp.data && chResp.data.error) || '生体認証チャレンジ取得に失敗しました' };
        }

        const promptLabel = m.username ? `StreamCast (@${m.username}) にログイン` : 'StreamCast にログイン';
        const hello = await runWindowsHelloPrompt(promptLabel);
        if (!hello.ok) return hello;

        const privPem = safeStorage.decryptString(fs.readFileSync(bioKeyPath()));
        const sigBuf = crypto.sign('sha256', Buffer.from(chResp.data.challenge, 'utf8'), privPem);

        const verResp = await fetchJson(
            `${cfg.serverUrl}/video/api/auth/biometric/verify`,
            'POST',
            { 'X-SC-Client': 'native_app' },
            { credentialId: m.credentialId, challenge: chResp.data.challenge, signatureB64: sigBuf.toString('base64') }
        );
        if (!verResp.ok || !verResp.data || !cleanToken(verResp.data.accessToken)) {
            return { ok: false, error: (verResp.data && verResp.data.error) || '生体認証ログインに失敗しました' };
        }
        saveConfig({
            authToken: cleanToken(verResp.data.accessToken),
            cachedUser: {
                id: verResp.data.userId,
                username: verResp.data.username,
                display_name: verResp.data.display_name || verResp.data.username,
                role: verResp.data.role,
                icon: verResp.data.icon || ''
            }
        });
        return { ok: true, user: verResp.data };
    } catch (e) {
        return { ok: false, error: e.message || 'Windows Hello ログインエラー' };
    }
});

ipcMain.handle('auth:google-login', async () => {
    try {
        const cfg = loadConfig();
        const initRes = await fetchJson(`${cfg.serverUrl}/video/api/auth/native-bridge/init`, 'POST', { 'X-SC-Client': 'native_app' }, {});
        if (!initRes.ok || !initRes.data || !initRes.data.bridgeCode || !initRes.data.loginUrl) {
            return { ok: false, error: 'Google ログインの開始に失敗しました' };
        }
        const { bridgeCode, pollSecret, loginUrl } = initRes.data;
        await shell.openExternal(loginUrl);

        const deadline = Date.now() + 180 * 1000;
        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 1500));
            const pollRes = await fetchJson(
                `${cfg.serverUrl}/video/api/auth/native-bridge/poll?code=${encodeURIComponent(bridgeCode)}&secret=${encodeURIComponent(pollSecret)}`,
                'GET',
                { 'X-SC-Client': 'native_app' }
            );
            if (!pollRes.ok) {
                if (pollRes.status === 404) return { ok: false, error: 'Google ログインがタイムアウトしました' };
                continue;
            }
            if (pollRes.data && pollRes.data.status === 'ready' && cleanToken(pollRes.data.accessToken)) {
                const u = pollRes.data.user || {};
                saveConfig({
                    authToken: cleanToken(pollRes.data.accessToken),
                    cachedUser: {
                        id: u.userId,
                        username: u.username,
                        display_name: u.display_name || u.username,
                        role: u.role,
                        icon: u.icon || ''
                    }
                });
                bringMainWindowToFront();
                return { ok: true, user: u };
            }
        }
        return { ok: false, error: 'Google ログインがタイムアウトしました' };
    } catch (e) {
        return { ok: false, error: e.message || 'Google ログインエラー' };
    }
});

ipcMain.on('desktop:toggle-mini', () => toggleMiniAlwaysOnTop());
ipcMain.on('desktop:set-fullscreen', (_ev, flag) => {
    if (mainWin && !mainWin.isDestroyed()) mainWin.setFullScreen(Boolean(flag));
});
ipcMain.handle('desktop:get-tv-device-info', () => getOrCreateTvDeviceInfo());
ipcMain.handle('tv:ws-start', () => startMainTvWs());
ipcMain.on('tv:ws-stop', () => stopMainTvWs());
ipcMain.on('tv:ws-state', (_ev, st) => {
    if (!tvWs || tvWs.readyState !== WebSocket.OPEN) return;
    const cfg = loadConfig();
    const info = getOrCreateTvDeviceInfo();
    try {
        tvWs.send(JSON.stringify({
            type: 'device_state',
            deviceId: info.deviceId,
            ...(cfg.authToken ? { token: cfg.authToken } : {}),
            state: st || {}
        }));
    } catch {}
});

ipcMain.handle('app:consume-deep-link', () => {
    const u = pendingDeepLinkUrl;
    pendingDeepLinkUrl = '';
    return u;
});

app.whenReady().then(async () => {
    // streamcast:// カスタムURLプロトコルをOS (HKCU) へ自動登録
    try {
        if (process.defaultApp && process.argv.length >= 2) {
            app.setAsDefaultProtocolClient('streamcast', process.execPath, [path.resolve(process.argv[1])]);
        } else {
            app.setAsDefaultProtocolClient('streamcast');
        }
    } catch {}
    await startLocalStreamProxy();
    createBgAudioWindow();
    createMainWindow();
    tray = new Tray(getAppIcon());
    tray.on('double-click', () => { if (mainWin) { mainWin.show(); mainWin.focus(); } });
    rebuildTrayMenu();

    globalShortcut.register('MediaPlayPause', () => {
        if (currentBgAudio.active && bgAudioWin && !bgAudioWin.isDestroyed()) {
            bgAudioWin.webContents.send('bg-audio-toggle');
        }
    });
    globalShortcut.register('CommandOrControl+Shift+M', () => toggleMiniAlwaysOnTop());
});

app.on('before-quit', () => {
    isQuitting = true;
    if (bgAudioWin && !bgAudioWin.isDestroyed()) {
        try { bgAudioWin.webContents.send('bg-audio-stop'); } catch {}
        try { bgAudioWin.destroy(); } catch {}
        bgAudioWin = null;
    }
});

app.on('window-all-closed', () => {
    isQuitting = true;
    app.quit();
});

// ─── アプリ直接ライブ配信 (WSS -> Server FFmpeg -> RTMP) ───────
let liveIngestWs = null;

function stopLiveIngestWs(sendStop = true) {
    const ws = liveIngestWs;
    liveIngestWs = null;
    if (!ws) return;
    try {
        if (sendStop && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'stop' }));
        }
    } catch {}
    try { ws.close(); } catch {}
}

ipcMain.handle('live:get-desktop-sources', async () => {
    try {
        const list = await desktopCapturer.getSources({
            types: ['screen', 'window'],
            thumbnailSize: { width: 240, height: 135 },
            fetchWindowIcons: false
        });
        return {
            ok: true,
            sources: list.map((s) => ({
                id: s.id,
                name: s.name,
                kind: String(s.id || '').startsWith('screen:') ? 'screen' : 'window',
                thumbnailDataUrl: s.thumbnail ? s.thumbnail.toDataURL() : ''
            }))
        };
    } catch (e) {
        return { ok: false, error: e && e.message ? e.message : '画面ソースを取得できませんでした', sources: [] };
    }
});

ipcMain.handle('live:ingest-start', async (_ev, payload = {}) => {
    stopLiveIngestWs(false);
    const cfg = loadConfig();
    if (!cfg.authToken) return { ok: false, error: 'ライブ配信を行うにはログインしてください' };
    try {
        const base = String(cfg.serverUrl || '').replace(/\/+$/, '');
        const u = new URL(base);
        const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
        const fmt = payload.format === 'flv' ? 'flv' : 'webm';
        const hasAudio = payload.hasAudio === false ? '0' : '1';
        const bitrate = Math.max(500, Math.min(6000, parseInt(payload.bitrate, 10) || 2500));
        const wsUrl = `${wsProto}//${u.host}/video/ws/live-ingest?format=${fmt}&hasAudio=${hasAudio}&bitrate=${bitrate}`;

        return await new Promise((resolve) => {
            let settled = false;
            const ws = new WebSocket(wsUrl, {
                headers: {
                    'Authorization': `Bearer ${cfg.authToken}`,
                    'User-Agent': APP_UA
                }
            });
            liveIngestWs = ws;
            const emit = (evObj) => {
                if (mainWin && !mainWin.isDestroyed()) {
                    mainWin.webContents.send('live:ingest-event', evObj);
                }
            };
            const done = (res) => {
                if (settled) return;
                settled = true;
                resolve(res);
            };
            const t = setTimeout(() => done({ ok: false, error: '配信サーバー接続タイムアウト' }), 12000);
            ws.on('open', () => {
                clearTimeout(t);
                try {
                    ws.send(JSON.stringify({
                        type: 'start',
                        format: fmt,
                        hasAudio: payload.hasAudio !== false,
                        bitrate,
                        title: String(payload.title || ''),
                        description: String(payload.description || ''),
                        visibility: String(payload.visibility || 'public'),
                        saveArchive: Boolean(payload.saveArchive)
                    }));
                } catch {}
                done({ ok: true });
            });
            ws.on('message', (data) => {
                try {
                    const obj = JSON.parse(data.toString('utf8'));
                    emit(obj);
                } catch {}
            });
            ws.on('error', (err) => {
                clearTimeout(t);
                const msg = (err && err.message) || '配信WebSocketエラー';
                emit({ type: 'error', error: msg });
                done({ ok: false, error: msg });
            });
            ws.on('close', () => {
                clearTimeout(t);
                if (liveIngestWs === ws) liveIngestWs = null;
                emit({ type: 'closed' });
                done({ ok: false, error: '配信サーバーから切断されました' });
            });
        });
    } catch (e) {
        return { ok: false, error: (e && e.message) || '配信接続に失敗しました' };
    }
});

ipcMain.on('live:ingest-chunk', (_ev, ab) => {
    if (!liveIngestWs || liveIngestWs.readyState !== WebSocket.OPEN) return;
    if (liveIngestWs.bufferedAmount > 4 * 1024 * 1024) return;
    try {
        const buf = Buffer.isBuffer(ab) ? ab : Buffer.from(ab);
        if (buf.length > 0) liveIngestWs.send(buf, { binary: true });
    } catch {}
});

ipcMain.on('live:ingest-stop', () => {
    stopLiveIngestWs(true);
});

// ─── リアルタイムプレゼンス & フレンド/端末間 Watch Party 招待 WebSocket ───
let presenceWs = null;
let presenceReconnectTimer = null;
let presenceHbTimer = null;
let presenceWantActive = false;
let presenceLastActivity = { type: 'idle', videoId: '', videoTitle: '' };

function stopPresenceWs() {
    presenceWantActive = false;
    clearTimeout(presenceReconnectTimer); presenceReconnectTimer = null;
    clearInterval(presenceHbTimer); presenceHbTimer = null;
    if (presenceWs) {
        const old = presenceWs;
        presenceWs = null;
        try { old.close(); } catch {}
    }
}

function sendPresencePayload(type) {
    if (!presenceWs || presenceWs.readyState !== WebSocket.OPEN) return;
    const cfg = loadConfig();
    const devId = getOrCreateWinDeviceId(cfg);
    const devName = `${os.hostname() || 'Windows PC'} (Windows)`;
    try {
        presenceWs.send(JSON.stringify({
            type,
            deviceId: devId,
            deviceName: devName,
            platform: 'windows',
            activity: presenceLastActivity
        }));
    } catch {}
}

function startPresenceWs() {
    const cfg = loadConfig();
    if (!cleanToken(cfg.authToken)) { stopPresenceWs(); return; }
    presenceWantActive = true;
    if (presenceWs && (presenceWs.readyState === WebSocket.OPEN || presenceWs.readyState === WebSocket.CONNECTING)) {
        sendPresencePayload('presence_update');
        return;
    }
    clearTimeout(presenceReconnectTimer);
    try {
        const base = String(cfg.serverUrl || '').replace(/\/+$/, '');
        const u = new URL(base);
        const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${wsProto}//${u.host}/video/ws`;
        const ws = new WebSocket(wsUrl, { headers: authHeaders(cfg) });
        presenceWs = ws;

        ws.on('open', () => {
            sendPresencePayload('presence_hello');
            clearInterval(presenceHbTimer);
            presenceHbTimer = setInterval(() => sendPresencePayload('presence_update'), 25000);
        });
        ws.on('message', (raw) => {
            try {
                const msg = JSON.parse(raw.toString('utf8'));
                if (mainWin && !mainWin.isDestroyed()) {
                    mainWin.webContents.send('presence:event', msg);
                }
            } catch {}
        });
        ws.on('close', () => {
            if (presenceWs === ws) presenceWs = null;
            clearInterval(presenceHbTimer); presenceHbTimer = null;
            if (presenceWantActive) {
                presenceReconnectTimer = setTimeout(() => startPresenceWs(), 6000);
            }
        });
        ws.on('error', () => {
            try { ws.close(); } catch {}
        });
    } catch {
        if (presenceWantActive) {
            presenceReconnectTimer = setTimeout(() => startPresenceWs(), 8000);
        }
    }
}

ipcMain.handle('presence:start', () => {
    startPresenceWs();
    return { ok: true, deviceId: getOrCreateWinDeviceId(loadConfig()) };
});
ipcMain.on('presence:update-activity', (_ev, act) => {
    if (act && typeof act === 'object') presenceLastActivity = act;
    sendPresencePayload('presence_update');
});
ipcMain.on('presence:stop', () => stopPresenceWs());
ipcMain.handle('presence:get-device-id', () => getOrCreateWinDeviceId(loadConfig()));
ipcMain.on('app:notify-alert', (_ev, payload = {}) => {
    try {
        const title = String(payload.title || 'StreamCast').slice(0, 80);
        const body = String(payload.body || '').slice(0, 200);
        const unfocused = !mainWin || mainWin.isDestroyed() || !mainWin.isVisible() || mainWin.isMinimized() || !mainWin.isFocused();
        if (mainWin && !mainWin.isDestroyed() && unfocused) {
            try { mainWin.flashFrame(true); } catch {}
        }
        if (unfocused && Notification && Notification.isSupported()) {
            const n = new Notification({ title, body, silent: true });
            n.on('click', () => {
                if (mainWin && !mainWin.isDestroyed()) {
                    if (mainWin.isMinimized()) mainWin.restore();
                    mainWin.show();
                    mainWin.focus();
                }
            });
            n.show();
        }
    } catch {}
});

// ─── Windows アプリ詳細エラー自動収集バッチ送信 (/api/client-errors/report) ───
const winErrorQueue = [];
const winRecentErrFp = new Map();
let winErrorFlushTimer = null;

function flushWinClientErrors() {
    clearTimeout(winErrorFlushTimer);
    winErrorFlushTimer = null;
    if (!winErrorQueue.length) return;
    const batch = winErrorQueue.splice(0, 20);
    try {
        const cfg = loadConfig();
        const base = String(cfg.serverUrl || '').replace(/\/+$/, '');
        if (!base) return;
        fetchJson(`${base}/video/api/client-errors/report`, 'POST', authHeaders(cfg), { events: batch }).catch(() => {});
    } catch {}
}

function queueWinClientError(ev) {
    try {
        if (!ev) return;
        const url = String(ev.url || '');
        if (url.includes('/api/client-errors/report')) return;
        const now = Date.now();
        const fp = `${ev.category || ''}|${ev.httpStatus || 0}|${url.split('?')[0]}|${String(ev.message || '').slice(0, 80)}`;
        const prev = winRecentErrFp.get(fp);
        if (prev && (now - prev) < 4000) return;
        winRecentErrFp.set(fp, now);
        if (winRecentErrFp.size > 100) winRecentErrFp.clear();
        winErrorQueue.push({
            platform: 'windows',
            category: ev.category || 'app_error',
            level: ev.level || 'error',
            message: String(ev.message || '').slice(0, 1000),
            url: url.slice(0, 900),
            pageUrl: String(ev.pageUrl || 'windows-app').slice(0, 240),
            httpMethod: ev.httpMethod || '',
            httpStatus: Number(ev.httpStatus) || 0,
            stack: String(ev.stack || '').slice(0, 3500),
            appVersion: app.getVersion(),
            deviceInfo: `Windows ${os.release()} (${os.arch()}) / Electron ${process.versions.electron}`,
            sessionId: APP_SESSION_ID,
            context: ev.context || {}
        });
        if (winErrorQueue.length >= 10) flushWinClientErrors();
        else if (!winErrorFlushTimer) winErrorFlushTimer = setTimeout(flushWinClientErrors, 4000);
    } catch {}
}

ipcMain.on('app:report-error', (_ev, payload) => queueWinClientError(payload));
process.on('uncaughtException', (err) => {
    queueWinClientError({ category: 'crash', level: 'fatal', message: err && err.message ? err.message : String(err), stack: err && err.stack ? err.stack : '' });
    flushWinClientErrors();
});
process.on('unhandledRejection', (reason) => {
    queueWinClientError({ category: 'unhandled_rejection', level: 'error', message: reason && reason.message ? reason.message : String(reason), stack: reason && reason.stack ? reason.stack : '' });
});

app.on('will-quit', () => {
    flushWinClientErrors();
    stopPresenceWs();
    stopLiveIngestWs(true);
    stopMainTvWs();
    stopWatchPartyWs();
    globalShortcut.unregisterAll();
    if (streamProxyServer) try { streamProxyServer.close(); } catch {}
});

app.on('activate', () => {
    if (mainWin) mainWin.show(); else createMainWindow();
});
