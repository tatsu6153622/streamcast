/**
 * StreamCast YouTube / yt-dlp 認証・PO Token・ブラウザセッション統合マネージャー (lib/ytAuthManager.js)
 *
 * 機能:
 *  1. bgutil-ytdlp-pot-provider (内蔵 PO Token サーバー + yt-dlp プラグイン) の自動検出・ワンクリック導入・起動管理
 *  2. Google / YouTube 対話式ログイン (永続 Chromium プロファイル + CDP リモート操作) & バックグラウンド Cookie 自動延命
 *  3. 1クリック Chrome/Edge 拡張機能 (ZIPオンザフライ生成) によるゼロ手間 Cookie 同期 & 自動同期アラーム
 *  4. Cookie ヘルス診断・自動フォールバック (期限切れ / Bot判定時のクライアント自動切替)
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const WebSocket = require('ws');

const YOUTUBE_AUTH_COOKIE_NAMES = new Set([
    'SID', 'HSID', 'SSID', 'APISID', 'SAPISID',
    '__Secure-1PSID', '__Secure-3PSID',
    '__Secure-1PSIDTS', '__Secure-3PSIDTS',
    '__Secure-1PAPISID', '__Secure-3PAPISID',
    'LOGIN_INFO'
]);

const KEY_DESC_MAP = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46 }
};

/**
 * Pure JS IEEE CRC32 (for zero-dependency ZIP archive generation across all Node versions).
 */
const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        tbl[n] = c >>> 0;
    }
    return tbl;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

/**
 * Build an uncompressed (STORE) ZIP buffer from [{ name, data }] entries.
 */
function buildZipBuffer(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    const now = new Date();
    const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

    for (const entry of entries) {
        const nameBuf = Buffer.from(String(entry.name), 'utf8');
        const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
        const sum = crc32(dataBuf);

        const localHdr = Buffer.alloc(30);
        localHdr.writeUInt32LE(0x04034b50, 0);
        localHdr.writeUInt16LE(20, 4);
        localHdr.writeUInt16LE(0x0800, 6); // UTF-8
        localHdr.writeUInt16LE(0, 8);      // STORE
        localHdr.writeUInt16LE(dosTime, 10);
        localHdr.writeUInt16LE(dosDate, 12);
        localHdr.writeUInt32LE(sum, 14);
        localHdr.writeUInt32LE(dataBuf.length, 18);
        localHdr.writeUInt32LE(dataBuf.length, 22);
        localHdr.writeUInt16LE(nameBuf.length, 26);
        localHdr.writeUInt16LE(0, 28);

        localParts.push(localHdr, nameBuf, dataBuf);

        const cenHdr = Buffer.alloc(46);
        cenHdr.writeUInt32LE(0x02014b50, 0);
        cenHdr.writeUInt16LE(20, 4);
        cenHdr.writeUInt16LE(20, 6);
        cenHdr.writeUInt16LE(0x0800, 8);
        cenHdr.writeUInt16LE(0, 10);
        cenHdr.writeUInt16LE(dosTime, 12);
        cenHdr.writeUInt16LE(dosDate, 14);
        cenHdr.writeUInt32LE(sum, 16);
        cenHdr.writeUInt32LE(dataBuf.length, 20);
        cenHdr.writeUInt32LE(dataBuf.length, 24);
        cenHdr.writeUInt16LE(nameBuf.length, 28);
        cenHdr.writeUInt16LE(0, 30);
        cenHdr.writeUInt16LE(0, 32);
        cenHdr.writeUInt16LE(0, 34);
        cenHdr.writeUInt16LE(0, 36);
        cenHdr.writeUInt32LE(0, 38);
        cenHdr.writeUInt32LE(offset, 42);

        centralParts.push(cenHdr, nameBuf);
        offset += localHdr.length + nameBuf.length + dataBuf.length;
    }

    const centralBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, centralBuf, eocd]);
}

function execFilePromise(cmd, args, opts = {}) {
    return new Promise((resolve) => {
        execFile(cmd, args, { timeout: opts.timeout || 10000, maxBuffer: opts.maxBuffer || 2 * 1024 * 1024, env: opts.env || process.env }, (err, stdout, stderr) => {
            resolve({
                ok: !err,
                code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
                stdout: String(stdout || '').trim(),
                stderr: String(stderr || '').trim(),
                error: err ? err.message : null
            });
        });
    });
}

function findFreePort(host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, host, () => {
            const addr = srv.address();
            const port = addr && typeof addr === 'object' ? addr.port : 0;
            srv.close(() => resolve(port));
        });
    });
}

function httpGetJson(url, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        const mod = url.startsWith('https://') ? https : http;
        const req = mod.get(url, { timeout: timeoutMs }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', d => { body += d; });
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 400) {
                    try { resolve(JSON.parse(body)); } catch (e) { resolve({ raw: body }); }
                } else {
                    reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
                }
            });
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

function downloadToFile(url, destPath, redirects = 0) {
    return new Promise((resolve, reject) => {
        if (redirects > 5) return reject(new Error('Too many redirects'));
        const req = https.get(url, { headers: { 'User-Agent': 'StreamCast-Installer/1.0' }, timeout: 30000 }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = new URL(res.headers.location, url).toString();
                res.resume();
                return downloadToFile(nextUrl, destPath, redirects + 1).then(resolve, reject);
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode} while downloading ${url}`));
            }
            fs.mkdirSync(path.dirname(destPath), { recursive: true });
            const out = fs.createWriteStream(destPath);
            res.pipe(out);
            out.on('finish', () => out.close(() => resolve(destPath)));
            out.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('Download timeout')));
        req.on('error', reject);
    });
}

function parseNetscapeCookies(text) {
    const out = [];
    const lines = String(text || '').split(/\r?\n/);
    for (const raw of lines) {
        let line = raw.trim();
        if (!line) continue;
        let httpOnly = false;
        if (line.startsWith('#HttpOnly_')) {
            httpOnly = true;
            line = line.slice('#HttpOnly_'.length);
        } else if (line.startsWith('#')) {
            continue;
        }
        const cols = line.split('\t');
        if (cols.length < 7) continue;
        const domain = cols[0].trim();
        if (!domain) continue;
        out.push({
            domain,
            includeSubdomains: cols[1].toUpperCase() === 'TRUE',
            path: cols[2] || '/',
            secure: cols[3].toUpperCase() === 'TRUE',
            httpOnly,
            expires: parseInt(cols[4], 10) || 0,
            name: cols[5],
            value: cols.slice(6).join('\t')
        });
    }
    return out;
}

function serializeNetscapeCookies(cookies) {
    const lines = ['# Netscape HTTP Cookie File', '# Generated by StreamCast ytAuthManager'];
    for (const c of cookies) {
        if (!c || !c.domain || !c.name) continue;
        const dom = String(c.domain);
        const incSub = dom.startsWith('.') ? 'TRUE' : 'FALSE';
        const cPath = String(c.path || '/');
        const sec = c.secure ? 'TRUE' : 'FALSE';
        const rawExp = Number(c.expires || c.expirationDate || 0);
        const exp = (Number.isFinite(rawExp) && rawExp > 0) ? Math.floor(rawExp) : 0;
        const prefix = c.httpOnly ? '#HttpOnly_' : '';
        lines.push(`${prefix}${dom}\t${incSub}\t${cPath}\t${sec}\t${exp}\t${String(c.name)}\t${String(c.value ?? '')}`);
    }
    return lines.join('\n') + '\n';
}

function createYtAuthManager({ rootDir, getYtDlpSpawnEnv, ensureWritableCookieDir, normalizeCookieContent, encryptSecret, decryptSecret, logYtDownload }) {
    const dataDir = path.join(rootDir, 'data');
    const configPath = path.join(dataDir, 'yt_auth_config.json');
    const potDir = path.join(dataDir, 'bgutil-pot-provider');
    const browserProfileDir = path.join(dataDir, 'yt-browser-profile');
    const pwBrowsersDir = path.join(dataDir, 'pw-browsers');
    const pyDepsDir = path.join(dataDir, 'pydeps');
    const vendorPyDepsDir = path.join(rootDir, 'vendor', 'pydeps');
    const managedCookieFilename = 'youtube_account.txt';

    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(pwBrowsersDir, { recursive: true });
    fs.mkdirSync(pyDepsDir, { recursive: true });

    let authConfig = {
        potAutoStart: false,
        potPort: 4416,
        autoKeepAliveEnabled: false,
        keepAliveIntervalHours: 3,
        preferCookieFreeFallback: true,
        preferCookieFreeFirst: true,
        cookieFreeClients: 'mweb,web_safari,android_vr',
        syncTokenEnc: '',
        lastKeepAliveAt: null,
        lastKeepAliveOk: null,
        lastKeepAliveMessage: '',
        cookieHealthMarks: {} // path/name -> { botRejectedAt, error }
    };

    function saveConfig() {
        try {
            fs.writeFileSync(configPath, JSON.stringify(authConfig, null, 2), { encoding: 'utf8', mode: 0o600 });
        } catch (e) {
            console.warn('[ytAuthManager] saveConfig failed:', e.message);
        }
    }

    function loadConfig() {
        try {
            if (fs.existsSync(configPath)) {
                const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
                if (parsed && typeof parsed === 'object') {
                    authConfig = Object.assign(authConfig, parsed);
                }
            }
        } catch (e) {}
        if (!authConfig.syncTokenEnc) {
            const rawToken = crypto.randomBytes(24).toString('hex');
            authConfig.syncTokenEnc = encryptSecret ? encryptSecret(rawToken) : rawToken;
            saveConfig();
        }
    }
    loadConfig();

    function getSyncToken() {
        const dec = decryptSecret ? decryptSecret(authConfig.syncTokenEnc) : authConfig.syncTokenEnc;
        if (dec && dec.length >= 16) return dec;
        const fresh = crypto.randomBytes(24).toString('hex');
        authConfig.syncTokenEnc = encryptSecret ? encryptSecret(fresh) : fresh;
        saveConfig();
        return fresh;
    }

    function rotateSyncToken() {
        const fresh = crypto.randomBytes(24).toString('hex');
        authConfig.syncTokenEnc = encryptSecret ? encryptSecret(fresh) : fresh;
        saveConfig();
        return fresh;
    }

    function verifySyncToken(candidate) {
        if (!candidate || typeof candidate !== 'string') return false;
        const expected = getSyncToken();
        const a = Buffer.from(candidate.trim(), 'utf8');
        const b = Buffer.from(expected, 'utf8');
        if (a.length !== b.length) return false;
        return crypto.timingSafeEqual(a, b);
    }

    // ==========================================
    // 1. 環境・バイナリ・PO Token Server 検出と起動管理
    // ==========================================
    let potProc = null;
    let potHealthy = false;
    let potLastError = '';
    let potRuntimeMode = '';
    const potInstallState = { installing: false, step: 'idle', error: null, startedAt: null, finishedAt: null, logs: [] };
    const browserInstallState = { installing: false, step: 'idle', error: null, startedAt: null, finishedAt: null, logs: [] };

    function pushInstallLog(state, msg) {
        const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
        state.logs.push(line);
        if (state.logs.length > 120) state.logs.shift();
    }

    function runCmdLogged(state, cmd, args, opts = {}) {
        return new Promise((resolve, reject) => {
            pushInstallLog(state, `$ ${cmd} ${args.join(' ')}`);
            const p = spawn(cmd, args, {
                cwd: opts.cwd || rootDir,
                env: Object.assign({}, process.env, opts.env || {})
            });
            let tail = '';
            const onChunk = (chunk) => {
                const lines = String(chunk).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                for (const l of lines) {
                    pushInstallLog(state, l);
                    tail += l + '\n';
                    if (tail.length > 4000) tail = tail.slice(-2000);
                }
            };
            p.stdout.on('data', onChunk);
            p.stderr.on('data', onChunk);
            p.on('error', reject);
            p.on('close', (code) => {
                if (code === 0) return resolve(tail);
                reject(new Error(`${cmd} exited with code ${code}: ${tail.trim().split('\n').slice(-3).join(' ')}`));
            });
        });
    }

    async function findDenoBinary() {
        const cands = ['/usr/local/bin/deno', '/root/.deno/bin/deno', '/home/ubuntu/.deno/bin/deno', '/var/www/.deno/bin/deno'];
        for (const c of cands) {
            if (fs.existsSync(c)) return c;
        }
        const res = await execFilePromise('which', ['deno'], { timeout: 3000 });
        return res.ok && res.stdout ? res.stdout.split('\n')[0].trim() : null;
    }

    function isPotPluginInstalled() {
        const pluginCandidates = [
            path.join(pyDepsDir, 'yt_dlp_plugins', 'extractor', 'getpot_bgutil.py'),
            path.join(pyDepsDir, 'yt_dlp_plugins', 'extractor', 'getpot_bgutil_http.py'),
            path.join(vendorPyDepsDir, 'yt_dlp_plugins', 'extractor', 'getpot_bgutil.py'),
            path.join(vendorPyDepsDir, 'yt_dlp_plugins', 'extractor', 'getpot_bgutil_http.py'),
            '/var/www/.local/lib/python3.12/site-packages/yt_dlp_plugins/extractor/getpot_bgutil.py',
            '/var/www/.local/lib/python3.12/site-packages/yt_dlp_plugins/extractor/getpot_bgutil_http.py'
        ];
        if (pluginCandidates.some(p => fs.existsSync(p))) return true;
        // dist-info check as secondary check
        for (const d of [pyDepsDir, vendorPyDepsDir]) {
            try {
                if (fs.existsSync(d) && fs.readdirSync(d).some(n => n.toLowerCase().startsWith('bgutil_ytdlp_pot_provider'))) {
                    return true;
                }
            } catch (e) {}
        }
        return false;
    }

    function getPotServerEntry() {
        const serverDir = path.join(potDir, 'server');
        const tsEntry = path.join(serverDir, 'src', 'main.ts');
        const jsEntry = path.join(serverDir, 'build', 'main.js');
        return {
            serverDir,
            hasTs: fs.existsSync(tsEntry),
            hasJs: fs.existsSync(jsEntry),
            tsEntry,
            jsEntry
        };
    }

    async function pingPotServer() {
        const port = Number(authConfig.potPort) || 4416;
        try {
            await httpGetJson(`http://127.0.0.1:${port}/ping`, 2000);
            potHealthy = true;
            potLastError = '';
            return true;
        } catch (e) {
            potHealthy = false;
            return false;
        }
    }

    async function startPotServer() {
        if (potProc && !potProc.killed) {
            if (await pingPotServer()) return { ok: true, alreadyRunning: true, url: `http://127.0.0.1:${authConfig.potPort || 4416}` };
        }
        const entry = getPotServerEntry();
        if (!entry.hasTs && !entry.hasJs) {
            potLastError = 'PO Token サーバーが未導入です';
            return { ok: false, error: potLastError };
        }
        const port = Number(authConfig.potPort) || 4416;
        const denoBin = await findDenoBinary();
        let cmd = null;
        let args = [];
        if (entry.hasJs) {
            cmd = process.execPath;
            args = [entry.jsEntry, '--port', String(port), '--host', '127.0.0.1'];
            potRuntimeMode = 'node';
        } else if (entry.hasTs && denoBin) {
            cmd = denoBin;
            args = ['run', '--allow-env', '--allow-net', '--allow-ffi=.', '--allow-read=.', entry.tsEntry, '--port', String(port), '--host', '127.0.0.1'];
            potRuntimeMode = 'deno';
        } else {
            potLastError = '実行ランタイム (Deno または Node ビルド) が見つかりません';
            return { ok: false, error: potLastError };
        }

        potLastError = '';
        const child = spawn(cmd, args, {
            cwd: entry.serverDir,
            env: Object.assign({}, process.env, { DENO_DIR: path.join(dataDir, 'deno-cache') })
        });
        potProc = child;
        child.stderr.on('data', d => {
            const s = String(d).trim();
            if (s) potLastError = s.slice(-400);
        });
        child.stdout.on('data', d => {
            const s = String(d).trim();
            if (s && /error/i.test(s)) potLastError = s.slice(-400);
        });
        child.on('exit', (code) => {
            if (potProc === child) {
                potProc = null;
                potHealthy = false;
                if (code !== 0 && !potLastError) potLastError = `exit code ${code}`;
            }
        });

        for (let i = 0; i < 12; i++) {
            await new Promise(r => setTimeout(r, 350));
            if (await pingPotServer()) {
                return { ok: true, url: `http://127.0.0.1:${port}`, runtime: potRuntimeMode };
            }
            if (!potProc) break;
        }
        return { ok: false, error: potLastError || 'PO Token サーバー起動タイムアウト' };
    }

    function stopPotServer() {
        if (potProc && !potProc.killed) {
            try { potProc.kill('SIGTERM'); } catch (e) {}
        }
        potProc = null;
        potHealthy = false;
        return { ok: true };
    }

    function installPotProvider() {
        if (potInstallState.installing) {
            return { started: false, alreadyRunning: true, state: potInstallState };
        }
        potInstallState.installing = true;
        potInstallState.step = 'starting';
        potInstallState.error = null;
        potInstallState.logs = [];
        potInstallState.startedAt = new Date().toISOString();
        potInstallState.finishedAt = null;

        (async () => {
            try {
                // Step 1: Python plugin
                potInstallState.step = 'installing_python_plugin';
                fs.mkdirSync(pyDepsDir, { recursive: true });
                let pipOk = false;
                try {
                    await runCmdLogged(potInstallState, 'python3', ['-m', 'pip', 'install', '--upgrade', '--no-cache-dir', '--target', pyDepsDir, 'bgutil-ytdlp-pot-provider']);
                    pipOk = true;
                } catch (e1) {
                    pushInstallLog(potInstallState, `pip target warn: ${e1.message}`);
                }
                if (!pipOk) {
                    await runCmdLogged(potInstallState, 'python3', ['-m', 'pip', 'install', '--upgrade', '--break-system-packages', '--target', pyDepsDir, 'bgutil-ytdlp-pot-provider']);
                }

                // Step 2: Fetch repository
                potInstallState.step = 'downloading_server';
                const gitRes = await execFilePromise('git', ['--version'], { timeout: 3000 });
                if (fs.existsSync(potDir)) {
                    const tmpOld = `${potDir}_bak_${Date.now()}`;
                    try { fs.renameSync(potDir, tmpOld); fs.rmSync(tmpOld, { recursive: true, force: true }); } catch (e) {}
                }
                if (gitRes.ok) {
                    await runCmdLogged(potInstallState, 'git', ['clone', '--single-branch', '--depth', '1', 'https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git', potDir]);
                } else {
                    const tarPath = path.join(dataDir, 'bgutil-pot.tar.gz');
                    await downloadToFile('https://github.com/Brainicism/bgutil-ytdlp-pot-provider/archive/refs/heads/master.tar.gz', tarPath);
                    fs.mkdirSync(potDir, { recursive: true });
                    await runCmdLogged(potInstallState, 'tar', ['-xzf', tarPath, '-C', potDir, '--strip-components=1']);
                    try { fs.unlinkSync(tarPath); } catch (e) {}
                }

                // Step 3: Dependencies (prefer Deno, fallback Node build)
                const serverDir = path.join(potDir, 'server');
                const denoBin = await findDenoBinary();
                let builtOk = false;
                if (denoBin) {
                    potInstallState.step = 'installing_deno_deps';
                    try {
                        await runCmdLogged(potInstallState, denoBin, ['install', '--allow-scripts=npm:canvas', '--frozen'], {
                            cwd: serverDir,
                            env: { DENO_DIR: path.join(dataDir, 'deno-cache') }
                        });
                        builtOk = true;
                    } catch (eDeno1) {
                        pushInstallLog(potInstallState, `Deno frozen install warn: ${eDeno1.message}`);
                        try {
                            await runCmdLogged(potInstallState, denoBin, ['install', '--allow-scripts=npm:canvas'], {
                                cwd: serverDir,
                                env: { DENO_DIR: path.join(dataDir, 'deno-cache') }
                            });
                            builtOk = true;
                        } catch (eDeno2) {
                            pushInstallLog(potInstallState, `Deno install warn: ${eDeno2.message}`);
                        }
                    }
                }
                if (!builtOk) {
                    potInstallState.step = 'building_node_server';
                    await runCmdLogged(potInstallState, 'npm', ['ci'], { cwd: serverDir });
                    await runCmdLogged(potInstallState, 'npx', ['tsc'], { cwd: serverDir });
                    builtOk = true;
                }

                // Step 4: Start & verify
                potInstallState.step = 'starting_server';
                const startRes = await startPotServer();
                if (!startRes.ok) {
                    throw new Error(startRes.error || 'PO Token サーバー起動確認に失敗しました');
                }
                potInstallState.step = 'done';
                pushInstallLog(potInstallState, `PO Token Server ready at ${startRes.url} (${potRuntimeMode})`);
            } catch (err) {
                potInstallState.step = 'failed';
                potInstallState.error = err.message;
                pushInstallLog(potInstallState, `FAILED: ${err.message}`);
            } finally {
                potInstallState.installing = false;
                potInstallState.finishedAt = new Date().toISOString();
            }
        })();

        return { started: true, state: potInstallState };
    }

    // ==========================================
    // 2. Chromium 検出・導入・対話式 Google ログイン & 自動更新
    // ==========================================
    function findBrowserBinarySync() {
        const systemCandidates = [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium'
        ];
        for (const p of systemCandidates) {
            if (fs.existsSync(p)) return p;
        }
        // Search user-installed Playwright / Puppeteer Chrome under data/pw-browsers
        const searchRoots = [pwBrowsersDir, '/home/ubuntu/.cache/ms-playwright', '/var/www/.cache/ms-playwright'];
        const binNames = new Set(['chrome', 'chromium', 'headless_shell']);
        for (const sr of searchRoots) {
            if (!fs.existsSync(sr)) continue;
            const stack = [{ dir: sr, depth: 0 }];
            while (stack.length > 0) {
                const { dir, depth } = stack.pop();
                if (depth > 4) continue;
                let entries = [];
                try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
                for (const ent of entries) {
                    const full = path.join(dir, ent.name);
                    if (ent.isFile() || ent.isSymbolicLink()) {
                        if (binNames.has(ent.name)) return full;
                    } else if (ent.isDirectory()) {
                        stack.push({ dir: full, depth: depth + 1 });
                    }
                }
            }
        }
        return null;
    }

    function installManagedBrowser() {
        if (browserInstallState.installing) {
            return { started: false, alreadyRunning: true, state: browserInstallState };
        }
        const existing = findBrowserBinarySync();
        if (existing) {
            return { started: false, alreadyInstalled: true, binary: existing, state: browserInstallState };
        }
        browserInstallState.installing = true;
        browserInstallState.step = 'starting';
        browserInstallState.error = null;
        browserInstallState.logs = [];
        browserInstallState.startedAt = new Date().toISOString();
        browserInstallState.finishedAt = null;

        (async () => {
            try {
                fs.mkdirSync(pwBrowsersDir, { recursive: true });
                browserInstallState.step = 'installing_chromium';
                const env = { PLAYWRIGHT_BROWSERS_PATH: pwBrowsersDir, npm_config_cache: path.join(dataDir, 'npm-cache') };
                let ok = false;
                try {
                    await runCmdLogged(browserInstallState, 'npx', ['--yes', 'playwright', 'install', 'chromium'], { cwd: dataDir, env });
                    ok = Boolean(findBrowserBinarySync());
                } catch (e1) {
                    pushInstallLog(browserInstallState, `playwright chromium warn: ${e1.message}`);
                }
                if (!ok) {
                    await runCmdLogged(browserInstallState, 'python3', ['-m', 'pip', 'install', '--no-cache-dir', '--target', pyDepsDir, 'playwright']);
                    await runCmdLogged(browserInstallState, 'python3', ['-m', 'playwright', 'install', 'chromium'], {
                        env: { PYTHONPATH: pyDepsDir, PLAYWRIGHT_BROWSERS_PATH: pwBrowsersDir }
                    });
                }
                const found = findBrowserBinarySync();
                if (!found) throw new Error('Chromium バイナリの検出に失敗しました (手動で sudo apt install chromium が必要な場合があります)');
                browserInstallState.step = 'done';
                pushInstallLog(browserInstallState, `Chromium ready: ${found}`);
            } catch (err) {
                browserInstallState.step = 'failed';
                browserInstallState.error = err.message;
                pushInstallLog(browserInstallState, `FAILED: ${err.message}`);
            } finally {
                browserInstallState.installing = false;
                browserInstallState.finishedAt = new Date().toISOString();
            }
        })();

        return { started: true, state: browserInstallState };
    }

    // Minimal CDP over WebSocket client
    class CdpClient {
        constructor(wsUrl) {
            this.wsUrl = wsUrl;
            this.ws = null;
            this.seq = 1;
            this.pending = new Map();
        }
        connect() {
            return new Promise((resolve, reject) => {
                const ws = new WebSocket(this.wsUrl);
                this.ws = ws;
                const t = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 8000);
                ws.once('open', () => { clearTimeout(t); resolve(); });
                ws.once('error', (err) => { clearTimeout(t); reject(err); });
                ws.on('message', (raw) => {
                    try {
                        const msg = JSON.parse(String(raw));
                        if (msg.id && this.pending.has(msg.id)) {
                            const { res, rej } = this.pending.get(msg.id);
                            this.pending.delete(msg.id);
                            if (msg.error) rej(new Error(msg.error.message || 'CDP error'));
                            else res(msg.result || {});
                        }
                    } catch (e) {}
                });
                ws.on('close', () => {
                    for (const [, p] of this.pending) p.rej(new Error('CDP connection closed'));
                    this.pending.clear();
                });
            });
        }
        send(method, params = {}) {
            return new Promise((resolve, reject) => {
                if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                    return reject(new Error('CDP WebSocket not open'));
                }
                const id = this.seq++;
                const timer = setTimeout(() => {
                    if (this.pending.has(id)) {
                        this.pending.delete(id);
                        reject(new Error(`CDP timeout: ${method}`));
                    }
                }, 15000);
                this.pending.set(id, {
                    res: (v) => { clearTimeout(timer); resolve(v); },
                    rej: (e) => { clearTimeout(timer); reject(e); }
                });
                this.ws.send(JSON.stringify({ id, method, params }));
            });
        }
        close() {
            try { if (this.ws) this.ws.close(); } catch (e) {}
            this.ws = null;
        }
    }

    let browserMutex = Promise.resolve();
    function withBrowserLock(fn) {
        const next = browserMutex.then(fn, fn);
        browserMutex = next.catch(() => {});
        return next;
    }

    const activeBrowserProcs = new Set();

    async function releaseProfileLock({ killOrphans = true } = {}) {
        fs.mkdirSync(browserProfileDir, { recursive: true });
        if (killOrphans) {
            await execFilePromise('pkill', ['-9', '-f', `--user-data-dir=${browserProfileDir}`], { timeout: 3000 }).catch(() => {});
            await new Promise(r => setTimeout(r, 250));
        }
        for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile']) {
            const lp = path.join(browserProfileDir, lockName);
            try { fs.unlinkSync(lp); } catch (e) {}
        }
    }

    async function launchCdpBrowser({ headless = true } = {}) {
        const bin = findBrowserBinarySync();
        if (!bin) throw new Error('サーバー上に Chromium が見つかりません');
        await releaseProfileLock({ killOrphans: true });

        const port = await findFreePort('127.0.0.1');
        const ua = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
        const args = [
            `--remote-debugging-port=${port}`,
            `--user-data-dir=${browserProfileDir}`,
            '--no-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            '--disable-blink-features=AutomationControlled',
            '--no-first-run',
            '--no-default-browser-check',
            '--window-size=1280,820',
            '--lang=ja-JP',
            `--user-agent=${ua}`
        ];
        if (headless) args.unshift('--headless=new');
        args.push('about:blank');

        const proc = spawn(bin, args, { env: Object.assign({}, process.env, { LANG: 'ja_JP.UTF-8' }) });
        activeBrowserProcs.add(proc);
        proc.on('exit', () => activeBrowserProcs.delete(proc));
        let procStderr = '';
        proc.stderr.on('data', d => {
            procStderr += String(d);
            if (procStderr.length > 4000) procStderr = procStderr.slice(-2000);
        });

        let wsUrl = '';
        for (let i = 0; i < 36; i++) {
            await new Promise(r => setTimeout(r, 250));
            try {
                const targets = await httpGetJson(`http://127.0.0.1:${port}/json/list`, 1500);
                if (Array.isArray(targets)) {
                    const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl) || targets.find(t => t.webSocketDebuggerUrl);
                    if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
                }
            } catch (e) {}
            if (proc.exitCode !== null) break;
        }
        if (!wsUrl) {
            try { proc.kill('SIGKILL'); } catch (e) {}
            await releaseProfileLock({ killOrphans: true });
            throw new Error(`Chromium CDP 起動失敗: ${procStderr.trim().slice(-400) || '接続できませんでした'}`);
        }

        const cdp = new CdpClient(wsUrl);
        await cdp.connect();
        await cdp.send('Page.enable');
        await cdp.send('Network.enable');
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
            source: 'Object.defineProperty(navigator, "webdriver", { get: () => undefined });'
        }).catch(() => {});

        const cleanup = async () => {
            // Browser.close で正常終了し、ChromiumのCookie SQLiteを確実にフラッシュしてログイン維持
            try { await cdp.send('Browser.close').catch(() => {}); } catch (e) {}
            try { cdp.close(); } catch (e) {}
            if (proc.exitCode === null) {
                for (let w = 0; w < 15 && proc.exitCode === null; w++) {
                    await new Promise(r => setTimeout(r, 150));
                }
            }
            if (proc.exitCode === null) {
                try { proc.kill('SIGTERM'); } catch (e) {}
                for (let w = 0; w < 10 && proc.exitCode === null; w++) {
                    await new Promise(r => setTimeout(r, 150));
                }
                if (proc.exitCode === null) {
                    try { proc.kill('SIGKILL'); } catch (e) {}
                    await new Promise(r => setTimeout(r, 200));
                }
            }
            await releaseProfileLock({ killOrphans: false });
        };
        return { proc, cdp, port, cleanup };
    }

    function extractYoutubeGoogleCookiesFromCdp(allCookies) {
        const list = Array.isArray(allCookies) ? allCookies : [];
        const filtered = list.filter(c => {
            const d = String(c.domain || '').toLowerCase();
            return d.includes('youtube.com') || d.includes('google.com') || d.includes('youtu.be') || d.includes('googlevideo.com');
        });
        const authFound = new Set();
        const ytDomainAuth = new Set();
        for (const c of filtered) {
            const dom = String(c.domain || '').toLowerCase();
            if (YOUTUBE_AUTH_COOKIE_NAMES.has(c.name) && (dom.includes('youtube.com') || dom.includes('google.com'))) {
                authFound.add(c.name);
                if (dom.includes('youtube.com')) {
                    ytDomainAuth.add(c.name);
                }
            }
        }
        // .youtube.com ドメイン自身に LOGIN_INFO または (SAPISID + SID / __Secure-1PSID / __Secure-3PSID) がある場合のみ「YouTubeログイン完了」とみなす
        const loggedIn = ytDomainAuth.has('LOGIN_INFO')
            || (ytDomainAuth.has('SAPISID') && (ytDomainAuth.has('SID') || ytDomainAuth.has('__Secure-1PSID') || ytDomainAuth.has('__Secure-3PSID')));
        const partialGoogle = !loggedIn && authFound.size > 0;
        return { cookies: filtered, authFound: Array.from(authFound), ytDomainAuth: Array.from(ytDomainAuth), loggedIn, partialGoogle };
    }

    function writeManagedYouTubeCookieFile(cookies) {
        const cookieDir = ensureWritableCookieDir();
        const dest = path.join(cookieDir, managedCookieFilename);
        const content = serializeNetscapeCookies(cookies);
        fs.writeFileSync(dest, content, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(dest, 0o600); } catch (e) {}
        clearCookieError(managedCookieFilename);
        return dest;
    }

    let interactiveSession = null; // { proc, cdp, cleanup, startedAt, lastActivityAt, loggedIn }
    let startingInteractivePromise = null;
    let interactiveIdleTimer = null;

    function resetInteractiveIdleTimer() {
        if (interactiveIdleTimer) clearTimeout(interactiveIdleTimer);
        interactiveIdleTimer = setTimeout(() => {
            if (interactiveSession) {
                stopInteractiveLoginSession().catch(() => {});
            }
        }, 10 * 60 * 1000);
    }

    async function startInteractiveLoginSession(startUrl) {
        if (interactiveSession && interactiveSession.proc && interactiveSession.proc.exitCode !== null) {
            interactiveSession = null;
        }
        if (interactiveSession) {
            resetInteractiveIdleTimer();
            return { ok: true, alreadyRunning: true };
        }
        if (startingInteractivePromise) {
            return startingInteractivePromise;
        }
        const target = (startUrl && /^https?:\/\//i.test(startUrl))
            ? startUrl
            : 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue';

        startingInteractivePromise = withBrowserLock(async () => {
            if (interactiveSession && interactiveSession.proc && interactiveSession.proc.exitCode === null) {
                resetInteractiveIdleTimer();
                return { ok: true, alreadyRunning: true };
            }
            const inst = await launchCdpBrowser({ headless: true });
            interactiveSession = {
                ...inst,
                startedAt: Date.now(),
                lastActivityAt: Date.now(),
                loggedIn: false
            };
            inst.proc.on('exit', () => {
                if (interactiveSession && interactiveSession.proc === inst.proc) {
                    interactiveSession = null;
                }
            });
            resetInteractiveIdleTimer();
            await inst.cdp.send('Emulation.setDeviceMetricsOverride', {
                width: 1280, height: 800, deviceScaleFactor: 1, mobile: false
            }).catch(() => {});
            await inst.cdp.send('Page.navigate', { url: target });
            return { ok: true };
        }).finally(() => {
            startingInteractivePromise = null;
        });
        return startingInteractivePromise;
    }

    async function captureInteractiveFrame() {
        const sess = interactiveSession;
        if (!sess || !sess.cdp) {
            return { active: false };
        }
        resetInteractiveIdleTimer();
        const { cdp } = sess;
        let shot, allCookies, evalUrl;
        try {
            [shot, allCookies, evalUrl] = await Promise.all([
                cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 75 }),
                collectAllCdpCookies(cdp),
                cdp.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }).catch(() => ({ result: { value: '' } }))
            ]);
        } catch (err) {
            const msg = String((err && err.message) || '');
            if (!interactiveSession || interactiveSession !== sess || /not attached|session closed|target closed|closed|destroyed|socket/i.test(msg)) {
                return { active: false };
            }
            throw err;
        }
        if (!interactiveSession || interactiveSession !== sess) {
            return { active: false };
        }
        const url = (evalUrl && evalUrl.result && evalUrl.result.value) || '';
        const ytInfo = extractYoutubeGoogleCookiesFromCdp(allCookies);
        const onAccountsPage = /^https:\/\/accounts\.google\.com\//i.test(url);
        let savedNow = false;
        if (ytInfo.loggedIn && !onAccountsPage && !sess.loggedIn) {
            writeManagedYouTubeCookieFile(ytInfo.cookies);
            authConfig.lastKeepAliveAt = new Date().toISOString();
            authConfig.lastKeepAliveOk = true;
            authConfig.lastKeepAliveMessage = '対話式ログインからCookieを保存しました';
            saveConfig();
            savedNow = true;
        }
        sess.loggedIn = Boolean(ytInfo.loggedIn && !onAccountsPage);
        return {
            active: true,
            url,
            imageBase64: shot && shot.data ? `data:image/jpeg;base64,${shot.data}` : '',
            loggedIn: Boolean(ytInfo.loggedIn && !onAccountsPage),
            partialGoogle: Boolean(ytInfo.partialGoogle || (ytInfo.loggedIn && onAccountsPage)),
            onAccountsPage,
            authCookies: ytInfo.authFound,
            cookieCount: ytInfo.cookies.length,
            savedNow
        };
    }

    async function sendInteractiveAction(action = {}) {
        if (!interactiveSession) throw new Error('対話式ログインセッションが開始されていません');
        resetInteractiveIdleTimer();
        interactiveSession.lastActivityAt = Date.now();
        const { cdp } = interactiveSession;
        const type = String(action.type || '');

        if (type === 'click') {
            const x = Math.max(0, Math.min(1280, Math.round(Number(action.x) || 0)));
            const y = Math.max(0, Math.min(800, Math.round(Number(action.y) || 0)));
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
            await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        } else if (type === 'wheel') {
            const x = Math.round(Number(action.x) || 640);
            const y = Math.round(Number(action.y) || 400);
            const deltaY = Math.max(-1200, Math.min(1200, Math.round(Number(action.deltaY) || 240)));
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
        } else if (type === 'text') {
            const text = String(action.text || '');
            if (text) {
                await cdp.send('Input.insertText', { text });
            }
        } else if (type === 'key') {
            const kName = String(action.key || '');
            const desc = KEY_DESC_MAP[kName];
            if (desc) {
                await cdp.send('Input.dispatchKeyEvent', {
                    type: 'rawKeyDown',
                    key: desc.key,
                    code: desc.code,
                    windowsVirtualKeyCode: desc.keyCode,
                    nativeVirtualKeyCode: desc.keyCode,
                    text: desc.text || undefined
                });
                if (desc.text) {
                    await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: desc.text });
                }
                await cdp.send('Input.dispatchKeyEvent', {
                    type: 'keyUp',
                    key: desc.key,
                    code: desc.code,
                    windowsVirtualKeyCode: desc.keyCode,
                    nativeVirtualKeyCode: desc.keyCode
                });
            }
        } else if (type === 'goto' && action.url && /^https?:\/\//i.test(action.url)) {
            await cdp.send('Page.navigate', { url: String(action.url) });
        } else if (type === 'reload') {
            await cdp.send('Page.reload', {});
        } else if (type === 'back') {
            await cdp.send('Runtime.evaluate', { expression: 'history.back()' }).catch(() => {});
        } else if (type === 'extract') {
            const allCookies = await collectAllCdpCookies(cdp);
            const ytInfo = extractYoutubeGoogleCookiesFromCdp(allCookies);
            if (ytInfo.cookies.length === 0) throw new Error('YouTube/Google Cookie が見つかりません');
            writeManagedYouTubeCookieFile(ytInfo.cookies);
            authConfig.lastKeepAliveAt = new Date().toISOString();
            authConfig.lastKeepAliveOk = ytInfo.loggedIn;
            authConfig.lastKeepAliveMessage = ytInfo.loggedIn
                ? 'Cookieを取得・保存しました'
                : 'YouTubeログインが未完了です（accounts.google.com の認証を最後まで完了してください）';
            saveConfig();
            return { ok: true, saved: true, loggedIn: ytInfo.loggedIn, cookieCount: ytInfo.cookies.length };
        }
        return { ok: true };
    }

    async function stopInteractiveLoginSession() {
        if (interactiveIdleTimer) { clearTimeout(interactiveIdleTimer); interactiveIdleTimer = null; }
        const sess = interactiveSession;
        interactiveSession = null;
        if (!sess) return { ok: true, stopped: false };
        let saved = false;
        try {
            const allCookies = await collectAllCdpCookies(sess.cdp).catch(() => []);
            if (allCookies.length > 0) {
                const ytInfo = extractYoutubeGoogleCookiesFromCdp(allCookies);
                if (ytInfo.loggedIn) {
                    writeManagedYouTubeCookieFile(ytInfo.cookies);
                    authConfig.lastKeepAliveAt = new Date().toISOString();
                    authConfig.lastKeepAliveOk = true;
                    authConfig.lastKeepAliveMessage = 'ログイン終了時にCookieを自動保存しました';
                    saveConfig();
                    saved = true;
                }
            }
        } catch (e) {}
        await sess.cleanup();
        return { ok: true, stopped: true, saved };
    }

    async function importCookiesToBrowserProfile(netscapeText) {
        const bin = findBrowserBinarySync();
        if (!bin) return { ok: false, skipped: true, reason: 'no_browser' };
        if (interactiveSession) return { ok: false, skipped: true, reason: 'interactive_active' };

        const cookies = parseNetscapeCookies(netscapeText).filter(c => {
            const d = c.domain.toLowerCase();
            return d.includes('youtube.com') || d.includes('google.com');
        });
        if (cookies.length === 0) return { ok: false, skipped: true, reason: 'no_yt_cookies' };

        return withBrowserLock(async () => {
            const inst = await launchCdpBrowser({ headless: true });
            try {
                const cdpCookies = cookies.map(c => ({
                    name: c.name,
                    value: c.value,
                    domain: c.domain,
                    path: c.path || '/',
                    secure: Boolean(c.secure || c.name.startsWith('__Secure-') || c.name.startsWith('__Host-')),
                    httpOnly: Boolean(c.httpOnly),
                    expires: c.expires > 0 ? c.expires : Math.floor(Date.now() / 1000) + 86400 * 180
                }));
                await inst.cdp.send('Network.setCookies', { cookies: cdpCookies });
                await inst.cdp.send('Page.navigate', { url: 'https://www.youtube.com/' });
                await new Promise(r => setTimeout(r, 4500));
                const fresh = await inst.cdp.send('Network.getAllCookies');
                const ytInfo = extractYoutubeGoogleCookiesFromCdp(fresh.cookies);
                if (ytInfo.loggedIn) {
                    writeManagedYouTubeCookieFile(ytInfo.cookies);
                }
                return { ok: true, importedCount: cdpCookies.length, loggedIn: ytInfo.loggedIn };
            } finally {
                await inst.cleanup();
            }
        });
    }

    async function collectAllCdpCookies(cdp) {
        const [netRes, storeRes] = await Promise.all([
            cdp.send('Network.getAllCookies').catch(() => ({ cookies: [] })),
            cdp.send('Storage.getCookies').catch(() => ({ cookies: [] }))
        ]);
        const merged = [];
        const seen = new Set();
        for (const c of [...(netRes.cookies || []), ...(storeRes.cookies || [])]) {
            if (!c || !c.name || !c.domain) continue;
            const k = `${c.domain}|${c.path || '/'}|${c.name}`;
            if (seen.has(k)) continue;
            seen.add(k);
            merged.push(c);
        }
        return merged;
    }

    async function refreshCookiesFromBrowserProfile() {
        const bin = findBrowserBinarySync();
        if (!bin) {
            return { ok: false, error: 'サーバー上に Chromium がインストールされていません' };
        }
        if (!fs.existsSync(browserProfileDir)) {
            return { ok: false, error: 'ブラウザログインセッションがまだ作成されていません' };
        }
        if (interactiveSession) {
            return { ok: false, error: '対話式ログイン画面が開いているためスキップしました' };
        }

        return withBrowserLock(async () => {
            const inst = await launchCdpBrowser({ headless: true });
            try {
                await inst.cdp.send('Page.navigate', { url: 'https://www.youtube.com/' });
                await new Promise(r => setTimeout(r, 4500));
                let allCookies = await collectAllCdpCookies(inst.cdp);
                let ytInfo = extractYoutubeGoogleCookiesFromCdp(allCookies);
                // YouTube 側の LOGIN_INFO / SAPISID が未発行の場合は passive SSO リダイレクトを通して確定させる
                const hasFullYtSession = ytInfo.authFound.includes('LOGIN_INFO') || ytInfo.authFound.includes('SAPISID');
                if (!hasFullYtSession) {
                    await inst.cdp.send('Page.navigate', {
                        url: 'https://accounts.google.com/ServiceLogin?service=youtube&passive=true&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue'
                    }).catch(() => {});
                    await new Promise(r => setTimeout(r, 4500));
                    allCookies = await collectAllCdpCookies(inst.cdp);
                    ytInfo = extractYoutubeGoogleCookiesFromCdp(allCookies);
                }
                const avatarCheck = await inst.cdp.send('Runtime.evaluate', {
                    expression: 'JSON.stringify({ href: location.href, hasAvatar: Boolean(document.querySelector("#avatar-btn, ytd-topbar-menu-button-renderer button#avatar-btn")), hasSignIn: Boolean(document.querySelector("a[href*=\\"ServiceLogin\\"], a[href*=\\"accounts.google.com\\"]")) })',
                    returnByValue: true
                }).catch(() => ({ result: { value: '{}' } }));

                authConfig.lastKeepAliveAt = new Date().toISOString();
                if (ytInfo.loggedIn && ytInfo.cookies.length > 0) {
                    writeManagedYouTubeCookieFile(ytInfo.cookies);
                    authConfig.lastKeepAliveOk = true;
                    authConfig.lastKeepAliveMessage = `Cookieを自動更新しました (${ytInfo.cookies.length}件 / 認証:${ytInfo.authFound.length}種)`;
                    saveConfig();
                    return { ok: true, loggedIn: true, cookieCount: ytInfo.cookies.length, authFound: ytInfo.authFound, uiState: avatarCheck && avatarCheck.result ? avatarCheck.result.value : '' };
                }
                authConfig.lastKeepAliveOk = false;
                authConfig.lastKeepAliveMessage = 'ブラウザプロファイルのGoogleログインが切れています（再ログインが必要）';
                saveConfig();
                return { ok: false, loggedIn: false, error: authConfig.lastKeepAliveMessage, uiState: avatarCheck && avatarCheck.result ? avatarCheck.result.value : '' };
            } catch (err) {
                authConfig.lastKeepAliveAt = new Date().toISOString();
                authConfig.lastKeepAliveOk = false;
                authConfig.lastKeepAliveMessage = `自動更新エラー: ${err.message}`;
                saveConfig();
                return { ok: false, error: err.message };
            } finally {
                await inst.cleanup();
            }
        });
    }

    // ==========================================
    // 3. Cookie ヘルス診断・エラー分類・リトライ補助
    // ==========================================
    function markCookieBotRejected(cookiePathOrName, errorText = '') {
        if (!cookiePathOrName) return;
        const base = path.basename(String(cookiePathOrName));
        authConfig.cookieHealthMarks[base] = {
            botRejectedAt: new Date().toISOString(),
            error: String(errorText || '').slice(0, 200)
        };
        saveConfig();
    }

    function clearCookieError(cookiePathOrName) {
        if (!cookiePathOrName) return;
        const base = path.basename(String(cookiePathOrName));
        if (authConfig.cookieHealthMarks[base]) {
            delete authConfig.cookieHealthMarks[base];
            saveConfig();
        }
    }

    function analyzeCookieFile(filePath) {
        const base = path.basename(filePath);
        const nowSec = Math.floor(Date.now() / 1000);
        try {
            const st = fs.statSync(filePath);
            const raw = fs.readFileSync(filePath, 'utf8');
            const parsed = parseNetscapeCookies(raw);
            const domains = new Set(parsed.map(c => c.domain.replace(/^\./, '').toLowerCase()));
            const isYouTube = Array.from(domains).some(d => d.includes('youtube.com') || d.includes('google.com'));
            const authFound = [];
            const ytDomainAuthFound = [];
            let expiredAuth = 0;
            let soonAuth = 0;
            let earliestAuthExpiry = null;

            for (const c of parsed) {
                if (YOUTUBE_AUTH_COOKIE_NAMES.has(c.name)) {
                    const dom = String(c.domain || '').toLowerCase();
                    authFound.push(c.name);
                    if (dom.includes('youtube.com')) ytDomainAuthFound.push(c.name);
                    if (c.expires > 0) {
                        if (earliestAuthExpiry === null || c.expires < earliestAuthExpiry) earliestAuthExpiry = c.expires;
                        if (c.expires < nowSec) expiredAuth++;
                        else if (c.expires < nowSec + 86400 * 3) soonAuth++;
                    }
                }
            }

            const ytAuthSet = new Set(ytDomainAuthFound);
            // yt-dlp は youtube.com 向け Cookie のみを送信するため、.youtube.com 自身の認証Cookie有無を厳密検証する
            const hasFullYtAuth = ytAuthSet.has('LOGIN_INFO')
                || (ytAuthSet.has('SAPISID') && (ytAuthSet.has('SID') || ytAuthSet.has('__Secure-1PSID') || ytAuthSet.has('__Secure-3PSID')));
            const mark = authConfig.cookieHealthMarks[base];
            const ageHours = Math.round(((Date.now() - st.mtimeMs) / 3600000) * 10) / 10;
            let health = 'valid';
            let statusLabel = '有効';

            if (mark && mark.botRejectedAt) {
                health = 'bot_rejected';
                statusLabel = '再認証が必要 (Bot判定/期限切れ)';
            } else if (isYouTube && authFound.length === 0) {
                health = 'incomplete';
                statusLabel = '未ログイン (重要Cookieなし)';
            } else if (isYouTube && !hasFullYtAuth) {
                health = 'incomplete';
                statusLabel = 'ログイン未完了 (YouTubeトップまで続行が必要)';
            } else if (expiredAuth > 0) {
                health = 'expired';
                statusLabel = '有効期限切れ';
            } else if (soonAuth > 0 || (isYouTube && ageHours >= 24 * 5)) {
                health = 'expiring_soon';
                statusLabel = '更新推奨';
            } else if (!isYouTube) {
                statusLabel = '登録済み';
            }

            return {
                name: base,
                size: st.size,
                updatedAt: st.mtime,
                ageHours,
                cookieCount: parsed.length,
                domains: Array.from(domains).slice(0, 12),
                isYouTube,
                hasAuthCookies: authFound.length > 0,
                authCookieCount: authFound.length,
                earliestAuthExpiry: earliestAuthExpiry ? new Date(earliestAuthExpiry * 1000).toISOString() : null,
                health,
                statusLabel,
                lastError: mark ? mark.error : ''
            };
        } catch (e) {
            return {
                name: base,
                size: 0,
                domains: [],
                health: 'error',
                statusLabel: '読込エラー',
                lastError: e.message
            };
        }
    }

    function classifyYtDlpError(stderrText) {
        const s = String(stderrText || '');
        const isBotCheck = /Sign in to confirm you.?re not a bot|confirm your age|bot detection/i.test(s);
        const isInvalidCookies = /cookies are no longer valid|The following content is not available on this app|LOGIN_REQUIRED/i.test(s);
        const isForbidden403 = /HTTP Error 403|403 Forbidden|Requested format is not available/i.test(s);
        return {
            isBotCheck,
            isInvalidCookies,
            isForbidden403,
            shouldTryAuthRecovery: isBotCheck || isInvalidCookies || isForbidden403
        };
    }

    function getYtDlpAuthArgs({ isYouTube = false, hasCookies = false, clientOverride = '' } = {}) {
        const args = [];
        if (!isYouTube) return args;

        if (potHealthy) {
            const port = Number(authConfig.potPort) || 4416;
            args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=http://127.0.0.1:${port}`);
        }
        if (clientOverride) {
            args.push('--extractor-args', `youtube:player_client=${clientOverride}`);
        } else if (!hasCookies) {
            // Cookie無し時でも通りやすいクライアント構成に自動最適化
            const pref = String(authConfig.cookieFreeClients || '').trim();
            if (pref && potHealthy) {
                args.push('--extractor-args', `youtube:player_client=${pref}`);
            }
        }
        return args;
    }

    function getFallbackClientOrder() {
        return ['mweb,web_safari', 'tv_simply,web_embedded', 'tv_embedded,tv', 'android_vr'];
    }

    function shouldSkipCookieForPublicYouTube() {
        // PO Tokenサーバー稼働中かつCookie非消費優先モードなら、通常動画はCookieを使わずセッション失効を完全防止
        return Boolean(potHealthy && authConfig.preferCookieFreeFirst !== false);
    }

    async function tryAutoRefreshBeforeDownload(targetUrl) {
        if (!/youtube\.com|youtu\.be|ymusicapp\.com/i.test(String(targetUrl || ''))) return false;
        if (shouldSkipCookieForPublicYouTube()) return false;
        const cookieDir = ensureWritableCookieDir();
        const managedPath = path.join(cookieDir, managedCookieFilename);
        const browserAvailable = Boolean(findBrowserBinarySync());
        if (!browserAvailable || !fs.existsSync(browserProfileDir)) return false;

        let needsRefresh = false;
        if (fs.existsSync(managedPath)) {
            const st = fs.statSync(managedPath);
            const ageMs = Date.now() - st.mtimeMs;
            const mark = authConfig.cookieHealthMarks[managedCookieFilename];
            // Google の __Secure-1PSIDTS ローテーション対策: 25分経過またはエラー時に自動更新
            if (mark || ageMs > 25 * 60 * 1000) needsRefresh = true;
        }
        if (!needsRefresh) return false;

        const r = await refreshCookiesFromBrowserProfile();
        return Boolean(r && r.ok);
    }

    // ==========================================
    // 4. Chrome/Edge 拡張機能 (1クリック同期) ZIP 生成
    // ==========================================
    function buildChromeExtensionZip(baseUrl) {
        const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
        const endpointUrl = `${cleanBase}/api/admin/ytdlp/sync-cookies`;
        const token = getSyncToken();
        const hostOrigin = (() => {
            try { return new URL(cleanBase).origin + '/*'; } catch (e) { return 'https://*/*'; }
        })();

        const manifestJson = JSON.stringify({
            manifest_version: 3,
            name: 'StreamCast YouTube Cookie Sync',
            version: '1.1.1',
            description: 'StreamCast 管理者ログイン対応・ワンクリックで YouTube / Google の認証 Cookie を自動同期します',
            permissions: ['cookies', 'alarms', 'storage'],
            host_permissions: [
                '*://*.youtube.com/*',
                '*://*.google.com/*',
                hostOrigin
            ],
            action: {
                default_popup: 'popup.html',
                default_title: 'StreamCast Cookie Sync'
            },
            background: {
                service_worker: 'background.js'
            }
        }, null, 2);

        const sharedSyncCode = `
function getBaseUrl(endpoint) {
  return String(endpoint || '').replace(/\\/api\\/admin\\/ytdlp\\/sync-cookies\\/?$/i, '').replace(/\\/+$/, '');
}

async function collectNetscapeCookies() {
  const seen = new Set();
  const lines = ['# Netscape HTTP Cookie File', '# Exported by StreamCast Cookie Sync Extension'];
  const domains = ['youtube.com', 'google.com', 'youtu.be'];
  let authCount = 0;
  const authNames = new Set(['SID','HSID','SSID','APISID','SAPISID','__Secure-1PSID','__Secure-3PSID','__Secure-1PSIDTS','__Secure-3PSIDTS','LOGIN_INFO']);
  for (const dom of domains) {
    const list = await chrome.cookies.getAll({ domain: dom });
    for (const c of list) {
      const k = c.domain + '|' + c.path + '|' + c.name;
      if (seen.has(k)) continue;
      seen.add(k);
      if (authNames.has(c.name)) authCount++;
      const incSub = c.domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const sec = c.secure ? 'TRUE' : 'FALSE';
      const exp = Math.floor(c.expirationDate || (Date.now() / 1000 + 86400 * 365));
      const prefix = c.httpOnly ? '#HttpOnly_' : '';
      lines.push(prefix + c.domain + '\\t' + incSub + '\\t' + (c.path || '/') + '\\t' + sec + '\\t' + exp + '\\t' + c.name + '\\t' + (c.value || ''));
    }
  }
  return { content: lines.join('\\n') + '\\n', count: seen.size, authCount };
}

async function fetchLiveSyncToken(baseUrl, jwtToken) {
  if (!jwtToken) return '';
  try {
    const res = await fetch(baseUrl + '/api/admin/ytdlp/sync-token', {
      method: 'GET',
      credentials: 'omit',
      headers: { 'Authorization': 'Bearer ' + jwtToken }
    });
    if (!res.ok) return '';
    const data = await res.json().catch(() => ({}));
    if (data && data.token) {
      await chrome.storage.local.set({ token: data.token });
      return data.token;
    }
  } catch (e) {}
  return '';
}

async function pushToStreamCast(cfg) {
  const collected = await collectNetscapeCookies();
  if (collected.count === 0) throw new Error('Cookieが取得できませんでした');
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.token) headers['X-Sync-Token'] = cfg.token;
  if (cfg.jwtToken) headers['Authorization'] = 'Bearer ' + cfg.jwtToken;
  const res = await fetch(cfg.endpoint, {
    method: 'POST',
    credentials: 'omit',
    headers,
    body: JSON.stringify({ name: 'youtube_pc_sync.txt', content: collected.content, importToBrowser: false })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || ('HTTP ' + res.status));
    err.status = res.status;
    throw err;
  }
  await chrome.storage.local.set({ lastSyncAt: new Date().toISOString(), lastCount: collected.count, lastAuthCount: collected.authCount });
  return { ...collected, server: data };
}
`;

        const backgroundJs = `
const DEFAULT_CFG = { endpoint: ${JSON.stringify(endpointUrl)}, token: ${JSON.stringify(token)}, autoSync: true };
${sharedSyncCode}
async function ensureAlarm() {
  const st = await chrome.storage.local.get(['autoSync']);
  const enabled = st.autoSync === undefined ? DEFAULT_CFG.autoSync : Boolean(st.autoSync);
  if (enabled) {
    chrome.alarms.create('scCookieAutoSync', { periodInMinutes: 30 });
  } else {
    chrome.alarms.clear('scCookieAutoSync');
  }
}
chrome.runtime.onInstalled.addListener(async () => {
  const cur = await chrome.storage.local.get(['endpoint', 'token', 'autoSync']);
  await chrome.storage.local.set({
    endpoint: cur.endpoint || DEFAULT_CFG.endpoint,
    token: DEFAULT_CFG.token || cur.token || '',
    autoSync: cur.autoSync === undefined ? DEFAULT_CFG.autoSync : cur.autoSync
  });
  ensureAlarm();
});
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'scCookieAutoSync') return;
  const st = await chrome.storage.local.get(['endpoint', 'token', 'jwtToken', 'autoSync']);
  if (st.autoSync === false) return;
  try {
    await pushToStreamCast({
      endpoint: st.endpoint || DEFAULT_CFG.endpoint,
      token: st.token || DEFAULT_CFG.token,
      jwtToken: st.jwtToken || ''
    });
  } catch (e) {}
});
`;

        const popupHtml = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; }
  body { width: 340px; margin: 0; padding: 14px; font-family: system-ui, -apple-system, sans-serif; background: #0b1120; color: #e5e7eb; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
  h3 { margin: 0; font-size: 14px; color: #38bdf8; }
  .pill { font-size: 10px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: rgba(255,255,255,0.08); color: #94a3b8; }
  .pill.ok { background: rgba(16,185,129,0.2); color: #34d399; }
  .pill.warn { background: rgba(245,158,11,0.2); color: #fbbf24; }
  p { margin: 0 0 10px; font-size: 11px; color: #9ca3af; line-height: 1.45; }
  button { width: 100%; padding: 9px 12px; border: none; border-radius: 8px; background: #0ea5e9; color: #fff; font-weight: 700; font-size: 12px; cursor: pointer; }
  button:hover { background: #0284c7; }
  button:disabled { opacity: 0.6; cursor: wait; }
  .btn-sub { background: rgba(255,255,255,0.08); color: #cbd5e1; padding: 6px 10px; font-size: 11px; font-weight: 600; width: auto; }
  .btn-sub:hover { background: rgba(255,255,255,0.16); }
  .card { background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.10); border-radius: 10px; padding: 10px; margin-bottom: 10px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  input[type="text"], input[type="password"] { width: 100%; padding: 7px 9px; margin-bottom: 7px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.14); background: rgba(0,0,0,0.45); color: #fff; font-size: 12px; }
  input:focus { outline: none; border-color: #0ea5e9; }
  label.chk { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #cbd5e1; margin-top: 10px; cursor: pointer; }
  #status { margin-top: 10px; padding: 8px 10px; border-radius: 8px; background: rgba(0,0,0,0.4); border: 1px solid rgba(255,255,255,0.08); font-size: 11px; min-height: 18px; word-break: break-word; line-height: 1.4; }
  #status.err { border-color: rgba(239,68,68,0.45); color: #fca5a5; }
  #status.ok { border-color: rgba(16,185,129,0.45); color: #6ee7b7; }
  .hidden { display: none !important; }
  .small { font-size: 10px; color: #64748b; }
</style>
</head>
<body>
  <div class="head">
    <h3>StreamCast Cookie 同期</h3>
    <span id="auth-pill" class="pill">確認中</span>
  </div>

  <!-- StreamCast 管理者ログインセクション -->
  <div class="card">
    <div id="logged-in-bar" class="row hidden">
      <div>
        <div style="font-size:11px;font-weight:700;color:#fff;" id="user-label">管理者ログイン中</div>
        <div class="small" id="server-label"></div>
      </div>
      <button type="button" id="btn-logout" class="btn-sub">ログアウト</button>
    </div>

    <div id="logged-out-bar" class="row">
      <div style="font-size:11px;color:#cbd5e1;" id="auth-hint">管理者ログインすると自動で認証同期できます</div>
      <button type="button" id="btn-toggle-login" class="btn-sub">ログイン</button>
    </div>

    <form id="login-form" class="hidden" style="margin-top:9px;padding-top:9px;border-top:1px solid rgba(255,255,255,0.08);">
      <input type="text" id="inp-user" placeholder="StreamCast 管理者ユーザー名" autocomplete="username" required>
      <input type="password" id="inp-pass" placeholder="パスワード" autocomplete="current-password" required>
      <input type="text" id="inp-totp" class="hidden" placeholder="2段階認証コード (6桁)" inputmode="numeric">
      <button type="submit" id="btn-login">管理者ログインして接続</button>
    </form>
  </div>

  <p>このブラウザでログイン中の YouTube / Google 認証情報をサーバーへ同期します。</p>
  <button id="btn-sync">今すぐサーバーへ同期</button>
  <label class="chk"><input type="checkbox" id="chk-auto" checked> 30分ごとに自動同期する（ログイン切れ防止）</label>
  <div id="status">待機中</div>
  <script src="popup.js"></script>
</body>
</html>`;

        const popupJs = `
const DEFAULT_CFG = { endpoint: ${JSON.stringify(endpointUrl)}, token: ${JSON.stringify(token)} };
${sharedSyncCode}

document.addEventListener('DOMContentLoaded', async () => {
  const statusEl = document.getElementById('status');
  const authPill = document.getElementById('auth-pill');
  const loggedInBar = document.getElementById('logged-in-bar');
  const loggedOutBar = document.getElementById('logged-out-bar');
  const userLabel = document.getElementById('user-label');
  const serverLabel = document.getElementById('server-label');
  const loginForm = document.getElementById('login-form');
  const btnToggleLogin = document.getElementById('btn-toggle-login');
  const btnLogout = document.getElementById('btn-logout');
  const btnLogin = document.getElementById('btn-login');
  const inpUser = document.getElementById('inp-user');
  const inpPass = document.getElementById('inp-pass');
  const inpTotp = document.getElementById('inp-totp');
  const btnSync = document.getElementById('btn-sync');
  const chk = document.getElementById('chk-auto');

  const setStatus = (msg, kind = '') => {
    statusEl.textContent = msg;
    statusEl.className = kind;
  };

  let st = await chrome.storage.local.get(['endpoint', 'token', 'jwtToken', 'username', 'role', 'autoSync', 'lastSyncAt', 'lastCount']);
  if (!st.endpoint) {
    st.endpoint = DEFAULT_CFG.endpoint;
    await chrome.storage.local.set({ endpoint: st.endpoint });
  }
  if (!st.token && DEFAULT_CFG.token) {
    st.token = DEFAULT_CFG.token;
    await chrome.storage.local.set({ token: st.token });
  }

  function renderAuthState() {
    const base = getBaseUrl(st.endpoint || DEFAULT_CFG.endpoint);
    serverLabel.textContent = base;
    if (st.jwtToken && st.username) {
      authPill.textContent = '管理者認証済';
      authPill.className = 'pill ok';
      userLabel.textContent = '@' + st.username + ' (管理者)';
      loggedInBar.classList.remove('hidden');
      loggedOutBar.classList.add('hidden');
      loginForm.classList.add('hidden');
    } else if (st.token) {
      authPill.textContent = 'トークン連携';
      authPill.className = 'pill';
      loggedInBar.classList.add('hidden');
      loggedOutBar.classList.remove('hidden');
    } else {
      authPill.textContent = '未ログイン';
      authPill.className = 'pill warn';
      loggedInBar.classList.add('hidden');
      loggedOutBar.classList.remove('hidden');
      loginForm.classList.remove('hidden');
    }
  }

  renderAuthState();
  chk.checked = st.autoSync !== false;
  if (st.lastSyncAt) {
    setStatus('最終同期: ' + new Date(st.lastSyncAt).toLocaleString() + ' (' + (st.lastCount || 0) + '件)');
  }

  btnToggleLogin.addEventListener('click', () => {
    loginForm.classList.toggle('hidden');
    if (!loginForm.classList.contains('hidden')) inpUser.focus();
  });

  btnLogout.addEventListener('click', async () => {
    await chrome.storage.local.remove(['jwtToken', 'username', 'role']);
    st.jwtToken = '';
    st.username = '';
    st.role = '';
    renderAuthState();
    setStatus('ログアウトしました');
  });

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = inpUser.value.trim();
    const password = inpPass.value;
    const totpCode = inpTotp.value.trim();
    if (!username || !password) return;
    btnLogin.disabled = true;
    setStatus('StreamCast へログイン中...');
    try {
      const base = getBaseUrl(st.endpoint || DEFAULT_CFG.endpoint);
      const body = { username, password };
      if (totpCode) body.totp = totpCode;
      const res = await fetch(base + '/api/login', {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json', 'X-SC-Client': 'native_app' },
        body: JSON.stringify(body)
      });
      const data = await res.json().catch(() => ({}));
      if (data && (data.requireTotp || data.require2fa)) {
        inpTotp.classList.remove('hidden');
        inpTotp.focus();
        setStatus('2段階認証コード (6桁) を入力して再度ログインしてください', 'err');
        return;
      }
      const realJwt = (data && data.accessToken) || (data && data.token && data.token !== 'cookie-session' ? data.token : '');
      const role = (data && (data.role || (data.user && data.user.role))) || '';
      const uname = (data && (data.username || (data.user && data.user.username))) || username;
      if (!res.ok || !realJwt) {
        throw new Error((data && data.error) || ('ログイン失敗 (HTTP ' + res.status + ')'));
      }
      if (role !== 'admin') {
        throw new Error('管理者権限のあるアカウントでログインしてください (現在: ' + (role || '不明') + ')');
      }
      st.jwtToken = realJwt;
      st.username = uname;
      st.role = role;
      await chrome.storage.local.set({ jwtToken: st.jwtToken, username: st.username, role: st.role });
      const liveTok = await fetchLiveSyncToken(base, st.jwtToken);
      if (liveTok) st.token = liveTok;
      inpPass.value = '';
      inpTotp.value = '';
      inpTotp.classList.add('hidden');
      renderAuthState();
      setStatus('ログイン完了！そのまま「今すぐサーバーへ同期」を押してください', 'ok');
    } catch (err) {
      setStatus('ログインエラー: ' + err.message, 'err');
    } finally {
      btnLogin.disabled = false;
    }
  });

  chk.addEventListener('change', async () => {
    await chrome.storage.local.set({ autoSync: chk.checked });
    if (chk.checked) chrome.alarms.create('scCookieAutoSync', { periodInMinutes: 30 });
    else chrome.alarms.clear('scCookieAutoSync');
  });

  btnSync.addEventListener('click', async () => {
    btnSync.disabled = true;
    setStatus('Cookie を送信中...');
    try {
      const cfg = {
        endpoint: st.endpoint || DEFAULT_CFG.endpoint,
        token: st.token || DEFAULT_CFG.token,
        jwtToken: st.jwtToken || ''
      };
      const r = await pushToStreamCast(cfg);
      setStatus(
        r.authCount > 0
          ? ('同期完了 (' + r.count + '件 / 認証Cookie ' + r.authCount + '件)')
          : ('送信完了 (' + r.count + '件 ※YouTubeにログインしていない可能性があります)'),
        'ok'
      );
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        loginForm.classList.remove('hidden');
        loggedInBar.classList.add('hidden');
        loggedOutBar.classList.remove('hidden');
        authPill.textContent = '要ログイン';
        authPill.className = 'pill warn';
        setStatus('認証が必要です。上のフォームから StreamCast 管理者アカウントでログインしてください。', 'err');
        inpUser.focus();
      } else {
        setStatus('失敗: ' + e.message, 'err');
      }
    } finally {
      btnSync.disabled = false;
    }
  });
});
`;

        return buildZipBuffer([
            { name: 'streamcast-cookie-sync/manifest.json', data: manifestJson },
            { name: 'streamcast-cookie-sync/background.js', data: backgroundJs },
            { name: 'streamcast-cookie-sync/popup.html', data: popupHtml },
            { name: 'streamcast-cookie-sync/popup.js', data: popupJs }
        ]);
    }

    // ==========================================
    // 5. ステータス集計 & バックグラウンド保守スケジューラ
    // ==========================================
    async function getFullStatus() {
        const spawnEnv = getYtDlpSpawnEnv();
        const [ytdlpVer, denoBin, pythonVer, potAlive] = await Promise.all([
            execFilePromise('yt-dlp', ['--version'], { env: spawnEnv, timeout: 5000 }),
            findDenoBinary(),
            execFilePromise('python3', ['--version'], { timeout: 3000 }),
            pingPotServer()
        ]);
        const potEntry = getPotServerEntry();
        const pluginInstalled = isPotPluginInstalled();
        const browserBin = findBrowserBinarySync();
        const cookieDir = ensureWritableCookieDir();
        const cookieFiles = [];
        try {
            if (fs.existsSync(cookieDir)) {
                fs.readdirSync(cookieDir).filter(f => f.endsWith('.txt')).forEach(f => {
                    cookieFiles.push(analyzeCookieFile(path.join(cookieDir, f)));
                });
            }
            const rootC = path.join(rootDir, 'cookies.txt');
            if (fs.existsSync(rootC)) {
                const info = analyzeCookieFile(rootC);
                info.scope = 'root';
                cookieFiles.push(info);
            }
        } catch (e) {}

        const tok = getSyncToken();
        return {
            ytdlpVersion: ytdlpVer.ok ? ytdlpVer.stdout : '不明',
            denoPath: denoBin || null,
            pythonVersion: pythonVer.ok ? pythonVer.stdout : '不明',
            potProvider: {
                pluginInstalled,
                serverInstalled: potEntry.hasTs || potEntry.hasJs,
                running: Boolean(potProc && !potProc.killed),
                healthy: Boolean(potAlive),
                runtime: potRuntimeMode || (potEntry.hasJs ? 'node' : (potEntry.hasTs ? 'deno' : '')),
                url: `http://127.0.0.1:${authConfig.potPort || 4416}`,
                autoStart: authConfig.potAutoStart === true,
                lastError: potLastError,
                installState: potInstallState
            },
            googleBrowser: {
                browserAvailable: Boolean(browserBin),
                browserPath: browserBin,
                profileExists: fs.existsSync(browserProfileDir),
                interactiveActive: Boolean(interactiveSession),
                installState: browserInstallState,
                lastKeepAliveAt: authConfig.lastKeepAliveAt,
                lastKeepAliveOk: authConfig.lastKeepAliveOk,
                lastKeepAliveMessage: authConfig.lastKeepAliveMessage
            },
            config: {
                potAutoStart: authConfig.potAutoStart === true,
                autoKeepAliveEnabled: authConfig.autoKeepAliveEnabled === true,
                keepAliveIntervalHours: Number(authConfig.keepAliveIntervalHours) || 3,
                preferCookieFreeFallback: authConfig.preferCookieFreeFallback !== false,
                cookieFreeClients: authConfig.cookieFreeClients || 'mweb,web_safari,android_vr'
            },
            syncTokenPreview: `${tok.slice(0, 6)}...${tok.slice(-4)}`,
            cookies: cookieFiles
        };
    }

    async function probePotTokenGeneration() {
        const port = Number(authConfig.potPort) || 4416;
        return new Promise((resolve) => {
            const payload = JSON.stringify({ content_binding: 'jNQXAC9IVRw' });
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: '/get_pot',
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
                timeout: 15000
            }, (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', d => { raw += d; });
                res.on('end', () => {
                    try {
                        const j = JSON.parse(raw);
                        if (res.statusCode === 200 && j && j.poToken) {
                            return resolve({ ok: true, status: res.statusCode, potLength: String(j.poToken).length });
                        }
                        return resolve({ ok: false, status: res.statusCode, error: (j && (j.error || j.message)) || raw.slice(0, 300) });
                    } catch (e) {
                        return resolve({ ok: false, status: res.statusCode, error: raw.slice(0, 300) });
                    }
                });
            });
            req.on('timeout', () => { req.destroy(new Error('timeout')); });
            req.on('error', (err) => resolve({ ok: false, error: err.message }));
            req.write(payload);
            req.end();
        });
    }

    async function runYouTubeAuthSelfTest(testUrl) {
        const url = (testUrl && /^https?:\/\//i.test(testUrl)) ? testUrl : 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
        const spawnEnv = getYtDlpSpawnEnv();
        const denoBin = await findDenoBinary();
        if (!potHealthy) {
            const entry = getPotServerEntry();
            if (entry.hasTs || entry.hasJs) {
                await startPotServer().catch(() => {});
            }
        }
        const cookieDir = ensureWritableCookieDir();
        const healthRank = (h) => (h === 'valid' ? 0 : h === 'expiring_soon' ? 1 : h === 'incomplete' ? 2 : 3);
        let ytCookieCandidates = [];
        if (fs.existsSync(cookieDir)) {
            ytCookieCandidates = fs.readdirSync(cookieDir)
                .filter(f => f.endsWith('.txt'))
                .map(f => {
                    const fp = path.join(cookieDir, f);
                    const info = analyzeCookieFile(fp);
                    return { fp, info, mtimeMs: fs.statSync(fp).mtimeMs };
                })
                .filter(x => x.info.isYouTube)
                .sort((a, b) => {
                    const dr = healthRank(a.info.health) - healthRank(b.info.health);
                    if (dr !== 0) return dr;
                    return b.mtimeMs - a.mtimeMs;
                });
        }
        let chosenCookie = ytCookieCandidates.length > 0 ? ytCookieCandidates[0].fp : null;
        const potProbe = potHealthy ? await probePotTokenGeneration() : { ok: false, error: 'PO Tokenサーバー停止中' };

        const attempt = async (useCookie, clientOverride = '', cookiePathOverride = null) => {
            const cPath = cookiePathOverride || chosenCookie;
            const args = [
                '--no-update',
                '--simulate',
                '--dump-single-json',
                '--verbose',
                '--js-runtimes', denoBin ? `deno:${denoBin}` : 'deno',
                '--remote-components', 'ejs:github',
                ...getYtDlpAuthArgs({ isYouTube: true, hasCookies: Boolean(useCookie && cPath), clientOverride })
            ];
            if (useCookie && cPath) args.push('--cookies', cPath);
            args.push(url);
            return execFilePromise('yt-dlp', args, { env: spawnEnv, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
        };

        const extractReadableError = (stderrText, fallbackErr) => {
            const lines = String(stderrText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            const errLines = lines.filter(l => /^ERROR:/i.test(l));
            if (errLines.length > 0) return errLines.slice(-2).join('\n');
            const warnLines = lines.filter(l => /^WARNING:\s*\[youtube\]/i.test(l));
            if (warnLines.length > 0) return warnLines.slice(-2).join('\n');
            return (lines.slice(-4).join('\n')) || fallbackErr || '取得テストに失敗しました';
        };

        let r1 = await attempt(Boolean(chosenCookie));
        // 先頭Cookieが失敗し、他にもYouTube用Cookieがある場合は順に試す
        if (!r1.ok && ytCookieCandidates.length > 1) {
            for (let i = 1; i < ytCookieCandidates.length; i++) {
                const alt = ytCookieCandidates[i];
                if (alt.info.health === 'error') continue;
                const rAlt = await attempt(true, '', alt.fp);
                if (rAlt.ok && rAlt.stdout) {
                    chosenCookie = alt.fp;
                    r1 = rAlt;
                    break;
                }
            }
        }
        const potActive = /PO Token Providers:.*bgutil|bgutil:http/i.test(r1.stderr);
        const debugLines = String(r1.stderr || '').split('\n').filter(l => /\[pot\]|\[youtube\]|PO Token|bgutil|player client|ERROR:/i.test(l)).slice(-20);
        if (r1.ok && r1.stdout) {
            try {
                const j = JSON.parse(r1.stdout);
                if (chosenCookie) clearCookieError(chosenCookie);
                return {
                    ok: true,
                    usedCookie: chosenCookie ? path.basename(chosenCookie) : null,
                    potActive,
                    potProbe,
                    debugLines,
                    title: j.title || '',
                    uploader: j.uploader || '',
                    message: chosenCookie ? `Cookie (${path.basename(chosenCookie)}) + 認証設定でYouTube取得に成功しました` : 'Cookie無し（PO Token / クライアント最適化）でYouTube取得に成功しました'
                };
            } catch (e) {}
        }
        const cls = classifyYtDlpError(r1.stderr);
        let authClientDebug = [];
        if (cls.shouldTryAuthRecovery) {
            if (chosenCookie) {
                for (const authCli of ['mweb,web', 'tv,web_creator', 'web_safari,web_embedded']) {
                    const ra = await attempt(true, authCli);
                    authClientDebug.push({ client: authCli, ok: ra.ok, lines: String(ra.stderr || '').split('\n').filter(l => /\[youtube\]|ERROR:|WARNING:/i.test(l)).slice(-8) });
                    if (ra.ok && ra.stdout) {
                        let t = '';
                        try { t = JSON.parse(ra.stdout).title || ''; } catch (e) {}
                        clearCookieError(chosenCookie);
                        return {
                            ok: true,
                            usedCookie: path.basename(chosenCookie),
                            clientOverride: authCli,
                            potActive: /PO Token Providers:.*bgutil|bgutil:http/i.test(ra.stderr),
                            potProbe,
                            title: t,
                            message: `Cookie (${path.basename(chosenCookie)}) + クライアント (${authCli}) でYouTube取得に成功しました`
                        };
                    }
                }
                markCookieBotRejected(chosenCookie, extractReadableError(r1.stderr, r1.error));
            }
            for (const cli of getFallbackClientOrder()) {
                const r2 = await attempt(false, cli);
                if (r2.ok && r2.stdout) {
                    let t = '';
                    try { t = JSON.parse(r2.stdout).title || ''; } catch (e) {}
                    return {
                        ok: true,
                        usedCookie: null,
                        cookieRejected: chosenCookie ? path.basename(chosenCookie) : null,
                        potActive: /PO Token Providers:.*bgutil|bgutil:http/i.test(r2.stderr),
                        potProbe,
                        title: t,
                        message: chosenCookie
                            ? `登録済みCookieは無効でしたが、Cookie無しフォールバック (${cli}) で取得成功しました`
                            : `Cookie無しフォールバック (${cli}) でYouTube取得に成功しました`
                    };
                }
            }
        }
        const baseErr = extractReadableError(r1.stderr, r1.error);
        const hint = cls.isBotCheck && !chosenCookie
            ? 'このサーバーのIPに対してYouTubeがログインを要求しています。上の「Googleでログイン」または「Chrome拡張 (.zip)」でアカウント連携してください。'
            : (cls.isBotCheck && chosenCookie
                ? '登録済みのCookieが失効または未確定の可能性があります。「今すぐ更新」または再ログイン・Chrome拡張同期を行ってください。'
                : '');
        return {
            ok: false,
            usedCookie: chosenCookie ? path.basename(chosenCookie) : null,
            potActive,
            potProbe,
            debugLines,
            authClientDebug,
            classified: cls,
            hint,
            error: hint ? `${hint}\n(${baseErr})` : baseErr
        };
    }

    async function updateYtDlpBinary() {
        const logs = [];
        const candidates = [
            ['python3', ['-m', 'pip', 'install', '--upgrade', '--break-system-packages', 'yt-dlp']],
            ['yt-dlp', ['-U']]
        ];
        for (const [cmd, args] of candidates) {
            const res = await execFilePromise(cmd, args, { timeout: 60000, env: getYtDlpSpawnEnv() });
            logs.push(`$ ${cmd} ${args.join(' ')} -> ${res.ok ? 'OK' : 'ERR'}\n${res.stdout || res.stderr}`);
            if (res.ok) {
                const ver = await execFilePromise('yt-dlp', ['--version'], { env: getYtDlpSpawnEnv() });
                return { ok: true, version: ver.stdout, logs: logs.join('\n') };
            }
        }
        return { ok: false, error: logs.join('\n') };
    }

    let keepAliveTimer = null;
    function syncKeepAliveTimer() {
        if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
        if (authConfig.autoKeepAliveEnabled !== true) return;
        keepAliveTimer = setInterval(async () => {
            if (authConfig.autoKeepAliveEnabled !== true) return;
            const intervalMs = Math.max(1, Number(authConfig.keepAliveIntervalHours) || 3) * 3600 * 1000;
            const lastMs = authConfig.lastKeepAliveAt ? Date.parse(authConfig.lastKeepAliveAt) : 0;
            if (Date.now() - lastMs < intervalMs) return;
            if (!findBrowserBinarySync() || !fs.existsSync(browserProfileDir)) return;
            const r = await refreshCookiesFromBrowserProfile();
            if (logYtDownload) {
                logYtDownload(`[KEEP-ALIVE] Auto cookie refresh: ${r.ok ? 'OK (' + r.cookieCount + ' cookies)' : r.error}`, 'SYSTEM');
            }
        }, 10 * 60 * 1000);
        if (typeof keepAliveTimer.unref === 'function') keepAliveTimer.unref();
    }

    function startBackgroundServices() {
        if (authConfig.potAutoStart === true) {
            setTimeout(async () => {
                if (authConfig.potAutoStart !== true) return;
                const entry = getPotServerEntry();
                if (entry.hasTs || entry.hasJs) {
                    const r = await startPotServer();
                    if (r.ok) console.log(`[ytAuthManager] PO Token server active at ${r.url} (${r.runtime})`);
                    else console.warn(`[ytAuthManager] PO Token server failed to start: ${r.error}`);
                }
            }, 2500);
        }
        syncKeepAliveTimer();
    }

    function updateConfig(patch = {}) {
        if (patch.potAutoStart !== undefined) authConfig.potAutoStart = Boolean(patch.potAutoStart);
        if (patch.autoKeepAliveEnabled !== undefined) {
            authConfig.autoKeepAliveEnabled = Boolean(patch.autoKeepAliveEnabled);
            syncKeepAliveTimer();
        }
        if (patch.keepAliveIntervalHours !== undefined) authConfig.keepAliveIntervalHours = Math.max(1, Math.min(24, Number(patch.keepAliveIntervalHours) || 3));
        if (patch.preferCookieFreeFallback !== undefined) authConfig.preferCookieFreeFallback = Boolean(patch.preferCookieFreeFallback);
        if (typeof patch.cookieFreeClients === 'string') authConfig.cookieFreeClients = patch.cookieFreeClients.trim() || 'mweb,web_safari,android_vr';
        saveConfig();
        return authConfig;
    }

    function mountRoutes(router, { requireAdmin }) {
        const requireAdminOrSyncToken = (req, res, next) => {
            const syncTok = req.headers['x-sync-token'];
            if (syncTok && verifySyncToken(String(syncTok))) {
                req.user = { id: 'sync_extension', role: 'admin', username: 'cookie_sync' };
                return next();
            }
            return requireAdmin(req, res, next);
        };

        router.get('/api/admin/ytdlp/status', requireAdmin, async (req, res) => {
            try {
                const st = await getFullStatus();
                res.json(st);
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });

        router.post('/api/admin/ytdlp/config', requireAdmin, (req, res) => {
            const updated = updateConfig(req.body || {});
            res.json({ ok: true, config: {
                potAutoStart: updated.potAutoStart,
                autoKeepAliveEnabled: updated.autoKeepAliveEnabled,
                keepAliveIntervalHours: updated.keepAliveIntervalHours,
                preferCookieFreeFallback: updated.preferCookieFreeFallback,
                cookieFreeClients: updated.cookieFreeClients
            } });
        });

        router.post('/api/admin/ytdlp/pot/install', requireAdmin, (req, res) => {
            res.json(installPotProvider());
        });

        router.post('/api/admin/ytdlp/pot/start', requireAdmin, async (req, res) => {
            res.json(await startPotServer());
        });

        router.post('/api/admin/ytdlp/pot/stop', requireAdmin, (req, res) => {
            res.json(stopPotServer());
        });

        router.post('/api/admin/ytdlp/update-ytdlp', requireAdmin, async (req, res) => {
            res.json(await updateYtDlpBinary());
        });

        router.post('/api/admin/ytdlp/test', requireAdmin, async (req, res) => {
            try {
                const r = await runYouTubeAuthSelfTest(req.body && req.body.url);
                res.json(r);
            } catch (e) {
                res.status(500).json({ ok: false, error: e.message });
            }
        });

        router.post('/api/admin/ytdlp/browser/install', requireAdmin, (req, res) => {
            res.json(installManagedBrowser());
        });

        router.post('/api/admin/ytdlp/browser/login/start', requireAdmin, async (req, res) => {
            try {
                const r = await startInteractiveLoginSession(req.body && req.body.url);
                res.json(r);
            } catch (e) {
                res.status(500).json({ ok: false, error: e.message });
            }
        });

        router.get('/api/admin/ytdlp/browser/login/frame', requireAdmin, async (req, res) => {
            try {
                res.json(await captureInteractiveFrame());
            } catch (e) {
                res.status(500).json({ active: false, error: e.message });
            }
        });

        router.post('/api/admin/ytdlp/browser/login/action', requireAdmin, async (req, res) => {
            try {
                res.json(await sendInteractiveAction(req.body || {}));
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        router.post('/api/admin/ytdlp/browser/login/stop', requireAdmin, async (req, res) => {
            try {
                res.json(await stopInteractiveLoginSession());
            } catch (e) {
                res.status(500).json({ ok: false, error: e.message });
            }
        });

        router.post('/api/admin/ytdlp/browser/refresh', requireAdmin, async (req, res) => {
            try {
                res.json(await refreshCookiesFromBrowserProfile());
            } catch (e) {
                res.status(500).json({ ok: false, error: e.message });
            }
        });

        router.get('/api/admin/ytdlp/sync-token', requireAdmin, (req, res) => {
            const tok = ensureSyncToken();
            res.json({ ok: true, token: tok, username: req.user && req.user.username, role: req.user && req.user.role });
        });

        router.post('/api/admin/ytdlp/sync-token/rotate', requireAdmin, (req, res) => {
            const tok = rotateSyncToken();
            res.json({ ok: true, syncTokenPreview: `${tok.slice(0, 6)}...${tok.slice(-4)}` });
        });

        router.get('/api/admin/ytdlp/extension.zip', requireAdmin, (req, res) => {
            try {
                const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
                const host = req.get('x-forwarded-host') || req.get('host');
                const baseUrl = `${proto}://${host}/video`;
                const zipBuf = buildChromeExtensionZip(baseUrl);
                res.setHeader('Content-Type', 'application/zip');
                res.setHeader('Content-Disposition', 'attachment; filename="streamcast-cookie-sync.zip"');
                res.send(zipBuf);
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });

        router.post('/api/admin/ytdlp/sync-cookies', requireAdminOrSyncToken, async (req, res) => {
            try {
                const rawName = String((req.body && req.body.name) || 'youtube_pc_sync.txt').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
                const safeName = rawName.endsWith('.txt') ? rawName : `${rawName}.txt`;
                const normalized = normalizeCookieContent(req.body && req.body.content);
                if (!normalized) {
                    return res.status(400).json({ error: '有効なCookieデータではありません' });
                }
                const cookieDir = ensureWritableCookieDir();
                const dest = path.join(cookieDir, safeName);
                fs.writeFileSync(dest, normalized, { encoding: 'utf8', mode: 0o600 });
                try { fs.chmodSync(dest, 0o600); } catch (e) {}
                clearCookieError(safeName);

                // Chrome拡張から同期されたPC Cookieはそのまま最優先で使用し、ヘッドレスChromiumへの取り込みで
                // youtube_account.txt を不完全な状態で上書き・破壊しないようにする
                const browserImported = null;
                const info = analyzeCookieFile(dest);
                res.json({ ok: true, message: `${safeName} を同期しました`, cookie: info, browserImported });
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });
    }

    function shutdown() {
        if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
        stopPotServer();
        for (const p of Array.from(activeBrowserProcs)) {
            try { p.kill('SIGKILL'); } catch (e) {}
        }
        activeBrowserProcs.clear();
        if (interactiveSession) {
            stopInteractiveLoginSession().catch(() => {});
        }
    }

    return {
        mountRoutes,
        startBackgroundServices,
        shouldSkipCookieForPublicYouTube,
        shutdown,
        analyzeCookieFile,
        markCookieBotRejected,
        clearCookieError,
        classifyYtDlpError,
        getYtDlpAuthArgs,
        getFallbackClientOrder,
        tryAutoRefreshBeforeDownload,
        refreshCookiesFromBrowserProfile,
        importCookiesToBrowserProfile,
        findDenoBinary
    };
}

module.exports = { createYtAuthManager };
