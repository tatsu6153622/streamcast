const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const ffmpeg = require('fluent-ffmpeg');
const jwt = require('jsonwebtoken');
const { createDatabase } = require('./lib/db');
const {
    parseEnvValue,
    updateEnvFile,
    validateMysqlInput,
    isMysql2Installed,
    testMysqlConnection,
    migrateSqliteToMysql
} = require('./lib/mysqlMigrator');
const bcrypt = require('bcrypt');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const zlib = require('zlib');
const dns = require('dns');
const crypto = require('crypto');
const NodeMediaServer = require('node-media-server');
const { RemoteLruCache } = require('./lib/lruCache');
const { createBackupManager } = require('./lib/backup');
const {
    extractEmbeddedSubtitles, indexVttFileToDb, indexAllSubtitlesForVideo, killActiveWhisperProcs, initWhisperJobsPersistence,
    listWhisperTranscribeJobs, isWhisperQueuePaused, setWhisperQueuePaused, pauseWhisperJob, reorderWhisperJob, cancelWhisperJob,
    setRemoteWhisperBridge, setWhisperJobTarget, drainWhisperQueue
} = require('./lib/mediaExtras');
const { killActiveIntroProcs, listIntroDetectJobs } = require('./lib/introSkipper');
const { mountFeatureRoutes } = require('./lib/featuresRoutes');
const { createFriendsPresenceManager } = require('./lib/friendsPresenceManager');
const { createClientErrorCollector } = require('./lib/clientErrorCollector');
let friendsPresenceManager = null;
const { computeVideoRecommendations } = require('./lib/recommender');
const {
    createStreamSession,
    getStreamSessionBySid,
    verifyMasterRequest,
    mintQualityQuery,
    verifyQualityRequest,
    buildSegmentQuery,
    verifySegmentRequest,
    verifyAuxStreamRequest,
    hasValidStreamCookieForVideo,
    revokeStreamSession,
    getStreamGuardStats
} = require('./lib/streamGuard');
const {
    createSecurityShield,
    createCryptoHelper,
    sanitizeClientIp
} = require('./lib/securityShield');
const { createTvLinkManager } = require('./lib/tvLink');
const { createYtAuthManager } = require('./lib/ytAuthManager');
const { mountAppRoutes } = require('./lib/appRoutes');
const { createAudioEngine } = require('./lib/audioEngine');
const { createProgressGuard } = require('./lib/progressGuard');
const { mountAuthProviderRoutes } = require('./lib/authProviders');
const { createPluginManager } = require('./lib/pluginManager');
const { createModuleManager } = require('./lib/moduleManager');

const app = express();
const server = http.createServer(app);

// .env ローダー (外部パッケージ不要)
(function loadDotEnv() {
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) {
        try {
            const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#')) continue;
                const eqIdx = trimmed.indexOf('=');
                if (eqIdx > 0) {
                    const k = trimmed.slice(0, eqIdx).trim();
                    const v = parseEnvValue(trimmed.slice(eqIdx + 1));
                    if (!process.env[k]) process.env[k] = v;
                }
            }
        } catch (e) {
            console.warn('[.env Load Warn]:', e.message);
        }
    }
    if (!process.env.SECRET_KEY) {
        const genSecret = require('crypto').randomBytes(32).toString('hex');
        const genRestart = require('crypto').randomBytes(24).toString('hex');
        process.env.SECRET_KEY = genSecret;
        if (!process.env.RESTART_TOKEN) process.env.RESTART_TOKEN = genRestart;
        try {
            fs.appendFileSync(envPath, `\nSECRET_KEY=${genSecret}\nRESTART_TOKEN=${process.env.RESTART_TOKEN}\n`, 'utf8');
        } catch (e) {}
    }
})();
const PORT = parseInt(process.env.PORT, 10) || 3000;
const SECRET_KEY = process.env.SECRET_KEY;
const { encryptSecret, decryptSecret } = createCryptoHelper(SECRET_KEY);
const DUMMY_BCRYPT_HASH = bcrypt.hashSync('streamcast_dummy_timing_pad_v1', 10);
const WEAK_COMMON_PASSWORDS = new Set([
    'password', 'password1', 'password123', '12345678', '123456789', '1234567890',
    'qwertyui', 'qwerty123', '00000000', '11111111', 'abcdefgh', 'admin123', 'streamcast'
]);

function isLikelyDangerousTextUpload(filePath) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return false;
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(128);
        const n = fs.readSync(fd, buf, 0, 128, 0);
        fs.closeSync(fd);
        const head = buf.slice(0, n).toString('utf8').replace(/^\uFEFF/, '').trimStart();
        if (/^(#EXTM3U|<!DOCTYPE|<html|<svg|<script|<\?php|#!\s*\/)/i.test(head)) return true;
        return false;
    } catch (e) {
        return false;
    }
}

// Slowloris / ヘッダーフラッド対策タイムアウト
server.headersTimeout = 20000;
server.keepAliveTimeout = 65000;
server.maxHeadersCount = 60;

let securityShield = null;

// プロセスクラッシュ防止
process.on('uncaughtException', (err) => console.error('Uncaught Exception:', err));
process.on('unhandledRejection', (reason, promise) => console.error('Unhandled Rejection at:', promise, 'reason:', reason));

// 起動時に孤立した古いffmpeg/yt-dlpプロセスを一掃 (再起動時の.part-Frag競合エラー防止)
try {
    const { execSync } = require('child_process');
    execSync('pkill -9 -f "[f]fmpeg.*uploads/temp" || true');
    execSync('pkill -9 -f "[f]fmpeg.*original\\.mp4" || true');
    execSync('pkill -9 -f "[y]t-dlp.*uploads/temp" || true');
} catch(e) {}

function safeJoin(...args) {
    const cleaned = args.map(a => {
        if (Array.isArray(a)) return a.flat(Infinity).map(x => String(x || '')).join('/');
        if (a === null || a === undefined) return '';
        return String(a);
    });
    return path.join(...cleaned);
}

function resolveInside(baseDir, ...parts) {
    const absBase = path.resolve(baseDir);
    const cleaned = parts.map(a => {
        if (Array.isArray(a)) return a.flat(Infinity).map(x => String(x || '')).join('/');
        if (a === null || a === undefined) return '';
        return String(a);
    });
    if (cleaned.some(s => s.includes('\0'))) return null;
    const resolved = path.resolve(absBase, ...cleaned);
    const prefix = absBase.endsWith(path.sep) ? absBase : absBase + path.sep;
    if (resolved !== absBase && !resolved.startsWith(prefix)) return null;
    return resolved;
}

function isSafeId(val) {
    return typeof val === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(val);
}

function isSafeFilename(val) {
    if (typeof val !== 'string' || !val || val.length > 200) return false;
    if (val.includes('..') || val.includes('/') || val.includes('\\') || val.includes('\0')) return false;
    if (val.startsWith('.')) return false;
    return /^[a-zA-Z0-9._-]+$/.test(val);
}

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const ALLOWED_MEDIA_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.ts', '.flv', '.wmv', '.mpg', '.mpeg', '.m4a', '.mp3', '.wav', '.flac', '.alac', '.opus', '.ogg', '.aac', '.eac3', '.ac3', '.dts', '.mka', '.aiff', '.3gp']);

function hasValidImageMagicBytes(filePath) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return false;
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(16);
        const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
        fs.closeSync(fd);
        if (bytesRead < 4) return false;
        if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true; // JPEG
        if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true; // PNG
        if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true; // GIF
        if (bytesRead >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
            buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true; // WebP
        if (bytesRead >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return true; // AVIF/HEIF
        return false;
    } catch (e) {
        return false;
    }
}

function unlinkQuietly(filePath) {
    try { if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (e) {}
}

// 概要欄・コメント・タイトル等へのHTMLタグ／CSS／スクリプト混入を完全除去 (表示崩れ・XSS防止)
function stripHtmlAndCss(input, maxLen = 10000) {
    let s = String(input === null || input === undefined ? '' : input);
    s = s.replace(/\u0000/g, '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
    s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
    s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    s = s.replace(/<!--[\s\S]*?-->/g, '');
    s = s.replace(/<\/?[a-zA-Z!][a-zA-Z0-9:-]*(?:\s+[^<>]*)?\/?>/g, '');
    return s.slice(0, maxLen);
}

app.disable('x-powered-by');
app.set('trust proxy', 'loopback');

// 最前段: IP自動BAN / Host検証 / WAF異常検知 / 階層レートリミット (JSONパース前に即時遮断)
app.use((req, res, next) => {
    if (securityShield) return securityShield.shieldMiddleware(req, res, next);
    next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use((req, res, next) => {
    if (securityShield) return securityShield.sanitizePayloadMiddleware(req, res, next);
    next();
});

// セキュリティヘッダー & 厳格オリジン制限CORS / CSRF防御
function getExtraAllowedOrigins() {
    return String(process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
}

function isOriginAllowedForHost(originStr, reqHost) {
    if (!originStr || originStr === 'null') return false;
    try {
        const u = new URL(originStr);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        const h = String(reqHost || '').trim().toLowerCase();
        if (h && u.host.toLowerCase() === h) return true;
        const extra = getExtraAllowedOrigins();
        if (extra.includes(u.origin.toLowerCase())) return true;
        // ローカル開発時のみ localhost/127.0.0.1 を許可（リクエスト自体がローカル向けの場合に限定）
        const reqHostname = h.split(':')[0];
        if ((reqHostname === 'localhost' || reqHostname === '127.0.0.1') && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
            return true;
        }
        return false;
    } catch (e) {
        return false;
    }
}

app.use((req, res, next) => {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    const isAuthPopupPage = String(req.path || '').endsWith('/login.html') || String(req.path || '').endsWith('/manage.html');
    res.setHeader('Cross-Origin-Opener-Policy', isAuthPopupPage ? 'same-origin-allow-popups' : 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    if (isHttps) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    const reqPath = String(req.path || '');
    if (
        reqPath.includes('/api/admin/') ||
        reqPath.includes('/api/users/me') ||
        reqPath.endsWith('/api/login') ||
        reqPath.endsWith('/api/register') ||
        reqPath.includes('/api/auth/') ||
        reqPath.includes('/api/profiles') ||
        reqPath.includes('/api/app/auth/') ||
        reqPath.includes('/playback-bundle') ||
        reqPath.endsWith('/api/live/my-stream')
    ) {
        res.setHeader('Cache-Control', 'no-store, private');
    }
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https://cdn.tailwindcss.com https://vjs.zencdn.net https://cdn.jsdelivr.net https://accounts.google.com https://challenges.cloudflare.com https://www.gstatic.com https://www.googletagmanager.com; worker-src 'self' blob:; child-src 'self' blob: https://accounts.google.com https://challenges.cloudflare.com; frame-src 'self' https://accounts.google.com https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://vjs.zencdn.net https://fonts.googleapis.com https://accounts.google.com; font-src 'self' data: https://cdnjs.cloudflare.com https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' blob: https:; connect-src 'self' blob: ws: wss: https:; frame-ancestors 'self';"
    );

    const origin = req.headers.origin;
    const host = req.headers.host || '';
    const isSyncExtensionCors = (
        req.path === '/video/api/admin/ytdlp/sync-cookies' ||
        req.path === '/video/api/admin/ytdlp/sync-token' ||
        req.path === '/video/api/login'
    ) && /^chrome-extension:\/\/[a-z0-9]+$/i.test(String(origin || ''));
    if (origin && (isOriginAllowedForHost(origin, host) || isSyncExtensionCors)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        if (!isSyncExtensionCors) res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-password, X-SC-Nonce, X-SC-Stream-Key, X-SC-Device-Id, X-SC-Session-Id, X-SC-Client, X-Remote-Token, X-Profile-Id, X-Sync-Token');
    res.setHeader('Access-Control-Expose-Headers', 'X-SC-Source-PTS, X-SC-Raw-VPTS, X-SC-Raw-APTS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);

    // Cookie認証時の厳格な CSRF 防御 (フェイルクローズ: 外部Origin/Origin:null/cross-site/参照元欠落を遮断)
    const isTokenSyncEndpoint = req.path === '/video/api/admin/ytdlp/sync-cookies' && Boolean(req.headers['x-sync-token']);
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method) && !isTokenSyncEndpoint) {
        const bearerRaw = req.headers.authorization && req.headers.authorization.startsWith('Bearer ')
            ? req.headers.authorization.slice(7).trim()
            : '';
        const hasRealBearer = Boolean(bearerRaw && bearerRaw !== 'cookie-session' && bearerRaw !== 'cookie' && bearerRaw !== 'null' && bearerRaw !== 'undefined');
        const hasCookie = Boolean(req.headers.cookie && req.headers.cookie.includes('sc_auth='));
        const isNativeClient = String(req.headers['x-sc-client'] || '').trim().toLowerCase() === 'native_app';
        if (hasCookie && !hasRealBearer && !isNativeClient) {
            const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
            if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
                return res.status(403).json({ error: 'CSRF検証エラー: 外部サイトからのリクエストは許可されていません' });
            }
            const checkRef = origin !== undefined ? origin : (req.headers.referer || '');
            if (checkRef) {
                if (!isOriginAllowedForHost(checkRef, host)) {
                    return res.status(403).json({ error: 'CSRF検証エラー: 不正なオリジンからのリクエストです' });
                }
            } else if (fetchSite !== 'same-origin') {
                const remoteAddr = String(req.socket && req.socket.remoteAddress || '');
                const isLoopbackDirect = (remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1') && !req.headers['x-forwarded-for'];
                if (!isLoopbackDirect) {
                    return res.status(403).json({ error: 'CSRF検証エラー: オリジン情報が不足しています' });
                }
            }
        }
    }
    next();
});

// 非同期 Brotli 圧縮 (イベントループ非ブロック。通常の gzip は Nginx C ワーカーに委任し二重圧縮と同期ブロッキングを解消)
app.use((req, res, next) => {
    const ae = String(req.headers['accept-encoding'] || '');
    const p = String(req.path || '');
    const useBr = /\bbr\b/i.test(ae) && typeof zlib.brotliCompress === 'function';
    if (
        !useBr ||
        p.endsWith('.ts') || p.endsWith('.mp4') || p.endsWith('.m4a') || p.endsWith('.jpg') || p.endsWith('.webp') ||
        p.endsWith('/api/login') || p.endsWith('/api/register') || p.includes('/api/users/me') || p.includes('/api/admin/audit-logs')
    ) {
        return next();
    }
    const origJson = res.json.bind(res);
    res.json = (body) => {
        let raw;
        try {
            raw = Buffer.from(JSON.stringify(body), 'utf8');
        } catch (e) {
            return origJson(body);
        }
        if (raw.length < 1536 || raw.length > 4 * 1024 * 1024) {
            return origJson(body);
        }
        zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }, (err, compressed) => {
            if (res.headersSent || res.writableEnded) return;
            if (err || !compressed) return origJson(body);
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Encoding', 'br');
            res.setHeader('Vary', 'Accept-Encoding');
            res.setHeader('Content-Length', String(compressed.length));
            res.end(compressed);
        });
    };
    next();
});

const router = express.Router();
app.use('/video', router);

// Android App Links (Digital Asset Links) — /.well-known/assetlinks.json
const ANDROID_ASSET_LINKS = [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
        namespace: 'android_app',
        package_name: 'com.streamcast.app',
        sha256_cert_fingerprints: [
            '5B:ED:8C:7A:5F:C8:53:E8:00:C3:1C:CB:6D:00:1F:D8:FD:FF:5C:14:87:EC:A2:16:E2:4A:01:AF:81:D3:A6:79'
        ]
    }
}];
app.get('/.well-known/assetlinks.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json(ANDROID_ASSET_LINKS);
});
router.get('/.well-known/assetlinks.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json(ANDROID_ASSET_LINKS);
});

const db = createDatabase({ rootDir: __dirname, env: process.env });

let cachedWatchHtml = { content: null, mtimeMs: 0, checkedAt: 0 };
function getWatchHtmlTemplate() {
    const now = Date.now();
    if (cachedWatchHtml.content && (now - cachedWatchHtml.checkedAt) < 5000) {
        return cachedWatchHtml.content;
    }
    let htmlPath = safeJoin(__dirname, 'public', 'watch.html');
    if (!fs.existsSync(htmlPath)) htmlPath = safeJoin(__dirname, 'watch.html');
    if (!fs.existsSync(htmlPath)) return null;
    try {
        const st = fs.statSync(htmlPath);
        if (!cachedWatchHtml.content || st.mtimeMs !== cachedWatchHtml.mtimeMs) {
            cachedWatchHtml.content = fs.readFileSync(htmlPath, 'utf8');
            cachedWatchHtml.mtimeMs = st.mtimeMs;
        }
        cachedWatchHtml.checkedAt = now;
        return cachedWatchHtml.content;
    } catch (e) {
        return cachedWatchHtml.content;
    }
}

function escapeMetaHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function getPublicBaseUrl(req) {
    if (process.env.PUBLIC_BASE_URL) {
        return String(process.env.PUBLIC_BASE_URL).replace(/\/+$/, '');
    }
    const safeProto = (req && req.headers && (req.headers['x-forwarded-proto'] === 'https' || req.secure)) ? 'https' : 'http';
    const rawHost = String((req && req.get && req.get('host')) || (req && req.headers && req.headers.host) || 'localhost').replace(/[^a-zA-Z0-9.:_-]/g, '');
    return `${safeProto}://${rawHost}`;
}

router.get(['/watch', '/watch.html'], (req, res) => {
    try {
        const videoId = req.query.id;
        const isLive = req.query.live === '1';
        const html = getWatchHtmlTemplate();
        if (!html) return res.status(404).send('watch.html が見つかりません。');
        if (!videoId) return res.send(html);

        const baseUrl = getPublicBaseUrl(req);
        const pageUrl = `${baseUrl}${req.originalUrl}`;

        const injectOgp = (title, desc, thumbUrl) => {
            const safeTitle = escapeMetaHtml(title);
            const safeDesc = escapeMetaHtml(desc).substring(0, 200);
            const safeImg = escapeMetaHtml(thumbUrl);
            const safeUrl = escapeMetaHtml(pageUrl);
            const ogpTags = `
    <meta property="og:site_name" content="StreamCast">
    <meta property="og:title" content="${safeTitle}">
    <meta property="og:description" content="${safeDesc}">
    <meta property="og:image" content="${safeImg}">
    <meta property="og:image:width" content="1280">
    <meta property="og:image:height" content="720">
    <meta property="og:url" content="${safeUrl}">
    <meta property="og:type" content="video.other">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${safeTitle}">
    <meta name="twitter:description" content="${safeDesc}">
    <meta name="twitter:image" content="${safeImg}">`;
            let outHtml = html.replace(/<title>.*?<\/title>/i, `<title>${safeTitle} - StreamCast</title>`);
            return res.send(outHtml.replace('</head>', `${ogpTags}\n</head>`));
        };

        if (isLive) {
            db.get("SELECT ls.title, ls.description, ls.thumbnail, u.display_name, u.icon FROM live_streams ls LEFT JOIN users u ON ls.uploader_id = u.id WHERE ls.id = ? OR ls.stream_key = ?", [videoId, videoId], (err, stream) => {
                if (stream) {
                    const thumbUrl = stream.thumbnail
                        ? `${baseUrl}/video/uploads/live/${stream.thumbnail}`
                        : (stream.icon ? `${baseUrl}/video/uploads/users/${stream.icon}` : `${baseUrl}/video/default_thumb.jpg`);
                    const title = `${stream.title || 'ライブ配信'} (LIVE)`;
                    const desc = stream.description || `${stream.display_name || '配信者'} のライブ配信を StreamCast で視聴しよう`;
                    return injectOgp(title, desc, thumbUrl);
                }
                res.send(html);
            });
            return;
        }

        db.get("SELECT title, description, thumbnail, visibility FROM videos WHERE id = ?", [videoId], (err, video) => {
            if (video) {
                const isRestricted = video.visibility === 'private' || video.visibility === 'specific' || video.visibility === 'friends';
                const thumbUrl = isRestricted
                    ? `${baseUrl}/video/default_thumb.jpg`
                    : `${baseUrl}/video/stream/${videoId}/${video.thumbnail || 'thumbnail.jpg'}`;
                const title = isRestricted ? 'StreamCast - 限定動画' : (video.title || '無題');
                const desc = isRestricted ? 'この動画は限定公開されています。' : (video.description || 'StreamCast で動画を視聴しよう');
                return injectOgp(title, desc, thumbUrl);
            }
            res.send(html);
        });
    } catch (e) {
        console.error('[Watch SSR Error]:', e);
        res.status(500).send('ページの読み込み中にエラーが発生しました。');
    }
});

router.get('/default_thumb.jpg', (req, res) => {
    let p = safeJoin(__dirname, 'public', 'default_thumb.jpg');
    if (!fs.existsSync(p)) p = safeJoin(__dirname, 'default_thumb.jpg');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.type('image/jpeg');
    res.sendFile(p);
});
app.get('/default_thumb.jpg', (req, res) => {
    let p = safeJoin(__dirname, 'public', 'default_thumb.jpg');
    if (!fs.existsSync(p)) p = safeJoin(__dirname, 'default_thumb.jpg');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.type('image/jpeg');
    res.sendFile(p);
});

// 静的テキスト資産 (HTML / JS / CSS / SVG / JSON) の Brotli / Gzip メモリキャッシュ圧縮配信
// 転送量を約 75〜85% 削減し、mtime 連動キャッシュにより 2 回目以降は圧縮 CPU コストゼロで高速応答
const staticCompressedCache = new Map();
const STATIC_COMPRESS_MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml; charset=utf-8',
    '.json': 'application/json; charset=utf-8'
};
router.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const ae = String(req.headers['accept-encoding'] || '');
    const enc = (/\bbr\b/i.test(ae) && typeof zlib.brotliCompressSync === 'function')
        ? 'br'
        : (/\bgzip\b/i.test(ae) ? 'gzip' : '');
    if (!enc) return next();

    let reqPath = String(req.path || '/');
    if (reqPath === '/' || reqPath === '') reqPath = '/index.html';
    const ext = path.extname(reqPath).toLowerCase();
    const mime = STATIC_COMPRESS_MIME[ext];
    if (!mime) return next();
    // watch.html の OGP 動的差し替え (動画詳細付きアクセス) は下の専用ハンドラへ譲る
    if (reqPath === '/watch.html' && req.query && req.query.id) return next();

    const absPath = safeJoin(__dirname, 'public', reqPath.replace(/^\/+/, ''));
    if (!absPath || !fs.existsSync(absPath)) return next();
    let st;
    try { st = fs.statSync(absPath); } catch { return next(); }
    if (!st.isFile() || st.size < 1024 || st.size > 4 * 1024 * 1024) return next();

    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-${enc}"`;
    if (req.headers['if-none-match'] === etag) {
        res.setHeader('ETag', etag);
        res.setHeader('Vary', 'Accept-Encoding');
        return res.status(304).end();
    }

    const cacheKey = `${absPath}|${enc}`;
    let entry = staticCompressedCache.get(cacheKey);
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
        try {
            const raw = fs.readFileSync(absPath);
            const buf = enc === 'br'
                ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
                : zlib.gzipSync(raw, { level: 6 });
            entry = { mtimeMs: st.mtimeMs, size: st.size, buf };
            if (staticCompressedCache.size > 80) {
                const firstKey = staticCompressedCache.keys().next().value;
                if (firstKey) staticCompressedCache.delete(firstKey);
            }
            staticCompressedCache.set(cacheKey, entry);
        } catch {
            return next();
        }
    }

    if (ext === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
    } else if (reqPath.startsWith('/vendor/')) {
        res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    } else {
        res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    }
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Encoding', enc);
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('ETag', etag);
    res.setHeader('Content-Length', String(entry.buf.length));
    if (req.method === 'HEAD') return res.status(200).end();
    return res.status(200).end(entry.buf);
});

router.use(express.static('public', {
    etag: true,
    setHeaders: (res, filePath) => {
        if (/\.html$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'no-cache');
        } else if (/[\\\/]vendor[\\\/]/i.test(filePath) || /\.(png|jpg|jpeg|webp|svg|ico|woff2?)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        } else if (/\.(css|js)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
        }
    }
}));

db.serialize(() => {
    if (!db.isMySQL) {
        db.run("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password TEXT, description TEXT, icon TEXT, background TEXT, display_name TEXT, role TEXT DEFAULT 'uploader', stream_key TEXT)");
        db.run("CREATE TABLE IF NOT EXISTS videos (id TEXT PRIMARY KEY, title TEXT, visibility TEXT, allowed_users TEXT, uploader_id INTEGER, status TEXT, description TEXT, password TEXT, views INTEGER DEFAULT 0, thumbnail TEXT DEFAULT 'thumbnail.jpg', show_on_home INTEGER DEFAULT 0, scheduled_at DATETIME, category TEXT DEFAULT 'movie', tags TEXT DEFAULT '', rating TEXT DEFAULT 'G', duration REAL DEFAULT 0, is_featured INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT, user_id INTEGER, username TEXT, content TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE IF NOT EXISTS encoding_status (video_id TEXT, quality TEXT, status TEXT, progress INTEGER, PRIMARY KEY(video_id, quality))");
        db.run("CREATE TABLE IF NOT EXISTS video_likes (video_id TEXT, user_id INTEGER, type TEXT, PRIMARY KEY(video_id, user_id))");
        db.run("CREATE TABLE IF NOT EXISTS subscriptions (subscriber_id INTEGER, channel_id INTEGER, PRIMARY KEY(subscriber_id, channel_id))");
        db.run("CREATE TABLE IF NOT EXISTS playlists (id TEXT PRIMARY KEY, title TEXT, visibility TEXT, user_id INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, thumbnail TEXT, description TEXT DEFAULT '')");
        db.run("CREATE TABLE IF NOT EXISTS playlist_videos (playlist_id TEXT, video_id TEXT, added_at DATETIME DEFAULT CURRENT_TIMESTAMP, position INTEGER DEFAULT 0, season_number INTEGER DEFAULT 1, PRIMARY KEY(playlist_id, video_id))");
        db.run("CREATE TABLE IF NOT EXISTS playlist_seasons (playlist_id TEXT, season_number INTEGER, title TEXT, thumbnail TEXT, description TEXT DEFAULT '', PRIMARY KEY(playlist_id, season_number))");
        db.run("CREATE TABLE IF NOT EXISTS video_progress (user_id INTEGER, video_id TEXT, position REAL DEFAULT 0, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id, video_id))");
        db.run("CREATE TABLE IF NOT EXISTS watchlist (user_id INTEGER, video_id TEXT, added_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id, video_id))");
        db.run("CREATE TABLE IF NOT EXISTS live_streams (id TEXT PRIMARY KEY, title TEXT, description TEXT, uploader_id INTEGER, stream_key TEXT UNIQUE, is_live INTEGER DEFAULT 0, started_at DATETIME, viewer_count INTEGER DEFAULT 0, visibility TEXT DEFAULT 'public', thumbnail TEXT, category TEXT DEFAULT 'live', scheduled_at DATETIME, save_archive INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE IF NOT EXISTS live_chat (id INTEGER PRIMARY KEY AUTOINCREMENT, stream_id TEXT, user_id INTEGER, username TEXT, display_name TEXT, message TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE IF NOT EXISTS daily_views (date TEXT, video_id TEXT, views INTEGER DEFAULT 0, PRIMARY KEY(date, video_id))");
        db.run("CREATE TABLE IF NOT EXISTS transcode_settings (name TEXT PRIMARY KEY, height INTEGER, bitrate TEXT, crf INTEGER DEFAULT 23, preset TEXT DEFAULT 'fast', maxrate TEXT, bufsize TEXT, enabled INTEGER DEFAULT 1)");
        db.run("CREATE TABLE IF NOT EXISTS categories (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE, name TEXT, sort_order INTEGER DEFAULT 0)");
        db.run("CREATE TABLE IF NOT EXISTS system_settings (`key` TEXT PRIMARY KEY, value TEXT)");
        db.run("CREATE TABLE IF NOT EXISTS admin_audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id INTEGER, actor_username TEXT, action TEXT, target TEXT, detail TEXT, ip TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE IF NOT EXISTS video_chapters (id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT, title TEXT, start_sec REAL, end_sec REAL DEFAULT 0, kind TEXT DEFAULT 'chapter')");
        db.run("CREATE TABLE IF NOT EXISTS video_heatmap (video_id TEXT, bucket INTEGER, hits INTEGER DEFAULT 0, PRIMARY KEY(video_id, bucket))");
        db.run("CREATE TABLE IF NOT EXISTS share_links (token TEXT PRIMARY KEY, video_id TEXT, created_by INTEGER, expires_at DATETIME, max_views INTEGER DEFAULT 0, views_used INTEGER DEFAULT 0, note TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE IF NOT EXISTS user_profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, name TEXT, avatar_color TEXT DEFAULT '#0ea5e9', is_kids INTEGER DEFAULT 0, max_rating TEXT DEFAULT 'all', pin_hash TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE IF NOT EXISTS profile_video_progress (user_id INTEGER, profile_id INTEGER, video_id TEXT, position REAL DEFAULT 0, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id, profile_id, video_id))");
        db.run("CREATE TABLE IF NOT EXISTS device_video_progress (user_id INTEGER, profile_id INTEGER, device_id TEXT, video_id TEXT, position REAL DEFAULT 0, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id, profile_id, device_id, video_id))");
        db.run("CREATE TABLE IF NOT EXISTS profile_watchlist (user_id INTEGER, profile_id INTEGER, video_id TEXT, added_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id, profile_id, video_id))");
        db.run("CREATE TABLE IF NOT EXISTS subtitle_cues (id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT, start_sec INTEGER, text TEXT)");
        db.run("CREATE TABLE IF NOT EXISTS live_chat_bans (stream_id TEXT, user_id INTEGER, banned_until DATETIME, PRIMARY KEY(stream_id, user_id))");
        db.run("CREATE TABLE IF NOT EXISTS user_devices (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL, device_type TEXT DEFAULT 'android_tv', platform TEXT DEFAULT 'android', app_version TEXT DEFAULT '', capabilities TEXT, last_ip TEXT DEFAULT '', last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE IF NOT EXISTS tv_auth_codes (device_code TEXT PRIMARY KEY, user_code TEXT UNIQUE NOT NULL, device_id TEXT DEFAULT '', device_name TEXT DEFAULT 'Android TV', device_type TEXT DEFAULT 'android_tv', status TEXT DEFAULT 'pending', approved_user_id INTEGER, approved_profile_id INTEGER DEFAULT 0, issued_token TEXT, client_ip TEXT DEFAULT '', expires_at INTEGER NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TABLE IF NOT EXISTS comment_likes (comment_id INTEGER NOT NULL, user_id INTEGER NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(comment_id, user_id))");
        db.run("CREATE TABLE IF NOT EXISTS user_notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, actor_id INTEGER DEFAULT 0, type TEXT DEFAULT 'video', video_id TEXT DEFAULT '', title TEXT DEFAULT '', body TEXT DEFAULT '', url TEXT DEFAULT '', is_read INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");

        // 既存テーブルへのカラム追加対応 (エラーは無視)
        db.run("ALTER TABLE users ADD COLUMN history_paused INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE users ADD COLUMN channel_visibility TEXT DEFAULT 'public'", () => {});
        db.run("ALTER TABLE users ADD COLUMN channel_privacy_json TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE users ADD COLUMN google_sub TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE users ADD COLUMN google_email TEXT DEFAULT ''", () => {});
        db.run("CREATE TABLE IF NOT EXISTS user_passkeys (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, credential_id TEXT UNIQUE NOT NULL, public_key TEXT NOT NULL, algorithm INTEGER DEFAULT -7, counter INTEGER DEFAULT 0, kind TEXT DEFAULT 'webauthn', device_name TEXT DEFAULT '', transports TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, last_used_at DATETIME NULL)", () => {});
        db.run("CREATE INDEX IF NOT EXISTS idx_user_passkeys_user ON user_passkeys(user_id)", () => {});
        db.run("CREATE TABLE IF NOT EXISTS user_recovery_codes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, code_hash TEXT NOT NULL, used_at INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)", () => {});
        db.run("CREATE INDEX IF NOT EXISTS idx_user_recovery_codes_user ON user_recovery_codes(user_id)", () => {});
        db.run("ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE comments ADD COLUMN parent_id INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE comments ADD COLUMN is_pinned INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE comments ADD COLUMN is_hearted INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE comments ADD COLUMN likes_count INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 1", () => {});
        db.run("ALTER TABLE users ADD COLUMN totp_secret TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE users ADD COLUMN totp_enabled INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE users ADD COLUMN subtitle_settings TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE users ADD COLUMN player_settings TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE playlists ADD COLUMN auto_sync_interval_hours INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE playlists ADD COLUMN last_synced_at DATETIME", () => {});
        db.run("ALTER TABLE playlists ADD COLUMN metadata_json TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE live_streams ADD COLUMN save_archive INTEGER DEFAULT 1", () => {});
        db.run("ALTER TABLE live_streams ADD COLUMN slow_mode_sec INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE live_streams ADD COLUMN pinned_message TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE live_streams ADD COLUMN ng_words TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE videos ADD COLUMN archive_stream_id TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE videos ADD COLUMN archive_started_at DATETIME", () => {});
        db.run("ALTER TABLE live_streams ADD COLUMN password TEXT", () => {});
        db.run("ALTER TABLE comments ADD COLUMN user_id INTEGER", () => {});
        db.run("ALTER TABLE videos ADD COLUMN orig_width INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE videos ADD COLUMN orig_height INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE videos ADD COLUMN transcode_mode TEXT DEFAULT 'pre'", () => {});
        db.run("ALTER TABLE videos ADD COLUMN last_viewed_at DATETIME", () => {});
        db.run("ALTER TABLE videos ADD COLUMN storage_location TEXT DEFAULT 'local'", () => {});
        db.run("ALTER TABLE videos ADD COLUMN remote_size INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE transcode_settings ADD COLUMN enabled INTEGER DEFAULT 1", () => {});
        db.run("ALTER TABLE encoding_status ADD COLUMN error_msg TEXT", () => {});
        db.run("ALTER TABLE playlists ADD COLUMN description TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE playlist_videos ADD COLUMN season_number INTEGER DEFAULT 1", () => {});
        db.run("ALTER TABLE videos ADD COLUMN source_url TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE playlists ADD COLUMN source_url TEXT DEFAULT ''", () => {});
        db.run("ALTER TABLE videos ADD COLUMN has_sprite INTEGER DEFAULT 0", () => {});
        db.run("ALTER TABLE videos ADD COLUMN ai_generated INTEGER DEFAULT 0", () => {});

        // パフォーマンス最適化用セカンダリインデックス
        db.run("CREATE INDEX IF NOT EXISTS idx_videos_status_vis_created ON videos(status, visibility, created_at DESC)");
        db.run("CREATE INDEX IF NOT EXISTS idx_videos_uploader ON videos(uploader_id, created_at DESC)");
        db.run("CREATE INDEX IF NOT EXISTS idx_videos_source_url ON videos(source_url)");
        db.run("CREATE INDEX IF NOT EXISTS idx_videos_category ON videos(category)");
        db.run("CREATE INDEX IF NOT EXISTS idx_playlist_videos_pl_season_pos ON playlist_videos(playlist_id, season_number, position)");
        db.run("CREATE INDEX IF NOT EXISTS idx_playlist_videos_vid ON playlist_videos(video_id)");
        db.run("CREATE INDEX IF NOT EXISTS idx_video_progress_user_updated ON video_progress(user_id, updated_at DESC)");
        db.run("CREATE INDEX IF NOT EXISTS idx_prof_progress_user_prof_updated ON profile_video_progress(user_id, profile_id, updated_at DESC)");
        db.run("CREATE INDEX IF NOT EXISTS idx_dev_progress_user_prof_dev ON device_video_progress(user_id, profile_id, device_id, updated_at DESC)");
        db.run("CREATE INDEX IF NOT EXISTS idx_prof_watchlist_user_prof_added ON profile_watchlist(user_id, profile_id, added_at DESC)");
        db.run("CREATE INDEX IF NOT EXISTS idx_comments_video ON comments(video_id, id DESC)");
        db.run("CREATE INDEX IF NOT EXISTS idx_daily_views_vid_date ON daily_views(video_id, date)");
        db.run("CREATE INDEX IF NOT EXISTS idx_encoding_status_vid ON encoding_status(video_id)");
        db.run("CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON admin_audit_logs(created_at DESC)");
        db.run("CREATE INDEX IF NOT EXISTS idx_video_chapters_vid ON video_chapters(video_id, start_sec)");
        db.run("CREATE INDEX IF NOT EXISTS idx_subtitle_cues_vid ON subtitle_cues(video_id)");
        db.run("CREATE INDEX IF NOT EXISTS idx_share_links_vid ON share_links(video_id)");
        db.run("CREATE VIRTUAL TABLE IF NOT EXISTS subtitle_cues_fts USING fts5(video_id UNINDEXED, start_sec UNINDEXED, text)", () => {});

        // 旧フォーマットの scheduled_at ('T'区切り) をスペース区切りに正規化
        db.run("UPDATE videos SET scheduled_at = REPLACE(scheduled_at, 'T', ' ') WHERE scheduled_at LIKE '%T%'", () => {});
        db.run("UPDATE live_streams SET scheduled_at = REPLACE(scheduled_at, 'T', ' ') WHERE scheduled_at LIKE '%T%'", () => {});

        // SQLite FTS5 全文検索インデックス初期化 (未対応環境では自動でLIKEフォールバック)
        db.run("CREATE VIRTUAL TABLE IF NOT EXISTS videos_fts USING fts5(video_id UNINDEXED, title, tags, description)", (ftsErr) => {
            if (ftsErr) {
                console.warn('[FTS5 Unavailable]:', ftsErr.message);
                fts5Available = false;
            } else {
                fts5Available = true;
                setTimeout(() => rebuildVideosFts(), 1500);
            }
        });
    }

    // 起動時の初期化: 前回の未切断ライブ状態をリセット & デフォルトアーカイブ保存を有効化 & 公開動画のホーム表示フラグを同期
    db.run("UPDATE live_streams SET is_live = 0");
    db.run("UPDATE live_streams SET save_archive = 1 WHERE save_archive = 0 OR save_archive IS NULL");
    db.run("UPDATE videos SET show_on_home = 1 WHERE visibility = 'public' AND (show_on_home IS NULL OR show_on_home = 0)");

    // 既存動画の解像度 (幅・高さ) を2並列で自動検出して補完 (起動時スパイク防止)
    setTimeout(() => {
        db.all("SELECT id FROM videos WHERE status = 'ready' AND (orig_width IS NULL OR orig_width = 0)", async (err, rows) => {
            if (err || !rows || rows.length === 0) return;
            let idx = 0;
            const worker = async () => {
                while (idx < rows.length) {
                    const id = rows[idx++].id;
                    const qualities = ['1080p', '720p', '480p', '360p', '144p'];
                    let tsFile = null;
                    for (const q of qualities) {
                        const cand = safeJoin(__dirname, 'uploads', id, 'video', q, `${q}0.ts`);
                        if (fs.existsSync(cand)) { tsFile = cand; break; }
                    }
                    if (!tsFile) continue;
                    await new Promise(resolve => {
                        ffmpeg.ffprobe(tsFile, (probeErr, meta) => {
                            if (!probeErr && meta && meta.streams) {
                                const vs = meta.streams.find(s => s.codec_type === 'video');
                                if (vs && vs.width && vs.height) {
                                    db.run("UPDATE videos SET orig_width = ?, orig_height = ? WHERE id = ?", [vs.width, vs.height, id]);
                                    console.log(`[AutoFix Dims] ${id}: ${vs.width}x${vs.height}`);
                                }
                            }
                            resolve();
                        });
                    });
                }
            };
            await Promise.all([worker(), worker()]);
        });
    }, 2500);

    // 🎵 既存ローカル動画の音声ファイル (audio.m4a) を負荷を抑えて必要分だけバックグラウンド生成
    setTimeout(() => {
        db.all("SELECT id FROM videos WHERE status = 'ready' AND COALESCE(storage_location, 'local') != 'remote'", async (err, rows) => {
            if (err || !rows || rows.length === 0) return;
            for (const v of rows) {
                const baseDir = safeJoin(__dirname, 'uploads', v.id);
                const audioPath = safeJoin(baseDir, 'audio.m4a');
                if (fs.existsSync(audioPath)) continue;
                const hasSrc = fs.existsSync(safeJoin(baseDir, 'video', '1080p', '1080p.m3u8')) ||
                    fs.existsSync(safeJoin(baseDir, 'video', '720p', '720p.m3u8')) ||
                    fs.existsSync(safeJoin(baseDir, 'video', '480p', '480p.m3u8')) ||
                    fs.existsSync(safeJoin(baseDir, 'playlist.m3u8')) ||
                    fs.existsSync(safeJoin(baseDir, 'video', '1080p', '1080p0.ts')) ||
                    fs.existsSync(safeJoin(baseDir, 'video', '720p', '720p0.ts'));
                if (!hasSrc) continue;
                await new Promise(resolve => generateAudioFile(v.id, () => resolve()));
            }
        });
    }, 6000);

    // デフォルトサーバー最適化設定の初期投入 (既存設定は上書きしない)
    const defaultToken = require('crypto').randomBytes(20).toString('hex');
    const defaultSysSettings = {
        max_concurrent_transcodes: '2',
        max_concurrent_downloads: '2',
        max_queued_transcodes_before_dl_pause: '6',
        min_free_disk_gb_for_dl: '5',
        ffmpeg_threads: '0',
        hw_accel: 'auto',
        cpu_throttle_threshold: '85',
        hls_segment_time: '4',
        ondemand_enabled: '0',
        ondemand_preload_minutes: '1',
        ondemand_auto_purge_days: '30',
        ondemand_auto_purge_max_views: '5',
        auto_cleanup_temp_hours: '24',
        keep_original: '1',
        generate_seek_sprites: '1',
        default_register_role: 'uploader',
        google_oauth_client_id: '',
        google_oauth_allow_register: '1',
        pw_reset_admin_force_enabled: '1',
        pw_reset_backup_code_enabled: '1',
        pw_reset_passkey_google_enabled: '1',
        webhook_url: '',
        webhook_notify_events: 'batch_done,error,live_start',
        remote_storage_enabled: '0',
        remote_storage_url: 'https://tatsu-vpn-home.tailbef534.ts.net',
        remote_storage_token: defaultToken,
        remote_storage_mode: 'threshold',
        remote_storage_auto_offload_gb: '20',
        remote_cache_max_gb: '10',
        remote_compute_enabled: '0',
        remote_compute_policy: 'balanced',
        remote_compute_transcode: '1',
        remote_compute_whisper: '1',
        remote_compute_ondemand: '1',
        remote_compute_max_transcodes: '2',
        remote_compute_cpu_threshold: '60',
        loudnorm_enabled: '0',
        hls_codec: 'h264'
    };
    Object.entries(defaultSysSettings).forEach(([k, v]) => {
        db.run("INSERT OR IGNORE INTO system_settings (`key`, value) VALUES (?, ?)", [k, v]);
    });

    // デフォルトカテゴリ初期投入 (初回のみ。以降削除しても再起動時に勝手に追加しない)
    db.get("SELECT value FROM system_settings WHERE `key` = 'categories_initialized'", (err, initRow) => {
        if (!initRow) {
            db.get("SELECT COUNT(*) as count FROM categories", (err2, row) => {
                if (!row || row.count === 0) {
                    const initialCategories = [
                        ['movie', '映画', 1],
                        ['anime', 'アニメ・TV番組', 2],
                        ['music', '音楽・ライブ', 3],
                        ['variety', 'バラエティ', 4],
                        ['documentary', 'ドキュメンタリー', 5],
                        ['game', 'ゲーム実況', 6]
                    ];
                    initialCategories.forEach(([slug, name, sort]) => {
                        db.run("INSERT OR IGNORE INTO categories (slug, name, sort_order) VALUES (?, ?, ?)", [slug, name, sort]);
                    });
                }
                db.run("INSERT OR REPLACE INTO system_settings (`key`, value) VALUES ('categories_initialized', '1')");
            });
        }
    });

    db.run("UPDATE users SET role = 'admin' WHERE username = 'tatsuya'");
});

const viewCache = {};
const VIEW_COOLDOWN = 1000 * 60 * 60;
const userAuthCache = new Map(); // userId -> { user, expiresAt }
const USER_AUTH_CACHE_TTL = 15000;
const authRateLimitMap = new Map(); // ip -> { count, resetAt }
const videoPassRateLimitMap = new Map(); // key -> { count, resetAt }
let fts5Available = false;

function syncVideoFtsRow(videoId) {
    if (!fts5Available || !videoId) return;
    db.get("SELECT id, title, tags, description FROM videos WHERE id = ?", [videoId], (err, row) => {
        db.run("DELETE FROM videos_fts WHERE video_id = ?", [videoId], () => {
            if (row) {
                db.run("INSERT INTO videos_fts (video_id, title, tags, description) VALUES (?, ?, ?, ?)", [row.id, row.title || '', row.tags || '', row.description || '']);
            }
        });
    });
}

function rebuildVideosFts() {
    if (!fts5Available) return;
    db.all("SELECT id, title, tags, description FROM videos", [], (err, rows) => {
        if (err || !rows) return;
        db.serialize(() => {
            db.run("DELETE FROM videos_fts");
            const stmt = db.prepare("INSERT INTO videos_fts (video_id, title, tags, description) VALUES (?, ?, ?, ?)");
            rows.forEach(r => stmt.run([r.id, r.title || '', r.tags || '', r.description || '']));
            stmt.finalize(() => console.log(`[FTS5] Indexed ${rows.length} videos`));
        });
    });
}

function recordAuditLog(req, action, target = '', detail = '') {
    try {
        const actorId = req && req.user ? req.user.id : null;
        const actorName = req && req.user ? (req.user.username || '') : 'anonymous';
        const ip = req ? String(req.ip || req.headers['x-forwarded-for'] || '').slice(0, 80) : '';
        db.run(
            "INSERT INTO admin_audit_logs (actor_id, actor_username, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?)",
            [actorId, actorName, String(action).slice(0, 64), String(target || '').slice(0, 128), String(detail || '').slice(0, 400), ip]
        );
    } catch (e) {}
}

// SSRF 対策: プライベートIP・ループバック・メタデータIP・IPv6予約帯への外部リクエストを拒否
function isPrivateOrReservedIp(ip) {
    if (!ip) return true;
    const raw = String(ip).trim().toLowerCase();
    // IPv4-mapped IPv6 (dotted ::ffff:127.0.0.1 or hex ::ffff:7f00:1)
    let clean = raw.replace(/^::ffff:/i, '');
    if (/^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(clean) && raw.startsWith('::ffff:')) {
        const [hi, lo] = clean.split(':').map(h => parseInt(h, 16));
        clean = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
    if (clean === '::1' || clean === '::' || clean === '0:0:0:0:0:0:0:1' || clean === '0:0:0:0:0:0:0:0') return true;
    if (/^(fe[89ab][0-9a-f]:|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|ff[0-9a-f]{2}:|100::|64:ff9b:|2001:db8:|2001:0:|2002:)/i.test(clean)) return true;
    if (clean.includes(':')) {
        // IPv4-compatible IPv6 (::127.0.0.1)
        const v4tail = clean.match(/::(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
        if (v4tail) clean = v4tail[1];
        else return false;
    }
    const parts = clean.split('.').map(n => parseInt(n, 10));
    if (parts.length !== 4 || parts.some(n => isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    if (a >= 224) return true; // Multicast & Reserved
    return false;
}

async function validateSafeExternalUrl(rawUrl, { allowPrivate = false } = {}) {
    let u;
    try {
        u = new URL(String(rawUrl || '').trim());
    } catch (e) {
        return { ok: false, error: 'URL形式が不正です' };
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { ok: false, error: 'http:// または https:// のみ許可されています' };
    }
    const host = (u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return { ok: false, error: 'ホスト名が不正です' };
    if (!allowPrivate) {
        if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
            return { ok: false, error: 'ローカルネットワーク向けURLはセキュリティ上許可されていません' };
        }
        if (/^(\d+\.){3}\d+$/.test(host) || host.includes(':')) {
            if (isPrivateOrReservedIp(host)) {
                return { ok: false, error: '内部IPアドレスへのアクセスはブロックされました (SSRF対策)' };
            }
            return { ok: true, url: u.href };
        }
        try {
            const addrs = await dns.promises.lookup(host, { all: true });
            if (!addrs || addrs.length === 0) return { ok: false, error: 'ホスト名を解決できませんでした' };
            for (const item of addrs) {
                if (isPrivateOrReservedIp(item.address)) {
                    return { ok: false, error: '内部IPアドレスへのアクセスはブロックされました (SSRF対策)' };
                }
            }
        } catch (e) {
            return { ok: false, error: 'ホスト名を解決できませんでした' };
        }
    }
    return { ok: true, url: u.href };
}

// 3xxリダイレクト先も毎ホップ SSRF 検証する安全な外部 fetch ヘルパー
async function safeFetchExternal(startUrl, fetchOpts = {}, maxRedirects = 5) {
    let currentUrl = String(startUrl || '').trim();
    for (let hop = 0; hop <= maxRedirects; hop++) {
        const chk = await validateSafeExternalUrl(currentUrl);
        if (!chk.ok) throw new Error(chk.error || '許可されていないURLです');
        const resp = await fetch(currentUrl, { ...fetchOpts, redirect: 'manual' });
        if (resp.status >= 300 && resp.status < 400) {
            const loc = resp.headers.get('location');
            if (!loc) return { resp, finalUrl: currentUrl };
            currentUrl = new URL(loc, currentUrl).href;
            continue;
        }
        return { resp, finalUrl: currentUrl };
    }
    throw new Error('リダイレクト回数が上限を超えました');
}

function sanitizeHeaderValue(val) {
    return String(val || '').replace(/[\r\n\0]+/g, '').trim().slice(0, 1024);
}

// RFC 6238 TOTP (Google Authenticator 等) 純Node実装
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function generateBase32Secret(len = 20) {
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += BASE32_ALPHABET[bytes[i] % 32];
    return out;
}
function base32ToBuffer(str) {
    const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    let bits = 0, value = 0;
    const out = [];
    for (const ch of clean) {
        value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(out);
}
function computeTotpAt(secret, counter) {
    const key = base32ToBuffer(secret);
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(counter));
    const hmac = crypto.createHmac('sha1', key).update(buf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const code = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
    return String(code % 1000000).padStart(6, '0');
}
const revokedJtiMap = new Map(); // jti -> expiresAtMs
const pendingTotpSetupMap = new Map(); // userId -> { secret, expiresAt }
const usedTotpStepMap = new Map(); // `${userId}:${step}` -> expiresAtMs
const accountAuthFailMap = new Map(); // username/key -> { count, resetAt }

// 永続トークン失効テーブル (再起動後もログアウト済みJWTを確実に無効維持) & 既存平文2FAシークレット自動暗号化
const loadRevokedTokens = () => {
    const now = Date.now();
    db.run("DELETE FROM revoked_tokens WHERE expires_at <= ?", [now], () => {});
    db.all("SELECT jti, expires_at FROM revoked_tokens WHERE expires_at > ?", [now], (err, rows) => {
        if (!err && Array.isArray(rows)) {
            rows.forEach(r => revokedJtiMap.set(r.jti, Number(r.expires_at)));
        }
    });
};
if (db.isMySQL) {
    loadRevokedTokens();
} else {
    db.run("CREATE TABLE IF NOT EXISTS revoked_tokens (jti TEXT PRIMARY KEY, expires_at INTEGER)", loadRevokedTokens);
}
setTimeout(() => {
    // 既存の平文 totp_secret を AES-256-GCM へ透過マイグレーション
    db.all("SELECT id, totp_secret FROM users WHERE totp_secret IS NOT NULL AND TRIM(totp_secret) != '' AND totp_secret NOT LIKE 'enc:v1:%'", [], (err, rows) => {
        if (!err && Array.isArray(rows)) {
            rows.forEach(r => {
                const enc = encryptSecret(r.totp_secret);
                if (enc) db.run("UPDATE users SET totp_secret = ? WHERE id = ?", [enc, r.id], () => {});
            });
        }
    });
}, 2000);

function revokeJwtJti(jti, expMs) {
    if (!jti) return;
    if (revokedJtiMap.size > 50000) {
        const oldest = revokedJtiMap.keys().next().value;
        if (oldest) revokedJtiMap.delete(oldest);
    }
    revokedJtiMap.set(jti, expMs);
    db.run("INSERT OR REPLACE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)", [jti, expMs], () => {});
}

function verifyTotpCode(secret, tokenStr, userId = null) {
    const code = String(tokenStr || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code) || !secret) return false;
    const step = Math.floor(Date.now() / 30000);
    for (let w = -1; w <= 1; w++) {
        const candStep = step + w;
        const expected = computeTotpAt(secret, candStep);
        if (expected.length === code.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(code))) {
            if (userId !== null) {
                const replayKey = `${userId}:${candStep}`;
                const usedExp = usedTotpStepMap.get(replayKey);
                if (usedExp && usedExp > Date.now()) return false; // 同一30秒窓のリプレイ拒否
                usedTotpStepMap.set(replayKey, Date.now() + 90 * 1000);
            }
            return true;
        }
    }
    return false;
}

function checkAccountFailLimit(key, maxAttempts = 10, windowMs = 15 * 60 * 1000) {
    const now = Date.now();
    const rec = accountAuthFailMap.get(key);
    if (rec && now < rec.resetAt && rec.count >= maxAttempts) return false;
    return true;
}

function recordAccountFail(key, windowMs = 15 * 60 * 1000) {
    const now = Date.now();
    const prev = accountAuthFailMap.get(key);
    const rec = (prev && now < prev.resetAt) ? prev : { count: 0, resetAt: now + windowMs };
    rec.count++;
    accountAuthFailMap.set(key, rec);
}

function clearAccountFail(key) {
    accountAuthFailMap.delete(key);
}

function signProfileCookieValue(userId, tokenVersion, profileId) {
    const payload = `${Number(userId)}:${Number(tokenVersion || 1)}:${Number(profileId)}`;
    const mac = crypto.createHmac('sha256', SECRET_KEY).update('prof:' + payload).digest('base64url').slice(0, 22);
    return `${payload}.${mac}`;
}

function verifyProfileCookieValue(raw, userId, tokenVersion) {
    if (!raw || typeof raw !== 'string') return 0;
    const dot = raw.lastIndexOf('.');
    if (dot <= 0) return 0;
    const payload = raw.slice(0, dot);
    const mac = raw.slice(dot + 1);
    const parts = payload.split(':');
    if (parts.length !== 3) return 0;
    const [u, tv, pid] = parts.map(Number);
    if (u !== Number(userId) || tv !== Number(tokenVersion || 1) || !(pid > 0)) return 0;
    const expected = crypto.createHmac('sha256', SECRET_KEY).update('prof:' + payload).digest('base64url').slice(0, 22);
    if (mac.length !== expected.length) return 0;
    if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return 0;
    return pid;
}

function clearProfileCookie(req, res) {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const parts = ['sc_profile_id=', 'HttpOnly', 'Path=/video', 'SameSite=Lax', 'Max-Age=0'];
    if (isHttps) parts.push('Secure');
    res.append('Set-Cookie', parts.join('; '));
}

// Cookie ヘルパー & 短期署名ストリームトークン (有効期限 2時間・特定動画限定)
function parseCookies(req) {
    const header = req && req.headers ? req.headers.cookie : '';
    const map = {};
    if (!header) return map;
    header.split(';').forEach(pair => {
        const idx = pair.indexOf('=');
        if (idx > 0) {
            const k = pair.slice(0, idx).trim();
            const v = pair.slice(idx + 1).trim();
            try { map[k] = decodeURIComponent(v); } catch (e) { map[k] = v; }
        }
    });
    return map;
}

function setAuthCookie(req, res, token) {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    // StreamCast (/video/) と MailVault (/mail/) で共通 SSO ログインできるよう Path=/ に統一
    const parts = [
        `sc_auth=${encodeURIComponent(token)}`,
        'HttpOnly',
        'Path=/',
        'SameSite=Lax',
        'Max-Age=2592000'
    ];
    if (isHttps) parts.push('Secure');
    res.append('Set-Cookie', parts.join('; '));
    // 旧 Path=/video クッキーが残って上書き競合しないようクリア
    const legacy = ['sc_auth=', 'HttpOnly', 'Path=/video', 'SameSite=Lax', 'Max-Age=0'];
    if (isHttps) legacy.push('Secure');
    res.append('Set-Cookie', legacy.join('; '));
}

function clearAuthCookie(req, res) {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const rootParts = ['sc_auth=', 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=0'];
    const legacyParts = ['sc_auth=', 'HttpOnly', 'Path=/video', 'SameSite=Lax', 'Max-Age=0'];
    if (isHttps) { rootParts.push('Secure'); legacyParts.push('Secure'); }
    res.append('Set-Cookie', rootParts.join('; '));
    res.append('Set-Cookie', legacyParts.join('; '));
}

function setForcePwChangeCookie(req, res, user) {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const mcpToken = jwt.sign(
        { id: user.id, username: user.username, tv: Number(user.token_version || 1), purpose: 'force_pw_change', jti: crypto.randomBytes(10).toString('hex') },
        SECRET_KEY,
        { expiresIn: '15m' }
    );
    const parts = [`sc_mcp=${encodeURIComponent(mcpToken)}`, 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=900'];
    if (isHttps) parts.push('Secure');
    res.append('Set-Cookie', parts.join('; '));
}

function clearForcePwChangeCookie(req, res) {
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const parts = ['sc_mcp=', 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=0'];
    if (isHttps) parts.push('Secure');
    res.append('Set-Cookie', parts.join('; '));
}

function verifyForcePwChangeCookie(req) {
    return new Promise((resolve) => {
        const cookies = parseCookies(req);
        const raw = cookies.sc_mcp || '';
        if (!raw) return resolve(null);
        jwt.verify(raw, SECRET_KEY, (err, decoded) => {
            if (err || !decoded || decoded.purpose !== 'force_pw_change' || !decoded.id) return resolve(null);
            db.get("SELECT * FROM users WHERE id = ?", [decoded.id], (e, user) => {
                if (e || !user) return resolve(null);
                if (Number(user.token_version || 1) !== Number(decoded.tv || 1)) return resolve(null);
                if (Number(user.must_change_password || 0) !== 1) return resolve(null);
                resolve({ user, decoded });
            });
        });
    });
}

function generateTempPassword() {
    const bytes = crypto.randomBytes(10);
    let raw = '';
    for (let i = 0; i < 10; i++) raw += RECOVERY_CODE_ALPHABET[bytes[i] & 31];
    return `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
}

function signUserJwt(user, amr = 'pwd', authAtSec = null) {
    const nowSec = Math.floor(Date.now() / 1000);
    const safeAmr = ['pwd', 'passkey', 'google', 'biometric'].includes(String(amr || '')) ? String(amr) : 'pwd';
    const safeAuthAt = (Number.isFinite(Number(authAtSec)) && Number(authAtSec) > 0) ? Math.floor(Number(authAtSec)) : nowSec;
    return jwt.sign(
        { id: user.id, username: user.username, tv: Number(user.token_version || 1), amr: safeAmr, auth_at: safeAuthAt, jti: crypto.randomBytes(12).toString('hex') },
        SECRET_KEY,
        { expiresIn: '30d' }
    );
}

const RECOVERY_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars (5 bits each, no 0/O/1/I/L)
function generateRecoveryCode() {
    const bytes = crypto.randomBytes(12);
    let raw = '';
    for (let i = 0; i < 12; i++) raw += RECOVERY_CODE_ALPHABET[bytes[i] & 31];
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}
function normalizeRecoveryCode(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
function hashRecoveryCode(scope, userId, code) {
    const norm = normalizeRecoveryCode(code);
    return crypto.createHmac('sha256', SECRET_KEY).update(`${scope}:${Number(userId)}:${norm}`).digest('hex');
}
function timingSafeHexEq(a, b) {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
function isFreshPasswordlessAuth(decoded) {
    if (!decoded || !['passkey', 'google', 'biometric'].includes(String(decoded.amr || ''))) return false;
    const authAt = Number(decoded.auth_at || decoded.iat || 0);
    if (!authAt) return false;
    return (Math.floor(Date.now() / 1000) - authAt) <= 900; // 15分以内の本人確認
}
async function replaceUserRecoveryCodes(userId, count = 8) {
    const plainCodes = [];
    for (let i = 0; i < count; i++) plainCodes.push(generateRecoveryCode());
    await db.runInTransaction(async (tx) => {
        await tx.run("DELETE FROM user_recovery_codes WHERE user_id = ?", [userId]);
        for (const c of plainCodes) {
            await tx.run(
                "INSERT INTO user_recovery_codes (user_id, code_hash, used_at) VALUES (?, ?, 0)",
                [userId, hashRecoveryCode('backup_code', userId, c)]
            );
        }
    });
    return plainCodes;
}

function signStreamToken(videoId, userId = null) {
    return jwt.sign({ purpose: 'stream', vid: videoId, uid: userId || 0 }, SECRET_KEY, { expiresIn: '2h' });
}

function verifyStreamToken(st, videoId) {
    if (!st) return null;
    try {
        const d = jwt.verify(String(st), SECRET_KEY);
        if (d && d.purpose === 'stream' && d.vid === videoId) return d;
    } catch (e) {}
    return null;
}

async function hashVideoPassword(raw) {
    const clean = String(raw || '').trim();
    if (!clean) return '';
    if (clean.startsWith('$2a$') || clean.startsWith('$2b$')) return clean;
    return await bcrypt.hash(clean, 10);
}

async function verifyVideoPassword(inputPass, storedPass) {
    if (!storedPass || !storedPass.trim()) return true;
    if (!inputPass) return false;
    if (storedPass.startsWith('$2a$') || storedPass.startsWith('$2b$')) {
        return await bcrypt.compare(String(inputPass), storedPass);
    }
    return String(inputPass) === storedPass;
}

function invalidateUserAuthCache(userId = null) {
    if (userId === null) userAuthCache.clear();
    else userAuthCache.delete(Number(userId));
}

function checkAuthRateLimit(req, res, next) {
    const ip = String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/i, '');
    const now = Date.now();
    let rec = authRateLimitMap.get(ip);
    if (!rec || now > rec.resetAt) {
        rec = { count: 0, resetAt: now + 15 * 60 * 1000 };
    }
    rec.count++;
    authRateLimitMap.set(ip, rec);
    if (rec.count > 25) {
        recordAuditLog(req, 'auth_rate_limited', ip, `attempts=${rec.count}`);
        return res.status(429).json({ error: '短時間に試行回数が多すぎます。しばらくしてから再度お試しください。' });
    }
    next();
}

setInterval(() => {
    const now = Date.now();
    for (const vid of Object.keys(viewCache)) {
        const map = viewCache[vid];
        for (const k of Object.keys(map)) {
            if ((now - map[k]) > VIEW_COOLDOWN) delete map[k];
        }
        if (Object.keys(map).length === 0) delete viewCache[vid];
    }
    for (const [ip, rec] of authRateLimitMap.entries()) {
        if (now > rec.resetAt) authRateLimitMap.delete(ip);
    }
    for (const [k, rec] of videoPassRateLimitMap.entries()) {
        if (now > rec.resetAt) videoPassRateLimitMap.delete(k);
    }
    for (const [uid, entry] of userAuthCache.entries()) {
        if (now > entry.expiresAt) userAuthCache.delete(uid);
    }
    for (const [jti, exp] of revokedJtiMap.entries()) {
        if (now > exp) revokedJtiMap.delete(jti);
    }
    db.run("DELETE FROM revoked_tokens WHERE expires_at <= ?", [now], () => {});
    for (const [k, exp] of usedTotpStepMap.entries()) {
        if (now > exp) usedTotpStepMap.delete(k);
    }
    for (const [uid, ent] of pendingTotpSetupMap.entries()) {
        if (now > ent.expiresAt) pendingTotpSetupMap.delete(uid);
    }
    for (const [k, rec] of accountAuthFailMap.entries()) {
        if (now > rec.resetAt) accountAuthFailMap.delete(k);
    }
}, 30 * 60 * 1000);

const userProfileCache = new Map(); // userId -> { profiles, expiresAt }
const migratedLegacyProfileUsers = new Set();
function invalidateUserProfileCache(userId) {
    if (userId) userProfileCache.delete(Number(userId));
    else userProfileCache.clear();
}

function attachActiveProfile(req, cookies, cb) {
    if (!req.user) return cb();
    const uid = Number(req.user.id);
    const tv = Number(req.user.token_version || 1);
    // 署名済み HttpOnly Cookie を最優先。署名済みCookieがある場合はクライアント任意ヘッダーでのキッズ回避を防止
    const signedPid = verifyProfileCookieValue(cookies.sc_profile_id || '', uid, tv);
    const headerPid = signedPid ? 0 : (parseInt(req.headers['x-profile-id'] || '', 10) || 0);

    const finalize = (profiles) => {
        let picked = null;
        if (signedPid > 0) {
            picked = profiles.find(p => Number(p.id) === signedPid) || null;
        }
        if (!picked && headerPid > 0) {
            // 署名Cookie未設定時でも、PIN保護プロフィールへのヘッダー切替は絶対に許可しない
            const cand = profiles.find(p => Number(p.id) === headerPid);
            if (cand && !cand.pin_hash) picked = cand;
        }
        if (!picked) {
            // デフォルト選択: PINなしプロフィールがあればそれを優先、なければ先頭
            picked = profiles.find(p => !p.pin_hash) || profiles[0];
        }
        if (picked) {
            req.activeProfile = {
                id: Number(picked.id),
                name: picked.name,
                avatar_color: picked.avatar_color || '#0ea5e9',
                is_kids: Boolean(picked.is_kids),
                max_rating: picked.is_kids ? 'G' : (picked.max_rating || 'all'),
                has_pin: Boolean(picked.pin_hash)
            };
        }
        // 既存の旧 video_progress / watchlist データを初回のみメインプロフィールへ安全に移行
        if (profiles[0] && !migratedLegacyProfileUsers.has(uid)) {
            migratedLegacyProfileUsers.add(uid);
            const mainPid = Number(profiles[0].id);
            db.run("INSERT OR IGNORE INTO profile_video_progress (user_id, profile_id, video_id, position, updated_at) SELECT user_id, ?, video_id, position, updated_at FROM video_progress WHERE user_id = ?", [mainPid, uid], () => {});
            db.run("INSERT OR IGNORE INTO profile_watchlist (user_id, profile_id, video_id, added_at) SELECT user_id, ?, video_id, added_at FROM watchlist WHERE user_id = ?", [mainPid, uid], () => {});
        }
        cb();
    };

    const cached = userProfileCache.get(uid);
    if (cached && cached.expiresAt > Date.now() && cached.profiles.length > 0) {
        return finalize(cached.profiles);
    }
    db.all("SELECT * FROM user_profiles WHERE user_id = ? ORDER BY id ASC", [uid], (err, rows) => {
        if (!rows || rows.length === 0) {
            const defName = req.user.display_name || req.user.username || 'メイン';
            db.run("INSERT INTO user_profiles (user_id, name, avatar_color, is_kids, max_rating) VALUES (?, ?, '#0ea5e9', 0, 'all')", [uid, defName], function () {
                const created = [{ id: this.lastID, user_id: uid, name: defName, avatar_color: '#0ea5e9', is_kids: 0, max_rating: 'all', pin_hash: '' }];
                userProfileCache.set(uid, { profiles: created, expiresAt: Date.now() + 15000 });
                finalize(created);
            });
            return;
        }
        userProfileCache.set(uid, { profiles: rows, expiresAt: Date.now() + 15000 });
        finalize(rows);
    });
}

function extractJwtTokenFromReq(req, cookies = null) {
    const cMap = cookies || parseCookies(req);
    const authHdr = req && req.headers ? req.headers['authorization'] : '';
    let bearer = '';
    if (authHdr && authHdr.startsWith('Bearer ')) {
        const raw = authHdr.slice(7).trim();
        if (raw && raw !== 'cookie-session' && raw !== 'cookie' && raw !== 'null' && raw !== 'undefined') {
            bearer = raw;
        }
    }
    return bearer || cMap.sc_auth || '';
}

function verifyUserJwtAsync(token) {
    return new Promise((resolve) => {
        if (!token) return resolve(null);
        jwt.verify(token, SECRET_KEY, (err, decoded) => {
            if (err || !decoded || !decoded.id) return resolve(null);
            if (typeof decoded.tv !== 'number') return resolve(null);
            if (decoded.jti && revokedJtiMap.has(decoded.jti)) return resolve(null);
            const uid = Number(decoded.id);
            const cached = userAuthCache.get(uid);
            if (cached && cached.expiresAt > Date.now()) {
                const user = cached.user;
                const cachedTv = Number(user.token_version || 1);
                if (Number(user.must_change_password || 0) === 1) return resolve(null);
                if (Number(decoded.tv) === cachedTv) {
                    return resolve({ user, decoded });
                }
                if (Number(decoded.tv) < cachedTv) {
                    return resolve(null);
                }
                // decoded.tv > cachedTv の場合（別PM2プロセス portal でパスワード更新直後など）はDBから最新を再取得
            }
            db.get("SELECT * FROM users WHERE id = ?", [uid], (err2, user) => {
                if (!err2 && user) {
                    userAuthCache.set(uid, { user, expiresAt: Date.now() + USER_AUTH_CACHE_TTL });
                    if (Number(user.must_change_password || 0) === 1) return resolve(null);
                    if (Number(decoded.tv) === Number(user.token_version || 1)) {
                        return resolve({ user, decoded });
                    }
                }
                resolve(null);
            });
        });
    });
}

const checkAuth = (req, res, next) => {
    const cookies = parseCookies(req);
    const token = extractJwtTokenFromReq(req, cookies);
    if (!token) return next();
    verifyUserJwtAsync(token).then((verified) => {
        if (verified && verified.user) {
            req.user = verified.user;
            req.authDecoded = verified.decoded;
            return attachActiveProfile(req, cookies, next);
        }
        next();
    }).catch(() => next());
};

const requireAuth = (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'ログインが必要です', requireLoginModal: true });
    next();
};

const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: '管理者権限が必要です' });
    next();
};

const requireUploader = (req, res, next) => {
    if (!req.user || (req.user.role !== 'admin' && req.user.role !== 'uploader')) {
        return res.status(403).json({ error: '投稿権限がありません' });
    }
    next();
};

router.use(checkAuth);

function generateId(length = 11) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
    const bytes = crypto.randomBytes(length);
    let id = '';
    for (let i = 0; i < length; i++) id += chars.charAt(bytes[i] % chars.length);
    return id;
}

function generateStreamKey() {
    return 'live_' + crypto.randomBytes(18).toString('hex');
}

function redactStreamKey(key) {
    const s = String(key || '');
    if (!s) return '(empty)';
    if (s.length <= 8) return '****';
    return s.slice(0, 5) + '****' + s.slice(-4);
}

function timeToSec(timeStr) {
    if (!timeStr) return 0;
    const p = String(timeStr).split(':');
    let s = 0; let m = 1;
    while (p.length > 0) { s += m * parseFloat(p.pop(), 10); m *= 60; }
    return s;
}

function getTodayString() {
    return new Date().toISOString().split('T')[0];
}

// ==========================================
// Node Media Server (OBS RTMP 完全自動対応 & リアルタイム配信ログ)
// ==========================================
const nmsOutputDir = safeJoin(__dirname, 'uploads', 'live_hls');
fs.mkdirSync(nmsOutputDir, { recursive: true });
fs.mkdirSync(safeJoin(__dirname, 'uploads', 'live'), { recursive: true });
fs.mkdirSync(safeJoin(__dirname, 'uploads', 'temp'), { recursive: true });

const liveLogDir = safeJoin(__dirname, 'logs');
fs.mkdirSync(liveLogDir, { recursive: true });
const liveLogFilePath = safeJoin(liveLogDir, 'live.log');

// リアルタイム ライブ配信ログ管理 (ファイル保存 & メモリリングバッファ)
const liveLogsBuffer = [];
const MAX_LIVE_LOGS = 1000;

function formatLiveDate(d = new Date()) {
    const pad = (n, l = 2) => String(n).padStart(l, '0');
    const y = d.getFullYear();
    const m = pad(d.getMonth() + 1);
    const day = pad(d.getDate());
    const h = pad(d.getHours());
    const min = pad(d.getMinutes());
    const s = pad(d.getSeconds());
    const ms = pad(d.getMilliseconds(), 3);
    return `${y}-${m}-${day} ${h}:${min}:${s}.${ms}`;
}

function logLive(category, message, extra = null) {
    const timeStr = formatLiveDate();
    let line = `[${timeStr}] [${category}] ${message}`;
    if (extra) {
        try {
            line += ` | ${typeof extra === 'object' ? JSON.stringify(extra) : extra}`;
        } catch(e) {}
    }

    console.log(line);

    // メモリバッファ (直近1000件)
    liveLogsBuffer.push(line);
    if (liveLogsBuffer.length > MAX_LIVE_LOGS) {
        liveLogsBuffer.shift();
    }

    // 永続ファイル書き込み (logs/live.log) & ローテーション (5MB超過時)
    try {
        if (fs.existsSync(liveLogFilePath)) {
            const stat = fs.statSync(liveLogFilePath);
            if (stat.size > 5 * 1024 * 1024) {
                const oldLogPath = liveLogFilePath.replace(/\.log$/, '.old.log');
                try { if (fs.existsSync(oldLogPath)) fs.unlinkSync(oldLogPath); } catch(e) {}
                fs.renameSync(liveLogFilePath, oldLogPath);
            }
        }
        fs.appendFileSync(liveLogFilePath, line + '\n', 'utf8');
    } catch(err) {
        console.error('live.log write error:', err.message);
    }
}

logLive('SYSTEM', 'ライブ配信ロギングシステム初期化完了 (ログ保存先: logs/live.log)');

// 定期ディスクGC (古い一時ファイル & 放置録画ファイルの自動クリーンアップ)
function runDiskCleanup() {
    try {
        const now = Date.now();
        // 1. uploads/temp: 24時間以上前の一時ファイルを削除
        const tempDir = safeJoin(__dirname, 'uploads', 'temp');
        if (fs.existsSync(tempDir)) {
            const files = fs.readdirSync(tempDir);
            for (const f of files) {
                const fp = safeJoin(tempDir, f);
                try {
                    const st = fs.statSync(fp);
                    if (now - st.mtimeMs > 24 * 3600 * 1000) {
                        fs.unlinkSync(fp);
                        console.log(`[Disk GC] Removed old temp file: ${f}`);
                    }
                } catch(e) {}
            }
        }

        // 2. uploads/live_records: 48時間以上前の非アクティブ録画ファイルを削除
        const recDir = safeJoin(__dirname, 'uploads', 'live_records');
        if (fs.existsSync(recDir)) {
            const recFiles = fs.readdirSync(recDir);
            for (const f of recFiles) {
                const fp = safeJoin(recDir, f);
                try {
                    const st = fs.statSync(fp);
                    const streamKey = f.replace(/\.mp4$/, '');
                    if (!activeLiveStreams.has(streamKey) && (now - st.mtimeMs > 48 * 3600 * 1000)) {
                        fs.unlinkSync(fp);
                        console.log(`[Disk GC] Removed old live record: ${f}`);
                    }
                } catch(e) {}
            }
        }
    } catch(err) {
        console.error('[Disk GC Error]:', err.message);
    }
}
setTimeout(runDiskCleanup, 5000);
setInterval(runDiskCleanup, 6 * 3600 * 1000);

// セッション・引数からストリーム情報を確実に抽出するヘルパー
function extractStreamInfo(sessionOrId, streamPathArg) {
    let streamPath = '';
    let streamKey = '';
    let ip = 'unknown';
    let sessionId = 'unknown';

    if (sessionOrId && typeof sessionOrId === 'object') {
        sessionId = String(sessionOrId.id || 'unknown');
        ip = String(sessionOrId.ip || (sessionOrId.socket && sessionOrId.socket.remoteAddress) || 'unknown');
        ip = ip.replace(/^::ffff:/, '');
        streamPath = String(sessionOrId.streamPath || sessionOrId.publishStreamPath || '');
        streamKey = String(sessionOrId.streamname || '');
    } else if (typeof sessionOrId === 'string') {
        sessionId = sessionOrId;
        if (typeof streamPathArg === 'string') {
            streamPath = streamPathArg;
        } else {
            streamPath = sessionOrId;
        }
    }

    if (!streamKey && streamPath) {
        const parts = streamPath.replace(/^\//, '').split('/');
        streamKey = parts[1] || parts[0] || '';
    }

    if (streamKey.includes('?')) {
        streamKey = streamKey.split('?')[0];
    }
    streamKey = streamKey.trim();

    return { sessionId, ip, streamPath, streamKey };
}

const activeLiveStreams = new Set();
const liveFfmpegProcesses = new Map(); // streamKey -> ChildProcess

const nms = new NodeMediaServer({
    logType: 2, // 2: normal (info), 3: debug
    store: {
        path: safeJoin(__dirname, 'data', 'nms_store')
    },
    rtmp: {
        port: 1935,
        chunk_size: 60000,
        gop_cache: true,
        ping: 30,
        ping_timeout: 60
    },
    http: {
        port: 8000,
        allow_origin: 'http://127.0.0.1:3000',
        mediaroot: nmsOutputDir
    },
    auth: {
        api: false,
        play: false,
        publish: false
    }
});
nms.run();
logLive('NMS', 'NodeMediaServer 起動 (RTMP: 1935, HTTP-FLV: 8000)');

// NMS v4 イベント監視 & 完全ログ記録
nms.on('postConnect', (session) => {
    const info = extractStreamInfo(session);
    logLive('CONNECT', `RTMP クライアント接続: Session=${info.sessionId}, IP=${info.ip}`);
});

nms.on('doneConnect', (session) => {
    const info = extractStreamInfo(session);
    logLive('DISCONNECT', `RTMP クライアント切断: Session=${info.sessionId}, IP=${info.ip}`);
});

nms.on('prePublish', (session, streamPathArg) => {
    const info = extractStreamInfo(session, streamPathArg);
    const key = info.streamKey;
    logLive('PRE_PUBLISH', `配信事前検知: Key="${redactStreamKey(key)}", IP="${info.ip}", Session=${info.sessionId}`);
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(key)) {
        logLive('AUTH_DENY', `不正形式のストリームキーを拒否: IP="${info.ip}"`);
        try { if (session && typeof session.reject === 'function') session.reject(); } catch (e) {}
        return;
    }
    db.get("SELECT id FROM users WHERE stream_key = ? UNION SELECT uploader_id as id FROM live_streams WHERE stream_key = ? LIMIT 1", [key, key], (err, row) => {
        if (!row) {
            logLive('AUTH_DENY', `未登録ストリームキーによるRTMP配信を拒否: Key="${redactStreamKey(key)}", IP="${info.ip}"`);
            try { if (session && typeof session.reject === 'function') session.reject(); } catch (e) {}
            try { if (session && session.socket && typeof session.socket.destroy === 'function') session.socket.destroy(); } catch (e) {}
        }
    });
});

const streamGraceTimers = new Map(); // streamKey -> { timer, info }

nms.on('postPublish', (session, streamPathArg) => {
    const info = extractStreamInfo(session, streamPathArg);
    const streamKey = info.streamKey;
    if (!streamKey || !/^[a-zA-Z0-9_-]{8,80}$/.test(streamKey)) {
        logLive('ERROR', `不正なストリームキーを拒否しました (IP: "${info.ip}")`);
        try { if (session && typeof session.reject === 'function') session.reject(); } catch (e) {}
        return;
    }

    // 猶予期間中の再接続検知
    if (streamGraceTimers.has(streamKey)) {
        clearTimeout(streamGraceTimers.get(streamKey).timer);
        streamGraceTimers.delete(streamKey);
        logLive('RTMP', `[OBS再接続成功] ストリームキー "${redactStreamKey(streamKey)}" が猶予期間内に再接続しました。HLSプロセスを再起動してセッションを継続します。`);
        activeLiveStreams.add(streamKey);
        db.run("UPDATE live_streams SET is_live = 1 WHERE stream_key = ?", [streamKey]);
        db.get("SELECT u.id, u.username, u.display_name, l.id as live_id, l.title, l.save_archive, l.visibility FROM users u LEFT JOIN live_streams l ON l.stream_key = u.stream_key WHERE u.stream_key = ?", [streamKey], (err, userRow) => {
            if (userRow) startLiveHlsTranscode(streamKey, userRow);
        });
        return;
    }

    // 登録ユーザー照合（未登録キーのFFmpeg起動を厳格に拒否）
    db.get("SELECT u.id, u.username, u.display_name, l.id as live_id, l.title, l.save_archive FROM users u LEFT JOIN live_streams l ON l.stream_key = u.stream_key WHERE u.stream_key = ?", [streamKey], (err, userRow) => {
        if (!userRow) {
            logLive('AUTH_DENY', `未登録ストリームキーによる配信開始をブロック: Key="${redactStreamKey(streamKey)}", IP="${info.ip}"`);
            try { if (session && typeof session.reject === 'function') session.reject(); } catch (e) {}
            try { if (session && session.socket && typeof session.socket.destroy === 'function') session.socket.destroy(); } catch (e) {}
            return;
        }

        logLive('RTMP', `[配信開始] OBSからのライブ配信を受信しました: streamKey="${redactStreamKey(streamKey)}", IP="${info.ip}", Session=${info.sessionId}`);
        activeLiveStreams.add(streamKey);

        rotateLiveBroadcastSession(streamKey).then((freshLiveId) => {
            const activeLiveId = freshLiveId || userRow.live_id || '';
            const nextUserRow = { ...userRow, live_id: activeLiveId };
            db.run("UPDATE live_streams SET is_live = 1, started_at = CURRENT_TIMESTAMP WHERE stream_key = ?", [streamKey], function(dbErr) {
                if (dbErr) {
                    logLive('DB_ERROR', `live_streams 更新エラー: ${dbErr.message}`);
                } else {
                    logLive('DB', `live_streams is_live=1 に更新完了 (ID: ${activeLiveId}, Key: "${redactStreamKey(streamKey)}")`);
                }
            });

            logLive('AUTH', `認証一致: 配信者="${nextUserRow.display_name || nextUserRow.username}" (ユーザーID: ${nextUserRow.id}), 番組名="${nextUserRow.title || '無題'}", アーカイブ保存=${nextUserRow.save_archive ? 'ON' : 'OFF'}`);
            sendWebhookNotification('live_start', `ライブ配信開始: ${nextUserRow.title || 'ライブ配信'}`, `配信者: ${nextUserRow.display_name || nextUserRow.username}`, 0xef4444);
            if (typeof notifySubscribersOfChannel === 'function' && nextUserRow.visibility !== 'private') {
                notifySubscribersOfChannel({
                    channelId: nextUserRow.id,
                    type: 'live',
                    videoId: activeLiveId,
                    title: `${nextUserRow.display_name || nextUserRow.username} がライブ配信を開始しました`,
                    body: nextUserRow.title || 'ライブ配信',
                    url: `/video/watch.html?live=1&id=${encodeURIComponent(activeLiveId)}`
                });
            }

            // FFmpeg によるリアルタイム HLS 生成を開始
            startLiveHlsTranscode(streamKey, nextUserRow);
        });
    });
});

function startLiveHlsTranscode(streamKey, streamMeta = null) {
    // 既存のトランスコードプロセスがあれば停止
    if (liveFfmpegProcesses.has(streamKey)) {
        try {
            const oldProc = liveFfmpegProcesses.get(streamKey);
            oldProc.kill('SIGKILL');
        } catch(e) {}
        liveFfmpegProcesses.delete(streamKey);
    }

    const hlsDir = safeJoin(nmsOutputDir, 'live', streamKey);
    fs.mkdirSync(hlsDir, { recursive: true });

    // 録画ディレクトリ作成
    const recordDir = safeJoin(__dirname, 'uploads', 'live_records');
    fs.mkdirSync(recordDir, { recursive: true });
    const recordPath = safeJoin(recordDir, `${streamKey}.mp4`);

    // 古い録画ファイル・古いセグメントを一掃
    try {
        if (fs.existsSync(recordPath)) fs.unlinkSync(recordPath);
    } catch(e) {}

    try {
        const oldFiles = fs.readdirSync(hlsDir);
        for (const f of oldFiles) {
            if (f.endsWith('.m3u8') || f.endsWith('.ts')) {
                fs.unlinkSync(safeJoin(hlsDir, f));
            }
        }
    } catch(e) {}

    const ffmpegPath = fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg';
    const rtmpInputUrl = `rtmp://127.0.0.1:1935/live/${streamKey}`;
    const m3u8Output = safeJoin(hlsDir, 'index.m3u8');
    const segOutput = safeJoin(hlsDir, 'seg_%03d.ts');

    // FFmpeg: デュアル出力 (低遅延HLS + アーカイブMP4)
    // 1) リアルタイム低遅延HLS (映像copy, 音声128k, 2秒セグメント, temp_file原子書込)
    // 2) 完全録画MP4 (映像copy, 音声AAC統一で確実に再生可能)
    const ffmpegArgs = [
        '-hide_banner', '-loglevel', 'warning',
        '-fflags', '+nobuffer+discardcorrupt',
        '-analyzeduration', '1000000',
        '-probesize', '1000000',
        '-i', rtmpInputUrl,
        '-threads', '2',
        // --- 出力1: ライブ視聴用 HLS ---
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ac', '2',
        '-ar', '44100',
        '-f', 'hls',
        '-hls_time', '2',
        '-hls_list_size', '1800',
        '-hls_flags', 'delete_segments+split_by_time+independent_segments+temp_file',
        '-hls_segment_type', 'mpegts',
        '-hls_segment_filename', segOutput,
        m3u8Output,
        // --- 出力2: アーカイブVOD用 完全録画MP4 ---
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ac', '2',
        '-ar', '44100',
        '-f', 'mp4',
        '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
        recordPath
    ];

    logLive('FFMPEG', `HLS配信&MP4完全録画プロセス起動: ${ffmpegPath} -i ${rtmpInputUrl} -> [HLS: ${m3u8Output}, MP4: ${recordPath}]`);

    try {
        const proc = spawn(ffmpegPath, ffmpegArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
        proc.recordPath = recordPath;
        proc._isDirectPipeline = false;
        liveFfmpegProcesses.set(streamKey, proc);

        proc.stderr.on('data', (data) => {
            const str = data.toString();
            // 重要なメッセージのみ抽出してログに記録
            if (str.includes('Opening') || str.includes('Error') || str.includes('error') || str.includes('failed') || str.includes('fps=')) {
                if (str.includes('fps=') && Math.random() > 0.05) return; // fpsログは間引き
                logLive('FFMPEG_OUT', `[PID ${proc.pid}] ${str.trim()}`);
            }
        });

        proc.on('close', (code, signal) => {
            logLive('FFMPEG', `HLS生成&録画プロセス終了 (PID ${proc.pid}, Code: ${code}, Signal: ${signal}) for Key: "${redactStreamKey(streamKey)}"`);
            if (liveFfmpegProcesses.get(streamKey) === proc) {
                liveFfmpegProcesses.delete(streamKey);
            }
        });

        proc.on('error', (err) => {
            logLive('FFMPEG_ERROR', `FFmpegプロセス起動失敗: ${err.message}`);
        });

    } catch(spawnErr) {
        logLive('FFMPEG_FATAL', `FFmpeg起動例外: ${spawnErr.message}`);
    }
}

// HTTPS (443) / WSS 直接配信用: 単一FFmpegで pipe:0 -> 低遅延HLS + MP4録画を直接生成 (RTMP 1935 二重ホップ不要)
function startDirectLivePipeline({ streamKey, liveId, user, title, visibility, saveArchive, format = 'webm', hasAudio = true, videoBitrateK = 2500, sourceLabel = 'APP_INGEST' }) {
    if (streamGraceTimers.has(streamKey)) {
        clearTimeout(streamGraceTimers.get(streamKey).timer);
        streamGraceTimers.delete(streamKey);
    }
    if (liveFfmpegProcesses.has(streamKey)) {
        try {
            const oldProc = liveFfmpegProcesses.get(streamKey);
            if (oldProc.stdin && !oldProc.stdin.destroyed) oldProc.stdin.end();
            oldProc.kill('SIGKILL');
        } catch (e) {}
        liveFfmpegProcesses.delete(streamKey);
    }

    const hlsDir = safeJoin(nmsOutputDir, 'live', streamKey);
    fs.mkdirSync(hlsDir, { recursive: true });
    const recordDir = safeJoin(__dirname, 'uploads', 'live_records');
    fs.mkdirSync(recordDir, { recursive: true });
    const recordPath = safeJoin(recordDir, `${streamKey}.mp4`);

    try { if (fs.existsSync(recordPath)) fs.unlinkSync(recordPath); } catch (e) {}
    try {
        for (const f of fs.readdirSync(hlsDir)) {
            if (f.endsWith('.m3u8') || f.endsWith('.ts') || f.endsWith('.tmp')) {
                fs.unlinkSync(safeJoin(hlsDir, f));
            }
        }
    } catch (e) {}

    const ffmpegPath = fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg';
    const m3u8Output = safeJoin(hlsDir, 'index.m3u8');
    const segOutput = safeJoin(hlsDir, 'seg_%03d.ts');
    const wantArchive = saveArchive !== 0 && saveArchive !== false;
    const br = Math.max(500, Math.min(6000, parseInt(videoBitrateK, 10) || 2500));
    const maxr = Math.round(br * 1.25);
    const bufs = br * 2;
    const fmt = (format === 'flv' || format === 'mpegts') ? format : 'webm';

    const args = ['-hide_banner', '-loglevel', 'warning'];
    if (fmt === 'flv' || fmt === 'mpegts') {
        args.push('-fflags', '+genpts+nobuffer+discardcorrupt', '-analyzeduration', '1500000', '-probesize', '1500000', '-f', fmt, '-i', 'pipe:0');
        if (!hasAudio) {
            args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
        }
        // 出力1: HLS
        if (hasAudio) args.push('-map', '0:v:0', '-map', '0:a:0?');
        else args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest');
        args.push(
            '-c:v', 'copy',
            '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '128k',
            '-f', 'hls',
            '-hls_time', '2',
            '-hls_list_size', '1800',
            '-hls_flags', 'delete_segments+split_by_time+independent_segments+temp_file',
            '-hls_segment_type', 'mpegts',
            '-hls_segment_filename', segOutput,
            m3u8Output
        );
        // 出力2: アーカイブ MP4 (copyなのでCPU負荷ほぼ0)
        if (wantArchive) {
            if (hasAudio) args.push('-map', '0:v:0', '-map', '0:a:0?');
            else args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest');
            args.push(
                '-c:v', 'copy',
                '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '128k',
                '-f', 'mp4',
                '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
                recordPath
            );
        }
    } else {
        // WebM (MediaRecorder) -> libx264 1回エンコードで tee 出力 (HLS + MP4 同時生成)
        args.push('-fflags', '+genpts+nobuffer+discardcorrupt', '-analyzeduration', '1500000', '-probesize', '1500000', '-f', 'webm', '-i', 'pipe:0');
        if (!hasAudio) {
            args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
        }
        if (hasAudio) args.push('-map', '0:v:0', '-map', '0:a:0?');
        else args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest');
        args.push(
            '-threads', '2',
            '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
            '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
            '-b:v', `${br}k`, '-maxrate', `${maxr}k`, '-bufsize', `${bufs}k`,
            '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '128k'
        );
        if (wantArchive) {
            const hlsTarget = `[f=hls:hls_time=2:hls_list_size=1800:hls_flags=delete_segments+split_by_time+independent_segments+temp_file:hls_segment_type=mpegts:hls_segment_filename=${segOutput}]${m3u8Output}`;
            const mp4Target = `[f=mp4:movflags=+frag_keyframe+empty_moov+default_base_moof]${recordPath}`;
            args.push('-flags', '+global_header', '-f', 'tee', `${hlsTarget}|${mp4Target}`);
        } else {
            args.push(
                '-f', 'hls',
                '-hls_time', '2',
                '-hls_list_size', '1800',
                '-hls_flags', 'delete_segments+split_by_time+independent_segments+temp_file',
                '-hls_segment_type', 'mpegts',
                '-hls_segment_filename', segOutput,
                m3u8Output
            );
        }
    }

    const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    proc.recordPath = recordPath;
    proc._isDirectPipeline = true;
    liveFfmpegProcesses.set(streamKey, proc);
    activeLiveStreams.add(streamKey);

    db.run("UPDATE live_streams SET is_live = 1, started_at = CURRENT_TIMESTAMP WHERE stream_key = ?", [streamKey], (dbErr) => {
        if (dbErr) logLive('DB_ERROR', `direct live_streams 更新エラー: ${dbErr.message}`);
        else logLive('DB', `direct live_streams is_live=1 に更新完了 (ID: ${liveId}, Key: "${redactStreamKey(streamKey)}")`);
    });

    const streamerName = (user && (user.display_name || user.username)) || 'Streamer';
    logLive(sourceLabel, `[直接HLS配信開始] user=${streamerName}, format=${fmt}, hasAudio=${hasAudio}, bitrate=${br}k, liveId=${liveId}, PID=${proc.pid}`);
    sendWebhookNotification('live_start', `ライブ配信開始: ${title || 'ライブ配信'}`, `配信者: ${streamerName}`, 0xef4444);
    if (typeof notifySubscribersOfChannel === 'function' && visibility !== 'private' && user && user.id) {
        notifySubscribersOfChannel({
            channelId: user.id,
            type: 'live',
            videoId: liveId || '',
            title: `${streamerName} がライブ配信を開始しました`,
            body: title || 'ライブ配信',
            url: `/video/watch.html?live=1&id=${encodeURIComponent(liveId || '')}`
        });
    }

    proc.stderr.on('data', (data) => {
        const str = data.toString('utf8');
        if (str.includes('Opening') || str.includes('Error') || str.includes('error') || str.includes('failed') || str.includes('Invalid')) {
            logLive('FFMPEG_OUT', `[DIRECT PID ${proc.pid}] ${str.trim().slice(0, 320)}`);
        }
    });

    proc.on('close', (code, signal) => {
        logLive('FFMPEG', `直接HLSプロセス終了 (PID ${proc.pid}, Code: ${code}, Signal: ${signal}) for Key: "${redactStreamKey(streamKey)}"`);
        if (liveFfmpegProcesses.get(streamKey) === proc) {
            liveFfmpegProcesses.delete(streamKey);
            finalizeStreamEnd(streamKey, { source: sourceLabel, skipKill: true });
        }
    });

    return proc;
}

const recentPreparedLiveIds = new Map(); // streamKey -> { liveId, ts }

function rotateLiveBroadcastSession(streamKey, { force = false, markPrepared = false } = {}) {
    return new Promise((resolve) => {
        if (!streamKey) return resolve(null);
        const cached = recentPreparedLiveIds.get(streamKey);
        if (!force && cached && (Date.now() - cached.ts) < 25000) {
            if (!markPrepared) recentPreparedLiveIds.delete(streamKey);
            return resolve(cached.liveId);
        }
        const newLiveId = 'live_' + generateId(10);
        db.run(
            "UPDATE live_streams SET id = ?, viewer_count = 0, pinned_message = '' WHERE stream_key = ?",
            [newLiveId, streamKey],
            (err) => {
                if (err) {
                    logLive('DB_ERROR', `配信IDローテーション失敗: ${err.message}`);
                    return db.get("SELECT id FROM live_streams WHERE stream_key = ?", [streamKey], (_e, r) => resolve(r ? r.id : null));
                }
                if (markPrepared) {
                    recentPreparedLiveIds.set(streamKey, { liveId: newLiveId, ts: Date.now() });
                } else {
                    recentPreparedLiveIds.delete(streamKey);
                }
                logLive('SESSION', `新規配信枠を発行: liveId=${newLiveId} (Key: "${redactStreamKey(streamKey)}")`);
                resolve(newLiveId);
            }
        );
    });
}

nms.on('donePublish', (session, streamPathArg) => {
    const info = extractStreamInfo(session, streamPathArg);
    const streamKey = info.streamKey;
    logLive('RTMP', `[OBS切断検知] OBSとの切断を検知しました: streamKey="${streamKey}", IP="${info.ip}". 20秒間の再接続待機 (Grace Period) に入ります...`);

    if (streamGraceTimers.has(streamKey)) {
        clearTimeout(streamGraceTimers.get(streamKey).timer);
    }

    const timer = setTimeout(() => {
        streamGraceTimers.delete(streamKey);
        finalizeStreamEnd(streamKey, info);
    }, 20000);

    streamGraceTimers.set(streamKey, { timer, info });
});

function finalizeStreamEnd(streamKey, info = {}) {
    logLive('RTMP', `[配信完全終了] 終了処理を開始: Key="${redactStreamKey(streamKey)}" (${info.source || 'RTMP'})`);
    activeLiveStreams.delete(streamKey);

    const recordFile = safeJoin(__dirname, 'uploads', 'live_records', `${streamKey}.mp4`);

    // FFmpeg HLS & 録画プロセスを終了 (まずstdin終了/'q'でMP4を綺麗にフラッシュ)
    if (!info.skipKill && liveFfmpegProcesses.has(streamKey)) {
        const proc = liveFfmpegProcesses.get(streamKey);
        try {
            logLive('FFMPEG', `FFmpeg プロセス停止要求送信 (PID ${proc.pid})`);
            try {
                if (proc.stdin && !proc.stdin.destroyed) {
                    if (proc._isDirectPipeline) proc.stdin.end();
                    else { proc.stdin.write('q\n'); proc.stdin.end(); }
                }
            } catch (e) {}
            setTimeout(() => {
                if (liveFfmpegProcesses.get(streamKey) === proc) {
                    try { proc.kill('SIGINT'); } catch (e) {}
                }
            }, 800);
            setTimeout(() => {
                if (liveFfmpegProcesses.get(streamKey) === proc) {
                    try { proc.kill('SIGKILL'); } catch (e) {}
                    liveFfmpegProcesses.delete(streamKey);
                }
            }, 3800);
        } catch (e) {}
    }

    // アーカイブ自動生成 & DB更新 (FFmpegのファイル書き出し完了を待つためウェイト)
    const waitMs = info.skipKill ? 400 : 2200;
    setTimeout(() => {
        if (activeLiveStreams.has(streamKey)) {
            logLive('RTMP', `終了処理中に新規配信が再開されたため is_live=0 更新をスキップ: Key="${redactStreamKey(streamKey)}"`);
            return;
        }
        db.get("SELECT * FROM live_streams WHERE stream_key = ?", [streamKey], (err, stream) => {
            if (stream) {
                db.run("UPDATE live_streams SET is_live = 0 WHERE id = ?", [stream.id], (upErr) => {
                    logLive('DB', `live_streams is_live=0 に更新完了 (ID: ${stream.id}, Key: "${redactStreamKey(streamKey)}")`);
                });

                const fileExists = fs.existsSync(recordFile);
                const fileSize = fileExists ? fs.statSync(recordFile).size : 0;
                const hasRecordedFile = fileExists && fileSize > 20000;
                const shouldArchive = (stream.save_archive === 1 || stream.save_archive === null || stream.save_archive === undefined);

                logLive('ARCHIVE', `録画ファイル検査: Path="${recordFile}", 存在=${fileExists ? 'YES' : 'NO'}, サイズ=${fileSize} bytes, アーカイブ設定=${shouldArchive ? 'ON' : 'OFF'}`);

                if (hasRecordedFile && shouldArchive) {
                    const archiveVid = 'arch_' + generateId(8);
                    const archiveDir = safeJoin(__dirname, 'uploads', archiveVid);
                    fs.mkdirSync(archiveDir, { recursive: true });

                    const targetMp4 = safeJoin(archiveDir, 'original.mp4');
                    try {
                        fs.renameSync(recordFile, targetMp4);
                    } catch(rnErr) {
                        fs.copyFileSync(recordFile, targetMp4);
                        try { fs.unlinkSync(recordFile); } catch(e) {}
                    }

                    logLive('ARCHIVE', `録画ファイルをアーカイブフォルダへ格納完了: ${targetMp4}`);

                    db.run(
                        "INSERT INTO videos (id, title, visibility, uploader_id, status, description, show_on_home, category, tags, rating, thumbnail, archive_stream_id, archive_started_at, created_at) VALUES (?, ?, ?, ?, 'queued', ?, 1, ?, 'ライブアーカイブ', 'G', 'thumb/poster/thumbnail.jpg', ?, ?, CURRENT_TIMESTAMP)",
                        [
                            archiveVid,
                            `[アーカイブ] ${stream.title || 'ライブ配信'}`,
                            stream.visibility || 'public',
                            stream.uploader_id,
                            stream.description || 'ライブ配信の録画アーカイブです。',
                            stream.category || 'live',
                            stream.id,
                            stream.started_at || null
                        ],
                        (insErr) => {
                            if (insErr) {
                                logLive('ARCHIVE_ERROR', `アーカイブ動画DB登録失敗: ${insErr.message}`);
                            } else {
                                logLive('ARCHIVE', `アーカイブ動画をエンコードキューに登録: ID=${archiveVid}, Title="${stream.title}"`);
                                enqueueTranscode({ filePath: targetMp4, videoId: archiveVid, outputDir: archiveDir, keepOriginal: true });
                            }
                        }
                    );
                } else if (!hasRecordedFile) {
                    logLive('ARCHIVE_WARN', `録画ファイルが存在しないかサイズが小さすぎるため、アーカイブ変換をスキップしました (Key: "${streamKey}", Size: ${fileSize}B)`);
                } else {
                    logLive('ARCHIVE_INFO', `アーカイブ保存がOFFに設定されているため、アーカイブ生成をスキップしました (Key: "${streamKey}")`);
                    try { if (fs.existsSync(recordFile)) fs.unlinkSync(recordFile); } catch(e) {}
                }
            }
        });
    }, 2000);
}

// ライブ配信ログ取得 API (管理者専用)
router.get('/api/live/logs', requireAdmin, (req, res) => {
    if (req.query.raw === '1' || req.query.raw === 'true') {
        res.type('text/plain; charset=utf-8');
        if (fs.existsSync(liveLogFilePath)) {
            return res.sendFile(liveLogFilePath);
        }
        return res.send(liveLogsBuffer.join('\n'));
    }
    const limit = Math.max(1, Math.min(1000, parseInt(req.query.limit, 10) || 200));
    const logs = liveLogsBuffer.slice(-limit);
    res.json({
        success: true,
        count: logs.length,
        total: liveLogsBuffer.length,
        activeStreams: Array.from(activeLiveStreams).map(redactStreamKey),
        logs
    });
});

// ライブ配信ログ消去 API (管理者専用)
router.post('/api/live/logs/clear', requireAdmin, (req, res) => {
    liveLogsBuffer.length = 0;
    try {
        fs.writeFileSync(liveLogFilePath, `[${formatLiveDate()}] [SYSTEM] ログがクリアされました\n`, 'utf8');
    } catch(e) {}
    logLive('SYSTEM', `ログがユーザー "${req.user?.username || 'admin'}" によりリセットされました`);
    res.json({ success: true, message: 'ログをクリアしました' });
});

router.get('/api/live/receiver/status', requireAdmin, (req, res) => {
    res.json({ running: true, port: 1935, activeCount: activeLiveStreams.size });
});

router.get('/api/live/stream-status/:key', (req, res) => {
    const key = String(req.params.key || '').trim();
    const isAdmin = Boolean(req.user && req.user.role === 'admin');
    db.get("SELECT id, uploader_id, stream_key, is_live, started_at, title, visibility FROM live_streams WHERE id = ? OR stream_key = ?", [key, key], (err, row) => {
        if (!row) return res.json({ isLive: false, activeInNms: false });
        const isOwner = Boolean(req.user && Number(req.user.id) === Number(row.uploader_id));
        if (row.visibility === 'private' && !isOwner && !isAdmin) {
            return res.status(403).json({ error: 'アクセス権限がありません' });
        }
        const isLive = activeLiveStreams.has(row.stream_key);
        const actuallyLive = isLive || row.is_live === 1;
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        const payload = {
            isLive: actuallyLive,
            activeInNms: isLive,
            liveId: row.id,
            watchUrl: `/video/watch.html?id=${encodeURIComponent(row.id)}&live=1`,
            hlsPlayUrl: `${protocol}://${req.get('host')}/video/stream/live/${encodeURIComponent(row.id)}/index.m3u8`,
            startedAt: row.started_at,
            title: row.title
        };
        if (isAdmin) {
            payload.activeCount = activeLiveStreams.size;
            payload.recentLog = liveLogsBuffer.slice(-1)[0] || null;
        }
        res.json(payload);
    });
});

router.post('/api/live/receiver/start', requireAuth, (req, res) => {
    const streamKey = (req.body.streamKey || req.user.stream_key || '').trim();
    if (!streamKey) return res.status(400).json({ error: 'ストリームキーが必要です' });

    const hostHeader = req.get('host') || '';
    const serverHost = hostHeader.split(':')[0] || 'localhost';
    const rtmpUrl = `rtmp://${serverHost}:1935/live`;

    res.json({
        message: `OBS 受信待受は常に自動稼働しています。以下の情報を設定して配信を開始してください。`,
        streamKey,
        rtmpUrl,
        obsServer: rtmpUrl,
        obsKey: streamKey,
        hlsPlayUrl: `/video/stream/live/${streamKey}/index.m3u8`
    });
});

router.post('/api/live/receiver/stop', requireAuth, (req, res) => {
    res.json({ message: 'NMSを使用しているため手動での停止は不要です。OBS側の配信を停止してください。' });
});


// ==========================================
// ユーザー認証 API
// ==========================================
router.post('/api/register', checkAuthRateLimit, async (req, res) => {
    if (pluginManager) {
        const tsCheck = await pluginManager.verifyTurnstileIfEnabled(req, 'register');
        if (!tsCheck.ok) return res.status(403).json({ error: tsCheck.error });
    }
    const cleanUsername = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const cleanDisplayName = String(req.body.display_name || '').trim().slice(0, 64) || cleanUsername;
    const cleanDesc = String(req.body.description || '').trim().slice(0, 1000);
    if (!cleanUsername || !password) return res.status(400).json({ error: 'ユーザー名とパスワードを入力してください' });
    if (!/^[a-zA-Z0-9._-]{2,32}$/.test(cleanUsername)) return res.status(400).json({ error: 'ユーザー名は2〜32文字の半角英数字・._- のみ使用できます' });
    if (password.length < 8 || password.length > 72) return res.status(400).json({ error: 'パスワードは8〜72文字で入力してください' });
    if (WEAK_COMMON_PASSWORDS.has(password.toLowerCase()) || password.toLowerCase() === cleanUsername.toLowerCase()) {
        return res.status(400).json({ error: '推測されやすいパスワードは使用できません。別のパスワードを設定してください' });
    }
    const hashed = await bcrypt.hash(password, 10);
    const defaultRole = (sysSettings && sysSettings.default_register_role === 'viewer') ? 'viewer' : 'uploader';
    const existingAdmin = await new Promise(r => db.get("SELECT id FROM users WHERE role = 'admin' LIMIT 1", [], (e, row) => r(row || null)));
    const role = !existingAdmin ? 'admin' : defaultRole;
    const streamKey = generateStreamKey();
    db.run(
        "INSERT INTO users (username, password, display_name, description, role, stream_key, token_version) VALUES (?, ?, ?, ?, ?, ?, 1)",
        [cleanUsername, hashed, cleanDisplayName, cleanDesc, role, streamKey],
        async function(err) {
            if (err) return res.status(400).json({ error: 'ユーザー名が既に存在します' });
            const newUserId = this.lastID;
            const token = signUserJwt({ id: newUserId, username: cleanUsername, token_version: 1 }, 'pwd');
            setAuthCookie(req, res, token);
            let recoveryCodes = [];
            if (Number(sysSettings.pw_reset_backup_code_enabled) !== 0) {
                try {
                    recoveryCodes = await replaceUserRecoveryCodes(newUserId, 8);
                } catch (e) {}
            }
            recordAuditLog(req, 'user_register', cleanUsername, `role=${role}`);
            res.json({
                message: '登録成功',
                token: 'cookie-session',
                authenticated: true,
                userId: newUserId,
                username: cleanUsername,
                display_name: cleanDisplayName,
                role,
                icon: null,
                recoveryCodes
            });
        }
    );
});

router.post('/api/login', checkAuthRateLimit, async (req, res) => {
    if (pluginManager) {
        const tsCheck = await pluginManager.verifyTurnstileIfEnabled(req, 'login');
        if (!tsCheck.ok) return res.status(403).json({ error: tsCheck.error });
    }
    const { username, password, totp } = req.body || {};
    const uname = String(username || '').trim();
    const rawPass = String(password || '');
    if (rawPass.length > 72) {
        return res.status(401).json({ error: 'ユーザー名またはパスワードが正しくありません' });
    }
    const clientIp = sanitizeClientIp(req);
    const acctKey = `login:${uname.toLowerCase()}`;
    if (!checkAccountFailLimit(acctKey, 12, 15 * 60 * 1000)) {
        recordAuditLog(req, 'login_account_locked', uname, '');
        if (securityShield) securityShield.addThreatPoints(clientIp, 2, 'login_lockout', req);
        return res.status(429).json({ error: 'ログイン試行回数が上限に達しました。15分後に再度お試しください。' });
    }
    db.get("SELECT * FROM users WHERE username = ?", [uname], async (err, user) => {
        // タイミング攻撃によるユーザー名列挙を防ぐため、ユーザー不在時もダミー比較を実行
        const hashToCheck = (user && user.password) ? user.password : DUMMY_BCRYPT_HASH;
        const passMatched = await bcrypt.compare(rawPass, hashToCheck);
        if (!user || !passMatched) {
            recordAccountFail(acctKey, 15 * 60 * 1000);
            recordAuditLog(req, 'login_failed', uname, 'invalid_credentials');
            if (securityShield) securityShield.addThreatPoints(clientIp, 1, 'login_failed', req);
            return res.status(401).json({ error: 'ユーザー名またはパスワードが正しくありません' });
        }
        const plainTotpSecret = user.totp_secret ? decryptSecret(user.totp_secret) : '';
        if (user.totp_enabled === 1 && plainTotpSecret) {
            const totpKey = `totp:${user.id}`;
            if (!checkAccountFailLimit(totpKey, 5, 15 * 60 * 1000)) {
                recordAuditLog(req, 'login_2fa_locked', user.username, '');
                if (securityShield) securityShield.addThreatPoints(clientIp, 3, 'totp_lockout', req);
                return res.status(429).json({ error: '二段階認証の試行回数が上限に達しました。15分後に再度お試しください。', requireTotp: true });
            }
            if (!totp) {
                return res.status(200).json({ requireTotp: true, message: '二段階認証コード (6桁) を入力してください' });
            }
            if (!verifyTotpCode(plainTotpSecret, totp, user.id)) {
                recordAccountFail(totpKey, 15 * 60 * 1000);
                recordAuditLog(req, 'login_2fa_failed', user.username, 'invalid_totp');
                if (securityShield) securityShield.addThreatPoints(clientIp, 2, 'totp_failed', req);
                return res.status(401).json({ error: '二段階認証コードが正しくありません', requireTotp: true });
            }
            clearAccountFail(totpKey);
        }
        clearAccountFail(acctKey);
        if (!user.stream_key) {
            const key = generateStreamKey();
            db.run("UPDATE users SET stream_key = ? WHERE id = ?", [key, user.id]);
            user.stream_key = key;
        }
        // 管理者による強制リセット済みユーザーは通常セッションを発行せず、強制パスワード再設定画面へ誘導
        if (Number(user.must_change_password || 0) === 1) {
            clearAuthCookie(req, res);
            setForcePwChangeCookie(req, res, user);
            recordAuditLog({ ...req, user }, 'login_force_pw_change', user.username, '');
            return res.json({
                authenticated: false,
                mustChangePassword: true,
                username: user.username,
                display_name: user.display_name || user.username
            });
        }
        const token = signUserJwt(user);
        setAuthCookie(req, res, token);
        recordAuditLog({ ...req, user }, 'login_success', user.username, user.totp_enabled ? '2fa=on' : '2fa=off');
        const bridgeCode = String((req.body && req.body.nativeBridgeCode) || '').trim();
        const bridgeCompleted = (bridgeCode && authProviderHooks && authProviderHooks.fulfillNativeBridge)
            ? authProviderHooks.fulfillNativeBridge(bridgeCode, user, token)
            : false;
        const isNativeApp = String(req.headers['x-sc-client'] || '') === 'native_app';
        res.json({
            token: 'cookie-session',
            ...(isNativeApp ? { accessToken: token } : {}),
            authenticated: true,
            bridgeCompleted,
            username: user.username,
            userId: user.id,
            display_name: user.display_name,
            role: user.role,
            icon: user.icon,
            totp_enabled: Boolean(user.totp_enabled)
        });
    });
});

// 旧 localStorage JWT や旧 Path=/video Cookie を Path=/ の HttpOnly Cookie へ透過移行するためのエンドポイント
router.post('/api/auth/session-sync', checkAuthRateLimit, requireAuth, (req, res) => {
    const prevAmr = (req.authDecoded && req.authDecoded.amr) || 'pwd';
    const prevAuthAt = (req.authDecoded && (req.authDecoded.auth_at || req.authDecoded.iat)) || null;
    const freshToken = signUserJwt(req.user, prevAmr, prevAuthAt);
    setAuthCookie(req, res, freshToken);
    res.json({ authenticated: true, token: 'cookie-session', userId: req.user.id, username: req.user.username, role: req.user.role });
});

// パスワード再設定（ユーザー事前発行バックアップコード）
router.post('/api/auth/password-reset/redeem', checkAuthRateLimit, async (req, res) => {
    if (pluginManager) {
        const tsCheck = await pluginManager.verifyTurnstileIfEnabled(req, 'password_reset');
        if (!tsCheck.ok) return res.status(403).json({ error: tsCheck.error });
    }
    const backupCodeAllowed = Number(sysSettings.pw_reset_backup_code_enabled) !== 0;
    if (!backupCodeAllowed) {
        return res.status(403).json({ error: 'バックアップ復旧コード方式は現在無効です' });
    }

    const body = req.body || {};
    const uname = String(body.username || '').trim();
    const rawCode = String(body.code || '').trim();
    const normCode = normalizeRecoveryCode(rawCode);
    const newPassword = String(body.newPassword || '');

    if (!uname || normCode.length < 8 || normCode.length > 32 || !newPassword) {
        return res.status(400).json({ error: 'ユーザー名・バックアップコード・新しいパスワードを入力してください' });
    }
    if (newPassword.length < 8 || newPassword.length > 72) {
        return res.status(400).json({ error: '新しいパスワードは8〜72文字で入力してください' });
    }
    if (WEAK_COMMON_PASSWORDS.has(newPassword.toLowerCase()) || newPassword.toLowerCase() === uname.toLowerCase()) {
        return res.status(400).json({ error: '推測されやすいパスワードは使用できません。別のパスワードを設定してください' });
    }

    const clientIp = sanitizeClientIp(req);
    const acctKey = `pwreset:${uname.toLowerCase()}`;
    if (!checkAccountFailLimit(acctKey, 6, 15 * 60 * 1000)) {
        recordAuditLog(req, 'password_reset_locked', uname, '');
        if (securityShield) securityShield.addThreatPoints(clientIp, 3, 'pwreset_lockout', req);
        return res.status(429).json({ error: '試行回数が上限に達しました。15分後に再度お試しください。' });
    }

    const genericErr = 'ユーザー名またはバックアップコードが正しくありません';
    try {
        const user = await new Promise((resolve, reject) => {
            db.get("SELECT * FROM users WHERE username = ?", [uname], (e, row) => e ? reject(e) : resolve(row || null));
        });
        if (!user) {
            await bcrypt.compare(newPassword, DUMMY_BCRYPT_HASH);
            recordAccountFail(acctKey, 15 * 60 * 1000);
            recordAuditLog(req, 'password_reset_failed', uname, 'invalid_or_missing');
            if (securityShield) securityShield.addThreatPoints(clientIp, 2, 'pwreset_failed', req);
            return res.status(400).json({ error: genericErr });
        }

        const nowMs = Date.now();
        let matchedRowId = 0;
        const expectedHash = hashRecoveryCode('backup_code', user.id, normCode);
        const rows = await new Promise((resolve, reject) => {
            db.all("SELECT id, code_hash FROM user_recovery_codes WHERE user_id = ? AND used_at = 0", [user.id], (e, r) => e ? reject(e) : resolve(r || []));
        });
        for (const r of rows) {
            if (timingSafeHexEq(r.code_hash, expectedHash)) {
                matchedRowId = r.id;
                break;
            }
        }

        if (!matchedRowId) {
            await bcrypt.compare(newPassword, DUMMY_BCRYPT_HASH);
            recordAccountFail(acctKey, 15 * 60 * 1000);
            recordAuditLog(req, 'password_reset_failed', user.username, 'invalid_code');
            if (securityShield) securityShield.addThreatPoints(clientIp, 2, 'pwreset_failed', req);
            return res.status(400).json({ error: genericErr });
        }

        // アトミックに1回限り消費（同時実行レースによる二重使用を防止）
        const consumed = await new Promise((resolve, reject) => {
            db.run("UPDATE user_recovery_codes SET used_at = ? WHERE id = ? AND used_at = 0", [nowMs, matchedRowId], function(e) {
                if (e) reject(e); else resolve(this.changes === 1);
            });
        });
        if (!consumed) {
            return res.status(400).json({ error: genericErr });
        }

        const hashed = await bcrypt.hash(newPassword, 10);
        const nextTv = Number(user.token_version || 1) + 1;
        await new Promise((resolve, reject) => {
            db.run("UPDATE users SET password = ?, must_change_password = 0, token_version = ? WHERE id = ?", [hashed, nextTv, user.id], (e) => e ? reject(e) : resolve());
        });
        invalidateUserAuthCache(user.id);
        clearAccountFail(acctKey);
        clearAccountFail(`login:${user.username.toLowerCase()}`);
        clearAuthCookie(req, res);
        clearForcePwChangeCookie(req, res);
        recordAuditLog(req, 'password_reset_backup_code', user.username, `tv=${nextTv}`);

        const remRow = await new Promise((resolve) => {
            db.get("SELECT COUNT(*) as cnt FROM user_recovery_codes WHERE user_id = ? AND used_at = 0", [user.id], (e, r) => resolve(r || { cnt: 0 }));
        });
        res.json({
            ok: true,
            method: 'backup_code',
            remainingBackupCodes: Number(remRow.cnt || 0),
            requiresTotp: Boolean(user.totp_enabled),
            message: user.totp_enabled
                ? 'パスワードを再設定しました。新しいパスワードと二段階認証コードでログインしてください。'
                : 'パスワードを再設定しました。新しいパスワードでログインしてください。'
        });
    } catch (e) {
        res.status(500).json({ error: 'パスワード再設定処理中にエラーが発生しました' });
    }
});

// 1回限り・期限付き専用URL (?fr=<token>) の検証＆強制再設定セッション (sc_mcp) への交換
router.post('/api/auth/force-reset-link/exchange', checkAuthRateLimit, async (req, res) => {
    const rawToken = String((req.body && req.body.token) || '').trim();
    const invalidErr = 'この再設定URLは無効または有効期限切れです（使用済みを含む）';
    if (!rawToken || rawToken.length > 1024) {
        return res.status(400).json({ error: invalidErr });
    }
    try {
        const decoded = jwt.verify(rawToken, SECRET_KEY);
        if (!decoded || decoded.purpose !== 'force_reset_link' || !decoded.id || !decoded.jti) {
            return res.status(400).json({ error: invalidErr });
        }
        const alreadyRevoked = revokedJtiMap.has(decoded.jti) || Boolean(await new Promise((resolve) => {
            db.get("SELECT jti FROM revoked_tokens WHERE jti = ? AND expires_at > ?", [decoded.jti, Date.now()], (e, r) => resolve(r || null));
        }));
        if (alreadyRevoked) {
            return res.status(400).json({ error: invalidErr });
        }
        const user = await new Promise((resolve, reject) => {
            db.get("SELECT * FROM users WHERE id = ?", [decoded.id], (e, row) => e ? reject(e) : resolve(row || null));
        });
        if (!user || Number(user.must_change_password || 0) !== 1) {
            return res.status(400).json({ error: invalidErr });
        }
        if (Number(user.token_version || 1) !== Number(decoded.tv || 0)) {
            return res.status(400).json({ error: invalidErr });
        }
        const expMs = decoded.exp ? (decoded.exp * 1000) : (Date.now() + 30 * 60 * 1000);
        revokeJwtJti(decoded.jti, expMs);
        clearAuthCookie(req, res);
        setForcePwChangeCookie(req, res, user);
        recordAuditLog({ ...req, user }, 'force_reset_link_used', user.username, '');
        res.json({
            ok: true,
            mustChangePassword: true,
            username: user.username,
            display_name: user.display_name || user.username
        });
    } catch {
        return res.status(400).json({ error: invalidErr });
    }
});

// 強制リセット済みユーザーの新しいパスワード設定完了 API（sc_mcp 制限付きCookie必須）
router.post('/api/auth/force-password-change', checkAuthRateLimit, async (req, res) => {
    const mcp = await verifyForcePwChangeCookie(req);
    if (!mcp || !mcp.user) {
        clearForcePwChangeCookie(req, res);
        return res.status(401).json({ error: '再設定セッションの有効期限が切れました。もう一度ログインしてください。' });
    }
    const user = mcp.user;
    const newPassword = String((req.body && req.body.newPassword) || '');
    if (newPassword.length < 8 || newPassword.length > 72) {
        return res.status(400).json({ error: '新しいパスワードは8〜72文字で入力してください' });
    }
    if (WEAK_COMMON_PASSWORDS.has(newPassword.toLowerCase()) || newPassword.toLowerCase() === String(user.username || '').toLowerCase()) {
        return res.status(400).json({ error: '推測されやすいパスワードは使用できません。別のパスワードを設定してください' });
    }
    const sameAsTemp = await bcrypt.compare(newPassword, user.password);
    if (sameAsTemp) {
        return res.status(400).json({ error: '一時パスワードとは異なる新しいパスワードを設定してください' });
    }
    try {
        const hashed = await bcrypt.hash(newPassword, 10);
        const nextTv = Number(user.token_version || 1) + 1;
        await new Promise((resolve, reject) => {
            db.run("UPDATE users SET password = ?, must_change_password = 0, token_version = ? WHERE id = ?", [hashed, nextTv, user.id], (e) => e ? reject(e) : resolve());
        });
        invalidateUserAuthCache(user.id);
        clearForcePwChangeCookie(req, res);
        const fullToken = signUserJwt({ id: user.id, username: user.username, token_version: nextTv }, 'pwd');
        setAuthCookie(req, res, fullToken);
        recordAuditLog({ ...req, user }, 'force_password_changed', user.username, `tv=${nextTv}`);
        res.json({
            ok: true,
            authenticated: true,
            token: 'cookie-session',
            userId: user.id,
            username: user.username,
            display_name: user.display_name || user.username,
            role: user.role,
            icon: user.icon || ''
        });
    } catch (e) {
        res.status(500).json({ error: 'パスワード更新中にエラーが発生しました' });
    }
});

router.post('/api/logout', (req, res) => {
    if (req.authDecoded && req.authDecoded.jti) {
        const expMs = req.authDecoded.exp ? (req.authDecoded.exp * 1000) : (Date.now() + 30 * 24 * 3600 * 1000);
        revokeJwtJti(req.authDecoded.jti, expMs);
    }
    clearAuthCookie(req, res);
    clearForcePwChangeCookie(req, res);
    clearProfileCookie(req, res);
    res.json({ message: 'ログアウトしました' });
});

router.get('/api/auth/me', async (req, res) => {
    if (!req.user || !req.user.id) {
        const mcp = await verifyForcePwChangeCookie(req);
        if (mcp && mcp.user) {
            return res.json({
                loggedIn: false,
                mustChangePassword: true,
                username: mcp.user.username,
                display_name: mcp.user.display_name || mcp.user.username
            });
        }
        return res.json({ loggedIn: false });
    }
    if (Number(req.user.must_change_password || 0) === 1) {
        clearAuthCookie(req, res);
        setForcePwChangeCookie(req, res, req.user);
        return res.json({
            loggedIn: false,
            mustChangePassword: true,
            username: req.user.username,
            display_name: req.user.display_name || req.user.username
        });
    }
    res.json({
        loggedIn: true,
        id: req.user.id,
        username: req.user.username,
        display_name: req.user.display_name,
        role: req.user.role,
        avatar: req.user.avatar || ''
    });
});

router.get('/api/users/me', requireAuth, (req, res) => {
    const authMethod = (req.authDecoded && req.authDecoded.amr) || 'pwd';
    const canSelfResetPassword = Number(sysSettings.pw_reset_passkey_google_enabled) !== 0 && isFreshPasswordlessAuth(req.authDecoded);
    res.json({ 
        id: req.user.id, 
        username: req.user.username, 
        display_name: req.user.display_name, 
        role: req.user.role, 
        icon: req.user.icon,
        stream_key: req.user.stream_key,
        totp_enabled: Boolean(req.user.totp_enabled),
        auth_method: authMethod,
        can_self_reset_password: canSelfResetPassword,
        active_profile: req.activeProfile || null
    });
});

router.post('/api/users/me/password', checkAuthRateLimit, requireAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!newPassword) return res.status(400).json({ error: '新しいパスワードを入力してください' });
    const nextPassStr = String(newPassword);
    if (nextPassStr.length < 8 || nextPassStr.length > 72) return res.status(400).json({ error: '新しいパスワードは8〜72文字で入力してください' });
    if (WEAK_COMMON_PASSWORDS.has(nextPassStr.toLowerCase()) || nextPassStr.toLowerCase() === String(req.user.username || '').toLowerCase()) {
        return res.status(400).json({ error: '推測されやすいパスワードは使用できません' });
    }
    const selfReauthOk = !currentPassword && Number(sysSettings.pw_reset_passkey_google_enabled) !== 0 && isFreshPasswordlessAuth(req.authDecoded);
    if (!selfReauthOk) {
        if (!currentPassword) {
            if (Number(sysSettings.pw_reset_passkey_google_enabled) !== 0 && req.authDecoded && ['passkey', 'google', 'biometric'].includes(String(req.authDecoded.amr || ''))) {
                return res.status(401).json({ error: '本人確認の有効期限が切れています。パスキーまたはGoogleで再認証してからお試しください', requireFreshReauth: true });
            }
            return res.status(400).json({ error: '現在と新しいパスワードを入力してください' });
        }
        const ok = await bcrypt.compare(String(currentPassword), req.user.password);
        if (!ok) return res.status(400).json({ error: '現在のパスワードが正しくありません' });
    }
    const hashed = await bcrypt.hash(nextPassStr, 10);
    const nextTv = Number(req.user.token_version || 1) + 1;
    db.run("UPDATE users SET password = ?, must_change_password = 0, token_version = ? WHERE id = ?", [hashed, nextTv, req.user.id], (err) => {
        if (err) return res.status(500).json({ error: 'パスワード更新エラー' });
        invalidateUserAuthCache(req.user.id);
        const token = signUserJwt({ id: req.user.id, username: req.user.username, token_version: nextTv }, 'pwd');
        setAuthCookie(req, res, token);
        recordAuditLog(req, selfReauthOk ? 'password_reset_self_reauth' : 'password_changed', req.user.username, `tv=${nextTv}`);
        res.json({ message: 'パスワードを変更し、他端末のセッションを無効化しました', token: 'cookie-session', authenticated: true });
    });
});

// ユーザー自身のバックアップ復旧コード状況確認・再発行
router.get('/api/users/me/recovery-codes', requireAuth, (req, res) => {
    const enabled = Number(sysSettings.pw_reset_backup_code_enabled) !== 0;
    db.get(
        "SELECT COUNT(*) as total, COALESCE(SUM(CASE WHEN used_at = 0 THEN 1 ELSE 0 END), 0) as remaining, MAX(created_at) as created_at FROM user_recovery_codes WHERE user_id = ?",
        [req.user.id],
        (err, row) => {
            if (err) {
                console.error('[GET /api/users/me/recovery-codes] error:', err.message);
                return res.status(500).json({ error: '復旧コード状況の取得に失敗しました' });
            }
            res.json({
                enabled,
                total: Number((row && row.total) || 0),
                remaining: Number((row && row.remaining) || 0),
                createdAt: (row && row.created_at) || null
            });
        }
    );
});

router.post('/api/users/me/recovery-codes/regenerate', checkAuthRateLimit, requireAuth, async (req, res) => {
    if (Number(sysSettings.pw_reset_backup_code_enabled) === 0) {
        return res.status(403).json({ error: 'バックアップ復旧コード機能は管理者設定により無効です' });
    }
    const currentPassword = String((req.body && req.body.currentPassword) || '');
    const freshReauth = isFreshPasswordlessAuth(req.authDecoded);
    if (!freshReauth) {
        if (!currentPassword) {
            return res.status(400).json({ error: '本人確認のため現在のパスワードを入力してください' });
        }
        const ok = await bcrypt.compare(currentPassword, req.user.password);
        if (!ok) return res.status(400).json({ error: '現在のパスワードが正しくありません' });
    }
    try {
        const codes = await replaceUserRecoveryCodes(req.user.id, 8);
        recordAuditLog(req, 'recovery_codes_regenerated', req.user.username, `count=${codes.length}`);
        res.json({ ok: true, codes, count: codes.length });
    } catch (e) {
        console.error('[POST /api/users/me/recovery-codes/regenerate] error:', e && e.message ? e.message : e);
        res.status(500).json({ error: '復旧コードの発行に失敗しました' });
    }
});

router.post('/api/users/me/logout-all', requireAuth, (req, res) => {
    const nextTv = Number(req.user.token_version || 1) + 1;
    db.run("UPDATE users SET token_version = ? WHERE id = ?", [nextTv, req.user.id], () => {
        invalidateUserAuthCache(req.user.id);
        clearAuthCookie(req, res);
        clearProfileCookie(req, res);
        recordAuditLog(req, 'logout_all_sessions', req.user.username, `tv=${nextTv}`);
        res.json({ message: 'すべての端末のログインセッションを無効化しました。再ログインしてください。' });
    });
});

router.post('/api/users/me/2fa/setup', checkAuthRateLimit, requireAuth, (req, res) => {
    // すでに2FAが有効な場合は無認証での再初期化（実質無効化）を禁止
    if (req.user.totp_enabled === 1) {
        return res.status(400).json({ error: '二段階認証はすでに有効です。再設定する場合は先に現在のパスワードで無効化してください。' });
    }
    const secret = generateBase32Secret(20);
    const issuer = 'StreamCast';
    const label = encodeURIComponent(`${issuer}:${req.user.username}`);
    const otpauthUri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&digits=6&period=30`;
    // 検証完了まで DB 上の totp_enabled を触らず一時保持 (10分間有効)
    pendingTotpSetupMap.set(Number(req.user.id), { secret, expiresAt: Date.now() + 10 * 60 * 1000 });
    res.json({ secret, otpauthUri });
});

router.post('/api/users/me/2fa/enable', checkAuthRateLimit, requireAuth, (req, res) => {
    const code = String((req.body && req.body.code) || '').trim();
    const pending = pendingTotpSetupMap.get(Number(req.user.id));
    if (!pending || Date.now() > pending.expiresAt) {
        pendingTotpSetupMap.delete(Number(req.user.id));
        return res.status(400).json({ error: '先に2FAセットアップを実行してください（有効期限切れの場合は再実行してください）' });
    }
    if (!verifyTotpCode(pending.secret, code, req.user.id)) {
        return res.status(400).json({ error: '認証コードが一致しません。時刻ズレや入力内容を確認してください。' });
    }
    const encTotpSecret = encryptSecret(pending.secret);
    db.run("UPDATE users SET totp_secret = ?, totp_enabled = 1 WHERE id = ?", [encTotpSecret, req.user.id], () => {
        pendingTotpSetupMap.delete(Number(req.user.id));
        invalidateUserAuthCache(req.user.id);
        recordAuditLog(req, '2fa_enabled', req.user.username, '');
        res.json({ message: '二段階認証 (TOTP) を有効化しました', totp_enabled: true });
    });
});

router.post('/api/users/me/2fa/disable', checkAuthRateLimit, requireAuth, async (req, res) => {
    const { password } = req.body || {};
    if (!password || !(await bcrypt.compare(String(password), req.user.password))) {
        return res.status(400).json({ error: '現在のパスワードが正しくありません' });
    }
    db.run("UPDATE users SET totp_enabled = 0, totp_secret = '' WHERE id = ?", [req.user.id], () => {
        pendingTotpSetupMap.delete(Number(req.user.id));
        invalidateUserAuthCache(req.user.id);
        recordAuditLog(req, '2fa_disabled', req.user.username, '');
        res.json({ message: '二段階認証を無効化しました', totp_enabled: false });
    });
});

router.get('/api/admin/audit-logs', requireAdmin, (req, res) => {
    const limit = Math.max(10, Math.min(300, parseInt(req.query.limit, 10) || 100));
    db.all("SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT ?", [limit], (err, rows) => {
        res.json(rows || []);
    });
});

function resolveChannelPrivacy(userRow) {
    const allowedVis = new Set(['public', 'videos_only', 'unlisted', 'private', 'custom']);
    const rawVis = String((userRow && userRow.channel_visibility) || 'public').trim().toLowerCase();
    const visibility = allowedVis.has(rawVis) ? rawVis : 'public';
    let custom = {};
    try {
        if (userRow && userRow.channel_privacy_json) {
            const parsed = JSON.parse(String(userRow.channel_privacy_json));
            if (parsed && typeof parsed === 'object') custom = parsed;
        }
    } catch (e) {}

    if (visibility === 'private') {
        return {
            visibility: 'private',
            show_videos: false,
            show_lives: false,
            show_playlists: false,
            show_about: false,
            show_subscribers: false,
            searchable: false
        };
    }
    if (visibility === 'videos_only') {
        return {
            visibility: 'videos_only',
            show_videos: true,
            show_lives: false,
            show_playlists: false,
            show_about: false,
            show_subscribers: false,
            searchable: true
        };
    }
    if (visibility === 'unlisted') {
        return {
            visibility: 'unlisted',
            show_videos: custom.show_videos !== false,
            show_lives: custom.show_lives !== false,
            show_playlists: custom.show_playlists !== false,
            show_about: custom.show_about !== false,
            show_subscribers: custom.show_subscribers !== false,
            searchable: false
        };
    }
    if (visibility === 'custom') {
        return {
            visibility: 'custom',
            show_videos: custom.show_videos !== false,
            show_lives: custom.show_lives !== false,
            show_playlists: custom.show_playlists !== false,
            show_about: custom.show_about !== false,
            show_subscribers: custom.show_subscribers !== false,
            searchable: custom.searchable !== false
        };
    }
    return {
        visibility: 'public',
        show_videos: true,
        show_lives: true,
        show_playlists: true,
        show_about: true,
        show_subscribers: true,
        searchable: true
    };
}

function sanitizeChannelPrivacyInput(body) {
    const allowedVis = new Set(['public', 'videos_only', 'unlisted', 'private', 'custom']);
    const rawVis = String((body && body.channel_visibility) || 'public').trim().toLowerCase();
    const visibility = allowedVis.has(rawVis) ? rawVis : 'public';
    const rawFlags = (body && body.channel_privacy && typeof body.channel_privacy === 'object') ? body.channel_privacy : {};
    const flags = {
        show_videos: rawFlags.show_videos !== false,
        show_lives: rawFlags.show_lives !== false,
        show_playlists: rawFlags.show_playlists !== false,
        show_about: rawFlags.show_about !== false,
        show_subscribers: rawFlags.show_subscribers !== false,
        searchable: visibility === 'unlisted' || visibility === 'private' ? false : (rawFlags.searchable !== false)
    };
    const resolved = resolveChannelPrivacy({
        channel_visibility: visibility,
        channel_privacy_json: JSON.stringify(flags)
    });
    return {
        visibility: resolved.visibility,
        jsonStr: JSON.stringify({
            show_videos: resolved.show_videos,
            show_lives: resolved.show_lives,
            show_playlists: resolved.show_playlists,
            show_about: resolved.show_about,
            show_subscribers: resolved.show_subscribers,
            searchable: resolved.searchable
        }),
        resolved
    };
}

router.put('/api/users/me', requireAuth, (req, res) => {
    const { display_name, description } = req.body || {};
    const cleanName = stripHtmlAndCss(display_name, 64).trim();
    if (!cleanName) return res.status(400).json({ error: '表示名が無効です' });
    const cleanDesc = stripHtmlAndCss(description || '', 1000);
    db.run("UPDATE users SET display_name = ?, description = ? WHERE id = ?", [cleanName, cleanDesc, req.user.id], function(err) {
        if (err) return res.status(500).json({ error: '更新エラー' });
        invalidateUserAuthCache(req.user.id);
        res.json({ message: '更新しました', display_name: cleanName });
    });
});

router.put('/api/users/me/channel-privacy', requireAuth, (req, res) => {
    const targetUserId = (req.user.role === 'admin' && req.body && req.body.target_user_id)
        ? parseInt(req.body.target_user_id, 10) || req.user.id
        : req.user.id;
    const { visibility, jsonStr, resolved } = sanitizeChannelPrivacyInput(req.body || {});
    db.run(
        "UPDATE users SET channel_visibility = ?, channel_privacy_json = ? WHERE id = ?",
        [visibility, jsonStr, targetUserId],
        function (err) {
            if (err) {
                console.error('[Channel Privacy Update Error]:', err.message);
                return res.status(500).json({ error: 'チャンネル公開設定の保存に失敗しました' });
            }
            invalidateUserAuthCache(targetUserId);
            res.json({
                message: 'チャンネルの公開設定を保存しました',
                channel_visibility: visibility,
                channel_privacy: resolved
            });
        }
    );
});

const safeImageFileFilter = (req, file, cb) => {
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    if (ext === '.svg' || mime.includes('svg') || mime.includes('html') || mime.includes('javascript')) {
        return cb(new Error('許可されていないファイル形式です'));
    }
    if (!ALLOWED_IMAGE_EXTS.has(ext) || !mime.startsWith('image/')) {
        return cb(new Error('画像ファイル (JPG/PNG/WebP/GIF) を選択してください'));
    }
    cb(null, true);
};
const imgUpload = multer({ dest: 'uploads/temp/', limits: { fileSize: 15 * 1024 * 1024 }, fileFilter: safeImageFileFilter });
router.post('/api/users/me/images', requireAuth, imgUpload.single('image'), (req, res) => {
    const { type } = req.body;
    if (!['icon', 'background'].includes(type)) {
        unlinkQuietly(req.file && req.file.path);
        return res.status(400).json({ error: 'Invalid type' });
    }
    if (!req.file) return res.status(400).json({ error: '画像ファイルがありません' });
    if (!hasValidImageMagicBytes(req.file.path)) {
        unlinkQuietly(req.file.path);
        return res.status(400).json({ error: '有効な画像ファイルではありません (JPG/PNG/WebP/GIFのみ対応)' });
    }

    const userDir = resolveInside(path.join(__dirname, 'uploads', 'users'), String(req.user.id));
    if (!userDir) {
        unlinkQuietly(req.file.path);
        return res.status(400).json({ error: 'Invalid user directory' });
    }
    fs.mkdirSync(userDir, { recursive: true });
    const filename = `${type}_${Date.now()}.jpg`;
    fs.renameSync(req.file.path, path.join(userDir, filename));

    db.run(`UPDATE users SET ${type} = ? WHERE id = ?`, [filename, req.user.id], () => {
        invalidateUserAuthCache(req.user.id);
        res.json({ message: 'Updated', filename, url: `/video/uploads/users/${req.user.id}/${filename}` });
    });
});

// ユーザー画像配信ヘルパー (厳格なパス境界検証 & 画像拡張子限定)
function serveUserImage(req, res, id, file) {
    if (!isSafeFilename(file)) return res.status(400).send('Bad Request');
    const ext = path.extname(file).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) return res.status(403).send('Forbidden');
    const usersBase = path.resolve(__dirname, 'uploads', 'users');

    // 1. 指定IDディレクトリ内を検索 (数字IDのみ許可)
    if (id !== null && id !== undefined && id !== '') {
        if (!/^\d{1,12}$/.test(String(id))) return res.status(400).send('Bad Request');
        const p = resolveInside(usersBase, String(id), file);
        if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            return res.sendFile(p, { dotfiles: 'deny' });
        }
    }

    // 2. uploads/users 直下を検索
    const directPath = resolveInside(usersBase, file);
    if (directPath && fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        return res.sendFile(directPath, { dotfiles: 'deny' });
    }

    // 3. 全ユーザーディレクトリを横断検索 (ID省略URL対応)
    try {
        if (fs.existsSync(usersBase)) {
            const dirs = fs.readdirSync(usersBase);
            for (const d of dirs) {
                if (!/^\d{1,12}$/.test(d)) continue;
                const subPath = resolveInside(usersBase, d, file);
                if (subPath && fs.existsSync(subPath) && fs.statSync(subPath).isFile()) {
                    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
                    return res.sendFile(subPath, { dotfiles: 'deny' });
                }
            }
        }
    } catch (e) {}

    res.status(404).send('User image not found');
}

router.get('/users/:id/:file', (req, res) => serveUserImage(req, res, req.params.id, req.params.file));
router.get('/users/:file', (req, res) => serveUserImage(req, res, null, req.params.file));
router.get('/uploads/users/:id/:file', (req, res) => serveUserImage(req, res, req.params.id, req.params.file));
router.get('/uploads/users/:file', (req, res) => serveUserImage(req, res, null, req.params.file));

// ライブ配信サムネイル配信
function serveLiveThumbFile(req, res) {
    const file = String(req.params.file || '');
    if (!isSafeFilename(file) || !ALLOWED_IMAGE_EXTS.has(path.extname(file).toLowerCase())) {
        return res.status(400).send('Bad Request');
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    const p = resolveInside(path.join(__dirname, 'uploads', 'live'), file);
    if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return res.sendFile(p, { dotfiles: 'deny' });
    const def = safeJoin(__dirname, 'default_thumb.jpg');
    if (fs.existsSync(def)) return res.sendFile(def);
    res.status(404).send('Not found');
}
router.get('/uploads/live/:file', serveLiveThumbFile);
router.get('/live/thumb/:file', serveLiveThumbFile);

// ==========================================
// ウォッチリスト & 視聴履歴 API (プロフィール別に完全分離)
// ==========================================
router.get('/api/watchlist', requireAuth, (req, res) => {
    const pid = req.activeProfile ? req.activeProfile.id : 0;
    const effMax = getEffectiveMaxRating(req, req.query.maxRating);
    const query = `
        SELECT v.*, u.display_name as uploader_name, u.username as uploader_username, u.icon as uploader_icon,
               w.added_at as watchlist_added_at
        FROM profile_watchlist w
        JOIN videos v ON w.video_id = v.id
        LEFT JOIN users u ON v.uploader_id = u.id
        WHERE w.user_id = ? AND w.profile_id = ?
        ORDER BY w.added_at DESC
    `;
    db.all(query, [req.user.id, pid], (err, rows) => {
        res.json((rows || []).filter(v => isAllowedByMaxRating(v.rating, effMax)));
    });
});

router.post('/api/watchlist/:id', requireAuth, (req, res) => {
    const videoId = req.params.id;
    const pid = req.activeProfile ? req.activeProfile.id : 0;
    db.get("SELECT video_id FROM profile_watchlist WHERE user_id = ? AND profile_id = ? AND video_id = ?", [req.user.id, pid, videoId], (err, row) => {
        if (row) {
            db.run("DELETE FROM profile_watchlist WHERE user_id = ? AND profile_id = ? AND video_id = ?", [req.user.id, pid, videoId], () => {
                res.json({ inWatchlist: false, message: 'ウォッチリストから削除しました' });
            });
        } else {
            db.run("INSERT OR REPLACE INTO profile_watchlist (user_id, profile_id, video_id) VALUES (?, ?, ?)", [req.user.id, pid, videoId], () => {
                res.json({ inWatchlist: true, message: 'ウォッチリストに追加しました' });
            });
        }
    });
});

router.get('/api/user/watch-history', requireAuth, (req, res) => {
    const groupBySeries = req.query.group === 'series' || req.query.group === '1';
    const pid = req.activeProfile ? req.activeProfile.id : 0;
    const effMax = getEffectiveMaxRating(req, req.query.maxRating);
    const query = `
        SELECT vp.position, vp.updated_at as watched_at,
               v.id, v.title, v.thumbnail, v.duration, v.views, v.category, v.rating,
               u.display_name as uploader_name, u.username as uploader_username,
               pv.playlist_id, p.title as playlist_title, p.thumbnail as playlist_thumbnail,
               COALESCE(pv.season_number, 1) as season_number,
               pv.position as episode_position,
               (SELECT COUNT(*) FROM playlist_videos pv2 JOIN videos v2 ON v2.id = pv2.video_id WHERE pv2.playlist_id = pv.playlist_id AND COALESCE(pv2.season_number, 1) = COALESCE(pv.season_number, 1)) as season_total_episodes,
               (SELECT COUNT(*) FROM playlist_videos pv3 JOIN profile_video_progress vp3 ON vp3.video_id = pv3.video_id AND vp3.user_id = vp.user_id AND vp3.profile_id = vp.profile_id JOIN videos v3 ON v3.id = pv3.video_id WHERE pv3.playlist_id = pv.playlist_id AND COALESCE(pv3.season_number, 1) = COALESCE(pv.season_number, 1) AND (v3.duration > 0 AND vp3.position >= (v3.duration - 25))) as season_watched_episodes
        FROM profile_video_progress vp
        JOIN videos v ON vp.video_id = v.id
        LEFT JOIN users u ON v.uploader_id = u.id
        LEFT JOIN playlist_videos pv ON pv.video_id = v.id
        LEFT JOIN playlists p ON p.id = pv.playlist_id
        WHERE vp.user_id = ? AND vp.profile_id = ? AND vp.position > 3
        ORDER BY vp.updated_at DESC
        LIMIT 60
    `;
    db.all(query, [req.user.id, pid], (err, rows) => {
        if (err || !rows) return res.json([]);
        const seenVideos = new Set();
        const deduped = [];
        for (const r of rows) {
            if (!isAllowedByMaxRating(r.rating, effMax)) continue;
            if (seenVideos.has(r.id)) continue;
            seenVideos.add(r.id);
            const isCompleted = r.duration > 0 && r.position >= (r.duration - 15);
            deduped.push({ ...r, is_completed: isCompleted });
        }
        if (!groupBySeries) {
            return res.json(deduped.filter(r => !r.is_completed).slice(0, 20));
        }
        const seenPlaylists = new Set();
        const grouped = [];
        for (const r of deduped) {
            if (r.playlist_id) {
                if (seenPlaylists.has(r.playlist_id)) continue;
                seenPlaylists.add(r.playlist_id);
                grouped.push(r);
            } else if (!r.is_completed) {
                grouped.push(r);
            }
            if (grouped.length >= 20) break;
        }
        res.json(grouped);
    });
});

// ==========================================
// ライブ配信 API
// ==========================================
router.get('/api/live/my-stream', requireAuth, (req, res) => {
    db.get("SELECT * FROM live_streams WHERE uploader_id = ?", [req.user.id], (err, stream) => {
        if (!stream) {
            const streamId = 'live_' + generateId(8);
            const streamKey = req.user.stream_key || generateStreamKey();
            db.run(
                "INSERT INTO live_streams (id, title, description, uploader_id, stream_key, visibility) VALUES (?, ?, ?, ?, ?, 'public')",
                [streamId, `${req.user.display_name || req.user.username} のライブ配信`, '', req.user.id, streamKey],
                () => {
                    db.get("SELECT * FROM live_streams WHERE id = ?", [streamId], (err2, newStream) => {
                        formatStreamInfo(req, res, newStream);
                    });
                }
            );
        } else {
            formatStreamInfo(req, res, stream);
        }
    });
});

function formatStreamInfo(req, res, stream) {
    const host = req.get('host') ? req.get('host').split(':')[0] : 'localhost';
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const rtmpHost = process.env.RTMP_PUBLIC_HOST || host;
    const rtmpUrl = `rtmp://${rtmpHost}:1935/live`;
    const rtmpIpUrl = process.env.RTMP_IP_URL || rtmpUrl;
    const hlsPlayUrl = `${protocol}://${req.get('host')}/video/stream/live/${encodeURIComponent(stream.id)}/index.m3u8`;
    const isActuallyLive = activeLiveStreams.has(stream.stream_key) || stream.is_live === 1;

    const safeStream = { ...stream };
    safeStream.has_password = Boolean(stream.password && String(stream.password).trim() !== '');
    delete safeStream.password;
    const wsProto = protocol === 'https' ? 'wss' : 'ws';
    const httpsIngestUrl = `${protocol}://${req.get('host')}/video/api/live/https-ingest?key=${encodeURIComponent(stream.stream_key)}&format=flv`;
    const wsIngestUrl = `${wsProto}://${req.get('host')}/video/ws/live-ingest?key=${encodeURIComponent(stream.stream_key)}&format=flv`;

    res.json({
        ...safeStream,
        is_live: isActuallyLive ? 1 : 0,
        rtmpUrl,
        rtmp_url: rtmpUrl,
        rtmpIpUrl,
        streamKey: stream.stream_key,
        stream_key: stream.stream_key,
        hlsPlayUrl,
        hlsUrl: hlsPlayUrl,
        hls_url: hlsPlayUrl,
        httpsIngestUrl,
        wsIngestUrl,
        watchUrl: `/video/watch.html?id=${encodeURIComponent(stream.id)}&live=1`,
        thumbnailUrl: stream.thumbnail ? `/video/uploads/live/${encodeURIComponent(stream.thumbnail)}` : null
    });
}

// Tailscale 不要: HTTPS (443) 経由のストリーミング FLV/TS/WebM 直接配信エンドポイント (RTMP 1935 不要・単一FFmpegで直接HLS+MP4生成)
router.post('/api/live/https-ingest', (req, res) => {
    const key = String((req.query && req.query.key) || req.headers['x-stream-key'] || '').trim();
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(key)) {
        return res.status(403).json({ error: '有効なストリームキーが必要です' });
    }
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-store');
    db.get(
        "SELECT u.id as user_id, u.username, u.display_name, l.id as live_id, l.title, l.visibility, l.save_archive, COALESCE(l.stream_key, u.stream_key) as stream_key FROM users u LEFT JOIN live_streams l ON l.uploader_id = u.id WHERE u.stream_key = ? OR l.stream_key = ? LIMIT 1",
        [key, key],
        (err, row) => {
            if (err || !row || !row.stream_key) return res.status(403).json({ error: '認証に失敗しました' });
            const rawFmt = String((req.query && req.query.format) || 'flv').toLowerCase();
            const fmt = (rawFmt === 'mpegts' || rawFmt === 'ts') ? 'mpegts' : (rawFmt === 'webm' ? 'webm' : 'flv');
            const hasAudio = String((req.query && req.query.hasAudio) || '1') !== '0';
            const bitrate = parseInt((req.query && req.query.bitrate) || '2500', 10) || 2500;

            const startIngest = (liveRow) => {
                let ff;
                try {
                    ff = startDirectLivePipeline({
                        streamKey: liveRow.stream_key,
                        liveId: liveRow.live_id,
                        user: { id: liveRow.user_id, username: liveRow.username, display_name: liveRow.display_name },
                        title: liveRow.title,
                        visibility: liveRow.visibility,
                        saveArchive: liveRow.save_archive,
                        format: fmt,
                        hasAudio,
                        videoBitrateK: bitrate,
                        sourceLabel: 'HTTPS_INGEST'
                    });
                } catch (e) {
                    return res.status(500).json({ error: '配信パイプライン起動失敗: ' + e.message });
                }

                let bytes = 0;
                let ended = false;
                const finish = (code) => {
                    if (ended) return;
                    ended = true;
                    try { if (ff.stdin && !ff.stdin.destroyed) ff.stdin.end(); } catch {}
                    if (!res.headersSent) res.json({ ok: code === 0, code, bytes, liveId: liveRow.live_id });
                };

                req.on('data', (chunk) => {
                    if (!ff || !ff.stdin || ff.stdin.destroyed) return;
                    bytes += chunk.length;
                    if (ff.stdin.writableLength < 6 * 1024 * 1024) {
                        try { ff.stdin.write(chunk); } catch {}
                    }
                });
                req.on('end', () => {
                    try { if (ff.stdin && !ff.stdin.destroyed) ff.stdin.end(); } catch {}
                });
                req.on('aborted', () => {
                    try { if (ff.stdin && !ff.stdin.destroyed) ff.stdin.end(); } catch {}
                    setTimeout(() => { try { ff.kill('SIGINT'); } catch {} }, 1000);
                    finish(0);
                });
                ff.stdin.on('error', () => {});
                ff.on('close', (code) => {
                    logLive('HTTPS_INGEST', `[HTTPS 443 直接配信終了] user=${liveRow.username}, code=${code}, bytes=${bytes}`);
                    finish(code);
                });
            };

            if (row.live_id) {
                rotateLiveBroadcastSession(row.stream_key).then((freshId) => {
                    startIngest({ ...row, live_id: freshId || row.live_id });
                });
            } else {
                const newLiveId = 'live_' + generateId(10);
                db.run(
                    "INSERT INTO live_streams (id, title, description, uploader_id, stream_key, visibility) VALUES (?, ?, '', ?, ?, 'public')",
                    [newLiveId, `${row.display_name || row.username} のライブ配信`, row.user_id, row.stream_key],
                    () => startIngest({ ...row, live_id: newLiveId, title: `${row.display_name || row.username} のライブ配信`, visibility: 'public', save_archive: 1 })
                );
            }
        }
    );
});

// アプリ直接ライブ配信（カメラ / 画面録画）準備 API
router.post('/api/live/app-broadcast/prepare', requireAuth, (req, res) => {
    const role = String((req.user && req.user.role) || 'viewer').toLowerCase();
    if (role !== 'admin' && role !== 'uploader') {
        return res.status(403).json({ error: 'ライブ配信を行うには投稿者以上の権限が必要です' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const cleanTitle = stripHtmlAndCss(String(body.title || ''), 120).trim() || `${req.user.display_name || req.user.username} のライブ配信`;
    const cleanDesc = stripHtmlAndCss(String(body.description || ''), 2000).trim();
    const cleanVis = ['public', 'unlisted', 'private'].includes(body.visibility) ? body.visibility : 'public';
    const saveArch = (body.saveArchive === true || body.saveArchive === 1 || body.saveArchive === '1') ? 1 : 0;

    const finish = (streamRow) => {
        if (!streamRow) return res.status(500).json({ error: '配信枠の準備に失敗しました' });
        const host = req.get('host') || 'localhost';
        const proto = req.headers['x-forwarded-proto'] || req.protocol;
        res.json({
            ok: true,
            liveId: streamRow.id,
            streamKey: streamRow.stream_key,
            title: cleanTitle,
            wsIngestPath: '/video/ws/live-ingest',
            watchUrl: `${proto}://${host}/video/watch.html?id=${encodeURIComponent(streamRow.id)}&live=1`
        });
    };

    db.get("SELECT * FROM live_streams WHERE uploader_id = ?", [req.user.id], (err, stream) => {
        if (err) return res.status(500).json({ error: 'DBエラー' });
        if (!stream) {
            const streamId = 'live_' + generateId(8);
            const streamKey = req.user.stream_key || generateStreamKey();
            db.run("UPDATE users SET stream_key = COALESCE(NULLIF(stream_key, ''), ?) WHERE id = ?", [streamKey, req.user.id], () => {
                db.run(
                    "INSERT INTO live_streams (id, title, description, uploader_id, stream_key, visibility, save_archive) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [streamId, cleanTitle, cleanDesc, req.user.id, streamKey, cleanVis, saveArch],
                    () => db.get("SELECT * FROM live_streams WHERE id = ?", [streamId], (_e2, row) => finish(row))
                );
            });
        } else {
            const ensureKey = stream.stream_key || req.user.stream_key || generateStreamKey();
            db.run("UPDATE users SET stream_key = ? WHERE id = ?", [ensureKey, req.user.id], async () => {
                let targetId = stream.id;
                if (!activeLiveStreams.has(ensureKey)) {
                    const freshId = await rotateLiveBroadcastSession(ensureKey, { force: true, markPrepared: true });
                    if (freshId) targetId = freshId;
                }
                db.run(
                    "UPDATE live_streams SET title = ?, description = ?, visibility = ?, save_archive = ?, stream_key = ? WHERE id = ?",
                    [cleanTitle, cleanDesc, cleanVis, saveArch, ensureKey, targetId],
                    () => db.get("SELECT * FROM live_streams WHERE id = ?", [targetId], (_e2, row) => finish(row))
                );
            });
        }
    });
});

router.post('/api/live/stream-key/reset', requireAuth, (req, res) => {
    const newKey = generateStreamKey();
    db.run("UPDATE users SET stream_key = ? WHERE id = ?", [newKey, req.user.id], () => {
        invalidateUserAuthCache(req.user.id);
        db.run("UPDATE live_streams SET stream_key = ? WHERE uploader_id = ?", [newKey, req.user.id], () => {
            recordAuditLog(req, 'live_stream_key_reset', req.user.username, '');
            res.json({ message: 'ストリームキーを再生成しました', streamKey: newKey });
        });
    });
});

router.put('/api/live/my-stream', requireAuth, async (req, res) => {
    const { title, description, visibility, category, scheduled_at, save_archive, password } = req.body || {};
    const schedAt = db.normalizeDateTimeValue(scheduled_at);
    const saveArch = save_archive === 1 || save_archive === '1' || save_archive === true ? 1 : 0;
    const cleanVis = ['public', 'unlisted', 'private', 'password'].includes(visibility) ? visibility : 'public';
    const cleanCat = String(category || 'live').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'live';

    if (typeof password === 'string') {
        const hashedPwd = password.trim() ? await hashVideoPassword(password.trim()) : null;
        db.run(
            "UPDATE live_streams SET title = ?, description = ?, visibility = ?, category = ?, scheduled_at = ?, save_archive = ?, password = ? WHERE uploader_id = ?",
            [String(title || '').trim(), String(description || ''), cleanVis, cleanCat, schedAt, saveArch, hashedPwd, req.user.id],
            () => res.json({ message: '配信設定を更新しました' })
        );
    } else {
        db.run(
            "UPDATE live_streams SET title = ?, description = ?, visibility = ?, category = ?, scheduled_at = ?, save_archive = ? WHERE uploader_id = ?",
            [String(title || '').trim(), String(description || ''), cleanVis, cleanCat, schedAt, saveArch, req.user.id],
            () => res.json({ message: '配信設定を更新しました' })
        );
    }
});

// ライブ配信サムネイル更新 API
router.post('/api/live/my-stream/thumbnail', requireAuth, imgUpload.single('thumbnail'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: '画像ファイルが選択されていません' });
    if (!hasValidImageMagicBytes(req.file.path)) {
        unlinkQuietly(req.file.path);
        return res.status(400).json({ error: '有効な画像ファイルではありません (JPG/PNG/WebP/GIFのみ対応)' });
    }
    const liveDir = safeJoin(__dirname, 'uploads', 'live');
    if (!fs.existsSync(liveDir)) fs.mkdirSync(liveDir, { recursive: true });

    const filename = `live_thumb_${req.user.id}_${Date.now()}.jpg`;
    const destPath = safeJoin(liveDir, filename);

    try {
        fs.renameSync(req.file.path, destPath);
    } catch(err) {
        try {
            fs.copyFileSync(req.file.path, destPath);
            fs.unlinkSync(req.file.path);
        } catch(e) {
            return res.status(500).json({ error: 'サムネイルの保存に失敗しました' });
        }
    }

    db.run("UPDATE live_streams SET thumbnail = ? WHERE uploader_id = ?", [filename, req.user.id], function(dbErr) {
        if (dbErr) return res.status(500).json({ error: 'DB更新エラー' });
        res.json({
            message: 'ライブ配信サムネイルを更新しました',
            thumbnail: filename,
            thumbnailUrl: `/video/uploads/live/${filename}`
        });
    });
});

// ライブ配信サムネイル削除 API
router.delete('/api/live/my-stream/thumbnail', requireAuth, (req, res) => {
    db.get("SELECT thumbnail FROM live_streams WHERE uploader_id = ?", [req.user.id], (err, row) => {
        if (row && row.thumbnail) {
            const oldPath = safeJoin(__dirname, 'uploads', 'live', row.thumbnail);
            if (fs.existsSync(oldPath)) {
                try { fs.unlinkSync(oldPath); } catch(e) {}
            }
        }
        db.run("UPDATE live_streams SET thumbnail = NULL WHERE uploader_id = ?", [req.user.id], () => {
            res.json({ message: 'ライブ配信サムネイルを解除しました' });
        });
    });
});

const SAFE_LIVE_COLUMNS = `ls.id, ls.title, ls.description, ls.uploader_id, ls.is_live, ls.viewer_count, ls.visibility, ls.thumbnail, ls.category, ls.scheduled_at, ls.started_at, ls.save_archive, ls.slow_mode_sec, ls.pinned_message, ls.created_at, (ls.password IS NOT NULL AND TRIM(ls.password) != '') as has_password`;
const liveChatSlowMap = new Map(); // `${streamId}:${userId}` -> lastSentMs

async function verifyLiveStreamAccess(req, stream) {
    if (!stream) return { ok: false, status: 404, error: 'ライブ配信が見つかりません' };
    const isOwner = Boolean(req.user && Number(req.user.id) === Number(stream.uploader_id));
    const isAdmin = Boolean(req.user && req.user.role === 'admin');
    if (isOwner || isAdmin) return { ok: true, isOwner, isAdmin };
    if (stream.visibility === 'private') {
        return { ok: false, status: 403, error: 'このライブ配信は非公開です' };
    }
    const hasPassword = Boolean(stream.password && String(stream.password).trim() !== '');
    if (hasPassword) {
        const reqPwd = String(req.headers['x-password'] || req.query.pwd || req.query.password || '');
        const passKey = `live_${req.ip || 'ip'}_${stream.id}`;
        const pRec = videoPassRateLimitMap.get(passKey);
        if (pRec && Date.now() < pRec.resetAt && pRec.count >= 15) {
            return { ok: false, status: 429, locked: true, hasPassword: true, error: 'パスワード試行回数が上限に達しました。しばらく待ってからお試しください。' };
        }
        const passOk = reqPwd ? await verifyVideoPassword(reqPwd, stream.password) : false;
        if (!passOk) {
            if (reqPwd) {
                const cur = pRec && Date.now() < pRec.resetAt ? pRec : { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
                cur.count++;
                videoPassRateLimitMap.set(passKey, cur);
            }
            return { ok: false, status: 200, locked: true, hasPassword: true, error: 'パスワード認証が必要です' };
        }
    }
    return { ok: true, isOwner: false, isAdmin: false };
}

router.get('/api/live/active', (req, res) => {
    const isAdmin = Boolean(req.user && req.user.role === 'admin');
    const uid = req.user ? Number(req.user.id) : -1;
    const query = `
        SELECT ${SAFE_LIVE_COLUMNS}, u.display_name as uploader_name, u.username as uploader_username, u.icon as uploader_icon
        FROM live_streams ls
        LEFT JOIN users u ON ls.uploader_id = u.id
        WHERE ls.is_live = 1
          AND (ls.visibility IN ('public', 'password') OR ls.visibility IS NULL OR ? = 1 OR ls.uploader_id = ?)
        ORDER BY ls.viewer_count DESC
    `;
    db.all(query, [isAdmin ? 1 : 0, uid], (err, rows) => {
        const host = req.get('host');
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        res.json((rows || []).map(r => {
            const hls = `${protocol}://${host}/video/stream/live/${encodeURIComponent(r.id)}/index.m3u8`;
            return {
                ...r,
                uploaderName: r.uploader_name || r.uploader_username || '',
                viewerCount: Number(r.viewer_count || 0),
                has_password: Boolean(r.has_password),
                hlsPlayUrl: hls,
                hlsUrl: hls,
                hls_url: hls,
                thumbnailUrl: r.thumbnail ? `/video/uploads/live/${encodeURIComponent(r.thumbnail)}` : null
            };
        }));
    });
});

// ライブ配信一覧・配信予定・予約公開動画・ライブアーカイブ一括取得
router.get('/api/live/overview', async (req, res) => {
    try {
        const uid = req.user ? req.user.id : null;
        const isAdmin = Boolean(req.user && req.user.role === 'admin');
        const visFilter = (col) => isAdmin
            ? '1=1'
            : (uid ? `(${col}.visibility IN ('public', 'password') OR ${col}.uploader_id = ${Number(uid)})` : `${col}.visibility IN ('public', 'password')`);

        const [activeLives, scheduledLives, scheduledVideos, archives] = await Promise.all([
            new Promise(r => db.all(
                `SELECT ls.id, ls.title, ls.description, ls.is_live, ls.started_at, ls.viewer_count, ls.visibility, ls.thumbnail, ls.category, ls.scheduled_at,
                        u.display_name as uploader_name, u.username as uploader_username, u.icon as uploader_icon
                 FROM live_streams ls
                 LEFT JOIN users u ON ls.uploader_id = u.id
                 WHERE ls.is_live = 1 AND ${visFilter('ls')}
                 ORDER BY ls.viewer_count DESC, ls.started_at DESC`,
                [], (e, rows) => r(rows || [])
            )),
            new Promise(r => db.all(
                `SELECT ls.id, ls.title, ls.description, ls.is_live, ls.visibility, ls.thumbnail, ls.category, ls.scheduled_at,
                        u.display_name as uploader_name, u.username as uploader_username, u.icon as uploader_icon
                 FROM live_streams ls
                 LEFT JOIN users u ON ls.uploader_id = u.id
                 WHERE ls.is_live != 1
                   AND ls.scheduled_at IS NOT NULL
                   AND ls.scheduled_at > ?
                   AND ${visFilter('ls')}
                 ORDER BY ls.scheduled_at ASC`,
                [db.formatLocalDateTime()], (e, rows) => r(rows || [])
            )),
            new Promise(r => db.all(
                `SELECT v.id, v.title, v.description, v.thumbnail, v.category, v.rating, v.duration, v.scheduled_at, v.visibility, v.created_at,
                        u.display_name as uploader_name, u.username as uploader_username, u.icon as uploader_icon
                 FROM videos v
                 LEFT JOIN users u ON v.uploader_id = u.id
                 WHERE v.status != 'error'
                   AND v.scheduled_at IS NOT NULL
                   AND v.scheduled_at > ?
                   AND ${visFilter('v')}
                 ORDER BY v.scheduled_at ASC
                 LIMIT 24`,
                [db.formatLocalDateTime()], (e, rows) => r(rows || [])
            )),
            new Promise(r => db.all(
                `SELECT v.id, v.title, v.thumbnail, v.category, v.duration, v.views, v.created_at,
                        u.display_name as uploader_name, u.icon as uploader_icon
                 FROM videos v
                 LEFT JOIN users u ON v.uploader_id = u.id
                 WHERE v.id LIKE 'arch_%'
                   AND v.status = 'ready'
                   AND v.visibility = 'public'
                   AND (v.scheduled_at IS NULL OR v.scheduled_at <= ?)
                 ORDER BY v.created_at DESC
                 LIMIT 16`,
                [db.formatLocalDateTime()], (e, rows) => r(rows || [])
            ))
        ]);

        res.json({
            active: activeLives,
            scheduledLives,
            scheduledVideos,
            archives,
            serverNow: Date.now()
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/api/live/:id', (req, res) => {
    const query = `
        SELECT ls.*, u.display_name as uploader_name, u.username as uploader_username, u.icon as uploader_icon
        FROM live_streams ls
        LEFT JOIN users u ON ls.uploader_id = u.id
        WHERE ls.id = ?
    `;
    db.get(query, [req.params.id], async (err, stream) => {
        if (!stream) return res.status(404).json({ error: 'ライブ配信が見つかりません' });
        const host = req.get('host');
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        const isActuallyLive = activeLiveStreams.has(stream.stream_key) || stream.is_live === 1;
        const hasPassword = !!(stream.password && String(stream.password).trim() !== '');

        const access = await verifyLiveStreamAccess(req, stream);
        if (!access.ok) {
            if (access.locked) {
                return res.status(access.status === 429 ? 429 : 200).json({
                    id: stream.id,
                    title: stream.title,
                    is_live: isActuallyLive ? 1 : 0,
                    has_password: true,
                    locked: true,
                    error: access.status === 429 ? access.error : undefined,
                    uploader_name: stream.uploader_name,
                    uploader_icon: stream.uploader_icon,
                    category: stream.category
                });
            }
            return res.status(access.status || 403).json({ error: access.error || 'アクセス権限がありません' });
        }

        res.set('Cache-Control', 'no-store, private');
        // ライブ配信視聴用 StreamGuard クッキー発行 (非公開・パスワード保護配信のHLSアクセス用)
        // ※ 3秒ごとのステータス監視ポーリング (?poll=1) では既存クッキーを押し出さないよう再発行しない
        const isLivePollOnly = String(req.query.poll || '') === '1';
        const liveClientMode = req.headers['x-sc-client'] === 'native_app' ? 'native_app' : 'web';
        const liveDeviceId = String(req.headers['x-sc-device-id'] || '').trim().slice(0, 64);
        const stSession = isLivePollOnly
            ? null
            : createStreamSession(req, res, 'live_' + stream.id, req.user ? req.user.id : 0, { clientMode: liveClientMode, deviceId: liveDeviceId });

        // stream_key と password を絶対に視聴者へ返却しない
        const hlsUrlFull = `${protocol}://${host}/video/stream/live/${encodeURIComponent(stream.id)}/index.m3u8`;
        const safeOut = {
            id: stream.id,
            title: stream.title,
            description: stream.description,
            uploader_id: stream.uploader_id,
            uploader_name: stream.uploader_name,
            uploaderName: stream.uploader_name || stream.uploader_username || '',
            uploader_username: stream.uploader_username,
            uploader_icon: stream.uploader_icon,
            visibility: stream.visibility,
            thumbnail: stream.thumbnail,
            thumbnailUrl: stream.thumbnail ? `/video/uploads/live/${encodeURIComponent(stream.thumbnail)}` : null,
            category: stream.category,
            scheduled_at: stream.scheduled_at,
            started_at: stream.started_at,
            viewer_count: Number(stream.viewer_count || 0),
            viewerCount: Number(stream.viewer_count || 0),
            save_archive: stream.save_archive,
            slow_mode_sec: stream.slow_mode_sec,
            pinned_message: stream.pinned_message,
            created_at: stream.created_at,
            is_live: isActuallyLive ? 1 : 0,
            has_password: hasPassword,
            locked: false,
            ...(stSession ? {
                stream_sid: stSession.stream_sid,
                stream_nonce: stSession.stream_nonce,
                ...(liveClientMode === 'native_app' && stSession.stream_key ? { stream_key: stSession.stream_key } : {})
            } : {}),
            hlsPlayUrl: hlsUrlFull,
            hlsUrl: hlsUrlFull,
            hls_url: hlsUrlFull
        };
        res.json(safeOut);
    });
});

router.get('/api/live/:id/chat', (req, res) => {
    db.get("SELECT id, uploader_id, visibility, password FROM live_streams WHERE id = ?", [req.params.id], async (err, stream) => {
        if (!stream) return res.status(404).json([]);
        const access = await verifyLiveStreamAccess(req, stream);
        if (!access.ok) return res.status(403).json({ error: access.error || 'アクセス権限がありません' });
        db.all("SELECT lc.id, lc.stream_id, lc.user_id, lc.username, lc.display_name, lc.message, lc.created_at, u.icon as user_icon FROM live_chat lc LEFT JOIN users u ON lc.user_id = u.id WHERE lc.stream_id = ? ORDER BY lc.id DESC LIMIT 50", [stream.id], (err2, rows) => res.json((rows || []).reverse()));
    });
});

router.post('/api/live/:id/chat', requireAuth, (req, res) => {
    const rawMsg = String((req.body && req.body.message) || '').trim();
    if (!rawMsg) return res.status(400).json({ error: 'メッセージを入力してください' });
    const message = rawMsg.slice(0, 500);
    db.get("SELECT id, uploader_id, visibility, password, slow_mode_sec, ng_words FROM live_streams WHERE id = ?", [req.params.id], async (err, stream) => {
        if (!stream) return res.status(404).json({ error: 'ライブ配信が見つかりません' });
        const access = await verifyLiveStreamAccess(req, stream);
        if (!access.ok) return res.status(403).json({ error: access.error || 'アクセス権限がありません' });

        const isMod = Number(stream.uploader_id) === Number(req.user.id) || req.user.role === 'admin';
        if (!isMod) {
            const banRow = await new Promise(r => db.get("SELECT banned_until FROM live_chat_bans WHERE stream_id = ? AND user_id = ?", [stream.id, req.user.id], (e, row) => r(row)));
            if (banRow && new Date(banRow.banned_until).getTime() > Date.now()) {
                return res.status(403).json({ error: '現在タイムアウト中のためチャットできません' });
            }
            if (stream.ng_words) {
                const ngList = String(stream.ng_words).split(/[\n,、]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
                if (ngList.some(w => message.toLowerCase().includes(w))) {
                    return res.status(400).json({ error: '禁止ワードが含まれているため送信できませんでした' });
                }
            }
            if (stream.slow_mode_sec > 0) {
                const slowKey = `${stream.id}:${req.user.id}`;
                const lastMs = liveChatSlowMap.get(slowKey) || 0;
                const nowMs = Date.now();
                if ((nowMs - lastMs) < stream.slow_mode_sec * 1000) {
                    const waitSec = Math.ceil((stream.slow_mode_sec * 1000 - (nowMs - lastMs)) / 1000);
                    return res.status(429).json({ error: `スローモード中です（あと${waitSec}秒お待ちください）` });
                }
                liveChatSlowMap.set(slowKey, nowMs);
            }
        }

        db.run(
            "INSERT INTO live_chat (stream_id, user_id, username, display_name, message) VALUES (?, ?, ?, ?, ?)",
            [stream.id, req.user.id, req.user.username, req.user.display_name, message],
            function() {
                const chatObj = {
                    id: this.lastID,
                    stream_id: stream.id,
                    user_id: req.user.id,
                    username: req.user.username,
                    display_name: req.user.display_name,
                    user_icon: req.user.icon || null,
                    message,
                    created_at: new Date().toISOString()
                };
                if (typeof broadcastToRoom === 'function') {
                    broadcastToRoom(stream.id, { type: 'chat', chat: chatObj });
                }
                res.json(chatObj);
            }
        );
    });
});

// ==========================================
// 管理者 & アナリティクス API
// ==========================================
router.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
    try {
        const stats = {};
        await new Promise(r => db.get("SELECT COUNT(*) as total_videos, SUM(views) as total_views FROM videos", (err, row) => { stats.totalVideos = row?.total_videos || 0; stats.totalViews = row?.total_views || 0; r(); }));
        await new Promise(r => db.get("SELECT COUNT(*) as total_users FROM users", (err, row) => { stats.totalUsers = row?.total_users || 0; r(); }));
        await new Promise(r => db.get("SELECT COUNT(*) as total_playlists FROM playlists", (err, row) => { stats.totalPlaylists = row?.total_playlists || 0; r(); }));
        await new Promise(r => db.get("SELECT COUNT(*) as active_lives FROM live_streams WHERE is_live = 1", (err, row) => { stats.activeLives = row?.active_lives || 0; r(); }));
        await new Promise(r => db.get("SELECT COUNT(*) as scheduled_videos FROM videos WHERE scheduled_at IS NOT NULL AND scheduled_at > ?", [db.formatLocalDateTime()], (err, row) => { stats.scheduledVideos = row?.scheduled_videos || 0; r(); }));
        
        await new Promise(r => db.all("SELECT status, COUNT(*) as count FROM encoding_status GROUP BY status", (err, rows) => {
            stats.encodingCounts = {};
            (rows || []).forEach(row => stats.encodingCounts[row.status] = row.count);
            r();
        }));

        await new Promise(r => db.all("SELECT date, SUM(views) as views FROM daily_views GROUP BY date ORDER BY date DESC LIMIT 7", (err, rows) => {
            stats.dailyViews = (rows || []).reverse();
            r();
        }));

        const uploadsDir = safeJoin(__dirname, 'uploads');
        let totalUsed = 0, freeSpace = 0, totalSpace = 0;
        try {
            if (fs.existsSync(uploadsDir)) totalUsed = await getDirSize(uploadsDir);
            if (fs.statfsSync) {
                const s = fs.statfsSync(uploadsDir);
                freeSpace = s.bavail * s.bsize;
                totalSpace = s.blocks * s.bsize;
            }
        } catch(e) {}
        stats.storage = { totalUsed, freeSpace, totalSpace };

        res.json(stats);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 管理画面用動画一覧（各品質ごとの詳細進捗 + プレイリスト所属情報 + キャッシュ付きディスク容量）
router.get('/api/admin/videos', requireAdmin, (req, res) => {
    db.all(`
        SELECT v.*, u.username as uploader_username, u.display_name as uploader_name
        FROM videos v 
        LEFT JOIN users u ON v.uploader_id = u.id 
        ORDER BY v.created_at DESC, v.id DESC
    `, [], async (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        const [statuses, plLinks] = await Promise.all([
            new Promise(r => db.all("SELECT * FROM encoding_status", [], (e, s) => r(s || []))),
            new Promise(r => db.all(`
                SELECT pv.video_id, pv.playlist_id, COALESCE(pv.season_number, 1) as season_number, pv.position, p.title as playlist_title, p.thumbnail as playlist_thumbnail
                FROM playlist_videos pv
                JOIN playlists p ON p.id = pv.playlist_id
                ORDER BY pv.season_number ASC, pv.position ASC
            `, [], (e, p) => r(p || [])))
        ]);
        const sm = {};
        statuses.forEach(s => {
            if (!sm[s.video_id]) sm[s.video_id] = [];
            sm[s.video_id].push(s);
        });
        const plMap = {};
        plLinks.forEach(link => {
            if (!plMap[link.video_id]) plMap[link.video_id] = [];
            plMap[link.video_id].push({
                id: link.playlist_id,
                title: link.playlist_title,
                thumbnail: link.playlist_thumbnail || '',
                season_number: link.season_number,
                position: link.position
            });
        });

        const skipSize = req.query.lite === '1';
        const dlQueuePosMap = new Map();
        globalDownloadQueue.forEach((q, idx) => {
            if (q && q.job && q.job.videoId) dlQueuePosMap.set(q.job.videoId, idx + 1);
        });
        const list = await Promise.all((rows || []).map(async v => {
            v.encodings = sm[v.id] || [];
            v.playlists = plMap[v.id] || [];
            const progs = v.encodings.map(x => x.progress || 0);
            v.avg_progress = progs.length > 0 ? Math.round(progs.reduce((a,b)=>a+b, 0) / progs.length) : 0;
            if (v.status === 'downloading') {
                v.download_progress = getDownloadProgressSnapshot(v.id) || (dlQueuePosMap.has(v.id)
                    ? { progress: 0, phase: `待機中 (#${dlQueuePosMap.get(v.id)})`, queued: true, position: dlQueuePosMap.get(v.id) }
                    : null);
            }
            if (!skipSize) {
                const breakdown = await getVideoStorageBreakdown(v.id);
                v.disk_size = breakdown.totalSize;
                v.original_size = breakdown.originalSize;
                v.hls_size = breakdown.hlsSize;
                v.has_original = breakdown.hasOriginal;
            }
            return v;
        }));
        res.json(list);
    });
});

router.get('/api/my-videos', requireAuth, (req, res) => {
    db.all("SELECT * FROM videos WHERE uploader_id = ? ORDER BY created_at DESC", [req.user.id], (err, videos) => {
        db.all("SELECT * FROM encoding_status", [], (err, statuses) => {
            const sm = {};
            if (statuses) statuses.forEach(s => {
                if (!sm[s.video_id]) sm[s.video_id] = [];
                sm[s.video_id].push(s);
            });
            const dlQueuePosMap = new Map();
            globalDownloadQueue.forEach((q, idx) => {
                if (q && q.job && q.job.videoId) dlQueuePosMap.set(q.job.videoId, idx + 1);
            });
            res.json((videos || []).map(v => {
                v.encodings = sm[v.id] || [];
                const progs = v.encodings.map(x => x.progress || 0);
                v.avg_progress = progs.length > 0 ? Math.round(progs.reduce((a,b)=>a+b, 0) / progs.length) : 0;
                if (v.status === 'downloading') {
                    v.download_progress = getDownloadProgressSnapshot(v.id) || (dlQueuePosMap.has(v.id)
                        ? { progress: 0, phase: `待機中 (#${dlQueuePosMap.get(v.id)})`, queued: true, position: dlQueuePosMap.get(v.id) }
                        : null);
                }
                return v;
            }));
        });
    });
});

router.get('/api/admin/users', requireAdmin, (req, res) => {
    db.all("SELECT id, username, display_name, role, stream_key, COALESCE(must_change_password, 0) as must_change_password, (SELECT COUNT(*) FROM videos WHERE uploader_id = users.id) as video_count FROM users ORDER BY id DESC", [], (err, rows) => {
        if (err) {
            console.error('[GET /api/admin/users] error:', err.message);
            return res.status(500).json({ error: 'ユーザー一覧の取得に失敗しました' });
        }
        res.json(rows || []);
    });
});
router.put('/api/admin/users/:id/role', requireAdmin, (req, res) => {
    const nextRole = String((req.body && req.body.role) || '').trim();
    if (!['admin', 'uploader', 'viewer'].includes(nextRole)) {
        return res.status(400).json({ error: '無効なロールです (admin / uploader / viewer)' });
    }
    if (String(req.params.id) === String(req.user.id) && nextRole !== 'admin') {
        return res.status(400).json({ error: '自身の管理者権限は解除できません' });
    }
    db.run("UPDATE users SET role = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?", [nextRole, req.params.id], () => {
        invalidateUserAuthCache(req.params.id);
        recordAuditLog(req, 'user_role_changed', String(req.params.id), `role=${nextRole}`);
        res.json({ message: '更新しました' });
    });
});
router.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
    if (req.params.id == req.user.id) return res.status(400).json({error: '自身は削除できません'});
    db.run("DELETE FROM users WHERE id = ?", [req.params.id], () => {
        invalidateUserAuthCache(req.params.id);
        recordAuditLog(req, 'user_deleted', String(req.params.id), '');
        res.json({message: '削除しました'});
    });
});

// 管理者によるパスワード強制リセット（一時パスワード発行＋全セッション失効＋次回ログイン時に再設定画面へ強制遷移）
router.post('/api/admin/users/:id/force-reset-password', checkAuthRateLimit, requireAdmin, async (req, res) => {
    if (Number(sysSettings.pw_reset_admin_force_enabled) === 0) {
        return res.status(403).json({ error: '管理者による強制リセットは現在無効に設定されています' });
    }
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
        return res.status(400).json({ error: '無効なユーザーIDです' });
    }
    if (targetId === Number(req.user.id)) {
        return res.status(400).json({ error: '自身のアカウントは強制リセットできません（復旧設定からパスワードを変更してください）' });
    }
    try {
        const target = await new Promise((resolve, reject) => {
            db.get("SELECT id, username, display_name, token_version FROM users WHERE id = ?", [targetId], (e, row) => e ? reject(e) : resolve(row || null));
        });
        if (!target) return res.status(404).json({ error: '対象ユーザーが見つかりません' });

        const tempPassword = generateTempPassword();
        const hashed = await bcrypt.hash(tempPassword, 10);
        const nextTv = Number(target.token_version || 1) + 1;
        await new Promise((resolve, reject) => {
            db.run(
                "UPDATE users SET password = ?, must_change_password = 1, token_version = ? WHERE id = ?",
                [hashed, nextTv, target.id],
                (e) => e ? reject(e) : resolve()
            );
        });
        invalidateUserAuthCache(target.id);
        clearAccountFail(`login:${target.username.toLowerCase()}`);
        const resetLinkToken = jwt.sign(
            { id: target.id, username: target.username, tv: nextTv, purpose: 'force_reset_link', jti: crypto.randomBytes(10).toString('hex') },
            SECRET_KEY,
            { expiresIn: '30m' }
        );
        recordAuditLog(req, 'admin_force_password_reset', target.username, `tv=${nextTv}`);
        res.json({
            ok: true,
            userId: target.id,
            username: target.username,
            display_name: target.display_name || target.username,
            tempPassword,
            resetUrl: `/?fr=${encodeURIComponent(resetLinkToken)}`,
            expiresInMinutes: 30
        });
    } catch (e) {
        res.status(500).json({ error: '強制リセット処理に失敗しました' });
    }
});

router.post('/api/admin/videos/:id/re-encode', requireAdmin, async (req, res) => {
    const videoId = req.params.id;
    const onlyFailed = Boolean(req.body && req.body.onlyFailed);
    const outputDir = safeJoin(__dirname, 'uploads', videoId);
    const videoRow = await new Promise(r => db.get("SELECT id, status, transcode_mode, storage_location FROM videos WHERE id = ?", [videoId], (e, row) => r(row)));
    if (!videoRow) return res.status(404).json({ error: '動画が見つかりません' });

    let sourceFile = null;
    const candidates = [
        safeJoin(outputDir, 'original.mp4'),
        safeJoin(outputDir, `${videoId}.mp4`),
        safeJoin(__dirname, 'uploads', 'temp', `${videoId}.mp4`),
        safeJoin(__dirname, 'uploads', 'temp', `${videoId}.webm`),
        safeJoin(__dirname, 'uploads', 'temp', `${videoId}.mkv`)
    ];
    for (const c of candidates) {
        if (fs.existsSync(c) && fs.statSync(c).size > 1000) { sourceFile = c; break; }
    }

    if (!sourceFile && videoRow.storage_location === 'remote') {
        try {
            const dlDest = safeJoin(outputDir, 'original.mp4');
            await downloadFileFromRemote(videoId, 'original.mp4', dlDest);
            if (fs.existsSync(dlDest) && fs.statSync(dlDest).size > 1000) {
                sourceFile = dlDest;
            }
        } catch (dlErr) {
            console.warn(`[Re-Encode Remote Recall Warn] ${videoId}:`, dlErr.message);
        }
    }

    if (!sourceFile) {
        try {
            sourceFile = await ensureOriginalMp4(videoId);
        } catch (e) {}
    }

    if (!sourceFile) {
        return res.status(400).json({ error: '再エンコード用の元動画ファイルが見つかりません（ダウンロード自体が失敗している場合は削除してやり直してください）' });
    }

    db.run("UPDATE videos SET status = 'queued' WHERE id = ?", [videoId]);
    enqueueTranscode({
        filePath: sourceFile,
        videoId,
        outputDir,
        keepOriginal: true,
        ondemandInit: videoRow.transcode_mode === 'ondemand',
        onlyFailed,
        wasRemote: videoRow.storage_location === 'remote'
    });
    res.json({ message: onlyFailed ? '未完了・エラー画質のみの修復変換をキューに追加しました' : '最適化再エンコードをキューに追加しました' });
});

router.post('/api/admin/system/clear-temp', requireAdmin, (req, res) => {
    const tempDir = safeJoin(__dirname, 'uploads', 'temp');
    let clearedCount = 0;
    try {
        if (fs.existsSync(tempDir)) {
            fs.readdirSync(tempDir).forEach(f => {
                const fp = resolveInside(tempDir, f);
                if (!fp) return;
                try {
                    const st = fs.statSync(fp);
                    if (st.isFile()) { fs.unlinkSync(fp); clearedCount++; }
                } catch (e) {}
            });
        }
        recordAuditLog(req, 'system_clear_temp', 'uploads/temp', `cleared=${clearedCount}`);
        res.json({ message: `${clearedCount} 個の一時ファイルをクリーンアップしました` });
    } catch (e) {
        res.status(500).json({ error: '一時ファイルのクリーンアップに失敗しました' });
    }
});

router.post('/api/admin/system/restart', (req, res) => {
    // 管理者ログイン または ローカルループバックからの正規 X-Restart-Token のみ許可
    let authorized = Boolean(req.user && req.user.role === 'admin');
    if (!authorized) {
        const remoteIp = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/i, '');
        const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1';
        const expected = String(process.env.RESTART_TOKEN || '');
        const provided = String(req.headers['x-restart-token'] || '');
        if (isLoopback && expected && provided && expected.length === provided.length) {
            try {
                authorized = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
            } catch (e) {}
        }
    }
    if (!authorized) return res.status(403).json({ error: '管理者権限が必要です' });
    recordAuditLog(req, 'system_restart', 'server', req.user ? req.user.username : 'restart_token');
    res.json({ message: 'サーバープロセスを再起動します。PM2により数秒で再起動されます...' });
    setTimeout(() => {
        console.log('[SYSTEM] Admin triggered restart. Exiting...');
        process.exit(0);
    }, 500);
});

const util = require('util');
const stat = util.promisify(fs.stat);
const readdir = util.promisify(fs.readdir);

async function getDirSize(dirPath) {
    let size = 0;
    try {
        const files = await readdir(dirPath, { withFileTypes: true });
        for (const file of files) {
            const fullPath = path.join(dirPath, file.name);
            if (file.isDirectory()) size += await getDirSize(fullPath);
            else size += (await stat(fullPath)).size;
        }
    } catch (err) {}
    return size;
}

const storageBreakdownCache = new Map(); // videoId -> { data, ts }
const STORAGE_CACHE_TTL_MS = 60000;

function invalidateStorageCache(videoId = null) {
    if (videoId === null) storageBreakdownCache.clear();
    else storageBreakdownCache.delete(videoId);
}

async function getVideoStorageBreakdown(videoId, forceRefresh = false) {
    if (!forceRefresh) {
        const cached = storageBreakdownCache.get(videoId);
        if (cached && (Date.now() - cached.ts) < STORAGE_CACHE_TTL_MS) {
            return cached.data;
        }
    }
    const videoDir = safeJoin(__dirname, 'uploads', videoId);
    if (!fs.existsSync(videoDir)) {
        const empty = { totalSize: 0, originalSize: 0, hlsSize: 0, thumbSize: 0, audioSize: 0, hasOriginal: false, qualities: {} };
        storageBreakdownCache.set(videoId, { data: empty, ts: Date.now() });
        return empty;
    }
    const origPath = safeJoin(videoDir, 'original.mp4');
    const audioPath = safeJoin(videoDir, 'audio.m4a');
    const hlsDir = safeJoin(videoDir, 'video');
    const thumbDir = safeJoin(videoDir, 'thumb');

    let originalSize = 0;
    let hasOriginal = false;
    try {
        if (fs.existsSync(origPath)) {
            originalSize = (await stat(origPath)).size;
            hasOriginal = originalSize > 1000;
        }
    } catch (e) {}

    let audioSize = 0;
    try {
        if (fs.existsSync(audioPath)) audioSize = (await stat(audioPath)).size;
    } catch (e) {}

    const qualities = {};
    let hlsSize = 0;
    try {
        if (fs.existsSync(hlsDir)) {
            const qDirs = await readdir(hlsDir, { withFileTypes: true });
            for (const qd of qDirs) {
                if (qd.isDirectory()) {
                    const qs = await getDirSize(path.join(hlsDir, qd.name));
                    qualities[qd.name] = qs;
                    hlsSize += qs;
                }
            }
        }
    } catch (e) {}

    const thumbSize = fs.existsSync(thumbDir) ? await getDirSize(thumbDir) : 0;
    const totalSize = await getDirSize(videoDir);
    const data = { totalSize, originalSize, hlsSize, thumbSize, audioSize, hasOriginal, qualities };
    storageBreakdownCache.set(videoId, { data, ts: Date.now() });
    return data;
}

// ==========================================
// サーバー負荷監視 & 最適化設定エンジン
// ==========================================
const https = require('https');

let sysSettings = {
    max_concurrent_transcodes: 2,
    max_concurrent_downloads: 2,
    max_queued_transcodes_before_dl_pause: 6,
    min_free_disk_gb_for_dl: 5,
    ffmpeg_threads: 0,
    hw_accel: 'auto',
    cpu_throttle_threshold: 85,
    hls_segment_time: 4,
    ondemand_enabled: 0,
    ondemand_preload_minutes: 1,
    ondemand_auto_purge_days: 30,
    ondemand_auto_purge_max_views: 5,
    auto_cleanup_temp_hours: 24,
    keep_original: 1,
    generate_seek_sprites: 1,
    default_register_role: 'uploader',
    google_oauth_client_id: '',
    google_oauth_allow_register: 1,
    pw_reset_admin_force_enabled: 1,
    pw_reset_backup_code_enabled: 1,
    pw_reset_passkey_google_enabled: 1,
    webhook_url: '',
    webhook_notify_events: 'batch_done,error,live_start',
    remote_storage_enabled: 0,
    remote_storage_url: 'https://tatsu-vpn-home.tailbef534.ts.net',
    remote_storage_token: '',
    remote_storage_mode: 'threshold',
    remote_storage_auto_offload_gb: 20,
    remote_cache_max_gb: 10,
    remote_compute_enabled: 0,
    remote_compute_policy: 'balanced',
    remote_compute_transcode: 1,
    remote_compute_whisper: 1,
    remote_compute_ondemand: 1,
    remote_compute_max_transcodes: 2,
    remote_compute_cpu_threshold: 60,
    loudnorm_enabled: 0,
    hls_codec: 'h264'
};

const STRING_SYS_KEYS = new Set([
    'remote_storage_url', 'remote_storage_token', 'remote_storage_mode', 'remote_compute_policy',
    'hw_accel', 'default_register_role', 'google_oauth_client_id', 'webhook_url', 'webhook_notify_events', 'hls_codec'
]);

const remoteLruCache = new RemoteLruCache(
    safeJoin(__dirname, 'uploads', '_remote_cache'),
    () => Math.max(0, Number(sysSettings.remote_cache_max_gb || 10)) * 1024 * 1024 * 1024
);

// ==========================================
// プロセス管理・HWエンコード検出・Webhook通知・一括DLキュー
// ==========================================
const activeVideoProcesses = new Map(); // videoId -> Set<ChildProcess | FfmpegCommand>
function registerVideoProcess(videoId, proc) {
    if (!videoId || !proc) return;
    if (!activeVideoProcesses.has(videoId)) activeVideoProcesses.set(videoId, new Set());
    activeVideoProcesses.get(videoId).add(proc);
}
function unregisterVideoProcess(videoId, proc) {
    const s = activeVideoProcesses.get(videoId);
    if (!s) return;
    s.delete(proc);
    if (s.size === 0) activeVideoProcesses.delete(videoId);
}
function signalActiveProcessesForVideo(videoId, sig) {
    if (!videoId) return false;
    const s = activeVideoProcesses.get(videoId);
    if (!s || s.size === 0) return false;
    let signalled = false;
    for (const p of s) {
        try {
            if (p && p.ffmpegProc && typeof p.ffmpegProc.kill === 'function') {
                p.ffmpegProc.kill(sig);
                signalled = true;
            } else if (p && typeof p.kill === 'function') {
                p.kill(sig);
                signalled = true;
            }
        } catch (e) {}
    }
    return signalled;
}

const queueControlState = {
    downloadsPaused: false,
    transcodesPaused: false
};
const pausedActiveVideoIds = new Set();

function killActiveProcessesForVideo(videoId) {
    if (!videoId) return;
    pausedActiveVideoIds.delete(videoId);
    signalActiveProcessesForVideo(videoId, 'SIGCONT');
    const s = activeVideoProcesses.get(videoId);
    if (s) {
        for (const p of s) {
            try { if (typeof p.kill === 'function') p.kill('SIGKILL'); } catch (e) {}
        }
        activeVideoProcesses.delete(videoId);
    }
    try { cancelOndemandJobsForVideo(videoId); } catch (e) {}
    // 待機中の変換キュー・DLキューからも除去
    for (let i = transcodeQueue.length - 1; i >= 0; i--) {
        if (transcodeQueue[i] && transcodeQueue[i].videoId === videoId) transcodeQueue.splice(i, 1);
    }
    for (let i = globalDownloadQueue.length - 1; i >= 0; i--) {
        if (globalDownloadQueue[i] && globalDownloadQueue[i].job && globalDownloadQueue[i].job.videoId === videoId) {
            globalDownloadQueue.splice(i, 1);
        }
    }
}

let detectedHwEncoders = { checked: false, nvenc: false, qsv: false, vaapi: false, recommended: 'cpu' };
function detectHwAccelCapabilities() {
    execFile('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 6000 }, (err, stdout) => {
        const out = String(stdout || '');
        const hasRenderNode = fs.existsSync('/dev/dri/renderD128');
        const hasNvidiaDev = fs.existsSync('/dev/nvidia0') || fs.existsSync('/dev/nvidiactl');
        const nvenc = hasNvidiaDev && out.includes('h264_nvenc');
        const qsv = hasRenderNode && out.includes('h264_qsv');
        const vaapi = hasRenderNode && out.includes('h264_vaapi');
        const recommended = nvenc ? 'nvenc' : (qsv ? 'qsv' : (vaapi ? 'vaapi' : 'cpu'));
        detectedHwEncoders = { checked: true, nvenc, qsv, vaapi, recommended };
        console.log('[HW Accel Detect]:', JSON.stringify(detectedHwEncoders));
    });
}
setTimeout(detectHwAccelCapabilities, 1200);

function resolveEffectiveHwAccel() {
    const pref = String(sysSettings.hw_accel || 'auto').toLowerCase();
    if (pref === 'cpu') return 'cpu';
    if (pref === 'nvenc' && detectedHwEncoders.nvenc) return 'nvenc';
    if (pref === 'qsv' && detectedHwEncoders.qsv) return 'qsv';
    if (pref === 'vaapi' && detectedHwEncoders.vaapi) return 'vaapi';
    if (pref === 'auto') return detectedHwEncoders.recommended || 'cpu';
    return 'cpu';
}

async function sendWebhookNotification(eventType, title, bodyText, colorHex = 0x00a8e1) {
    const url = String(sysSettings.webhook_url || '').trim();
    if (!url || !/^https?:\/\//i.test(url)) return false;
    const enabledEvents = String(sysSettings.webhook_notify_events || '').split(',').map(s => s.trim()).filter(Boolean);
    if (eventType !== 'test' && enabledEvents.length > 0 && !enabledEvents.includes(eventType)) return false;
    try {
        const ssrf = await validateSafeExternalUrl(url);
        if (!ssrf.ok) {
            console.warn('[Webhook SSRF Blocked]:', ssrf.error);
            return false;
        }
        const isDiscord = /discord(?:app)?\.com\/api\/webhooks\//i.test(url);
        const payload = isDiscord
            ? {
                username: 'StreamCast',
                embeds: [{
                    title: String(title || 'StreamCast 通知').slice(0, 250),
                    description: String(bodyText || '').slice(0, 1800),
                    color: colorHex,
                    timestamp: new Date().toISOString()
                }]
            }
            : {
                text: `[StreamCast] ${title}\n${bodyText}`,
                event: eventType,
                title,
                message: bodyText,
                timestamp: new Date().toISOString()
            };
        const { resp } = await safeFetchExternal(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        }, 2);
        return resp.ok;
    } catch (e) {
        console.warn('[Webhook Warn]:', e.message);
        return false;
    }
}

securityShield = createSecurityShield({
    db,
    recordAuditLog,
    sendWebhookNotification,
    isVerifiedAdminRequest: (req) => {
        try {
            const tok = extractJwtTokenFromReq(req);
            if (!tok) return false;
            const decoded = jwt.verify(tok, SECRET_KEY);
            if (!decoded || decoded.role !== 'admin') return false;
            if (decoded.jti && revokedJtiMap.has(decoded.jti)) return false;
            return true;
        } catch (e) {
            return false;
        }
    }
});

// 管理者向け セキュリティ監視・自動ブロック制御 API
router.get('/api/admin/security/status', requireAdmin, (req, res) => {
    const shieldStatus = securityShield ? securityShield.getStatus() : { metrics: {}, activeBanCount: 0, bans: [], topThreats: [], recentEvents: [] };
    res.json({
        ...shieldStatus,
        streamGuard: getStreamGuardStats(),
        revokedTokensCount: revokedJtiMap.size,
        wsTotalConnections: typeof wss !== 'undefined' ? wss.clients.size : 0,
        database: {
            dialect: db.dialect,
            version: db.serverVersion || db.dialect,
            name: db.mysqlConfig ? db.mysqlConfig.database : 'database.sqlite'
        }
    });
});

router.post('/api/admin/security/ban', requireAdmin, (req, res) => {
    const ip = String((req.body && req.body.ip) || '').trim();
    if (!ip || ip.length > 64 || !/^[0-9a-fA-F:.]+$/.test(ip)) {
        return res.status(400).json({ error: '有効なIPアドレスを入力してください' });
    }
    const mins = Math.max(0, Math.min(525600, parseInt((req.body && req.body.durationMinutes) || '60', 10) || 0));
    const reason = String((req.body && req.body.reason) || '管理者による手動ブロック').trim().slice(0, 160);
    const entry = securityShield.banIp(ip, { reason, durationMs: mins > 0 ? mins * 60 * 1000 : 0, manual: true, req });
    if (!entry) return res.status(400).json({ error: 'ローカルループバックIPはブロックできません' });
    res.json({ message: `${ip} をブロックリストへ追加しました`, ban: entry });
});

router.delete('/api/admin/security/bans/:ip', requireAdmin, (req, res) => {
    const ip = String(req.params.ip || '').trim();
    const removed = securityShield.unbanIp(ip, req);
    res.json({ message: removed ? `${ip} のブロックを解除しました` : '対象のIPはブロックされていません', removed });
});

router.post('/api/admin/security/clear-bans', requireAdmin, (req, res) => {
    const count = securityShield.clearAllBans(req);
    res.json({ message: `${count}件のIPブロックをすべて解除しました`, count });
});

// 管理者向け データベース (MySQL / MariaDB) 自動セットアップ・移行・切り替え API
const dbMigrationJob = {
    running: false,
    step: 'idle',
    percent: 0,
    message: '',
    logs: [],
    result: null,
    error: null,
    willRestart: false,
    startedAt: null,
    finishedAt: null
};

function pushDbMigLog(msg) {
    const clean = String(msg || '').trim();
    if (!clean) return;
    const ts = new Date().toLocaleTimeString('ja-JP', { hour12: false });
    dbMigrationJob.logs.push(`[${ts}] ${clean}`);
    if (dbMigrationJob.logs.length > 60) dbMigrationJob.logs.splice(0, dbMigrationJob.logs.length - 60);
}

router.get('/api/admin/database/status', requireAdmin, (req, res) => {
    const sqlitePath = path.join(__dirname, 'database.sqlite');
    const sqliteExists = fs.existsSync(sqlitePath);
    const sqliteSizeBytes = sqliteExists ? fs.statSync(sqlitePath).size : 0;
    res.json({
        activeDialect: db.dialect || 'sqlite',
        serverVersion: db.serverVersion || '',
        database: db.mysqlConfig ? db.mysqlConfig.database : 'database.sqlite',
        mysql2Installed: isMysql2Installed(__dirname),
        sqliteExists,
        sqliteSizeBytes,
        configured: {
            client: String(process.env.DB_CLIENT || 'sqlite').toLowerCase(),
            host: process.env.MYSQL_HOST || '127.0.0.1',
            port: parseInt(process.env.MYSQL_PORT || '3306', 10) || 3306,
            user: process.env.MYSQL_USER || '',
            database: process.env.MYSQL_DATABASE || 'streamcast',
            socketPath: process.env.MYSQL_SOCKET || '',
            hasPassword: Boolean(process.env.MYSQL_PASSWORD)
        },
        job: {
            running: dbMigrationJob.running,
            step: dbMigrationJob.step,
            percent: dbMigrationJob.percent,
            message: dbMigrationJob.message,
            logs: dbMigrationJob.logs.slice(-30),
            result: dbMigrationJob.result,
            error: dbMigrationJob.error,
            willRestart: dbMigrationJob.willRestart,
            startedAt: dbMigrationJob.startedAt,
            finishedAt: dbMigrationJob.finishedAt
        }
    });
});

router.post('/api/admin/database/test', requireAdmin, async (req, res) => {
    if (dbMigrationJob.running) {
        return res.status(409).json({ error: '現在 MySQL 移行処理が進行中です。完了までお待ちください。' });
    }
    const body = req.body || {};
    const effectivePassword = (body.useSavedPassword && !body.password && process.env.MYSQL_PASSWORD)
        ? process.env.MYSQL_PASSWORD
        : (body.password !== undefined ? body.password : '');
    const valid = validateMysqlInput({ ...body, password: effectivePassword });
    if (!valid.ok) return res.status(400).json({ error: valid.error });

    try {
        const info = await testMysqlConnection(__dirname, valid.config, {
            autoInstallDriver: body.autoInstallDriver !== false,
            createDatabase: body.createDatabase !== false
        });
        res.json({
            ok: true,
            ...info,
            message: `MySQL接続成功 (${info.serverVersion} / DB: ${info.database}${info.databaseCreated ? '・新規作成済' : ''})`
        });
    } catch (err) {
        const code = err && err.code ? ` [${err.code}]` : '';
        res.status(400).json({ ok: false, error: `接続失敗${code}: ${(err && err.message) || '接続できませんでした'}` });
    }
});

router.post('/api/admin/database/migrate', requireAdmin, (req, res) => {
    if (dbMigrationJob.running) {
        return res.status(409).json({ error: 'すでに MySQL 移行ジョブが実行中です' });
    }
    const body = req.body || {};
    const effectivePassword = (body.useSavedPassword && !body.password && process.env.MYSQL_PASSWORD)
        ? process.env.MYSQL_PASSWORD
        : (body.password !== undefined ? body.password : '');
    const valid = validateMysqlInput({ ...body, password: effectivePassword });
    if (!valid.ok) return res.status(400).json({ error: valid.error });

    const cfg = valid.config;
    const migrateData = body.migrateData !== false;
    const truncate = Boolean(body.truncate);
    const autoSwitch = body.autoSwitch !== false;

    dbMigrationJob.running = true;
    dbMigrationJob.step = 'starting';
    dbMigrationJob.percent = 3;
    dbMigrationJob.message = 'MySQL 自動セットアップを開始しています...';
    dbMigrationJob.logs = [];
    dbMigrationJob.result = null;
    dbMigrationJob.error = null;
    dbMigrationJob.willRestart = false;
    dbMigrationJob.startedAt = new Date().toISOString();
    dbMigrationJob.finishedAt = null;
    pushDbMigLog(`接続先: ${cfg.socketPath || `${cfg.host}:${cfg.port}`} / DB=${cfg.database} / User=${cfg.user}`);

    res.status(202).json({
        message: 'MySQL 自動セットアップ・移行をバックグラウンドで開始しました',
        startedAt: dbMigrationJob.startedAt
    });

    (async () => {
        try {
            if (!db.isMySQL && migrateData) {
                dbMigrationJob.step = 'checkpoint';
                dbMigrationJob.percent = 5;
                dbMigrationJob.message = 'SQLite WAL データを確定中...';
                pushDbMigLog('SQLite WAL チェックポイント実行中...');
                await new Promise(r => db.exec('PRAGMA wal_checkpoint(PASSIVE);', () => r()));
            }

            const migResult = await migrateSqliteToMysql({
                rootDir: __dirname,
                mysqlCfg: cfg,
                truncate,
                skipDataCopy: !migrateData,
                onProgress: (ev) => {
                    if (ev.step) dbMigrationJob.step = ev.step;
                    if (typeof ev.percent === 'number') dbMigrationJob.percent = ev.percent;
                    if (ev.message) {
                        dbMigrationJob.message = ev.message;
                        pushDbMigLog(ev.message);
                    }
                }
            });

            if (!migResult.ok) {
                throw new Error('一部テーブルの移行件数が一致しませんでした。ログを確認してください。');
            }

            dbMigrationJob.step = 'save_env';
            dbMigrationJob.percent = 96;
            dbMigrationJob.message = '.env に MySQL 設定を保存中...';
            pushDbMigLog('.env を安全に更新しています (mode 0600)...');

            const envPatch = {
                MYSQL_HOST: cfg.host,
                MYSQL_PORT: String(cfg.port),
                MYSQL_USER: cfg.user,
                MYSQL_PASSWORD: cfg.password,
                MYSQL_DATABASE: cfg.database,
                MYSQL_CONNECTION_LIMIT: String(cfg.connectionLimit || 15),
                DB_CLIENT: autoSwitch ? 'mysql' : String(process.env.DB_CLIENT || 'sqlite')
            };
            if (cfg.socketPath) envPatch.MYSQL_SOCKET = cfg.socketPath;
            updateEnvFile(__dirname, envPatch);

            recordAuditLog(
                req,
                'db_mysql_migrated',
                cfg.database,
                `rows=${migResult.totalTarget},recovered_sub=${migResult.recoveredSubtitleCues},switch=${autoSwitch}`
            );

            dbMigrationJob.result = migResult;
            dbMigrationJob.step = 'done';
            dbMigrationJob.percent = 100;
            dbMigrationJob.willRestart = autoSwitch;
            dbMigrationJob.message = autoSwitch
                ? `移行完了 (計 ${migResult.totalTarget}件)。まもなく MySQL モードでサーバーを自動再起動します...`
                : `移行完了 (計 ${migResult.totalTarget}件)。設定を保存しました。`;
            pushDbMigLog(dbMigrationJob.message);
            dbMigrationJob.finishedAt = new Date().toISOString();
            dbMigrationJob.running = false;

            if (autoSwitch) {
                setTimeout(() => {
                    console.log('[DB Migration] Switching to MySQL via PM2 restart...');
                    db.gracefulClose(() => process.exit(0));
                }, 2500);
            }
        } catch (err) {
            const errMsg = (err && err.message) ? err.message : String(err);
            dbMigrationJob.error = errMsg;
            dbMigrationJob.step = 'error';
            dbMigrationJob.message = `エラー: ${errMsg}`;
            pushDbMigLog(`失敗: ${errMsg}`);
            dbMigrationJob.finishedAt = new Date().toISOString();
            dbMigrationJob.running = false;
            console.error('[Admin MySQL Migration Error]:', errMsg);
        }
    })();
});

router.post('/api/admin/database/switch-sqlite', requireAdmin, (req, res) => {
    if (dbMigrationJob.running) {
        return res.status(409).json({ error: '現在移行処理が進行中です' });
    }
    const sqlitePath = path.join(__dirname, 'database.sqlite');
    if (!fs.existsSync(sqlitePath)) {
        return res.status(400).json({ error: 'database.sqlite が見つからないため切り戻しできません' });
    }
    updateEnvFile(__dirname, { DB_CLIENT: 'sqlite' });
    recordAuditLog(req, 'db_switch_sqlite', 'database.sqlite', '');
    res.json({ message: 'SQLite モードへ切り替えます。数秒後にサーバーが再起動します...' });
    setTimeout(() => {
        db.gracefulClose(() => process.exit(0));
    }, 1000);
});

// グローバルダウンロードキュー (重複防止 + バックプレッシャー制御 + バッチ管理)
const globalDownloadQueue = []; // [{ job, batchId, addedAt }]
const activeDownloadWorkers = new Map(); // videoId -> { batchId, videoId, title, url, priority, startedAt, progress, phase, speed, eta, totalSize, fragment, detail, updatedAt }
const batchJobRegistry = new Map(); // batchId -> { batchId, playlistId, playlistTitle, sourceUrl, createdAt, status, total, completed, failed, cancelled, jobs: [...] }
const inFlightBatchUrls = new Map(); // normalizedUrl -> { ts, batchId, playlistId }
let downloadBackpressureReason = '';
let dlPumpScheduled = false;

function parseHumanSizeToBytes(str) {
    const m = String(str || '').trim().match(/^~?\s*([\d.]+)\s*(Ki?B|Mi?B|Gi?B|Ti?B|B)$/i);
    if (!m) return 0;
    const val = parseFloat(m[1]);
    if (!Number.isFinite(val)) return 0;
    const u = m[2].toLowerCase();
    if (u.startsWith('t')) return val * 1024 * 1024 * 1024 * 1024;
    if (u.startsWith('g')) return val * 1024 * 1024 * 1024;
    if (u.startsWith('m')) return val * 1024 * 1024;
    if (u.startsWith('k')) return val * 1024;
    return val;
}

function fmtBytesCompact(bytes) {
    const b = Number(bytes) || 0;
    if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)}GB`;
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)}MB`;
    if (b >= 1024) return `${Math.round(b / 1024)}KB`;
    return `${Math.round(b)}B`;
}

function fmtSecClock(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function fmtEtaShort(sec) {
    const s = Math.max(0, Math.ceil(Number(sec) || 0));
    if (s <= 0) return '';
    if (s < 60) return `${s}秒`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m < 60) return r > 0 ? `${m}分${r}秒` : `${m}分`;
    const h = Math.floor(m / 60);
    return `${h}時間${m % 60}分`;
}

function updateDownloadProgress(videoId, patch) {
    if (!videoId || !patch) return;
    const w = activeDownloadWorkers.get(videoId);
    if (!w) return;
    Object.assign(w, patch, { updatedAt: Date.now() });
}

function pushDownloadLog(videoId, line) {
    const w = activeDownloadWorkers.get(videoId);
    if (!w) return;
    const clean = String(line || '').trim();
    if (!clean) return;
    if (!Array.isArray(w.logs)) w.logs = [];
    const entry = `[${new Date().toISOString().slice(11, 19)}] ${clean.slice(-200)}`;
    if (w.logs[w.logs.length - 1] !== entry) {
        w.logs.push(entry);
        if (w.logs.length > 15) w.logs.shift();
    }
    w.lastLine = clean.slice(-180);
}

function getDownloadProgressSnapshot(videoId) {
    const w = activeDownloadWorkers.get(videoId);
    if (!w) return null;
    return {
        progress: typeof w.progress === 'number' ? w.progress : 0,
        phase: w.phase || '準備中',
        speed: w.speed || '',
        eta: w.eta || '',
        downloadedSize: w.downloadedSize || '',
        totalSize: w.totalSize || '',
        fragment: w.fragment || '',
        timeLabel: w.timeLabel || '',
        formatInfo: w.formatInfo || '',
        detail: w.detail || '',
        lastLine: w.lastLine || '',
        paused: pausedActiveVideoIds.has(videoId),
        updatedAt: w.updatedAt || w.startedAt
    };
}

function parseYtDlpProgressText(videoId, chunkText, state) {
    if (!videoId || !chunkText) return [];
    let combined = String(chunkText);
    if (state) {
        combined = (state.buf || '') + combined;
        const endsWithSep = /[\r\n]$/.test(combined);
        const parts = combined.split(/[\r\n]+/);
        state.buf = endsWithSep ? '' : (parts.pop() || '').slice(-512);
        var lines = parts.map(s => s.trim()).filter(Boolean);
    } else {
        var lines = combined.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
    }
    const loggableLines = [];
    for (const line of lines) {
        const mPct = line.match(/^\[download\]\s+(\d+(?:\.\d+)?)%/i);
        if (mPct) {
            const rawPct = parseFloat(mPct[1]);
            const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, Math.round(rawPct * 10) / 10)) : 0;
            const mSize = line.match(/\bof\s+(~?\s*[\d.]+\s*[KMGTP]?i?B)/i);
            const mSpeed = line.match(/\bat\s+([\d.]+\s*[KMGTP]?i?B\/s)/i);
            const mEta = line.match(/\bETA\s+(\d{1,2}:\d{2}(?::\d{2})?)/i);
            const mFrag = line.match(/\(frag\s+(\d+\/\d+)\)/i);
            const totalSizeStr = mSize ? mSize[1].replace(/^~\s*/, '~').replace(/\s+/g, '') : '';
            const totalBytes = totalSizeStr ? parseHumanSizeToBytes(totalSizeStr) : 0;
            const dlSizeStr = totalBytes > 0 ? fmtBytesCompact(totalBytes * (pct / 100)) : '';
            const phase = state && state.isSubtitle
                ? '字幕取得中'
                : (state && state.streamLabel ? `ダウンロード中 (${state.streamLabel})` : 'ダウンロード中');
            updateDownloadProgress(videoId, {
                progress: pct,
                phase,
                speed: mSpeed ? mSpeed[1].replace(/\s+/g, '') : '',
                eta: mEta ? mEta[1] : '',
                downloadedSize: dlSizeStr,
                totalSize: totalSizeStr,
                fragment: mFrag ? mFrag[1] : '',
                detail: ''
            });
            const now = Date.now();
            const lastLogPct = (state && typeof state.lastLogPct === 'number') ? state.lastLogPct : -10;
            const lastLogTs = (state && state.lastLogTs) || 0;
            if (pct >= 100 || Math.abs(pct - lastLogPct) >= 10 || (now - lastLogTs) >= 10000) {
                if (state) { state.lastLogPct = pct; state.lastLogTs = now; }
                pushDownloadLog(videoId, line);
                loggableLines.push(line);
            }
            continue;
        }
        // サイズ不明の直接ストリームDL ([download]   45.20MiB at    3.40MiB/s (00:13))
        const mUnknownSize = line.match(/^\[download\]\s+([\d.]+\s*[KMGTP]?i?B)\s+at\s+([\d.]+\s*[KMGTP]?i?B\/s)/i);
        if (mUnknownSize) {
            updateDownloadProgress(videoId, {
                phase: state && state.streamLabel ? `ダウンロード中 (${state.streamLabel})` : 'ダウンロード中',
                downloadedSize: mUnknownSize[1].replace(/\s+/g, ''),
                speed: mUnknownSize[2].replace(/\s+/g, ''),
                detail: '合計サイズ未通知のため逐次取得中'
            });
            continue;
        }
        const mFragOnly = line.match(/\(frag\s+(\d+)\/(\d+)\)/i) || line.match(/fragment\s+(\d+)\s+(?:of|\/)\s+(\d+)/i);
        if (mFragOnly) {
            const cur = parseInt(mFragOnly[1], 10);
            const tot = parseInt(mFragOnly[2], 10);
            if (tot > 0) {
                const pct = Math.max(0, Math.min(100, Math.round((cur / tot) * 1000) / 10));
                updateDownloadProgress(videoId, { progress: pct, phase: 'ダウンロード中', fragment: `${cur}/${tot}` });
            }
        }
        const mFmt = line.match(/Downloading\s+\d+\s+format\(s\):\s*([^\s]+)/i);
        if (mFmt) {
            updateDownloadProgress(videoId, { phase: 'ダウンロード開始中', formatInfo: mFmt[1], detail: `フォーマット ${mFmt[1]}` });
        } else if (/^\[download\]\s+Destination:/i.test(line)) {
            const isSub = /\.(vtt|srt|ass|ttml|json|jpg|jpeg|webp|png)$/i.test(line);
            if (state) {
                state.isSubtitle = isSub;
                if (!isSub) {
                    state.streamCount = (state.streamCount || 0) + 1;
                    if (/\.(m4a|opus|mp3|aac|ogg)(\b|$)|\.f(140|249|250|251)\./i.test(line)) state.streamLabel = '音声';
                    else if (state.streamCount === 1) state.streamLabel = '映像';
                    else if (state.streamCount === 2) state.streamLabel = '音声';
                    else state.streamLabel = `ストリーム${state.streamCount}`;
                }
            }
            updateDownloadProgress(videoId, {
                progress: isSub ? (activeDownloadWorkers.get(videoId)?.progress || 0) : 0,
                phase: isSub ? '字幕・情報取得中' : (state && state.streamLabel ? `ダウンロード中 (${state.streamLabel})` : 'ダウンロード中'),
                detail: ''
            });
        } else if (/^\[(Merger|FixupM3u8|FixupMP4|VideoRemuxer|MoveFiles)\]/i.test(line)) {
            updateDownloadProgress(videoId, { progress: 99, phase: '映像・音声結合中', speed: '', eta: '', detail: 'ダウンロード済みファイルをMP4へ結合しています...' });
        } else if (/^\[ThumbnailsConvertor\]|^\[info\]\s+Writing/i.test(line)) {
            updateDownloadProgress(videoId, { phase: '情報・サムネイル取得中' });
        } else if (/^\[info\]\s+Downloading subtitles:/i.test(line)) {
            updateDownloadProgress(videoId, { phase: '字幕取得中', detail: line.replace(/^\[info\]\s*/i, '') });
        } else if (/^\[download\]\s+Sleeping\s+([\d.]+)/i.test(line)) {
            updateDownloadProgress(videoId, { detail: 'レート制限回避のため待機中...' });
        } else if (/^\[(youtube|AbemaTV|TVer|niconico|generic|info)\]/i.test(line)) {
            const w = activeDownloadWorkers.get(videoId);
            if (w && (!w.progress || w.progress === 0)) {
                updateDownloadProgress(videoId, { phase: '動画情報を解析中', detail: line.replace(/^\[[^\]]+\]\s*/, '').slice(0, 80) });
            }
        } else if (/Retrying\s*\(\d+\/\d+\)/i.test(line)) {
            updateDownloadProgress(videoId, { detail: '通信エラーのため再試行中...' });
        }
        pushDownloadLog(videoId, line);
        loggableLines.push(line);
    }
    return loggableLines;
}

function parseFfmpegDownloadProgress(videoId, chunkText, state) {
    if (!videoId || !chunkText) return;
    const text = String(chunkText);
    const mDur = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (mDur && state) {
        state.totalSec = parseInt(mDur[1], 10) * 3600 + parseInt(mDur[2], 10) * 60 + parseFloat(mDur[3]);
    }
    const mTime = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (mTime) {
        const curSec = parseInt(mTime[1], 10) * 3600 + parseInt(mTime[2], 10) * 60 + parseFloat(mTime[3]);
        const mSpeed = text.match(/speed=\s*([^\s]+)/);
        const mSize = text.match(/size=\s*(\d+\s*[KMG]?i?B)/i);
        const speedStr = mSpeed ? mSpeed[1] : '';
        const speedNum = parseFloat(speedStr.replace(/x$/i, '')) || 0;
        const totalSec = (state && state.totalSec) || 0;
        const etaSec = (totalSec > curSec && speedNum > 0.05) ? Math.ceil((totalSec - curSec) / speedNum) : 0;
        const patch = {
            phase: 'ストリーム取得中',
            speed: speedStr,
            downloadedSize: mSize ? mSize[1].replace(/\s+/g, '') : '',
            timeLabel: totalSec > 0 ? `${fmtSecClock(curSec)} / ${fmtSecClock(totalSec)}` : fmtSecClock(curSec),
            eta: etaSec > 0 ? fmtEtaShort(etaSec) : ''
        };
        if (totalSec > 0) {
            patch.progress = Math.max(0, Math.min(99, Math.round((curSec / totalSec) * 1000) / 10));
        }
        updateDownloadProgress(videoId, patch);
    }
}

function getLocalFreeDiskGb() {
    try {
        if (typeof fs.statfsSync === 'function') {
            const st = fs.statfsSync(safeJoin(__dirname, 'uploads'));
            return (Number(st.bavail) * Number(st.bsize)) / (1024 * 1024 * 1024);
        }
    } catch (e) {}
    return 999;
}

// ABEMA 等のレート制限 (HTTP 429) 防止用スロットリング状態 & エラー分類ヘルパー
let abemaCooldownUntilMs = 0;
let lastAbemaDownloadStartAt = 0;

function isAbemaTargetUrl(u) {
    return /abema\.tv/i.test(String(u || ''));
}

function isRateLimit429Error(text) {
    const s = String(text || '');
    return /HTTP Error 429|Too Many Requests|429 Client Error|rate[- ]?limit(?:ed)?|レート制限/i.test(s);
}

function isPremiumOnlyDownloadError(text) {
    const s = String(text || '');
    if (!s || isRateLimit429Error(s)) return false;
    return (
        /abema\s*premium/i.test(s) ||
        /(?:only )?available (?:for|to)[^.\n]*(?:premium|subscriber|member)/i.test(s) ||
        /this (?:video|content|episode) is (?:for premium users only|only available|not available for free|available to[^.\n]*members)/i.test(s) ||
        /this (?:video|content|episode) requires (?:payment|a? ?premium|subscription)/i.test(s) ||
        /join this channel to get access/i.test(s) ||
        /(?:members-only|premium[- ]only|premium content|paid content|paid video|subscription required|youtube premium)/i.test(s) ||
        /プレミアム(?:会員)?限定|有料(?:会員)?限定|メンバー限定|購入が必要|レンタル専用/i.test(s)
    );
}

function scheduleDownloadQueuePump(delayMs = 0) {
    if (dlPumpScheduled) return;
    dlPumpScheduled = true;
    setTimeout(() => {
        dlPumpScheduled = false;
        pumpGlobalDownloadQueue();
    }, delayMs);
}

function pumpGlobalDownloadQueue() {
    if (queueControlState.downloadsPaused) return;
    const maxDl = Math.max(1, Math.min(8, Number(sysSettings.max_concurrent_downloads || 2)));
    const maxQueuedTc = Math.max(1, Number(sysSettings.max_queued_transcodes_before_dl_pause || 6));
    const minFreeGb = Math.max(1, Number(sysSettings.min_free_disk_gb_for_dl || 5));

    while (activeDownloadWorkers.size < maxDl && globalDownloadQueue.length > 0) {
        // ABEMA は同一IPからの並列・連続アクセスで HTTP 429 を返しやすいため、同時に1本のみ・間隔を空けて実行する
        let activeAbemaCount = 0;
        for (const w of activeDownloadWorkers.values()) {
            if (w && isAbemaTargetUrl(w.url)) activeAbemaCount++;
        }
        const nowMs = Date.now();
        const abemaMinGapMs = 5000;
        const abemaGapRemain = (lastAbemaDownloadStartAt > 0) ? Math.max(0, (lastAbemaDownloadStartAt + abemaMinGapMs) - nowMs) : 0;
        const abemaCoolRemain = Math.max(0, abemaCooldownUntilMs - nowMs);
        const abemaBlockedWaitMs = activeAbemaCount >= 1 ? 3000 : Math.max(abemaCoolRemain, abemaGapRemain);

        const nextIdx = globalDownloadQueue.findIndex(x => {
            if (!x || !x.job || x.paused) return false;
            const u = x.job.trimmedUrl || x.job.rawTrimmedUrl || '';
            if (isAbemaTargetUrl(u) && abemaBlockedWaitMs > 0) return false;
            return true;
        });
        if (nextIdx < 0) {
            if (abemaBlockedWaitMs > 0 && globalDownloadQueue.some(x => x && x.job && !x.paused && isAbemaTargetUrl(x.job.trimmedUrl || x.job.rawTrimmedUrl || ''))) {
                const retryDelay = Math.max(1000, abemaBlockedWaitMs + Math.floor(Math.random() * 1200));
                downloadBackpressureReason = abemaCoolRemain > 0
                    ? `ABEMA レート制限回避のためクールダウン中 (残り約${Math.ceil(abemaCoolRemain / 1000)}秒)`
                    : 'ABEMA 429防止のため1本ずつ間隔を空けて実行中';
                scheduleDownloadQueuePump(retryDelay);
            }
            break;
        }

        // バックプレッシャー判定: 変換キューが溜まりすぎ or 空き容量不足なら一時待機
        if (transcodeQueue.length >= maxQueuedTc) {
            downloadBackpressureReason = `変換待ちが${transcodeQueue.length}件のため一時待機中 (上限${maxQueuedTc}件)`;
            scheduleDownloadQueuePump(4000);
            return;
        }
        const freeGb = getLocalFreeDiskGb();
        if (freeGb < minFreeGb) {
            downloadBackpressureReason = `ディスク空き容量が ${freeGb.toFixed(1)}GB のため一時停止中 (下限${minFreeGb}GB)`;
            scheduleDownloadQueuePump(10000);
            return;
        }
        downloadBackpressureReason = '';

        const item = globalDownloadQueue.splice(nextIdx, 1)[0];
        if (!item || !item.job) continue;
        const { job, batchId } = item;
        const batch = batchId ? batchJobRegistry.get(batchId) : null;
        if (batch && batch.cancelled) continue;

        const jobUrl = job.trimmedUrl || job.rawTrimmedUrl || '';
        if (isAbemaTargetUrl(jobUrl)) {
            lastAbemaDownloadStartAt = Date.now();
        }

        activeDownloadWorkers.set(job.videoId, {
            batchId: batchId || null,
            videoId: job.videoId,
            title: job.defaultTitle || job.title || job.videoId,
            url: jobUrl,
            priority: item.priority || 0,
            progress: 0,
            phase: '開始中',
            speed: '',
            eta: '',
            downloadedSize: '',
            totalSize: '',
            fragment: '',
            timeLabel: '',
            formatInfo: '',
            detail: '',
            lastLine: '',
            logs: [],
            startedAt: Date.now(),
            updatedAt: Date.now()
        });

        startSingleWebDownloadTask({ ...job, _batchId: batchId || null })
            .then((res) => {
                if (batch) {
                    if (res && res.skipped) batch.skipped = (batch.skipped || 0) + 1;
                    else if (res && res.ok) batch.completed++;
                    else batch.failed++;
                    const doneCount = batch.completed + batch.failed + (batch.skipped || 0);
                    if (doneCount >= batch.total && batch.status === 'running') {
                        batch.status = batch.failed > 0 ? 'completed_with_errors' : 'completed';
                        batch.finishedAt = Date.now();
                        const skipPart = (batch.skipped || 0) > 0 ? ` / プレミアム限定スキップ: ${batch.skipped}本` : '';
                        sendWebhookNotification(
                            'batch_done',
                            `一括ダウンロード完了: ${batch.playlistTitle}`,
                            `成功: ${batch.completed}本${skipPart} / 失敗: ${batch.failed}本 (合計 ${batch.total}本)`,
                            batch.failed > 0 ? 0xf59e0b : 0x10b981
                        );
                    }
                }
            })
            .catch(() => {
                if (batch) batch.failed++;
            })
            .finally(() => {
                activeDownloadWorkers.delete(job.videoId);
                scheduleDownloadQueuePump(isAbemaTargetUrl(jobUrl) ? 2500 : 300);
            });
    }
    if (globalDownloadQueue.length === 0) downloadBackpressureReason = '';
}

function enqueueGlobalDownload(job, batchId = null, priority = 0) {
    if (!job || !job.videoId) return;
    if (activeDownloadWorkers.has(job.videoId) || globalDownloadQueue.some(q => q.job.videoId === job.videoId)) return;
    globalDownloadQueue.push({ job, batchId, priority: Number(priority) || 0, paused: false, addedAt: Date.now() });
    globalDownloadQueue.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    scheduleDownloadQueuePump(50);
}

function loadSystemSettings(cb) {
    db.all("SELECT `key`, value FROM system_settings", [], (err, rows) => {
        if (!err && rows) {
            rows.forEach(r => {
                if (Object.prototype.hasOwnProperty.call(sysSettings, r.key)) {
                    if (STRING_SYS_KEYS.has(r.key)) {
                        const rawVal = String(r.value || '');
                        if (r.key === 'remote_storage_token') {
                            const plain = decryptSecret(rawVal);
                            sysSettings[r.key] = plain;
                            if (plain && !rawVal.startsWith('enc:v1:')) {
                                db.run("UPDATE system_settings SET value = ? WHERE `key` = ?", [encryptSecret(plain), r.key], () => {});
                            }
                        } else {
                            sysSettings[r.key] = rawVal;
                        }
                    } else {
                        const parsed = parseInt(r.value, 10);
                        sysSettings[r.key] = isNaN(parsed) ? r.value : parsed;
                    }
                }
            });
        }
        if (cb) cb(sysSettings);
    });
}
setTimeout(loadSystemSettings, 800);

// リアルタイムCPU使用率サンプラー (2秒間隔)
let prevCpuInfo = os.cpus();
let currentCpuPercent = 0;
setInterval(() => {
    const cur = os.cpus();
    let idleDiff = 0;
    let totalDiff = 0;
    for (let i = 0; i < cur.length; i++) {
        const p = prevCpuInfo[i] ? prevCpuInfo[i].times : cur[i].times;
        const c = cur[i].times;
        const pTotal = p.user + p.nice + p.sys + p.idle + p.irq;
        const cTotal = c.user + c.nice + c.sys + c.idle + c.irq;
        idleDiff += Math.max(0, c.idle - p.idle);
        totalDiff += Math.max(0, cTotal - pTotal);
    }
    prevCpuInfo = cur;
    if (totalDiff > 0) {
        currentCpuPercent = Math.min(100, Math.max(0, Math.round((1 - idleDiff / totalDiff) * 1000) / 10));
    }
}, 2000);

const transcodeQueue = [];
const activeTranscodeWorkers = new Map(); // videoId -> { startedAt }
const ONDEMAND_WINDOW_SEGS = 4; // 1回に変換するウィンドウ長 (4セグメント = 約16秒)
const activeOndemandJobs = new Map(); // `${videoId}_${qName}_${windowStart}` -> { videoId, qName, windowStart, cmd, cancelled, promise }

router.get('/api/admin/server-stats', requireAdmin, (req, res) => {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const memPercent = totalMem > 0 ? Math.round((usedMem / totalMem) * 1000) / 10 : 0;
    res.json({
        cpu_percent: currentCpuPercent,
        mem_used_bytes: usedMem,
        mem_total_bytes: totalMem,
        mem_percent: memPercent,
        loadavg: os.loadavg().map(n => Math.round(n * 100) / 100),
        cpu_cores: os.cpus().length,
        uptime_seconds: Math.floor(os.uptime()),
        active_transcodes: activeTranscodeWorkers.size,
        active_video_ids: Array.from(activeTranscodeWorkers.keys()),
        queued_transcodes: transcodeQueue.length,
        active_ondemand_jobs: activeOndemandJobs.size,
        active_downloads: activeDownloadWorkers.size,
        queued_downloads: globalDownloadQueue.length,
        download_backpressure: downloadBackpressureReason || null,
        hw_encoders: detectedHwEncoders,
        effective_hw_accel: resolveEffectiveHwAccel(),
        local_free_gb: Math.round(getLocalFreeDiskGb() * 10) / 10,
        database: {
            dialect: db.dialect,
            version: db.serverVersion || db.dialect,
            name: db.mysqlConfig ? db.mysqlConfig.database : 'database.sqlite'
        }
    });
});

router.get('/api/admin/system-settings', requireAdmin, (req, res) => {
    loadSystemSettings(() => res.json(sysSettings));
});

router.put('/api/admin/system-settings', requireAdmin, (req, res) => {
    const body = req.body || {};
    const validKeys = Object.keys(sysSettings);
    const stmt = db.prepare("INSERT OR REPLACE INTO system_settings (`key`, value) VALUES (?, ?)");
    db.serialize(() => {
        validKeys.forEach(k => {
            if (body[k] !== undefined) {
                if (STRING_SYS_KEYS.has(k)) {
                    let sVal = String(body[k] || '').trim();
                    if (k === 'remote_storage_url' || k === 'webhook_url') sVal = sVal.replace(/\/+$/, '');
                    if (k === 'remote_storage_mode' && !['threshold', 'always', 'manual'].includes(sVal)) sVal = 'threshold';
                    if (k === 'remote_compute_policy' && !['balanced', 'prefer_remote', 'overflow_only'].includes(sVal)) sVal = 'balanced';
                    if (k === 'hw_accel' && !['auto', 'cpu', 'nvenc', 'qsv', 'vaapi'].includes(sVal)) sVal = 'auto';
                    if (k === 'hls_codec' && !['h264', 'hevc'].includes(sVal)) sVal = 'h264';
                    if (k === 'default_register_role' && !['viewer', 'uploader'].includes(sVal)) sVal = 'uploader';
                    sysSettings[k] = sVal;
                    const dbVal = (k === 'remote_storage_token' && sVal) ? encryptSecret(sVal) : sVal;
                    stmt.run([k, dbVal]);
                } else {
                    let val = parseInt(body[k], 10);
                    if (isNaN(val)) val = 0;
                    if (k === 'max_concurrent_transcodes') val = Math.max(1, Math.min(16, val));
                    if (k === 'max_concurrent_downloads') val = Math.max(1, Math.min(8, val));
                    if (k === 'max_queued_transcodes_before_dl_pause') val = Math.max(1, Math.min(100, val));
                    if (k === 'min_free_disk_gb_for_dl') val = Math.max(1, Math.min(500, val));
                    if (k === 'ffmpeg_threads') val = Math.max(0, Math.min(64, val));
                    if (k === 'cpu_throttle_threshold') val = Math.max(20, Math.min(100, val));
                    if (k === 'hls_segment_time') val = Math.max(2, Math.min(10, val));
                    if (k === 'ondemand_enabled' || k === 'keep_original' || k === 'remote_storage_enabled' || k === 'generate_seek_sprites' || k === 'loudnorm_enabled' || k === 'remote_compute_enabled' || k === 'remote_compute_transcode' || k === 'remote_compute_whisper' || k === 'remote_compute_ondemand' || k === 'google_oauth_allow_register' || k === 'pw_reset_admin_force_enabled' || k === 'pw_reset_backup_code_enabled' || k === 'pw_reset_passkey_google_enabled') val = val ? 1 : 0;
                    if (k === 'remote_compute_max_transcodes') val = Math.max(1, Math.min(8, val));
                    if (k === 'remote_compute_cpu_threshold') val = Math.max(10, Math.min(100, val));
                    if (k === 'remote_cache_max_gb') val = Math.max(0, Math.min(500, val));
                    if (k === 'ondemand_preload_minutes') val = Math.max(0, Math.min(30, val));
                    if (k === 'ondemand_auto_purge_days') val = Math.max(0, Math.min(3650, val));
                    if (k === 'ondemand_auto_purge_max_views') val = Math.max(0, Math.min(1000000, val));
                    if (k === 'auto_cleanup_temp_hours') val = Math.max(0, Math.min(720, val));
                    if (k === 'remote_storage_auto_offload_gb') val = Math.max(1, Math.min(10000, val));
                    sysSettings[k] = val;
                    stmt.run([k, String(val)]);
                }
            }
        });
        stmt.finalize(() => {
            if (typeof refreshRemoteComputeHealth === 'function') {
                refreshRemoteComputeHealth(true).then(() => {
                    setImmediate(processTranscodeQueue);
                    setImmediate(drainWhisperQueue);
                }).catch(() => {});
            }
            setImmediate(processTranscodeQueue);
            setImmediate(drainWhisperQueue);
            scheduleDownloadQueuePump(100);
            recordAuditLog(req, 'system_settings_updated', 'system_settings', Object.keys(body).join(','));
            res.json({ message: 'サーバー最適化設定を更新しました', settings: sysSettings });
        });
    });
});

// Webhook テスト送信 API
router.post('/api/admin/webhook/test', requireAdmin, async (req, res) => {
    const ok = await sendWebhookNotification('test', 'テスト通知', 'StreamCast からの Webhook 接続テストが成功しました。', 0x00a8e1);
    if (ok) return res.json({ message: 'Webhook テスト通知を送信しました' });
    res.status(400).json({ error: 'Webhook 送信に失敗しました。URLを確認してください。' });
});

// グローバルダウンロードキュー & バッチ管理 API
router.get('/api/admin/downloads', requireAdmin, (req, res) => {
    const batches = Array.from(batchJobRegistry.values())
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 30)
        .map(b => ({
            batchId: b.batchId,
            playlistId: b.playlistId,
            playlistTitle: b.playlistTitle,
            sourceUrl: b.sourceUrl,
            createdAt: b.createdAt,
            finishedAt: b.finishedAt || null,
            status: b.status,
            cancelled: Boolean(b.cancelled),
            total: b.total,
            completed: b.completed,
            failed: b.failed
        }));
    res.json({
        active: Array.from(activeDownloadWorkers.values()),
        queued: globalDownloadQueue.map(q => ({
            videoId: q.job.videoId,
            title: q.job.defaultTitle || q.job.title || q.job.videoId,
            url: q.job.trimmedUrl || q.job.rawTrimmedUrl || '',
            batchId: q.batchId,
            addedAt: q.addedAt
        })),
        backpressure: downloadBackpressureReason || null,
        batches
    });
});

router.post('/api/admin/downloads/cancel/:videoId', requireAdmin, (req, res) => {
    const vid = req.params.videoId;
    killActiveProcessesForVideo(vid);
    activeDownloadWorkers.delete(vid);
    db.run("UPDATE videos SET status = 'error', description = '管理者によりダウンロードをキャンセルしました' WHERE id = ? AND status = 'downloading'", [vid]);
    scheduleDownloadQueuePump(200);
    res.json({ message: 'ダウンロードをキャンセルしました' });
});

// ダウンロードエラー動画の一括再試行 (全エラー対象または videoIds 指定)
router.post('/api/admin/downloads/retry-errors', requireUploader, async (req, res) => {
    try {
        const isAdmin = req.user && req.user.role === 'admin';
        const reqIds = Array.isArray(req.body && req.body.videoIds)
            ? req.body.videoIds.map(x => String(x || '').trim()).filter(Boolean).slice(0, 200)
            : [];

        let sql = "SELECT id, title, description, tags, source_url, transcode_mode, uploader_id FROM videos WHERE status = 'error' AND source_url IS NOT NULL AND TRIM(source_url) != ''";
        const params = [];
        if (!isAdmin) {
            sql += " AND uploader_id = ?";
            params.push(req.user.id);
        }
        if (reqIds.length > 0) {
            sql += ` AND id IN (${reqIds.map(() => '?').join(',')})`;
            params.push(...reqIds);
        }
        sql += " ORDER BY created_at ASC LIMIT 200";

        const rows = await new Promise(r => db.all(sql, params, (e, rs) => r(rs || [])));
        if (!rows || rows.length === 0) {
            return res.status(400).json({ error: '再試行できるダウンロードエラー動画がありません' });
        }

        const tempDir = safeJoin(__dirname, 'uploads', 'temp');
        const retriedIds = [];
        for (const v of rows) {
            const rawTrimmedUrl = String(v.source_url || '').trim();
            if (!/^https?:\/\/\S+/i.test(rawTrimmedUrl)) continue;
            if (activeDownloadWorkers.has(v.id)) continue;

            // 壊れた一時ファイル・.part-Frag*・.ytdl を完全掃除してからクリーン再試行
            try {
                if (fs.existsSync(tempDir)) {
                    fs.readdirSync(tempDir).forEach(fn => {
                        if (fn.startsWith(v.id) && (fn.includes('.part') || fn.endsWith('.ytdl') || fn.endsWith('.info.json'))) {
                            try { fs.unlinkSync(safeJoin(tempDir, fn)); } catch (e) {}
                        }
                    });
                }
            } catch (e) {}

            const specialNorm = normalizeSpecialVideoUrl(rawTrimmedUrl);
            const trimmedUrl = specialNorm ? specialNorm.url : rawTrimmedUrl;
            const isYouTube = /youtube\.com|youtu\.be|ymusicapp\.com/i.test(trimmedUrl);
            const isTVer = /tver\.jp/i.test(trimmedUrl);
            const isAbema = /abema\.tv/i.test(trimmedUrl);
            const isNico = /nicovideo\.jp|nico\.ms/i.test(trimmedUrl);
            const isDirectStreamUrl = /\.(m3u8|mpd|mp4|m4v|webm|mov|mkv|flv|ts)(\?|$|#)/i.test(trimmedUrl);
            let platform = 'WEB';
            if (isYouTube) platform = 'YouTube';
            else if (isTVer) platform = 'TVer';
            else if (isAbema) platform = 'ABEMA';
            else if (isNico) platform = 'ニコニコ動画';
            else if (isDirectStreamUrl) platform = 'HLS/Stream';

            const cleanTitle = (v.title && !/^エラー\s*\|/i.test(String(v.title).trim())) ? String(v.title).trim() : '';
            const rawDesc = String(v.description || '');
            const cleanDesc = /^(\[DLエラー\]|\[ストリーム取得エラー\]|起動エラー:|エラー:|管理者によりダウンロードをキャンセル|バッチキャンセル)/.test(rawDesc.trim()) ? '' : rawDesc;
            const requestedMode = v.transcode_mode === 'ondemand'
                ? 'ondemand'
                : (v.transcode_mode === 'pre' ? 'pre' : (sysSettings.ondemand_enabled === 1 ? 'ondemand' : 'pre'));
            const outputDir = safeJoin(__dirname, 'uploads', v.id);
            initVideoDirs(outputDir);

            await new Promise(resolve => {
                db.run(
                    "UPDATE videos SET status = 'downloading', title = COALESCE(NULLIF(?, ''), ?), description = ? WHERE id = ?",
                    [cleanTitle, `${platform}ダウンロード`, cleanDesc, v.id],
                    () => resolve()
                );
            });

            enqueueGlobalDownload({
                videoId: v.id,
                rawTrimmedUrl,
                trimmedUrl,
                platform,
                specialNorm,
                quality: 'best',
                customReferer: '',
                title: cleanTitle,
                description: cleanDesc,
                tagStr: v.tags || '',
                requestedMode,
                defaultTitle: cleanTitle || `${platform}ダウンロード`,
                outputDir
            });
            retriedIds.push(v.id);
        }

        if (retriedIds.length === 0) {
            return res.status(400).json({ error: '再試行可能なエラー動画がありませんでした（すでに実行中の可能性があります）' });
        }

        recordAuditLog(req, 'downloads_bulk_retry', `${retriedIds.length} videos`, retriedIds.slice(0, 10).join(','));
        res.json({
            message: `${retriedIds.length}件のエラー動画を再ダウンロードキューに追加しました`,
            count: retriedIds.length,
            videoIds: retriedIds
        });
    } catch (e) {
        res.status(500).json({ error: '再試行エラー: ' + e.message });
    }
});

// ==========================================
// 統合サーバー処理モニター & 優先順位・一時停止制御 API
// ==========================================
router.get('/api/admin/tasks', requireAdmin, async (req, res) => {
    try {
        const dlActive = Array.from(activeDownloadWorkers.values()).map(w => ({
            id: w.videoId,
            title: w.title || w.videoId,
            url: w.url || '',
            batchId: w.batchId || null,
            priority: w.priority || 0,
            paused: pausedActiveVideoIds.has(w.videoId),
            progress: typeof w.progress === 'number' ? w.progress : 0,
            phase: w.phase || 'ダウンロード中',
            speed: w.speed || '',
            eta: w.eta || '',
            downloadedSize: w.downloadedSize || '',
            totalSize: w.totalSize || '',
            fragment: w.fragment || '',
            timeLabel: w.timeLabel || '',
            formatInfo: w.formatInfo || '',
            detail: w.detail || '',
            lastLine: w.lastLine || '',
            logs: Array.isArray(w.logs) ? w.logs.slice(-10) : [],
            startedAt: w.startedAt,
            updatedAt: w.updatedAt || w.startedAt
        }));
        const dlQueued = globalDownloadQueue.map((q, idx) => ({
            id: q.job.videoId,
            title: q.job.defaultTitle || q.job.title || q.job.videoId,
            url: q.job.trimmedUrl || q.job.rawTrimmedUrl || '',
            batchId: q.batchId || null,
            priority: q.priority || 0,
            paused: Boolean(q.paused),
            position: idx + 1,
            addedAt: q.addedAt
        }));

        const tcActiveIds = Array.from(activeTranscodeWorkers.keys());
        const tcQueuedIds = transcodeQueue.map(j => j.videoId);
        const whisperRaw = listWhisperTranscribeJobs();
        const introRaw = listIntroDetectJobs();
        const transferRaw = Array.from(remoteTransferStatus.values());

        // タイトル・変換進捗を一括解決
        const allVids = [...new Set([
            ...dlActive.map(x => x.id),
            ...dlQueued.map(x => x.id),
            ...tcActiveIds,
            ...tcQueuedIds,
            ...whisperRaw.map(x => x.videoId)
        ].filter(Boolean))];
        const vMap = new Map();
        const encMap = new Map();
        if (allVids.length > 0) {
            const ph = allVids.map(() => '?').join(',');
            const [vRows, eRows] = await Promise.all([
                new Promise(r => db.all(`SELECT id, title, status, transcode_mode FROM videos WHERE id IN (${ph})`, allVids, (e, rs) => r(rs || []))),
                new Promise(r => db.all(`SELECT video_id, quality, status, progress FROM encoding_status WHERE video_id IN (${ph})`, allVids, (e, rs) => r(rs || [])))
            ]);
            vRows.forEach(r => vMap.set(r.id, r));
            eRows.forEach(r => {
                if (!encMap.has(r.video_id)) encMap.set(r.video_id, []);
                encMap.get(r.video_id).push(r);
            });
        }

        const plIds = [...new Set(introRaw.map(j => j.playlistId).filter(Boolean))];
        const plMap = new Map();
        if (plIds.length > 0) {
            const ph = plIds.map(() => '?').join(',');
            const pRows = await new Promise(r => db.all(`SELECT id, title FROM playlists WHERE id IN (${ph})`, plIds, (e, rs) => r(rs || [])));
            pRows.forEach(r => plMap.set(r.id, r.title));
        }

        const enrichTitle = (id, fb) => (vMap.get(id) && vMap.get(id).title) || fb || id;
        dlActive.forEach(x => { x.title = enrichTitle(x.id, x.title); });
        dlQueued.forEach(x => { x.title = enrichTitle(x.id, x.title); });

        const tcActive = Array.from(activeTranscodeWorkers.entries()).map(([vid, info]) => {
            const encs = encMap.get(vid) || [];
            const vRow = vMap.get(vid);
            const tcMode = (vRow && vRow.transcode_mode) || (info.jobSpec && info.jobSpec.ondemandInit ? 'ondemand' : 'pre');
            const activeEncs = encs.filter(e => e.status !== 'ondemand');
            const avgPct = activeEncs.length > 0
                ? Math.round(activeEncs.reduce((acc, e) => acc + (e.status === 'ready' ? 100 : (Number(e.progress) || 0)), 0) / activeEncs.length)
                : Math.max(0, Math.min(100, Math.round(Number(info.stageProgress ?? info.remoteProgress) || 0)));
            return {
                id: vid,
                title: enrichTitle(vid, vid),
                priority: info.priority || 0,
                paused: pausedActiveVideoIds.has(vid),
                transcodeMode: tcMode,
                progress: avgPct,
                encodings: encs,
                startedAt: info.startedAt,
                node: info.node || 'local',
                nodeName: info.nodeName || 'メイン',
                targetNode: info.targetNode || 'auto',
                hwUsed: info.hwUsed || 'cpu',
                stage: info.stage || '',
                stageDetail: info.stageDetail || '',
                stageProgress: typeof info.stageProgress === 'number' ? info.stageProgress : 0,
                currentQuality: info.currentQuality || null,
                speed: info.speed || '',
                currentSec: Number(info.currentSec) || 0,
                totalSec: Number(info.totalSec) || 0,
                etaSec: Number(info.etaSec) || 0,
                remoteJobId: info.remoteJobId || null
            };
        });
        const tcQueued = transcodeQueue.map((j, idx) => ({
            id: j.videoId,
            title: enrichTitle(j.videoId, j.videoId),
            priority: j.priority || 0,
            paused: Boolean(j.paused),
            ondemandInit: Boolean(j.ondemandInit),
            targetNode: j.targetNode || 'auto',
            position: idx + 1,
            addedAt: j.addedAt || Date.now()
        }));

        const whisperJobs = whisperRaw.map(j => ({
            ...j,
            title: enrichTitle(j.videoId, j.videoId),
            priority: j.priority || 0,
            paused: Boolean(j.paused)
        }));
        const introJobs = introRaw.map(j => ({
            ...j,
            playlistTitle: plMap.get(j.playlistId) || j.playlistId
        }));

        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const memUsedPct = totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 100) : 0;

        const wActiveCnt = whisperJobs.filter(j => j.status === 'running').length;
        const wQueuedCnt = whisperJobs.filter(j => j.status === 'queued').length;
        const introActiveCnt = introJobs.filter(j => j.status === 'running').length;
        const transferActiveCnt = transferRaw.filter(t => t.status === 'transferring' || t.status === 'running').length;

        const dlBatches = Array.from(batchJobRegistry.values())
            .filter(b => b && (b.status === 'running' || (Date.now() - (b.finishedAt || b.createdAt || 0)) < 2 * 3600 * 1000))
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .slice(0, 8)
            .map(b => {
                const done = (b.completed || 0) + (b.failed || 0);
                const total = Math.max(1, b.total || 0);
                return {
                    batchId: b.batchId,
                    playlistId: b.playlistId || null,
                    playlistTitle: b.playlistTitle || '一括ダウンロード',
                    status: b.status || 'running',
                    total: b.total || 0,
                    completed: b.completed || 0,
                    failed: b.failed || 0,
                    percent: Math.min(100, Math.round((done / total) * 100)),
                    createdAt: b.createdAt
                };
            });

        res.json({
            system: {
                cpuPercent: Math.round(currentCpuPercent || 0),
                memUsedPct,
                freeDiskGb: Math.round(getLocalFreeDiskGb() * 10) / 10,
                uptimeSec: Math.floor(process.uptime()),
                activeTotal: dlActive.length + tcActive.length + wActiveCnt + introActiveCnt + transferActiveCnt,
                queuedTotal: dlQueued.length + tcQueued.length + wQueuedCnt
            },
            remoteCompute: getRemoteComputeSummary(),
            queues: {
                downloadsPaused: queueControlState.downloadsPaused,
                transcodesPaused: queueControlState.transcodesPaused,
                whisperPaused: isWhisperQueuePaused()
            },
            downloads: {
                active: dlActive,
                queued: dlQueued,
                batches: dlBatches,
                backpressure: downloadBackpressureReason || null
            },
            transcodes: {
                active: tcActive,
                queued: tcQueued
            },
            whisper: {
                jobs: whisperJobs
            },
            intros: introJobs,
            transfers: transferRaw
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

router.post('/api/admin/tasks/queue-pause', requireAdmin, (req, res) => {
    const queue = String((req.body && req.body.queue) || 'all');
    const paused = Boolean(req.body && req.body.paused);
    const includeActive = req.body && req.body.includeActive !== undefined ? Boolean(req.body.includeActive) : true;

    const applyDl = () => {
        queueControlState.downloadsPaused = paused;
        if (includeActive) {
            for (const vid of activeDownloadWorkers.keys()) {
                signalActiveProcessesForVideo(vid, paused ? 'SIGSTOP' : 'SIGCONT');
                if (paused) pausedActiveVideoIds.add(vid);
                else pausedActiveVideoIds.delete(vid);
            }
        }
        if (!paused) scheduleDownloadQueuePump(50);
    };
    const applyTc = () => {
        queueControlState.transcodesPaused = paused;
        if (includeActive) {
            for (const vid of activeTranscodeWorkers.keys()) {
                signalActiveProcessesForVideo(vid, paused ? 'SIGSTOP' : 'SIGCONT');
                if (paused) pausedActiveVideoIds.add(vid);
                else pausedActiveVideoIds.delete(vid);
            }
        }
        if (!paused) setImmediate(processTranscodeQueue);
    };
    const applyWh = () => {
        setWhisperQueuePaused(paused);
    };

    if (queue === 'downloads' || queue === 'all') applyDl();
    if (queue === 'transcodes' || queue === 'all') applyTc();
    if (queue === 'whisper' || queue === 'all') applyWh();

    recordAuditLog(req, 'tasks_queue_pause', queue, `paused=${paused}`);
    res.json({
        message: paused ? '一時停止しました' : '再開しました',
        queues: {
            downloadsPaused: queueControlState.downloadsPaused,
            transcodesPaused: queueControlState.transcodesPaused,
            whisperPaused: isWhisperQueuePaused()
        }
    });
});

router.post('/api/admin/tasks/item-action', requireAdmin, (req, res) => {
    const type = String((req.body && req.body.type) || '');
    const id = String((req.body && req.body.id) || '').trim();
    const action = String((req.body && req.body.action) || '');
    const priorityLabel = String((req.body && req.body.priority) || 'normal');
    if (!type || !id || !action) return res.status(400).json({ error: 'パラメータが不足しています' });

    const pMap = { high: 10, normal: 0, low: -10 };
    const pVal = Object.prototype.hasOwnProperty.call(pMap, priorityLabel) ? pMap[priorityLabel] : 0;

    if (type === 'download') {
        if (action === 'pause' || action === 'resume') {
            const pFlag = action === 'pause';
            if (activeDownloadWorkers.has(id)) {
                signalActiveProcessesForVideo(id, pFlag ? 'SIGSTOP' : 'SIGCONT');
                if (pFlag) pausedActiveVideoIds.add(id);
                else pausedActiveVideoIds.delete(id);
                return res.json({ message: pFlag ? 'ダウンロードを一時停止しました' : 'ダウンロードを再開しました' });
            }
            const qi = globalDownloadQueue.find(x => x.job && x.job.videoId === id);
            if (qi) {
                qi.paused = pFlag;
                if (!pFlag) scheduleDownloadQueuePump(50);
                return res.json({ message: pFlag ? '待機ジョブを一時停止しました' : '待機ジョブを再開しました' });
            }
            return res.status(404).json({ error: '対象ジョブが見つかりません' });
        }
        if (action === 'cancel') {
            killActiveProcessesForVideo(id);
            activeDownloadWorkers.delete(id);
            db.run("UPDATE videos SET status = 'error', description = '処理モニターから停止しました' WHERE id = ? AND status = 'downloading'", [id]);
            scheduleDownloadQueuePump(100);
            return res.json({ message: 'ダウンロードを停止しました' });
        }
        const idx = globalDownloadQueue.findIndex(x => x.job && x.job.videoId === id);
        if (idx < 0) return res.status(404).json({ error: '待機キュー内にジョブが見つかりません' });
        const item = globalDownloadQueue[idx];
        if (action === 'priority') {
            item.priority = pVal;
            globalDownloadQueue.sort((a, b) => (b.priority || 0) - (a.priority || 0));
        } else if (action === 'top') {
            globalDownloadQueue.splice(idx, 1);
            item.priority = globalDownloadQueue.length > 0 ? Math.max(10, (globalDownloadQueue[0].priority || 0)) : 10;
            globalDownloadQueue.unshift(item);
        } else if (action === 'up' && idx > 0) {
            [globalDownloadQueue[idx - 1], globalDownloadQueue[idx]] = [globalDownloadQueue[idx], globalDownloadQueue[idx - 1]];
        } else if (action === 'down' && idx < globalDownloadQueue.length - 1) {
            [globalDownloadQueue[idx + 1], globalDownloadQueue[idx]] = [globalDownloadQueue[idx], globalDownloadQueue[idx + 1]];
        }
        return res.json({ message: '優先順位を更新しました' });
    }

    if (type === 'transcode') {
        if (action === 'pause' || action === 'resume') {
            const pFlag = action === 'pause';
            if (activeTranscodeWorkers.has(id)) {
                signalActiveProcessesForVideo(id, pFlag ? 'SIGSTOP' : 'SIGCONT');
                if (pFlag) pausedActiveVideoIds.add(id);
                else pausedActiveVideoIds.delete(id);
                return res.json({ message: pFlag ? '変換を一時停止しました' : '変換を再開しました' });
            }
            const qi = transcodeQueue.find(j => j.videoId === id);
            if (qi) {
                qi.paused = pFlag;
                if (!pFlag) setImmediate(processTranscodeQueue);
                return res.json({ message: pFlag ? '待機ジョブを一時停止しました' : '待機ジョブを再開しました' });
            }
            return res.status(404).json({ error: '対象ジョブが見つかりません' });
        }
        if (action === 'target') {
            const targetNode = ['auto', 'local', 'remote'].includes(req.body && req.body.targetNode) ? req.body.targetNode : 'auto';
            const checkRemoteCap = () => {
                const cfg = getRemoteConfig();
                return cfg.enabled && remoteComputeHealth.ok && remoteComputeHealth.capabilities.includes('compute-transcode');
            };
            const qi = transcodeQueue.find(j => j.videoId === id);
            if (qi) {
                if (targetNode === 'remote' && !checkRemoteCap()) {
                    return res.status(400).json({ error: '拡張ROMノードが未接続、または動画変換に未対応です' });
                }
                qi.targetNode = targetNode;
                setImmediate(processTranscodeQueue);
                return res.json({
                    message: targetNode === 'remote' ? '実行先を「拡張ROM」に指定しました' : (targetNode === 'local' ? '実行先を「メイン」に指定しました' : '実行先を「自動」に戻しました')
                });
            }
            const wInfo = activeTranscodeWorkers.get(id);
            if (wInfo && wInfo.jobSpec) {
                if ((targetNode === 'remote' && wInfo.node === 'remote') || (targetNode === 'local' && wInfo.node === 'local') || targetNode === 'auto') {
                    wInfo.targetNode = targetNode;
                    wInfo.migratingTo = null;
                    return res.json({ message: '現在のノードで継続します' });
                }
                if (targetNode === 'remote' && !checkRemoteCap()) {
                    return res.status(400).json({ error: '拡張ROMノードが未接続、または動画変換に未対応です' });
                }
                wInfo.migratingTo = targetNode;
                wInfo.targetNode = targetNode;
                pausedActiveVideoIds.delete(id);
                if (wInfo.node === 'remote' && wInfo.remoteJobId) {
                    cancelRemoteComputeJob(wInfo.remoteJobId).catch(() => {});
                } else {
                    signalActiveProcessesForVideo(id, 'SIGCONT');
                    killActiveProcessesForVideo(id);
                }
                return res.json({
                    message: targetNode === 'remote' ? '拡張ROMワーカーへ移動します（変換済み画質は引き継ぎます）...' : 'メインサーバーへ移動します...'
                });
            }
            return res.status(404).json({ error: '対象ジョブが見つかりません' });
        }
        if (action === 'cancel') {
            const wInfo = activeTranscodeWorkers.get(id);
            if (wInfo && wInfo.node === 'remote') {
                wInfo.cancelled = true;
                if (wInfo.remoteJobId) cancelRemoteComputeJob(wInfo.remoteJobId).catch(() => {});
            }
            killActiveProcessesForVideo(id);
            activeTranscodeWorkers.delete(id);
            db.run("UPDATE videos SET status = 'error' WHERE id = ? AND status IN ('queued', 'processing')", [id]);
            setImmediate(processTranscodeQueue);
            return res.json({ message: '変換を停止しました' });
        }
        const idx = transcodeQueue.findIndex(j => j.videoId === id);
        if (idx < 0) return res.status(404).json({ error: '待機キュー内にジョブが見つかりません' });
        const item = transcodeQueue[idx];
        if (action === 'priority') {
            item.priority = pVal;
            transcodeQueue.sort((a, b) => (b.priority || 0) - (a.priority || 0));
        } else if (action === 'top') {
            transcodeQueue.splice(idx, 1);
            item.priority = transcodeQueue.length > 0 ? Math.max(10, (transcodeQueue[0].priority || 0)) : 10;
            transcodeQueue.unshift(item);
        } else if (action === 'up' && idx > 0) {
            [transcodeQueue[idx - 1], transcodeQueue[idx]] = [transcodeQueue[idx], transcodeQueue[idx - 1]];
        } else if (action === 'down' && idx < transcodeQueue.length - 1) {
            [transcodeQueue[idx + 1], transcodeQueue[idx]] = [transcodeQueue[idx], transcodeQueue[idx + 1]];
        }
        return res.json({ message: '優先順位を更新しました' });
    }

    if (type === 'whisper') {
        if (action === 'target') {
            const targetNode = ['auto', 'local', 'remote'].includes(req.body && req.body.targetNode) ? req.body.targetNode : 'auto';
            const r = setWhisperJobTarget(id, targetNode);
            return r.ok ? res.json({ message: r.message }) : res.status(400).json({ error: r.error || '変更に失敗しました' });
        }
        if (action === 'pause' || action === 'resume') {
            const ok = pauseWhisperJob(id, action === 'pause');
            return ok ? res.json({ message: action === 'pause' ? '文字起こしを一時停止しました' : '文字起こしを再開しました' }) : res.status(404).json({ error: '対象ジョブが見つかりません' });
        }
        if (action === 'cancel') {
            const ok = cancelWhisperJob(id);
            return ok ? res.json({ message: '文字起こしを停止しました' }) : res.status(404).json({ error: '対象ジョブが見つかりません' });
        }
        const ok = reorderWhisperJob(id, action, priorityLabel);
        return ok ? res.json({ message: '優先順位を更新しました' }) : res.status(404).json({ error: '待機キュー内にジョブが見つかりません' });
    }

    res.status(400).json({ error: '未対応のジョブ種別です' });
});

router.post('/api/admin/batches/:batchId/cancel', requireAdmin, (req, res) => {
    const batch = batchJobRegistry.get(req.params.batchId);
    if (!batch) return res.status(404).json({ error: 'バッチが見つかりません' });
    batch.cancelled = true;
    batch.status = 'cancelled';
    let removed = 0;
    for (let i = globalDownloadQueue.length - 1; i >= 0; i--) {
        if (globalDownloadQueue[i].batchId === batch.batchId) {
            const vid = globalDownloadQueue[i].job.videoId;
            globalDownloadQueue.splice(i, 1);
            db.run("UPDATE videos SET status = 'error', description = 'バッチキャンセルにより停止' WHERE id = ? AND status = 'downloading'", [vid]);
            removed++;
        }
    }
    res.json({ message: `バッチをキャンセルしました (待機中 ${removed}件を停止)`, removed });
});

router.post('/api/admin/batches/:batchId/retry-failed', requireAdmin, async (req, res) => {
    const batch = batchJobRegistry.get(req.params.batchId);
    if (!batch) return res.status(404).json({ error: 'バッチが見つかりません' });
    const failedJobs = [];
    for (const job of (batch.jobs || [])) {
        const row = await new Promise(r => db.get("SELECT status FROM videos WHERE id = ?", [job.videoId], (e, row) => r(row)));
        if (row && row.status === 'error') {
            db.run("UPDATE videos SET status = 'downloading' WHERE id = ?", [job.videoId]);
            failedJobs.push(job);
        }
    }
    if (failedJobs.length === 0) return res.json({ message: '再試行対象の失敗動画はありません', retried: 0 });
    batch.cancelled = false;
    batch.status = 'running';
    batch.failed = Math.max(0, batch.failed - failedJobs.length);
    failedJobs.forEach(j => enqueueGlobalDownload(j, batch.batchId));
    res.json({ message: `失敗した ${failedJobs.length}件 を再キューしました`, retried: failedJobs.length });
});

// 管理画面用 動画一括操作 API (削除・公開設定・カテゴリ・ホーム表示・再エンコード・オンデマンド・プレイリスト追加)
router.post('/api/admin/videos/bulk', requireAdmin, async (req, res) => {
    const { videoIds, action, value, playlistId, seasonNumber } = req.body || {};
    if (!Array.isArray(videoIds) || videoIds.length === 0) {
        return res.status(400).json({ error: '対象動画が選択されていません' });
    }
    const ids = Array.from(new Set(videoIds.map(v => String(v || '').trim()).filter(Boolean)));
    let affected = 0;

    try {
        if (action === 'delete') {
            for (const vid of ids) {
                killActiveProcessesForVideo(vid);
                activeDownloadWorkers.delete(vid);
                await new Promise(resolve => {
                    db.serialize(() => {
                        db.run("DELETE FROM videos WHERE id = ?", [vid]);
                        db.run("DELETE FROM playlist_videos WHERE video_id = ?", [vid]);
                        db.run("DELETE FROM watchlist WHERE video_id = ?", [vid]);
                        db.run("DELETE FROM video_progress WHERE video_id = ?", [vid]);
                        db.run("DELETE FROM comments WHERE video_id = ?", [vid]);
                        db.run("DELETE FROM video_likes WHERE video_id = ?", [vid]);
                        db.run("DELETE FROM daily_views WHERE video_id = ?", [vid]);
                        db.run("DELETE FROM encoding_status WHERE video_id = ?", [vid], () => resolve());
                    });
                });
                try { fs.rmSync(safeJoin(__dirname, 'uploads', vid), { recursive: true, force: true }); } catch (e) {}
                try {
                    const tDir = safeJoin(__dirname, 'uploads', 'temp');
                    if (fs.existsSync(tDir)) {
                        for (const f of fs.readdirSync(tDir)) {
                            if (f.startsWith(vid)) {
                                try { fs.unlinkSync(safeJoin(tDir, f)); } catch (e) {}
                            }
                        }
                    }
                } catch (e) {}
                deleteRemoteVideoDir(vid).catch(() => {});
                invalidateStorageCache(vid);
                affected++;
            }
            scheduleDownloadQueuePump(200);
            recordAuditLog(req, 'videos_bulk_delete', `${affected} videos`, ids.slice(0, 10).join(','));
            return res.json({ message: `${affected}件の動画を完全削除しました`, affected });
        }

        if (action === 'visibility' && ['public', 'unlisted', 'private', 'specific', 'friends'].includes(String(value))) {
            const vis = String(value);
            const nextShowHome = (vis === 'public' || vis === 'friends') ? 1 : 0;
            for (const vid of ids) {
                await new Promise(r => db.run(
                    "UPDATE videos SET visibility = ?, show_on_home = ? WHERE id = ?",
                    [vis, nextShowHome, vid],
                    () => { affected++; r(); }
                ));
            }
            return res.json({ message: `${affected}件の公開設定を「${vis}」に変更しました`, affected });
        }

        if (action === 'category' && value) {
            for (const vid of ids) {
                await new Promise(r => db.run("UPDATE videos SET category = ? WHERE id = ?", [String(value), vid], () => { affected++; r(); }));
            }
            return res.json({ message: `${affected}件のカテゴリを変更しました`, affected });
        }

        if (action === 'show_on_home') {
            const vFlag = (value === 1 || value === '1' || value === true) ? 1 : 0;
            for (const vid of ids) {
                await new Promise(r => db.run("UPDATE videos SET show_on_home = ? WHERE id = ?", [vFlag, vid], () => { affected++; r(); }));
            }
            return res.json({ message: `${affected}件のホーム表示を${vFlag ? 'ON' : 'OFF'}にしました`, affected });
        }

        if (action === 'add_to_playlist' && playlistId) {
            const sn = Math.max(1, parseInt(seasonNumber, 10) || 1);
            await new Promise(r => db.run("INSERT OR IGNORE INTO playlist_seasons (playlist_id, season_number, title) VALUES (?, ?, ?)", [playlistId, sn, `シーズン${sn}`], () => r()));
            const maxRow = await new Promise(r => db.get("SELECT COALESCE(MAX(position), 0) as mp FROM playlist_videos WHERE playlist_id = ? AND COALESCE(season_number, 1) = ?", [playlistId, sn], (e, row) => r(row)));
            let pos = maxRow ? Number(maxRow.mp || 0) : 0;
            for (const vid of ids) {
                pos++;
                await new Promise(r => db.run("INSERT OR REPLACE INTO playlist_videos (playlist_id, video_id, position, season_number) VALUES (?, ?, ?, ?)", [playlistId, vid, pos, sn], () => { affected++; r(); }));
            }
            return res.json({ message: `${affected}件をプレイリスト(シーズン${sn})へ追加しました`, affected });
        }

        if (action === 'remove_from_playlist' && playlistId) {
            for (const vid of ids) {
                await new Promise(r => db.run("DELETE FROM playlist_videos WHERE playlist_id = ? AND video_id = ?", [playlistId, vid], () => { affected++; r(); }));
            }
            return res.json({ message: `${affected}件をプレイリストから除外しました`, affected });
        }

        if (action === 'ondemand') {
            for (const vid of ids) {
                try { await convertVideoToOndemand(vid); invalidateStorageCache(vid); affected++; } catch (e) {}
            }
            return res.json({ message: `${affected}件をリアルタイム変換(省容量)モードへ切り替えました`, affected });
        }

        if (action === 'offload') {
            for (const vid of ids) {
                offloadVideoToRemote(vid).catch(() => {});
                affected++;
            }
            return res.json({ message: `${affected}件を拡張ROMオフロードへ登録しました`, affected });
        }

        res.status(400).json({ error: '未対応の一括操作です' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 孤立データ・一時ファイル・肥大ログ一括クリーンアップエンジン
async function runMaintenanceCleanup({ dryRun = false, includeTemp = true, rotateLogs = true } = {}) {
    const report = {
        dryRun,
        orphanDbRows: {},
        orphanUploadDirs: [],
        freedUploadBytes: 0,
        staleTempFiles: 0,
        freedTempBytes: 0,
        rotatedLogs: []
    };

    const refTables = ['playlist_videos', 'encoding_status', 'video_progress', 'watchlist', 'profile_video_progress', 'device_video_progress', 'profile_watchlist', 'comments', 'video_likes', 'daily_views'];
    for (const tbl of refTables) {
        const cntRow = await new Promise(r => db.get(`SELECT COUNT(*) as c FROM ${tbl} WHERE video_id NOT IN (SELECT id FROM videos)`, [], (e, row) => r(row)));
        const cnt = cntRow ? cntRow.c : 0;
        report.orphanDbRows[tbl] = cnt;
        if (!dryRun && cnt > 0) {
            await new Promise(r => db.run(`DELETE FROM ${tbl} WHERE video_id NOT IN (SELECT id FROM videos)`, [], () => r()));
        }
    }
    const orphanSeasonsRow = await new Promise(r => db.get("SELECT COUNT(*) as c FROM playlist_seasons WHERE playlist_id NOT IN (SELECT id FROM playlists)", [], (e, row) => r(row)));
    report.orphanDbRows.playlist_seasons = orphanSeasonsRow ? orphanSeasonsRow.c : 0;
    if (!dryRun && report.orphanDbRows.playlist_seasons > 0) {
        await new Promise(r => db.run("DELETE FROM playlist_seasons WHERE playlist_id NOT IN (SELECT id FROM playlists)", [], () => r()));
    }

    // DB 接続不良時の誤削除を完全防止: エラー時は即座に中断し、videos テーブルが 0 件の場合も物理ディレクトリを削除しない
    const activeRows = await new Promise((resolve, reject) => {
        db.all("SELECT id FROM videos", [], (e, rows) => {
            if (e) return reject(new Error(`DB読み取りエラーのためクリーンアップを中止しました: ${e.message}`));
            resolve(Array.isArray(rows) ? rows : []);
        });
    });
    const activeIds = new Set(activeRows.map(r => r.id));
    const uploadsDir = safeJoin(__dirname, 'uploads');
    const reservedDirs = new Set(['temp', 'users', 'playlists', 'live', 'live_hls', 'live_records', 'cookies', '_remote_cache']);
    if (fs.existsSync(uploadsDir)) {
        const videoDirEntries = fs.readdirSync(uploadsDir, { withFileTypes: true })
            .filter(ent => ent.isDirectory() && !reservedDirs.has(ent.name));
        const orphanCandidates = videoDirEntries.filter(ent => !activeIds.has(ent.name));
        // 安全装置: DB上の動画が0件、または既存ディレクトリの過半数(かつ5件超)が一斉に孤立判定された場合はDB異常とみなし削除を中止
        const unsafeMassDelete = (activeIds.size === 0 && videoDirEntries.length > 0)
            || (!dryRun && orphanCandidates.length > 5 && orphanCandidates.length >= videoDirEntries.length * 0.5);
        if (unsafeMassDelete) {
            const msg = `[Maintenance Safety Abort] 異常な一括削除を防止しました (activeIds=${activeIds.size}, orphan=${orphanCandidates.length}/${videoDirEntries.length})`;
            console.error(msg);
            report.abortedReason = msg;
            return report;
        }
        for (const ent of orphanCandidates) {
            const full = safeJoin(uploadsDir, ent.name);
            const sz = await getDirSize(full);
            report.orphanUploadDirs.push({ name: ent.name, bytes: sz });
            report.freedUploadBytes += sz;
            if (!dryRun) {
                try { fs.rmSync(full, { recursive: true, force: true }); } catch (e) {}
            }
        }
    }

    // 孤立または古い一時ファイルの清掃 (現在DL/変換中・DBでdownloading/queued/processingのものは保護)
    if (includeTemp) {
        const busyIds = new Set(
            (await new Promise(r => db.all("SELECT id FROM videos WHERE status IN ('downloading', 'queued', 'processing')", [], (e, rows) => r(rows || [])))).map(r => r.id)
        );
        const tempDir = safeJoin(uploadsDir, 'temp');
        const maxAgeMs = Math.max(1, Number(sysSettings.auto_cleanup_temp_hours || 24)) * 3600 * 1000;
        const now = Date.now();
        if (fs.existsSync(tempDir)) {
            for (const ent of fs.readdirSync(tempDir, { withFileTypes: true })) {
                if (ent.name === 'ytdlp_cache' || ent.name === 'chunks') continue;
                const full = safeJoin(tempDir, ent.name);
                try {
                    const st = fs.statSync(full);
                    if (!st.isFile()) continue;
                    const baseId = ent.name.split('.')[0].replace(/_ytdlp$/, '');
                    const isBusy = busyIds.has(baseId) || activeDownloadWorkers.has(baseId) || activeTranscodeWorkers.has(baseId);
                    const isOrphanTemp = !activeIds.has(baseId) && (now - st.mtimeMs) > 60000;
                    const isStale = !isBusy && (now - st.mtimeMs) > maxAgeMs;
                    if (isOrphanTemp || isStale) {
                        report.staleTempFiles++;
                        report.freedTempBytes += st.size;
                        if (!dryRun) {
                            try { fs.unlinkSync(full); } catch (e) {}
                        }
                    }
                } catch (e) {}
            }
        }
    }

    // 5MB超の肥大ログをローテーション
    if (rotateLogs) {
        for (const dirName of ['logs', 'log']) {
            const d = safeJoin(__dirname, dirName);
            if (!fs.existsSync(d)) continue;
            for (const f of fs.readdirSync(d)) {
                const fp = safeJoin(d, f);
                try {
                    const st = fs.statSync(fp);
                    if (!st.isFile()) continue;
                    if (st.size > 5 * 1024 * 1024 && f.endsWith('.log')) {
                        report.rotatedLogs.push({ file: `${dirName}/${f}`, bytes: st.size });
                        if (!dryRun) {
                            const tail = fs.readFileSync(fp, 'utf8').slice(-200000);
                            fs.writeFileSync(fp, tail, 'utf8');
                        }
                    }
                } catch (e) {}
            }
        }
    }
    return report;
}

router.post('/api/admin/maintenance/cleanup-orphans', requireAdmin, async (req, res) => {
    try {
        const dryRun = Boolean(req.body && req.body.dryRun);
        const report = await runMaintenanceCleanup({ dryRun, includeTemp: true, rotateLogs: true });
        invalidateStorageCache();
        res.json({
            message: dryRun ? 'スキャンが完了しました' : '孤立データ・一時ファイル・ログの整理を完了しました',
            report
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 欠損動画ファイルの自動再ダウンロード復旧エンジン (既存ID・再生リスト・視聴数・タイトルを維持)
function extractSourceUrlFromYtLogs(videoId) {
    for (const dirName of ['logs', 'log']) {
        const lf = safeJoin(__dirname, dirName, `yt_${videoId}.log`);
        if (!fs.existsSync(lf)) continue;
        try {
            const txt = fs.readFileSync(lf, 'utf8').slice(0, 16384);
            const m1 = txt.match(/URL:\s*(https?:\/\/[^\s\r\n"']+)/i);
            if (m1) return m1[1].trim();
            const m2 = txt.match(/\[YTDLP FALLBACK\][\s\S]*?"(https?:\/\/[^"]+)"/i);
            if (m2) return m2[1].trim();
            const m3 = txt.match(/(https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be|abema\.tv|nicovideo\.jp|tver\.jp)[^\s\r\n"'<>]+)/i);
            if (m3) return m3[1].trim();
        } catch (e) {}
    }
    return '';
}

function hasLocalPlayableMedia(videoId) {
    const vDir = safeJoin(__dirname, 'uploads', videoId);
    if (!fs.existsSync(vDir)) return false;
    const orig = safeJoin(vDir, 'original.mp4');
    try {
        if (fs.existsSync(orig) && fs.statSync(orig).size > 10000) return true;
    } catch (e) {}
    const hlsRoot = safeJoin(vDir, 'video');
    try {
        if (fs.existsSync(hlsRoot)) {
            for (const qEnt of fs.readdirSync(hlsRoot, { withFileTypes: true })) {
                if (!qEnt.isDirectory()) continue;
                const qDir = safeJoin(hlsRoot, qEnt.name);
                const files = fs.readdirSync(qDir);
                if (files.some(f => f.endsWith('.ts') && fs.statSync(safeJoin(qDir, f)).size > 1000)) {
                    return true;
                }
            }
        }
    } catch (e) {}
    return false;
}

async function recoverMissingVideoUploads({ dryRun = false } = {}) {
    await db.readyPromise;
    const rows = await new Promise((resolve, reject) => {
        db.all(
            "SELECT id, title, description, tags, status, transcode_mode, storage_location, source_url, views, created_at FROM videos WHERE COALESCE(storage_location, 'local') != 'remote' ORDER BY views DESC, created_at DESC",
            [],
            (e, rs) => (e ? reject(e) : resolve(rs || []))
        );
    });

    const report = {
        startedAt: new Date().toISOString(),
        dryRun: Boolean(dryRun),
        totalChecked: rows.length,
        alreadyPresent: 0,
        missingTotal: 0,
        queuedCount: 0,
        queuedIds: [],
        manualOnly: []
    };

    const tempDir = safeJoin(__dirname, 'uploads', 'temp');
    let priorityIdx = rows.length + 50;

    for (const v of rows) {
        if (hasLocalPlayableMedia(v.id)) {
            report.alreadyPresent++;
            continue;
        }
        report.missingTotal++;

        let srcUrl = String(v.source_url || '').trim();
        if (!/^https?:\/\/\S+/i.test(srcUrl)) {
            srcUrl = extractSourceUrlFromYtLogs(v.id);
        }
        if (!/^https?:\/\/\S+/i.test(srcUrl)) {
            report.manualOnly.push({ id: v.id, title: v.title || '', status: v.status || '' });
            continue;
        }

        if (dryRun) {
            report.queuedIds.push(v.id);
            report.queuedCount++;
            continue;
        }

        if (activeDownloadWorkers.has(v.id) || globalDownloadQueue.some(q => q.job && q.job.videoId === v.id)) {
            continue;
        }

        // 壊れた一時ファイルを清掃
        try {
            if (fs.existsSync(tempDir)) {
                fs.readdirSync(tempDir).forEach(fn => {
                    if (fn.startsWith(v.id) && (fn.includes('.part') || fn.endsWith('.ytdl') || fn.endsWith('.info.json'))) {
                        try { fs.unlinkSync(safeJoin(tempDir, fn)); } catch (e) {}
                    }
                });
            }
        } catch (e) {}

        const specialNorm = normalizeSpecialVideoUrl(srcUrl);
        const trimmedUrl = specialNorm ? specialNorm.url : srcUrl;
        const isYouTube = /youtube\.com|youtu\.be|ymusicapp\.com/i.test(trimmedUrl);
        const isTVer = /tver\.jp/i.test(trimmedUrl);
        const isAbema = /abema\.tv/i.test(trimmedUrl);
        const isNico = /nicovideo\.jp|nico\.ms/i.test(trimmedUrl);
        const isDirectStreamUrl = /\.(m3u8|mpd|mp4|m4v|webm|mov|mkv|flv|ts)(\?|$|#)/i.test(trimmedUrl);
        let platform = 'WEB';
        if (isYouTube) platform = 'YouTube';
        else if (isTVer) platform = 'TVer';
        else if (isAbema) platform = 'ABEMA';
        else if (isNico) platform = 'ニコニコ動画';
        else if (isDirectStreamUrl) platform = 'HLS/Stream';

        const cleanTitle = (v.title && !/^エラー\s*\|/i.test(String(v.title).trim())) ? String(v.title).trim() : '';
        const cleanDesc = String(v.description || '');
        const outputDir = safeJoin(__dirname, 'uploads', v.id);
        initVideoDirs(outputDir);

        await new Promise(resolve => {
            db.serialize(() => {
                db.run(
                    "UPDATE videos SET status = 'downloading', transcode_mode = 'ondemand', source_url = ? WHERE id = ?",
                    [srcUrl, v.id]
                );
                db.run("DELETE FROM encoding_status WHERE video_id = ?", [v.id], () => resolve());
            });
        });

        // YouTube等を優先、ABEMAは間隔制御しながら安定取得
        const prio = isAbema ? Math.max(1, priorityIdx - 200) : priorityIdx;
        priorityIdx--;

        enqueueGlobalDownload({
            videoId: v.id,
            rawTrimmedUrl: srcUrl,
            trimmedUrl,
            platform,
            specialNorm,
            quality: 'best',
            customReferer: '',
            title: cleanTitle,
            description: cleanDesc,
            tagStr: v.tags || '',
            requestedMode: 'ondemand',
            defaultTitle: cleanTitle || `${platform}ダウンロード`,
            outputDir
        }, 'recover_missing', prio);

        report.queuedIds.push(v.id);
        report.queuedCount++;
    }

    try {
        const repPath = safeJoin(__dirname, 'logs', 'recovery_status.json');
        fs.writeFileSync(repPath, JSON.stringify(report, null, 2), 'utf8');
    } catch (e) {}

    console.log(`[Missing Video Recovery] Checked=${report.totalChecked}, Missing=${report.missingTotal}, Queued=${report.queuedCount}, ManualOnly=${report.manualOnly.length}`);
    return report;
}

router.post('/api/admin/videos/recover-missing', requireAdmin, async (req, res) => {
    try {
        const dryRun = Boolean(req.body && req.body.dryRun);
        const report = await recoverMissingVideoUploads({ dryRun });
        recordAuditLog(req, 'videos_recover_missing', `queued=${report.queuedCount} manual=${report.manualOnly.length}`, report.queuedIds.slice(0, 10).join(','));
        res.json({
            message: dryRun
                ? `スキャン完了: 欠損 ${report.missingTotal}件中 ${report.queuedCount}件が自動再ダウンロード可能です`
                : `${report.queuedCount}件の欠損動画を再ダウンロードキューに追加しました（手動再アップロード必要: ${report.manualOnly.length}件）`,
            report
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// サーバー再起動時に中断されていた downloading 動画（source_url あり）をスロットリング付きグローバルキューで自動再開
setTimeout(async () => {
    try {
        const pendingDl = await new Promise(r => db.all(
            "SELECT id, title, description, tags, transcode_mode, source_url FROM videos WHERE status = 'downloading' AND source_url IS NOT NULL AND source_url != '' ORDER BY created_at ASC, id ASC",
            [],
            (e, rows) => r(rows || [])
        ));
        if (pendingDl.length === 0) return;
        let resumed = 0;
        for (const row of pendingDl) {
            const tempMp4 = safeJoin(__dirname, 'uploads', 'temp', `${row.id}.mp4`);
            const origMp4 = safeJoin(__dirname, 'uploads', row.id, 'original.mp4');
            if ((fs.existsSync(tempMp4) && fs.statSync(tempMp4).size > 100000) || (fs.existsSync(origMp4) && fs.statSync(origMp4).size > 100000)) {
                continue; // 変換キュー側のAuto-Resumeに任せる
            }
            const rawTrimmedUrl = String(row.source_url).trim();
            const specialNorm = normalizeSpecialVideoUrl(rawTrimmedUrl);
            const trimmedUrl = specialNorm ? specialNorm.url : rawTrimmedUrl;
            const isYouTube = /youtube\.com|youtu\.be|ymusicapp\.com/i.test(trimmedUrl);
            const isAbema = /abema\.tv/i.test(trimmedUrl);
            const platform = isYouTube ? 'YouTube' : (isAbema ? 'ABEMA' : 'WEB');
            const outDir = safeJoin(__dirname, 'uploads', row.id);
            initVideoDirs(outDir);
            const existingTitle = (row.title && !/^(YouTube|ABEMA|TVer|WEB|ニコニコ動画|HLS\/Stream)ダウンロード$/.test(String(row.title).trim()))
                ? String(row.title).trim()
                : '';
            enqueueGlobalDownload({
                videoId: row.id,
                rawTrimmedUrl,
                trimmedUrl,
                platform,
                specialNorm,
                quality: 'best',
                customReferer: '',
                title: existingTitle,
                description: row.description || '',
                tagStr: row.tags || '',
                requestedMode: row.transcode_mode || 'ondemand',
                defaultTitle: row.title || `${platform}ダウンロード`,
                outputDir: outDir
            }, 'auto_resume');
            resumed++;
        }
        if (resumed > 0) console.log(`[Download Auto-Resume] Re-queued ${resumed} interrupted download(s) into global queue.`);
    } catch (e) {
        console.error('[Download Auto-Resume Error]:', e.message);
    }
}, 6500);

// ==========================================
// 外部 拡張ROM (Tailscale Funnel) 連携エンジン
// ==========================================
function getRemoteConfig(overrideUrl = null, overrideToken = null) {
    const url = String(overrideUrl !== null ? overrideUrl : (sysSettings.remote_storage_url || '')).trim().replace(/\/+$/, '');
    const token = String(overrideToken !== null ? overrideToken : (sysSettings.remote_storage_token || '')).trim();
    const enabled = sysSettings.remote_storage_enabled === 1 && Boolean(url) && Boolean(token);
    return { enabled, url, token };
}

const remoteHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 20, maxFreeSockets: 16, keepAliveMsecs: 30000 });
const remoteHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 20, maxFreeSockets: 16, keepAliveMsecs: 30000 });

function getHttpClient(targetUrl) {
    return targetUrl.startsWith('https://') ? https : http;
}

function getRemoteAgent(targetUrl) {
    return targetUrl.startsWith('https://') ? remoteHttpsAgent : remoteHttpAgent;
}

function remoteFetchBuffer(method, fullUrl, token, timeoutMs = 8000, jsonBody = null) {
    return new Promise((resolve, reject) => {
        try {
            const u = new URL(fullUrl);
            const client = getHttpClient(fullUrl);
            const payload = jsonBody !== null ? Buffer.from(JSON.stringify(jsonBody), 'utf8') : null;
            const headers = { 'X-Storage-Token': token };
            if (payload) {
                headers['Content-Type'] = 'application/json';
                headers['Content-Length'] = payload.length;
            }
            const req = client.request({
                protocol: u.protocol,
                hostname: u.hostname,
                port: u.port || (u.protocol === 'https:' ? 443 : 80),
                path: u.pathname + u.search,
                method,
                agent: getRemoteAgent(fullUrl),
                headers,
                timeout: timeoutMs
            }, (resp) => {
                const chunks = [];
                resp.on('data', c => chunks.push(c));
                resp.on('end', () => resolve({ statusCode: resp.statusCode, headers: resp.headers, body: Buffer.concat(chunks) }));
            });
            req.setNoDelay(true);
            req.on('timeout', () => { req.destroy(new Error('Remote storage request timed out')); });
            req.on('error', reject);
            if (payload) req.end(payload);
            else req.end();
        } catch (e) {
            reject(e);
        }
    });
}

async function checkRemoteStorageHealth(overrideUrl = null, overrideToken = null, timeoutMs = 4000) {
    const cfg = getRemoteConfig(overrideUrl, overrideToken);
    if (!cfg.url || !cfg.token) {
        return { ok: false, configured: false, error: 'URLまたはトークンが未設定です' };
    }
    try {
        const res = await remoteFetchBuffer('GET', `${cfg.url}/health`, cfg.token, timeoutMs);
        if (res.statusCode !== 200) {
            return { ok: false, configured: true, statusCode: res.statusCode, error: `HTTP ${res.statusCode}` };
        }
        const data = JSON.parse(res.body.toString('utf8'));
        return { ok: Boolean(data.ok), configured: true, url: cfg.url, ...data };
    } catch (e) {
        return { ok: false, configured: true, url: cfg.url, error: e.message };
    }
}

function computeLocalFileSha256(localPath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const rs = fs.createReadStream(localPath, { highWaterMark: 512 * 1024 });
        rs.on('data', c => hash.update(c));
        rs.on('end', () => resolve(hash.digest('hex')));
        rs.on('error', reject);
    });
}

async function uploadFileToRemote(videoId, relPath, localPath, onProgress = null) {
    const cfg = getRemoteConfig();
    if (!cfg.url || !cfg.token) throw new Error('拡張ROMのURLまたはトークンが未設定です');
    const statObj = fs.statSync(localPath);
    const localSha256 = await computeLocalFileSha256(localPath);
    const encodedRel = relPath.split('/').map(encodeURIComponent).join('/');
    const targetUrl = `${cfg.url}/files/${encodeURIComponent(videoId)}/${encodedRel}`;

    return new Promise((resolve, reject) => {
        const u = new URL(targetUrl);
        const client = getHttpClient(targetUrl);
        const req = client.request({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'PUT',
            agent: getRemoteAgent(targetUrl),
            headers: {
                'X-Storage-Token': cfg.token,
                'X-Content-SHA256': localSha256,
                'Content-Length': statObj.size,
                'Content-Type': 'application/octet-stream'
            }
        }, (resp) => {
            const chunks = [];
            resp.on('data', c => chunks.push(c));
            resp.on('end', () => {
                if (resp.statusCode >= 200 && resp.statusCode < 300) {
                    resolve(statObj.size);
                } else {
                    reject(new Error(`Remote PUT failed (${resp.statusCode}): ${Buffer.concat(chunks).toString('utf8')}`));
                }
            });
        });
        req.setNoDelay(true);
        req.on('error', reject);
        const rs = fs.createReadStream(localPath, { highWaterMark: 512 * 1024 });
        if (onProgress) {
            rs.on('data', chunk => onProgress(chunk.length));
        }
        rs.on('error', err => { req.destroy(err); reject(err); });
        rs.pipe(req);
    });
}

async function runConcurrentPool(items, concurrency, worker) {
    let idx = 0;
    const count = Math.max(1, Math.min(concurrency, items.length || 1));
    await Promise.all(Array.from({ length: count }, async () => {
        while (true) {
            const cur = idx++;
            if (cur >= items.length) break;
            await worker(items[cur], cur);
        }
    }));
}

// 大容量ファイル (>= 8MB) を 4MB 分割して並列アップロード (旧ノード時は通常PUTに自動フォールバック)
async function uploadFileSmartToRemote(videoId, relPath, localPath, onProgress = null, supportsChunked = false) {
    const statObj = fs.statSync(localPath);
    if (!supportsChunked || statObj.size < 8 * 1024 * 1024) {
        return uploadFileToRemote(videoId, relPath, localPath, onProgress);
    }

    const cfg = getRemoteConfig();
    const chunkSize = 4 * 1024 * 1024;
    const totalParts = Math.ceil(statObj.size / chunkSize);
    const uploadId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const parts = Array.from({ length: totalParts }, (_, i) => ({
        partIdx: i,
        start: i * chunkSize,
        end: Math.min(statObj.size - 1, (i + 1) * chunkSize - 1)
    }));

    try {
        await runConcurrentPool(parts, 8, (part) => new Promise((resolve, reject) => {
            const partLen = (part.end - part.start) + 1;
            const targetUrl = `${cfg.url}/chunk-upload/${encodeURIComponent(videoId)}/${encodeURIComponent(uploadId)}/${part.partIdx}`;
            const u = new URL(targetUrl);
            const client = getHttpClient(targetUrl);
            const req = client.request({
                protocol: u.protocol,
                hostname: u.hostname,
                port: u.port || (u.protocol === 'https:' ? 443 : 80),
                path: u.pathname + u.search,
                method: 'PUT',
                agent: getRemoteAgent(targetUrl),
                headers: {
                    'X-Storage-Token': cfg.token,
                    'Content-Length': partLen,
                    'Content-Type': 'application/octet-stream'
                }
            }, (resp) => {
                const chunks = [];
                resp.on('data', c => chunks.push(c));
                resp.on('end', () => {
                    if (resp.statusCode >= 200 && resp.statusCode < 300) resolve();
                    else reject(new Error(`Chunk PUT failed (${resp.statusCode})`));
                });
            });
            req.setNoDelay(true);
            req.on('error', reject);
            const rs = fs.createReadStream(localPath, { start: part.start, end: part.end, highWaterMark: 512 * 1024 });
            if (onProgress) rs.on('data', chunk => onProgress(chunk.length));
            rs.on('error', err => { req.destroy(err); reject(err); });
            rs.pipe(req);
        }));

        const commitRes = await remoteFetchBuffer(
            'POST',
            `${cfg.url}/chunk-commit/${encodeURIComponent(videoId)}/${encodeURIComponent(uploadId)}`,
            cfg.token,
            30000,
            { relPath, totalParts }
        );
        if (commitRes.statusCode < 200 || commitRes.statusCode >= 300) {
            throw new Error(`Chunk commit failed (${commitRes.statusCode})`);
        }
        return statObj.size;
    } catch (chunkErr) {
        console.warn(`[Chunked Upload Fallback -> Standard PUT] ${relPath}:`, chunkErr.message);
        return uploadFileToRemote(videoId, relPath, localPath, null);
    }
}

function downloadFileFromRemote(videoId, relPath, localPath, onProgress = null) {
    const cfg = getRemoteConfig();
    if (!cfg.url || !cfg.token) return Promise.reject(new Error('拡張ROMのURLまたはトークンが未設定です'));
    const encodedRel = relPath.split('/').map(encodeURIComponent).join('/');
    const targetUrl = `${cfg.url}/files/${encodeURIComponent(videoId)}/${encodedRel}`;
    fs.mkdirSync(path.dirname(localPath), { recursive: true });

    return new Promise((resolve, reject) => {
        const u = new URL(targetUrl);
        const client = getHttpClient(targetUrl);
        const req = client.request({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            agent: getRemoteAgent(targetUrl),
            headers: { 'X-Storage-Token': cfg.token }
        }, (resp) => {
            if (resp.statusCode !== 200) {
                resp.resume();
                return reject(new Error(`Remote GET failed (${resp.statusCode})`));
            }
            const tmpPath = `${localPath}.dl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const ws = fs.createWriteStream(tmpPath, { highWaterMark: 512 * 1024 });
            if (onProgress) {
                resp.on('data', chunk => onProgress(chunk.length));
            }
            resp.pipe(ws);
            ws.on('finish', () => {
                try {
                    fs.renameSync(tmpPath, localPath);
                    resolve(fs.statSync(localPath).size);
                } catch (err) { reject(err); }
            });
            ws.on('error', err => {
                try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e) {}
                reject(err);
            });
        });
        req.setNoDelay(true);
        req.on('error', reject);
        req.end();
    });
}

async function deleteRemoteVideoDir(videoId) {
    const cfg = getRemoteConfig();
    if (!cfg.url || !cfg.token) return false;
    try {
        await remoteFetchBuffer('DELETE', `${cfg.url}/files/${encodeURIComponent(videoId)}`, cfg.token, 8000);
        return true;
    } catch (e) {
        return false;
    }
}

// ==========================================
// 拡張ROM 処理分散ワーカーエンジン (Transcode / OnDemand / Whisper)
// ==========================================
const remoteComputeHealth = {
    ts: 0,
    ok: false,
    hasComputeApi: false,
    nodeName: '',
    capabilities: [],
    compute: null,
    error: null
};

async function refreshRemoteComputeHealth(force = false) {
    const cfg = getRemoteConfig();
    if (!cfg.enabled) {
        remoteComputeHealth.ok = false;
        remoteComputeHealth.hasComputeApi = false;
        remoteComputeHealth.compute = null;
        remoteComputeHealth.capabilities = [];
        remoteComputeHealth.ts = Date.now();
        return remoteComputeHealth;
    }
    const now = Date.now();
    if (!force && (now - remoteComputeHealth.ts) < 8000) {
        return remoteComputeHealth;
    }
    remoteComputeHealth.ts = now;
    const h = await checkRemoteStorageHealth(null, null, 3500);
    remoteComputeHealth.ok = Boolean(h && h.ok);
    remoteComputeHealth.nodeName = (h && h.nodeName) || '拡張ROM';
    remoteComputeHealth.capabilities = (h && Array.isArray(h.capabilities)) ? h.capabilities : [];
    remoteComputeHealth.compute = (h && h.compute) ? h.compute : null;
    remoteComputeHealth.hasComputeApi = Boolean(
        h && h.ok && h.compute && (
            remoteComputeHealth.capabilities.includes('compute-transcode') ||
            remoteComputeHealth.capabilities.includes('compute-whisper')
        )
    );
    remoteComputeHealth.error = (h && !h.ok) ? (h.error || 'Offline') : null;
    return remoteComputeHealth;
}

setInterval(() => {
    if (sysSettings.remote_storage_enabled === 1) {
        refreshRemoteComputeHealth(true).then(() => {
            if (transcodeQueue.length > 0) setImmediate(processTranscodeQueue);
            setImmediate(drainWhisperQueue);
        }).catch(() => {});
    }
}, 10000).unref();

function getRemoteComputeSummary() {
    const cfg = getRemoteConfig();
    const c = remoteComputeHealth.compute;
    const remoteActiveTc = Array.from(activeTranscodeWorkers.values()).filter(w => w.node === 'remote').length;
    return {
        storageEnabled: cfg.enabled,
        enabled: sysSettings.remote_compute_enabled === 1 && cfg.enabled,
        policy: sysSettings.remote_compute_policy || 'balanced',
        transcodeEnabled: sysSettings.remote_compute_transcode === 1,
        whisperEnabled: sysSettings.remote_compute_whisper === 1,
        ondemandEnabled: sysSettings.remote_compute_ondemand === 1,
        maxTranscodes: sysSettings.remote_compute_max_transcodes || 2,
        cpuThreshold: sysSettings.remote_compute_cpu_threshold || 60,
        online: remoteComputeHealth.ok,
        hasComputeApi: remoteComputeHealth.hasComputeApi,
        nodeName: remoteComputeHealth.nodeName || '',
        capabilities: remoteComputeHealth.capabilities,
        cpuCores: c ? c.cpuCores : 0,
        cpuModel: c ? c.cpuModel : '',
        cpuPercent: c ? c.cpuPercent : 0,
        memUsedPercent: c ? c.memUsedPercent : 0,
        hwEncoders: c && Array.isArray(c.hwEncoders) ? c.hwEncoders : [],
        ffmpeg: Boolean(c && c.ffmpeg),
        whisper: c && c.whisper ? c.whisper : { available: false, cuda: false },
        activeTranscodes: remoteActiveTc,
        activeJobs: c && Array.isArray(c.activeJobs) ? c.activeJobs : []
    };
}

function encodeRelPathSegments(relPath) {
    return String(relPath || '').replace(/^\/+/, '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

async function uploadRawPathToRemote(relPath, localPath, onProgress = null) {
    const cfg = getRemoteConfig();
    if (!cfg.url || !cfg.token) throw new Error('拡張ROMのURLまたはトークンが未設定です');
    const statObj = fs.statSync(localPath);
    const localSha256 = await computeLocalFileSha256(localPath);
    const targetUrl = `${cfg.url}/files/${encodeRelPathSegments(relPath)}`;

    return new Promise((resolve, reject) => {
        const u = new URL(targetUrl);
        const client = getHttpClient(targetUrl);
        const req = client.request({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'PUT',
            agent: getRemoteAgent(targetUrl),
            headers: {
                'X-Storage-Token': cfg.token,
                'X-Content-SHA256': localSha256,
                'Content-Length': statObj.size,
                'Content-Type': 'application/octet-stream'
            }
        }, (resp) => {
            const chunks = [];
            resp.on('data', c => chunks.push(c));
            resp.on('end', () => {
                if (resp.statusCode >= 200 && resp.statusCode < 300) resolve(statObj.size);
                else reject(new Error(`Remote PUT failed (${resp.statusCode}): ${Buffer.concat(chunks).toString('utf8').slice(0, 200)}`));
            });
        });
        req.setNoDelay(true);
        req.on('error', reject);
        const rs = fs.createReadStream(localPath, { highWaterMark: 512 * 1024 });
        if (onProgress) rs.on('data', ch => onProgress(ch.length));
        rs.on('error', err => { req.destroy(err); reject(err); });
        rs.pipe(req);
    });
}

function downloadRawPathFromRemote(relPath, localPath) {
    const cfg = getRemoteConfig();
    if (!cfg.url || !cfg.token) return Promise.reject(new Error('拡張ROMのURLまたはトークンが未設定です'));
    const targetUrl = `${cfg.url}/files/${encodeRelPathSegments(relPath)}`;
    fs.mkdirSync(path.dirname(localPath), { recursive: true });

    return new Promise((resolve, reject) => {
        const u = new URL(targetUrl);
        const client = getHttpClient(targetUrl);
        const req = client.request({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            agent: getRemoteAgent(targetUrl),
            headers: { 'X-Storage-Token': cfg.token }
        }, (resp) => {
            if (resp.statusCode !== 200) {
                resp.resume();
                return reject(new Error(`Remote GET ${relPath} failed (${resp.statusCode})`));
            }
            const tmpPath = `${localPath}.dl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const ws = fs.createWriteStream(tmpPath, { highWaterMark: 512 * 1024 });
            resp.pipe(ws);
            ws.on('finish', () => {
                try {
                    fs.renameSync(tmpPath, localPath);
                    resolve(fs.statSync(localPath).size);
                } catch (err) { reject(err); }
            });
            ws.on('error', err => {
                try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e) {}
                reject(err);
            });
        });
        req.setNoDelay(true);
        req.on('error', reject);
        req.end();
    });
}

async function checkRemoteFileExists(relPath) {
    const cfg = getRemoteConfig();
    if (!cfg.enabled) return false;
    try {
        const r = await remoteFetchBuffer('HEAD', `${cfg.url}/files/${encodeRelPathSegments(relPath)}`, cfg.token, 5000);
        return r.statusCode === 200;
    } catch (e) {
        return false;
    }
}

async function cancelRemoteComputeJob(remoteJobId) {
    const cfg = getRemoteConfig();
    if (!cfg.enabled || !remoteJobId) return false;
    try {
        await remoteFetchBuffer('POST', `${cfg.url}/compute/jobs/${encodeURIComponent(remoteJobId)}/cancel`, cfg.token, 6000);
        return true;
    } catch (e) {
        return false;
    }
}

async function cleanupRemoteComputeJob(remoteJobId) {
    const cfg = getRemoteConfig();
    if (!cfg.enabled || !remoteJobId) return false;
    try {
        await remoteFetchBuffer('DELETE', `${cfg.url}/compute/jobs/${encodeURIComponent(remoteJobId)}`, cfg.token, 8000);
        return true;
    } catch (e) {
        return false;
    }
}

function getRemoteTranscodeDispatchDecision(job, localActiveCount, remoteActiveCount, maxLocalConcurrent) {
    const cfg = getRemoteConfig();
    const pinned = (job && ['auto', 'local', 'remote'].includes(job.targetNode)) ? job.targetNode : 'auto';
    if (pinned === 'local') {
        return { useRemote: false, allowLocal: true };
    }
    const romCapable = cfg.enabled && remoteComputeHealth.ok && remoteComputeHealth.capabilities.includes('compute-transcode');
    const nodeCapMax = (remoteComputeHealth.compute && remoteComputeHealth.compute.maxConcurrentTranscodes) || 2;
    const maxRemote = Math.max(1, Math.min(sysSettings.remote_compute_max_transcodes || 2, nodeCapMax));
    const romHasSlot = romCapable && remoteActiveCount < maxRemote;

    // 手動で「拡張ROM」に固定指定されたジョブは、全体自動分散がOFFでも拡張ROMが空いていれば即投入し、ローカルには流さない
    if (pinned === 'remote') {
        if (romHasSlot) {
            return { useRemote: true, allowLocal: false, nodeName: remoteComputeHealth.nodeName || '拡張ROM' };
        }
        return { useRemote: false, allowLocal: false };
    }

    if (!romHasSlot || sysSettings.remote_compute_enabled !== 1 || sysSettings.remote_compute_transcode !== 1) {
        return { useRemote: false, allowLocal: true };
    }
    if (job && job.ondemandInit) {
        return { useRemote: false, allowLocal: true };
    }
    const policy = sysSettings.remote_compute_policy || 'balanced';
    const cpuHigh = currentCpuPercent >= (sysSettings.remote_compute_cpu_threshold || 60);
    const localFull = localActiveCount >= maxLocalConcurrent;

    if (policy === 'prefer_remote') {
        return { useRemote: true, allowLocal: true, nodeName: remoteComputeHealth.nodeName || '拡張ROM' };
    }
    if (policy === 'overflow_only') {
        if (localFull || cpuHigh || (job && job.wasRemote)) {
            return { useRemote: true, allowLocal: true, nodeName: remoteComputeHealth.nodeName || '拡張ROM' };
        }
        return { useRemote: false, allowLocal: true };
    }
    if ((job && job.wasRemote) || localFull || cpuHigh || remoteActiveCount <= localActiveCount) {
        return { useRemote: true, allowLocal: true, nodeName: remoteComputeHealth.nodeName || '拡張ROM' };
    }
    return { useRemote: false, allowLocal: true };
}

async function processVideoOnRemoteNode(job, workerEntry) {
    const { filePath, videoId, outputDir, keepOriginal } = job;
    const onlyFailed = Boolean(job.onlyFailed);
    const wasRemote = Boolean(job.wasRemote);
    const isLiveArchive = videoId.startsWith('arch_');
    const absOutputDir = path.isAbsolute(outputDir) ? outputDir : safeJoin(__dirname, outputDir);
    initVideoDirs(absOutputDir);

    const shouldKeepOrig = (keepOriginal !== null && keepOriginal !== undefined)
        ? Boolean(keepOriginal)
        : (sysSettings.keep_original === 1);

    let workingInput = filePath;
    const origDest = safeJoin(absOutputDir, 'original.mp4');
    if (shouldKeepOrig && path.resolve(filePath) !== path.resolve(origDest)) {
        try {
            const isTempSrc = filePath.includes(`${path.sep}temp${path.sep}`) || filePath.includes('/temp/');
            if (!fs.existsSync(origDest) || fs.statSync(origDest).size < 1000) {
                if (isTempSrc) {
                    try {
                        await fs.promises.rename(filePath, origDest);
                    } catch (mvErr) {
                        await fs.promises.copyFile(filePath, origDest);
                        try { await fs.promises.unlink(filePath); } catch (e) {}
                    }
                } else {
                    await fs.promises.copyFile(filePath, origDest);
                }
            }
            if (fs.existsSync(origDest) && fs.statSync(origDest).size > 1000) {
                if (isTempSrc && fs.existsSync(filePath)) {
                    try { await fs.promises.unlink(filePath); } catch (e) {}
                }
                workingInput = origDest;
            }
        } catch (e) {}
    }

    if (!workingInput || !fs.existsSync(workingInput) || fs.statSync(workingInput).size < 500) {
        throw new Error(`元動画ファイルが見つかりません: ${workingInput}`);
    }

    const probeData = await new Promise((resolve) => {
        ffmpeg.ffprobe(workingInput, (err, meta) => resolve(err ? null : meta));
    });
    let origWidth = 1920, origHeight = 1080, isVertical = false, probedDuration = 0;
    if (probeData && probeData.format && probeData.format.duration) {
        probedDuration = parseFloat(probeData.format.duration) || 0;
        if (probedDuration > 0) db.run("UPDATE videos SET duration = ? WHERE id = ?", [probedDuration, videoId]);
    }
    if (probeData && probeData.streams) {
        const vStream = probeData.streams.find(s => s.codec_type === 'video');
        if (vStream) {
            origWidth = vStream.width || 1920;
            origHeight = vStream.height || 1080;
            const rot = (vStream.tags && (vStream.tags.rotate || vStream.tags.rotation)) ||
                (vStream.side_data_list && vStream.side_data_list[0] && vStream.side_data_list[0].rotation);
            if (rot === 90 || rot === 270 || rot === -90 || rot === -270) {
                const tmp = origWidth; origWidth = origHeight; origHeight = tmp;
            }
            if (origHeight > origWidth) isVertical = true;
        }
    }
    const origBaseRes = isVertical ? origWidth : origHeight;
    const hasAudioStream = Boolean(probeData && probeData.streams && probeData.streams.some(s => s.codec_type === 'audio'));
    db.run("UPDATE videos SET orig_width = ?, orig_height = ? WHERE id = ?", [origWidth, origHeight, videoId]);

    // ソフト字幕抽出はローカル元動画からバックグラウンド実行
    extractEmbeddedSubtitles(workingInput, videoId, __dirname, db, fts5Available).catch(() => {});

    let targetQualities;
    if (isLiveArchive) {
        const mainResName = origBaseRes >= 1080 ? '720p' : (origBaseRes >= 720 ? '720p' : '360p');
        targetQualities = QUALITIES.filter(q => q.name === mainResName || q.name === '360p');
        if (targetQualities.length === 0) targetQualities = [QUALITIES.find(q => q.name === '360p') || QUALITIES[0]];
        targetQualities = targetQualities.filter((q, idx, arr) => arr.findIndex(x => x.name === q.name) === idx);
    } else {
        targetQualities = QUALITIES.filter(q => q.height <= origBaseRes + 20);
        if (targetQualities.length === 0) targetQualities = [QUALITIES[QUALITIES.length - 1]];
    }
    const priorityOrder = ['360p', '480p', '720p', '1080p', '1440p', '2160p', '144p'];
    targetQualities.sort((a, b) => {
        const idxA = priorityOrder.indexOf(a.name);
        const idxB = priorityOrder.indexOf(b.name);
        return (idxA === -1 ? 99 : idxA) - (idxB === -1 ? 99 : idxB);
    });

    const existingStatusMap = {};
    if (onlyFailed) {
        const exRows = await new Promise(r => db.all("SELECT quality, status FROM encoding_status WHERE video_id = ?", [videoId], (e, rows) => r(rows || [])));
        exRows.forEach(er => { existingStatusMap[er.quality] = er; });
    }
    const qualitiesToEncode = targetQualities.filter(q => !(onlyFailed && existingStatusMap[q.name] && existingStatusMap[q.name].status === 'ready'));
    const needAudio = hasAudioStream && !(onlyFailed && existingStatusMap.audio && existingStatusMap.audio.status === 'ready');
    const posterFile = safeJoin(absOutputDir, 'thumb', 'poster', 'thumbnail.jpg');
    const rootThumb = safeJoin(absOutputDir, 'thumbnail.jpg');
    const hasPoster = (fs.existsSync(posterFile) && fs.statSync(posterFile).size > 1000) || (fs.existsSync(rootThumb) && fs.statSync(rootThumb).size > 1000);
    if (hasPoster) {
        if (!fs.existsSync(posterFile) && fs.existsSync(rootThumb)) try { fs.copyFileSync(rootThumb, posterFile); } catch (e) {}
        if (fs.existsSync(posterFile) && !fs.existsSync(rootThumb)) try { fs.copyFileSync(posterFile, rootThumb); } catch (e) {}
    }

    const cfg = getRemoteConfig();
    const remoteJobId = `tc_${videoId}_${Date.now()}`;
    workerEntry.remoteJobId = remoteJobId;
    const storeOutputInRom = Boolean(wasRemote || sysSettings.remote_storage_mode === 'always');

    // 入力ファイルがすでに拡張ROMにあればアップロードを完全スキップ
    let inputRelPath = `${videoId}/original.mp4`;
    const alreadyInRom = await checkRemoteFileExists(inputRelPath);
    if (!alreadyInRom) {
        inputRelPath = storeOutputInRom && shouldKeepOrig ? `${videoId}/original.mp4` : `_work/${remoteJobId}/input.mp4`;
        const totalBytes = fs.statSync(workingInput).size;
        const upMb = Math.round(totalBytes / 1048576);
        let sentBytes = 0;
        const upStartMs = Date.now();
        let lastUpTick = 0;
        workerEntry.stage = 'uploading_input';
        workerEntry.stageProgress = 0;
        workerEntry.stageDetail = `元動画を拡張ROMへ送信中 (0 / ${upMb}MB · 0%)`;
        const onUpProgress = (delta) => {
            sentBytes = Math.min(totalBytes, sentBytes + delta);
            const now = Date.now();
            if ((now - lastUpTick) < 300 && sentBytes < totalBytes) return;
            lastUpTick = now;
            const pct = totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 0;
            const elapsed = Math.max(0.2, (now - upStartMs) / 1000);
            const bps = sentBytes / elapsed;
            const mbps = (bps / 1048576).toFixed(1);
            const etaSec = bps > 1024 ? Math.ceil((totalBytes - sentBytes) / bps) : 0;
            workerEntry.stageProgress = pct;
            workerEntry.speed = `${mbps} MB/s`;
            workerEntry.etaSec = etaSec;
            workerEntry.stageDetail = `元動画を拡張ROMへ送信中 (${fmtBytesCompact(sentBytes)} / ${fmtBytesCompact(totalBytes)} · ${pct}% · ${mbps}MB/s${etaSec > 0 ? ` · 残り${fmtEtaShort(etaSec)}` : ''})`;
        };
        console.log(`[Remote Compute] Uploading input for ${videoId} -> ${inputRelPath} (${upMb}MB)`);
        if (totalBytes > 16 * 1024 * 1024 && !inputRelPath.startsWith('_work/')) {
            await uploadFileSmartToRemote(videoId, 'original.mp4', workingInput, onUpProgress, true);
        } else {
            await uploadRawPathToRemote(inputRelPath, workingInput, onUpProgress);
        }
        workerEntry.stageProgress = 100;
    } else {
        workerEntry.stage = 'starting';
        workerEntry.stageProgress = 0;
        workerEntry.stageDetail = '拡張ROM上の元動画を直接利用して準備中...';
        console.log(`[Remote Compute] Reusing existing original.mp4 on ROM node for ${videoId}`);
    }

    if (workerEntry.cancelled || workerEntry.migratingTo) {
        throw new Error(workerEntry.migratingTo ? '実行先移動のため停止' : 'キャンセルされました');
    }

    for (const q of qualitiesToEncode) {
        db.run("INSERT OR REPLACE INTO encoding_status (video_id, quality, status, progress, error_msg) VALUES (?, ?, 'pending', 0, NULL)", [videoId, q.name]);
    }
    if (needAudio) {
        db.run("INSERT OR REPLACE INTO encoding_status (video_id, quality, status, progress, error_msg) VALUES (?, 'audio', 'pending', 0, NULL)", [videoId]);
    } else if (!hasAudioStream) {
        db.run("INSERT OR REPLACE INTO encoding_status (video_id, quality, status, progress, error_msg) VALUES (?, 'audio', 'ready', 100, NULL)", [videoId]);
    }

    const reqPayload = {
        jobId: remoteJobId,
        videoId,
        inputRelPath,
        qualities: qualitiesToEncode.map(q => ({
            name: q.name, height: q.height, bitrate: q.bitrate, crf: q.crf || 0,
            maxrate: q.maxrate || q.bitrate, bufsize: q.bufsize || '5000k', preset: q.preset || 'fast'
        })),
        isVertical,
        isLiveArchive,
        hasAudioStream,
        duration: probedDuration,
        segTime: Math.max(2, sysSettings.hls_segment_time || 4),
        hwAccel: sysSettings.hw_accel || 'auto',
        hlsCodec: sysSettings.hls_codec || 'h264',
        loudnorm: sysSettings.loudnorm_enabled === 1,
        generateAudio: needAudio,
        generatePoster: !hasPoster,
        generateSprite: sysSettings.generate_seek_sprites === 1,
        seekIntervalSec: computeSeekIntervalSec(probedDuration, isLiveArchive),
        storeOutputInRom
    };

    const startRes = await remoteFetchBuffer('POST', `${cfg.url}/compute/transcode`, cfg.token, 15000, reqPayload);
    if (startRes.statusCode !== 202 && startRes.statusCode !== 200) {
        throw new Error(`ROM node rejected transcode (${startRes.statusCode}): ${startRes.body.toString('utf8').slice(0, 200)}`);
    }

    console.log(`[Remote Compute] Started transcode job ${remoteJobId} on ${workerEntry.nodeName} (storeInRom=${storeOutputInRom})`);
    workerEntry.stage = 'starting';
    workerEntry.stageDetail = '拡張ROMで変換開始中...';

    // ポーリングして進捗をリアルタイム同期
    let finalJob = null;
    let consecutivePollErrors = 0;
    let consecutiveNotFound = 0;
    while (true) {
        await new Promise(r => setTimeout(r, 1500));
        if (workerEntry.cancelled || workerEntry.migratingTo) {
            await cancelRemoteComputeJob(remoteJobId);
            throw new Error(workerEntry.migratingTo ? '実行先移動のため停止' : 'キャンセルされました');
        }
        let rj = null;
        try {
            const pRes = await remoteFetchBuffer('GET', `${cfg.url}/compute/jobs/${encodeURIComponent(remoteJobId)}`, cfg.token, 10000);
            if (pRes.statusCode === 404) {
                consecutiveNotFound++;
                if (consecutiveNotFound >= 2) throw new Error('拡張ROM上の変換ジョブが消失しました (ノード再起動等)');
                continue;
            }
            if (pRes.statusCode !== 200) {
                consecutivePollErrors++;
                if (consecutivePollErrors >= 5) throw new Error(`Remote job poll HTTP ${pRes.statusCode}`);
                continue;
            }
            consecutivePollErrors = 0;
            consecutiveNotFound = 0;
            const parsed = JSON.parse(pRes.body.toString('utf8'));
            rj = parsed && parsed.job;
        } catch (pollErr) {
            if (workerEntry.cancelled || workerEntry.migratingTo) {
                throw new Error(workerEntry.migratingTo ? '実行先移動のため停止' : 'キャンセルされました');
            }
            if (consecutiveNotFound >= 2) throw pollErr;
            consecutivePollErrors++;
            if (consecutivePollErrors >= 6) throw pollErr;
            continue;
        }
        if (!rj) continue;

        workerEntry.hwUsed = rj.hwUsed || workerEntry.hwUsed;
        workerEntry.stage = rj.stage || workerEntry.stage;
        workerEntry.stageDetail = rj.stageDetail || '';
        workerEntry.stageProgress = typeof rj.stageProgress === 'number' ? rj.stageProgress : (typeof rj.progress === 'number' ? rj.progress : 0);
        workerEntry.currentQuality = rj.currentQuality || null;
        workerEntry.speed = rj.speed || '';
        if (typeof rj.currentSec === 'number') workerEntry.currentSec = rj.currentSec;
        if (typeof rj.durationSec === 'number' && rj.durationSec > 0) workerEntry.totalSec = rj.durationSec;
        if (typeof rj.etaSec === 'number') workerEntry.etaSec = rj.etaSec;
        if (typeof rj.progress === 'number') workerEntry.remoteProgress = rj.progress;

        if (rj.qualityProgress && typeof rj.qualityProgress === 'object') {
            for (const [qName, qSt] of Object.entries(rj.qualityProgress)) {
                if (!qSt) continue;
                db.run(
                    "UPDATE encoding_status SET status = ?, progress = ?, error_msg = ? WHERE video_id = ? AND quality = ?",
                    [qSt.status || 'processing', Math.round(qSt.progress || 0), qSt.error || null, videoId, qName]
                );
            }
        }

        // done / error / cancelled は try/catch の外で即座に確定させる（握りつぶしによる無限ループ防止）
        if (rj.status === 'done') {
            finalJob = rj;
            break;
        }
        if (rj.status === 'error' || rj.status === 'cancelled') {
            throw new Error(rj.error || `Remote job ${rj.status}`);
        }
    }

    workerEntry.stage = 'downloading_output';
    workerEntry.stageProgress = 0;
    workerEntry.stageDetail = storeOutputInRom ? '軽量メタデータを同期中...' : '変換済みHLSファイルを回収中...';

    // 成果物回収
    const prefix = finalJob.outputRelPrefix || (storeOutputInRom ? videoId : `_work/${remoteJobId}/out`);
    const outFiles = Array.isArray(finalJob.outputFiles) ? finalJob.outputFiles : [];

    if (storeOutputInRom) {
        // 重いHLS本体は拡張ROMに置いたまま、サムネ/スプライト/メタデータ等の軽量ファイルのみローカルへ同期
        const lightFiles = outFiles.filter(f =>
            f.relPath.startsWith('thumb/') ||
            f.relPath === 'thumbnail.jpg' ||
            f.relPath.endsWith('.pts_v2.json') ||
            f.relPath.endsWith('seek.vtt')
        );
        let syncedCnt = 0;
        await runConcurrentPool(lightFiles, 4, async (f) => {
            const dest = resolveInside(absOutputDir, String(f.relPath || ''));
            if (!dest) return;
            await downloadRawPathFromRemote(`${prefix}/${f.relPath}`, dest).catch(() => {});
            syncedCnt++;
            const pct = lightFiles.length > 0 ? Math.round((syncedCnt / lightFiles.length) * 100) : 100;
            workerEntry.stageProgress = pct;
            workerEntry.stageDetail = `軽量メタデータを同期中 (${syncedCnt} / ${lightFiles.length}件 · ${pct}%)`;
        });
        const hasSprite = outFiles.some(f => f.relPath.endsWith('seek.vtt'));
        if (hasSprite) db.run("UPDATE videos SET has_sprite = 1 WHERE id = ?", [videoId]);
        db.run("UPDATE videos SET storage_location = 'remote', status = 'ready' WHERE id = ?", [videoId]);
        // ローカルの一時元動画は削除してSSD節約
        if (fs.existsSync(workingInput)) { try { fs.unlinkSync(workingInput); } catch (e) {} }
        if (fs.existsSync(origDest)) { try { fs.unlinkSync(origDest); } catch (e) {} }
    } else {
        let fetchedCnt = 0;
        await runConcurrentPool(outFiles, 6, async (f) => {
            const dest = resolveInside(absOutputDir, String(f.relPath || ''));
            if (!dest) return;
            await downloadRawPathFromRemote(`${prefix}/${f.relPath}`, dest);
            fetchedCnt++;
            const pct = outFiles.length > 0 ? Math.round((fetchedCnt / outFiles.length) * 100) : 100;
            workerEntry.stageProgress = pct;
            workerEntry.stageDetail = `変換済みHLSを回収中 (${fetchedCnt} / ${outFiles.length}ファイル · ${pct}%)`;
        });
        const hasSprite = outFiles.some(f => f.relPath.endsWith('seek.vtt'));
        if (hasSprite) db.run("UPDATE videos SET has_sprite = 1 WHERE id = ?", [videoId]);
        await new Promise(resolve => {
            db.get("SELECT COUNT(*) as ready_count FROM encoding_status WHERE video_id = ? AND quality != 'audio' AND status = 'ready'", [videoId], (err, row) => {
                if (!row || row.ready_count === 0) db.run("UPDATE videos SET status = 'error' WHERE id = ?", [videoId], () => resolve());
                else db.run("UPDATE videos SET status = 'ready' WHERE id = ? AND status IN ('processing', 'queued')", [videoId], () => resolve());
            });
        });
        await cleanupRemoteComputeJob(remoteJobId);
        if (!shouldKeepOrig && fs.existsSync(workingInput) && path.resolve(workingInput) !== path.resolve(origDest)) {
            try { fs.unlinkSync(workingInput); } catch (e) {}
        } else if (!shouldKeepOrig && fs.existsSync(origDest)) {
            try { fs.unlinkSync(origDest); } catch (e) {}
        }
    }

    // サムネイルDBフラグ反映
    if (fs.existsSync(safeJoin(absOutputDir, 'thumb', 'poster', 'thumbnail.jpg')) || fs.existsSync(safeJoin(absOutputDir, 'thumbnail.jpg'))) {
        db.run("UPDATE videos SET thumbnail = 'thumbnail.jpg' WHERE id = ? AND (thumbnail IS NULL OR thumbnail = '' OR thumbnail = 'default_thumb.jpg')", [videoId]);
    }
    console.log(`[Remote Compute] Transcode completed for ${videoId} on ${workerEntry.nodeName} (${outFiles.length} files, hw=${workerEntry.hwUsed})`);
    return { storeOutputInRom };
}

async function tryRemoteOndemandWindow({ videoId, qName, windowStart, windowSegs, segTime, baseStartOffset, isVertical, hasAudioStream, quality, storageLocation, absOutputDir }) {
    const cfg = getRemoteConfig();
    if (!cfg.enabled || sysSettings.remote_compute_enabled !== 1 || sysSettings.remote_compute_ondemand !== 1) return false;
    if (storageLocation !== 'remote') return false;
    if (!remoteComputeHealth.ok || !remoteComputeHealth.capabilities.includes('compute-ondemand')) return false;

    try {
        const res = await remoteFetchBuffer('POST', `${cfg.url}/compute/ondemand-window`, cfg.token, 45000, {
            videoId,
            qName,
            windowStart,
            windowSegs,
            segTime,
            baseStartOffset,
            isVertical,
            hasAudioStream,
            quality: {
                name: quality.name, height: quality.height, bitrate: quality.bitrate,
                crf: quality.crf || 0, maxrate: quality.maxrate || quality.bitrate, bufsize: quality.bufsize || '4500k'
            },
            inputRelPath: `${videoId}/original.mp4`
        });
        if (res.statusCode !== 200) return false;
        const data = JSON.parse(res.body.toString('utf8'));
        if (!data || !data.ok || !Array.isArray(data.files) || data.files.length === 0) return false;

        const qDir = safeJoin(absOutputDir, 'video', qName);
        fs.mkdirSync(qDir, { recursive: true });
        await runConcurrentPool(data.files, 4, async (f) => {
            const dest = safeJoin(qDir, `${qName}${f.segIdx}.ts`);
            await downloadRawPathFromRemote(f.relPath, dest);
        });
        markPtsV2Segments(qDir, windowStart, windowStart + windowSegs - 1);
        console.log(`[Remote OnDemand OK] ${videoId}/${qName} seg=${windowStart}..${windowStart + windowSegs - 1} encoded on ${remoteComputeHealth.nodeName}`);
        return true;
    } catch (e) {
        console.warn(`[Remote OnDemand Fallback -> Local] ${videoId}/${qName}:`, e.message);
        return false;
    }
}

async function runRemoteWhisperForMain({ videoId, rootDir, db: dbRef, lang, model, ftsAvailable, job, indexVttFileToDb: indexFn }) {
    const cfg = getRemoteConfig();
    if (!cfg.enabled) throw new Error('拡張ROMが無効です');
    const pushLog = (m) => {
        if (job) {
            job.logs.push(`[${new Date().toISOString().slice(11, 19)}] ${String(m).trim().slice(-220)}`);
            if (job.logs.length > 40) job.logs.shift();
        }
    };

    const remoteJobId = `wh_${videoId}_${Date.now()}`;
    if (job) {
        job.remoteJobId = remoteJobId;
        job.stage = 'preparing';
        job.stageDetail = '拡張ROMを確認中...';
    }

    // 拡張ROM上に audio.m4a / original.mp4 が既にあればそのまま使う（転送ゼロ！）
    let inputRelPath = null;
    if (await checkRemoteFileExists(`${videoId}/audio.m4a`)) {
        inputRelPath = `${videoId}/audio.m4a`;
        pushLog('拡張ROM上の音声ファイル(audio.m4a)を直接利用します');
    } else if (await checkRemoteFileExists(`${videoId}/original.mp4`)) {
        inputRelPath = `${videoId}/original.mp4`;
        pushLog('拡張ROM上の元動画(original.mp4)を直接利用します');
    } else {
        const localAudio = [
            path.join(rootDir, 'uploads', videoId, 'audio.m4a'),
            path.join(rootDir, 'uploads', videoId, 'original.mp4')
        ].find(p => fs.existsSync(p) && fs.statSync(p).size > 5000);
        if (!localAudio) throw new Error('文字起こし元の音声ファイルが見つかりません');
        inputRelPath = `_work/${remoteJobId}/${path.basename(localAudio)}`;
        const totalAudioBytes = fs.statSync(localAudio).size;
        const audioMb = Math.round(totalAudioBytes / 1048576 * 10) / 10;
        let sentAudioBytes = 0;
        const upStartMs = Date.now();
        let lastUpTick = 0;
        if (job) {
            job.stage = 'uploading_audio';
            job.stageProgress = 0;
            job.stageDetail = `音声を拡張ROMへ送信中 (0 / ${audioMb}MB · 0%)`;
        }
        pushLog(`拡張ROMへ音声を送信中 (${audioMb}MB)...`);
        await uploadRawPathToRemote(inputRelPath, localAudio, (delta) => {
            if (!job) return;
            sentAudioBytes = Math.min(totalAudioBytes, sentAudioBytes + delta);
            const now = Date.now();
            if ((now - lastUpTick) < 300 && sentAudioBytes < totalAudioBytes) return;
            lastUpTick = now;
            const pct = totalAudioBytes > 0 ? Math.min(100, Math.round((sentAudioBytes / totalAudioBytes) * 100)) : 0;
            const elapsed = Math.max(0.2, (now - upStartMs) / 1000);
            const bps = sentAudioBytes / elapsed;
            const mbps = (bps / 1048576).toFixed(1);
            const etaSec = bps > 1024 ? Math.ceil((totalAudioBytes - sentAudioBytes) / bps) : 0;
            job.stageProgress = pct;
            job.stageDetail = `音声を拡張ROMへ送信中 (${fmtBytesCompact(sentAudioBytes)} / ${fmtBytesCompact(totalAudioBytes)} · ${pct}% · ${mbps}MB/s${etaSec > 0 ? ` · 残り${fmtEtaShort(etaSec)}` : ''})`;
        });
        if (job) job.stageProgress = 100;
    }

    if (job && (job._cancelled || job._migratingTo === 'local')) {
        await cleanupRemoteComputeJob(remoteJobId);
        return { ok: false, error: job._migratingTo === 'local' ? 'メインサーバーへ移動' : 'キャンセルされました' };
    }

    if (job) {
        job.stage = 'starting';
        job.stageProgress = 0;
        job.stageDetail = '拡張ROMでWhisper起動中...';
    }
    const startRes = await remoteFetchBuffer('POST', `${cfg.url}/compute/whisper`, cfg.token, 15000, {
        jobId: remoteJobId,
        videoId,
        inputRelPath,
        lang,
        model
    });
    if (startRes.statusCode !== 202 && startRes.statusCode !== 200) {
        await cleanupRemoteComputeJob(remoteJobId);
        throw new Error(`ROM Whisper rejected (${startRes.statusCode}): ${startRes.body.toString('utf8').slice(0, 200)}`);
    }
    pushLog(`拡張ROM (${remoteComputeHealth.nodeName || 'ROM'}) で Whisper (${model}/${lang}) を実行中...`);

    const expectedModelMbMap = { tiny: 75, base: 145, small: 485, medium: 1530 };
    const expectedModelMb = expectedModelMbMap[model] || 500;
    let finalJob = null;
    let pollErrs = 0;
    let notFoundErrs = 0;
    let lastSyncedRemoteLog = '';
    let lastCacheProbeAt = 0;
    let prevCacheBytes = 0;
    let prevCacheTs = 0;
    let lastCacheSpeedStr = '';
    while (true) {
        await new Promise(r => setTimeout(r, 1500));
        if (job && (job._cancelled || job._migratingTo === 'local')) {
            await cancelRemoteComputeJob(remoteJobId);
            return { ok: false, error: job._migratingTo === 'local' ? 'メインサーバーへ移動' : 'キャンセルされました' };
        }
        let rj = null;
        try {
            const pRes = await remoteFetchBuffer('GET', `${cfg.url}/compute/jobs/${encodeURIComponent(remoteJobId)}`, cfg.token, 10000);
            if (pRes.statusCode === 404) {
                notFoundErrs++;
                if (notFoundErrs >= 2) throw new Error('拡張ROM上の文字起こしジョブが消失しました (ノード再起動等)');
                continue;
            }
            if (pRes.statusCode !== 200) {
                pollErrs++;
                if (pollErrs >= 5) throw new Error(`Remote whisper poll HTTP ${pRes.statusCode}`);
                continue;
            }
            pollErrs = 0;
            notFoundErrs = 0;
            const parsed = JSON.parse(pRes.body.toString('utf8'));
            rj = parsed && parsed.job;
        } catch (err) {
            if (job && (job._cancelled || job._migratingTo === 'local')) {
                return { ok: false, error: job._migratingTo === 'local' ? 'メインサーバーへ移動' : 'キャンセルされました' };
            }
            if (notFoundErrs >= 2) throw err;
            pollErrs++;
            if (pollErrs >= 6) throw err;
            continue;
        }
        if (!rj) continue;

        if (job) {
            if (rj.durationSec > 0) job.durationSec = rj.durationSec;
            if (rj.progressSec > 0) job.progressSec = rj.progressSec;
            if (rj.cuesCount > 0) job.cuesCount = rj.cuesCount;
            if (rj.hwUsed) job.hwUsed = rj.hwUsed;
            if (rj.stage) {
                if (rj.stage === 'transcribing' && !job.transcribeStartedAt) {
                    job.transcribeStartedAt = Date.now();
                }
                job.stage = rj.stage;
            }
            if (typeof rj.stageProgress === 'number' && rj.stageProgress > 0) {
                job.stageProgress = rj.stageProgress;
            }
            if (rj.lastCueText) job.lastCueText = rj.lastCueText;
            if (rj.stageDetail) {
                job.stageDetail = rj.stageDetail;
            } else if (rj.stage === 'decoding_audio') {
                job.stageProgress = 0;
                job.stageDetail = '音声を16kHzモノラルへ解析・デコード中...';
            } else if (rj.stage && rj.stage.startsWith('loading_model')) {
                // モデル初回DLの進捗を拡張ROMの _whisper-cache サイズからリアルタイム算出
                const nowMs = Date.now();
                if ((nowMs - lastCacheProbeAt) >= 4000) {
                    lastCacheProbeAt = nowMs;
                    try {
                        const cRes = await remoteFetchBuffer('GET', `${cfg.url}/list/_whisper-cache`, cfg.token, 5000);
                        if (cRes.statusCode === 200) {
                            const cData = JSON.parse(cRes.body.toString('utf8'));
                            const prefix = `models--Systran--faster-whisper-${model}/`;
                            const mFiles = (cData.files || []).filter(f => String(f.path || '').startsWith(prefix));
                            const incBytes = mFiles
                                .filter(f => String(f.path || '').endsWith('.incomplete'))
                                .reduce((acc, f) => acc + (Number(f.size) || 0), 0);
                            const blobBytes = mFiles
                                .filter(f => String(f.path || '').includes('/blobs/') && !String(f.path || '').endsWith('.incomplete'))
                                .reduce((acc, f) => acc + (Number(f.size) || 0), 0);
                            const totalCurBytes = incBytes + blobBytes;
                            if (incBytes > 0) {
                                const dlMb = Math.round(totalCurBytes / 1048576);
                                const dlPct = Math.min(99, Math.round((dlMb / expectedModelMb) * 100));
                                job.stageProgress = dlPct;
                                let spdPart = '';
                                if (prevCacheTs > 0 && totalCurBytes > prevCacheBytes) {
                                    const dt = Math.max(0.5, (nowMs - prevCacheTs) / 1000);
                                    const bps = (totalCurBytes - prevCacheBytes) / dt;
                                    const remBytes = Math.max(0, expectedModelMb * 1048576 - totalCurBytes);
                                    const etaS = bps > 1024 ? Math.ceil(remBytes / bps) : 0;
                                    lastCacheSpeedStr = `${(bps / 1048576).toFixed(2)}MB/s${etaS > 0 ? ` · 残り${fmtEtaShort(etaS)}` : ''}`;
                                }
                                if (lastCacheSpeedStr) spdPart = ` · ${lastCacheSpeedStr}`;
                                prevCacheBytes = totalCurBytes;
                                prevCacheTs = nowMs;
                                job.stageDetail = `初回モデルDL中 (${model}: ${dlMb}MB / 約${expectedModelMb}MB · ${dlPct}%${spdPart})`;
                            } else if (blobBytes > 10 * 1048576) {
                                job.stageProgress = 99;
                                job.stageDetail = `モデルをメモリへ読込中 (${model})...`;
                            } else {
                                job.stageProgress = 0;
                                job.stageDetail = `初回モデルDL準備中 (${model})...`;
                            }
                        }
                    } catch (e) {}
                }
                if (!job.stageDetail) job.stageDetail = `モデル読込・初回DL中 (${model})...`;
            } else if (rj.stage === 'transcribing') {
                job.stageProgress = 0;
                job.stageDetail = job.cuesCount > 0 ? '' : '最初の音声区間を解析中...';
            }
            if (Array.isArray(rj.logs) && rj.logs.length > 0) {
                const lastIdx = lastSyncedRemoteLog ? rj.logs.lastIndexOf(lastSyncedRemoteLog) : -1;
                const fresh = lastIdx >= 0 ? rj.logs.slice(lastIdx + 1) : rj.logs.slice(-4);
                for (const l of fresh) {
                    const pm = l.match(/PROGRESS\s+[\d.]+\s+\d+\s+(.+)/);
                    if (pm && pm[1]) job.lastCueText = pm[1].trim();
                    if (job.logs[job.logs.length - 1] !== l) {
                        job.logs.push(l);
                        if (job.logs.length > 40) job.logs.shift();
                    }
                }
                lastSyncedRemoteLog = rj.logs[rj.logs.length - 1];
            }
            // 文字起こし速度・残り時間算出
            if (job.progressSec > 0 && job.durationSec > 0 && job.transcribeStartedAt) {
                const elap = Math.max(1, (Date.now() - job.transcribeStartedAt) / 1000);
                const factor = job.progressSec / elap;
                job.speedFactor = Math.round(factor * 10) / 10;
                job.etaSec = factor > 0.05 ? Math.ceil(Math.max(0, job.durationSec - job.progressSec) / factor) : 0;
            }
        }

        // done / error / cancelled は try/catch の外で即座に終了（無限ループ防止）
        if (rj.status === 'done') { finalJob = rj; break; }
        if (rj.status === 'error' || rj.status === 'cancelled') {
            throw new Error(rj.error || `Remote whisper ${rj.status}`);
        }
    }

    if (job) {
        job.stage = 'downloading_vtt';
        job.stageDetail = '字幕ファイルを取得・登録中...';
    }

    const subDir = path.join(rootDir, 'uploads', videoId, 'subtitles');
    fs.mkdirSync(subDir, { recursive: true });
    const outName = `${lang}_whisper.vtt`;
    const outVtt = path.join(subDir, outName);
    await downloadRawPathFromRemote(finalJob.outputRelPath || `_work/${remoteJobId}/out/${outName}`, outVtt);
    await cleanupRemoteComputeJob(remoteJobId);

    const cuesCount = await indexFn(dbRef, videoId, outVtt, ftsAvailable);
    return { ok: true, filename: outName, cuesCount, model };
}

setRemoteWhisperBridge({
    canRunRemote: (activeRemoteCount, opts = {}) => {
        const cfg = getRemoteConfig();
        const manualOverride = Boolean(opts && opts.manualOverride);
        const nodeAvailable = Boolean(cfg.enabled && remoteComputeHealth.ok && remoteComputeHealth.capabilities.includes('compute-whisper'));
        if (nodeAvailable && (manualOverride || (sysSettings.remote_compute_enabled === 1 && sysSettings.remote_compute_whisper === 1))) {
            const maxW = (remoteComputeHealth.compute && remoteComputeHealth.compute.maxConcurrentWhisper) || 1;
            if (activeRemoteCount < maxW) {
                const policy = sysSettings.remote_compute_policy || 'balanced';
                const cuda = Boolean(remoteComputeHealth.compute && remoteComputeHealth.compute.whisper && remoteComputeHealth.compute.whisper.cuda);
                const cpuHigh = currentCpuPercent >= (sysSettings.remote_compute_cpu_threshold || 60);
                return {
                    ok: true,
                    nodeAvailable: true,
                    nodeName: remoteComputeHealth.nodeName || '拡張ROM',
                    cuda,
                    preferRemote: manualOverride || policy === 'prefer_remote' || (policy === 'balanced' && (cuda || cpuHigh || activeRemoteCount === 0)),
                    allowParallelLocal: policy === 'balanced' && !cpuHigh
                };
            }
        }
        return { ok: false, nodeAvailable };
    },
    runRemoteWhisper: async (params) => {
        return await runRemoteWhisperForMain(params);
    },
    cancelRemoteWhisper: cancelRemoteComputeJob
});

function proxyRemoteFile(req, res, videoId, relPath, fallbackMime = 'application/octet-stream') {
    // 1. ローカル LRU ホットキャッシュ命中時は SSD から即座に返却
    const canCache = req.method === 'GET' && !req.headers.range && !relPath.endsWith('original.mp4');
    if (canCache && remoteLruCache) {
        const hitPath = remoteLruCache.getCachedFile(videoId, relPath);
        if (hitPath) {
            res.setHeader('X-StreamCast-Cache', 'HIT');
            res.type(fallbackMime);
            res.sendFile(hitPath);
            return Promise.resolve(true);
        }
    }

    const cfg = getRemoteConfig();
    if (!cfg.enabled || !cfg.url || !cfg.token) return Promise.resolve(false);
    const encodedRel = relPath.split('/').map(encodeURIComponent).join('/');
    const targetUrl = `${cfg.url}/files/${encodeURIComponent(videoId)}/${encodedRel}`;

    return new Promise((resolve) => {
        try {
            const u = new URL(targetUrl);
            const client = getHttpClient(targetUrl);
            const reqHeaders = { 'X-Storage-Token': cfg.token };
            if (req.headers.range) reqHeaders['Range'] = req.headers.range;

            const upReq = client.request({
                protocol: u.protocol,
                hostname: u.hostname,
                port: u.port || (u.protocol === 'https:' ? 443 : 80),
                path: u.pathname + u.search,
                method: req.method === 'HEAD' ? 'HEAD' : 'GET',
                agent: getRemoteAgent(targetUrl),
                headers: reqHeaders
            }, (upRes) => {
                if (upRes.statusCode === 404 || upRes.statusCode >= 500) {
                    upRes.resume();
                    return resolve(false);
                }
                const contentLen = parseInt(upRes.headers['content-length'] || '0', 10);
                const outHeaders = {
                    'Content-Type': upRes.headers['content-type'] || fallbackMime,
                    'Accept-Ranges': upRes.headers['accept-ranges'] || 'bytes',
                    'X-StreamCast-Cache': 'MISS'
                };
                if (upRes.headers['content-length']) outHeaders['Content-Length'] = upRes.headers['content-length'];
                if (upRes.headers['content-range']) outHeaders['Content-Range'] = upRes.headers['content-range'];

                res.writeHead(upRes.statusCode, outHeaders);
                if (req.method === 'HEAD') {
                    upRes.resume();
                    res.end();
                    return resolve(true);
                }
                const shouldTeeCache = canCache && upRes.statusCode === 200 && contentLen > 0 && contentLen <= 20 * 1024 * 1024;
                const cacheBufs = shouldTeeCache ? [] : null;
                if (cacheBufs) {
                    upRes.on('data', chunk => cacheBufs.push(chunk));
                }
                upRes.pipe(res);
                upRes.on('end', () => {
                    if (cacheBufs && cacheBufs.length > 0) {
                        remoteLruCache.putBuffer(videoId, relPath, Buffer.concat(cacheBufs));
                    }
                    resolve(true);
                });
                upRes.on('error', () => resolve(true));
            });
            upReq.setNoDelay(true);
            req.on('close', () => { try { upReq.destroy(); } catch (e) {} });
            upReq.on('error', () => resolve(false));
            upReq.end();
        } catch (e) {
            resolve(false);
        }
    });
}

function collectLocalVideoFiles(baseDir, currentDir = baseDir, out = []) {
    if (!fs.existsSync(currentDir)) return out;
    for (const ent of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const full = path.join(currentDir, ent.name);
        if (ent.isDirectory()) collectLocalVideoFiles(baseDir, full, out);
        else if (ent.isFile()) out.push({ rel: path.relative(baseDir, full).replace(/\\/g, '/'), full });
    }
    return out;
}

const activeOffloadJobs = new Set();
const remoteTransferStatus = new Map(); // videoId -> { videoId, title, direction, totalBytes, transferredBytes, percent, currentFile, filesDone, filesTotal, speedBytesPerSec, etaSeconds, status, error, startedAt, updatedAt }

function initTransferTracker(videoId, title, direction, totalBytes, filesTotal) {
    const now = Date.now();
    const state = {
        videoId,
        title: title || videoId,
        direction,
        totalBytes: Math.max(0, totalBytes),
        transferredBytes: 0,
        percent: 0,
        currentFile: '',
        filesDone: 0,
        filesTotal,
        speedBytesPerSec: 0,
        etaSeconds: 0,
        status: 'transferring',
        error: null,
        startedAt: now,
        updatedAt: now
    };
    remoteTransferStatus.set(videoId, state);
    return state;
}

function updateTransferProgress(state, deltaBytes) {
    if (!state) return;
    state.transferredBytes = Math.min(state.totalBytes || state.transferredBytes + deltaBytes, state.transferredBytes + deltaBytes);
    const now = Date.now();
    state.updatedAt = now;
    const elapsedSec = Math.max(0.2, (now - state.startedAt) / 1000);
    state.speedBytesPerSec = Math.round(state.transferredBytes / elapsedSec);
    if (state.totalBytes > 0) {
        state.percent = Math.min(99, Math.round((state.transferredBytes / state.totalBytes) * 100));
        const remaining = Math.max(0, state.totalBytes - state.transferredBytes);
        state.etaSeconds = state.speedBytesPerSec > 0 ? Math.ceil(remaining / state.speedBytesPerSec) : 0;
    }
}

async function offloadVideoToRemote(videoId) {
    if (activeOffloadJobs.has(videoId)) throw new Error('この動画は現在転送中です');
    const cfg = getRemoteConfig();
    const health = await checkRemoteStorageHealth(null, null, 5000);
    if (!health.ok) {
        throw new Error(`拡張ROM (${health.url || '未設定'}) に接続できません: ${health.error || 'Offline'}`);
    }

    const videoDir = safeJoin(__dirname, 'uploads', videoId);
    if (!fs.existsSync(videoDir)) throw new Error('ローカルの動画フォルダが見つかりません');

    const vRow = await new Promise(r => db.get("SELECT title FROM videos WHERE id = ?", [videoId], (e, row) => r(row)));
    const allFiles = collectLocalVideoFiles(videoDir).map(f => {
        let size = 0;
        try { size = fs.statSync(f.full).size; } catch (e) {}
        return { ...f, size };
    });
    if (allFiles.length === 0) throw new Error('転送するファイルがありません');

    // 既存のリモートファイル一覧を確認して、同一サイズの .ts / .mp4 / .jpg / .m4a は重複転送をスキップ
    const remoteSizeMap = new Map();
    try {
        const listRes = await remoteFetchBuffer('GET', `${cfg.url}/list/${encodeURIComponent(videoId)}`, cfg.token, 8000);
        if (listRes.statusCode === 200) {
            const payload = JSON.parse(listRes.body.toString('utf8'));
            if (Array.isArray(payload.files)) {
                payload.files.forEach(rf => remoteSizeMap.set(rf.path, rf.size));
            }
        }
    } catch (e) {}

    const filesToUpload = allFiles.filter(f => {
        if (f.rel.endsWith('.m3u8') || f.rel.endsWith('.json')) return true;
        const rSize = remoteSizeMap.get(f.rel);
        return !(rSize !== undefined && rSize === f.size && f.size > 0);
    });

    const totalBytes = filesToUpload.reduce((sum, f) => sum + f.size, 0);
    const supportsChunked = Array.isArray(health.capabilities) && health.capabilities.includes('chunked-upload');
    const CONCURRENCY = 12;

    activeOffloadJobs.add(videoId);
    const tracker = initTransferTracker(videoId, vRow && vRow.title, 'offload', Math.max(1, totalBytes), Math.max(1, filesToUpload.length));
    try {
        cancelOndemandJobsForVideo(videoId);

        let uploadedBatchBytes = 0;
        await runConcurrentPool(filesToUpload, CONCURRENCY, async (f) => {
            tracker.currentFile = f.rel;
            const sent = await uploadFileSmartToRemote(
                videoId,
                f.rel,
                f.full,
                (delta) => updateTransferProgress(tracker, delta),
                supportsChunked
            );
            uploadedBatchBytes += sent;
            tracker.filesDone++;
        });

        // 実際のリモート側合計容量を取得してDBへ反映 (差分スキップ分も含めた総容量)
        let finalRemoteSize = uploadedBatchBytes;
        try {
            const finalListRes = await remoteFetchBuffer('GET', `${cfg.url}/list/${encodeURIComponent(videoId)}`, cfg.token, 8000);
            if (finalListRes.statusCode === 200) {
                const p2 = JSON.parse(finalListRes.body.toString('utf8'));
                if (Array.isArray(p2.files) && p2.files.length > 0) {
                    finalRemoteSize = p2.files.reduce((s, x) => s + (x.size || 0), 0);
                }
            }
        } catch (e) {}

        await new Promise((resolve, reject) => {
            db.run(
                "UPDATE videos SET storage_location = 'remote', remote_size = ? WHERE id = ?",
                [finalRemoteSize, videoId],
                (err) => err ? reject(err) : resolve()
            );
        });

        // ローカルの重たい動画実体 (original.mp4, audio.m4a, video/*) を削除し、サムネイルのみ軽量キャッシュとして保持
        try { fs.rmSync(safeJoin(videoDir, 'video'), { recursive: true, force: true }); } catch (e) {}
        try { if (fs.existsSync(safeJoin(videoDir, 'original.mp4'))) fs.unlinkSync(safeJoin(videoDir, 'original.mp4')); } catch (e) {}
        try { if (fs.existsSync(safeJoin(videoDir, `${videoId}.mp4`))) fs.unlinkSync(safeJoin(videoDir, `${videoId}.mp4`)); } catch (e) {}
        try { if (fs.existsSync(safeJoin(videoDir, 'audio.m4a'))) fs.unlinkSync(safeJoin(videoDir, 'audio.m4a')); } catch (e) {}

        tracker.transferredBytes = Math.max(1, totalBytes);
        tracker.percent = 100;
        tracker.etaSeconds = 0;
        tracker.status = 'completed';
        tracker.updatedAt = Date.now();
        setTimeout(() => {
            if (remoteTransferStatus.get(videoId) === tracker) remoteTransferStatus.delete(videoId);
        }, 12000);

        const after = await getVideoStorageBreakdown(videoId);
        console.log(`[Remote ROM Offload OK] ${videoId}: batch=${uploadedBatchBytes}B totalRemote=${finalRemoteSize}B (skipped=${allFiles.length - filesToUpload.length}, conc=${CONCURRENCY}) -> ${health.url}`);
        return { uploadedTotal: finalRemoteSize, batchBytes: uploadedBatchBytes, localRemaining: after.totalSize };
    } catch (err) {
        tracker.status = 'error';
        tracker.error = err.message;
        tracker.updatedAt = Date.now();
        setTimeout(() => {
            if (remoteTransferStatus.get(videoId) === tracker) remoteTransferStatus.delete(videoId);
        }, 20000);
        throw err;
    } finally {
        activeOffloadJobs.delete(videoId);
    }
}

async function recallVideoToLocal(videoId) {
    if (activeOffloadJobs.has(videoId)) throw new Error('この動画は現在転送中です');
    const cfg = getRemoteConfig();
    if (!cfg.url || !cfg.token) throw new Error('拡張ROM設定が未完了です');

    activeOffloadJobs.add(videoId);
    let tracker = null;
    try {
        const vRow = await new Promise(r => db.get("SELECT title FROM videos WHERE id = ?", [videoId], (e, row) => r(row)));
        const listRes = await remoteFetchBuffer('GET', `${cfg.url}/list/${encodeURIComponent(videoId)}`, cfg.token, 10000);
        if (listRes.statusCode !== 200) throw new Error(`拡張ROMからファイル一覧を取得できません (HTTP ${listRes.statusCode})`);
        const payload = JSON.parse(listRes.body.toString('utf8'));
        const files = Array.isArray(payload.files) ? payload.files : [];
        if (files.length === 0) throw new Error('拡張ROM上にファイルが見つかりません');

        const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
        tracker = initTransferTracker(videoId, vRow && vRow.title, 'recall', totalBytes, files.length);

        const localDir = safeJoin(__dirname, 'uploads', videoId);
        fs.mkdirSync(localDir, { recursive: true });
        let downloadedTotal = 0;
        const CONCURRENCY = 12;
        await runConcurrentPool(files, CONCURRENCY, async (f) => {
            tracker.currentFile = f.path;
            const dest = resolveInside(localDir, ...String(f.path || '').split('/'));
            if (!dest) return;
            downloadedTotal += await downloadFileFromRemote(videoId, f.path, dest, (delta) => updateTransferProgress(tracker, delta));
            tracker.filesDone++;
        });

        await new Promise((resolve, reject) => {
            db.run(
                "UPDATE videos SET storage_location = 'local', remote_size = 0 WHERE id = ?",
                [videoId],
                (err) => err ? reject(err) : resolve()
            );
        });
        await deleteRemoteVideoDir(videoId);

        tracker.transferredBytes = downloadedTotal;
        tracker.percent = 100;
        tracker.etaSeconds = 0;
        tracker.status = 'completed';
        tracker.updatedAt = Date.now();
        setTimeout(() => {
            if (remoteTransferStatus.get(videoId) === tracker) remoteTransferStatus.delete(videoId);
        }, 12000);

        console.log(`[Remote ROM Recall OK] ${videoId}: ${downloadedTotal} bytes restored to local`);
        return { downloadedTotal };
    } catch (err) {
        if (tracker) {
            tracker.status = 'error';
            tracker.error = err.message;
            tracker.updatedAt = Date.now();
            setTimeout(() => {
                if (remoteTransferStatus.get(videoId) === tracker) remoteTransferStatus.delete(videoId);
            }, 20000);
        }
        throw err;
    } finally {
        activeOffloadJobs.delete(videoId);
    }
}

router.get('/api/admin/remote-storage/health', requireAdmin, async (req, res) => {
    const testUrl = req.query.url !== undefined ? String(req.query.url).trim() : null;
    const testToken = req.query.token !== undefined ? String(req.query.token) : null;
    if (testUrl) {
        try {
            const u = new URL(testUrl);
            const h = (u.hostname || '').toLowerCase();
            if ((u.protocol !== 'https:' && u.protocol !== 'http:') || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.startsWith('169.254.')) {
                return res.status(400).json({ ok: false, error: 'ループバック・メタデータURLはテスト対象に指定できません' });
            }
        } catch (e) {
            return res.status(400).json({ ok: false, error: 'URL形式が不正です' });
        }
    }
    const result = await checkRemoteStorageHealth(testUrl, testToken, 5000);
    if (testUrl === null && testToken === null && result) {
        remoteComputeHealth.ts = Date.now();
        remoteComputeHealth.ok = Boolean(result.ok);
        remoteComputeHealth.nodeName = result.nodeName || '拡張ROM';
        remoteComputeHealth.capabilities = Array.isArray(result.capabilities) ? result.capabilities : [];
        remoteComputeHealth.compute = result.compute || null;
        remoteComputeHealth.hasComputeApi = Boolean(result.ok && result.compute && (remoteComputeHealth.capabilities.includes('compute-transcode') || remoteComputeHealth.capabilities.includes('compute-whisper')));
    }
    result.activeTransfers = Array.from(remoteTransferStatus.values());
    res.json(result);
});

router.post('/api/admin/remote-storage/refresh-caps', requireAdmin, async (req, res) => {
    const cfg = getRemoteConfig();
    if (!cfg.url || !cfg.token) return res.status(400).json({ error: '拡張ROMのURL・トークンが未設定です' });
    try {
        await remoteFetchBuffer('POST', `${cfg.url}/compute/refresh-caps`, cfg.token, 15000);
        const h = await refreshRemoteComputeHealth(true);
        res.json({ ok: true, remoteCompute: getRemoteComputeSummary(), health: h });
    } catch (e) {
        res.status(502).json({ error: e.message });
    }
});

router.post('/api/admin/remote-storage/install-whisper', requireAdmin, async (req, res) => {
    const cfg = getRemoteConfig();
    if (!cfg.url || !cfg.token) return res.status(400).json({ error: '拡張ROMのURL・トークンが未設定です' });
    try {
        const r = await remoteFetchBuffer('POST', `${cfg.url}/compute/install-whisper`, cfg.token, 15000);
        res.status(r.statusCode).type('application/json').send(r.body);
    } catch (e) {
        res.status(502).json({ error: e.message });
    }
});

router.get('/api/admin/remote-storage/install-whisper', requireAdmin, async (req, res) => {
    const cfg = getRemoteConfig();
    if (!cfg.url || !cfg.token) return res.status(400).json({ error: '拡張ROMのURL・トークンが未設定です' });
    try {
        const r = await remoteFetchBuffer('GET', `${cfg.url}/compute/install-whisper`, cfg.token, 10000);
        if (r.statusCode === 200) refreshRemoteComputeHealth(true).catch(() => {});
        res.status(r.statusCode).type('application/json').send(r.body);
    } catch (e) {
        res.status(502).json({ error: e.message });
    }
});

router.get('/api/admin/remote-storage/progress', requireAdmin, (req, res) => {
    res.json({ activeTransfers: Array.from(remoteTransferStatus.values()) });
});

router.post('/api/admin/videos/:id/offload', requireAdmin, async (req, res) => {
    const vid = req.params.id;
    const isAsync = req.query.async === '1' || (req.body && req.body.async === true);
    if (isAsync) {
        if (activeOffloadJobs.has(vid)) {
            return res.json({ started: true, alreadyRunning: true, videoId: vid, message: '現在転送が進行中です' });
        }
        const health = await checkRemoteStorageHealth(null, null, 4000);
        if (!health.ok) {
            return res.status(400).json({ error: `拡張ROM (${health.url || '未設定'}) に接続できません: ${health.error || 'Offline'}` });
        }
        offloadVideoToRemote(vid).catch(err => console.error(`[Async Offload Error] ${vid}:`, err.message));
        return res.json({ started: true, videoId: vid, message: '拡張ROMへのバックグラウンド転送を開始しました' });
    }
    try {
        const r = await offloadVideoToRemote(vid);
        res.json({ message: '拡張ROM (tatsu-vpn-home) へ移動しました', ...r });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

router.post('/api/admin/videos/:id/recall', requireAdmin, async (req, res) => {
    const vid = req.params.id;
    const isAsync = req.query.async === '1' || (req.body && req.body.async === true);
    if (isAsync) {
        if (activeOffloadJobs.has(vid)) {
            return res.json({ started: true, alreadyRunning: true, videoId: vid, message: '現在復元が進行中です' });
        }
        recallVideoToLocal(vid).catch(err => console.error(`[Async Recall Error] ${vid}:`, err.message));
        return res.json({ started: true, videoId: vid, message: 'ローカルSSDへの復元を開始しました' });
    }
    try {
        const r = await recallVideoToLocal(vid);
        res.json({ message: 'ローカルSSDへ復元しました', ...r });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

router.get('/api/admin/remote-storage/kit/:filename', requireAdmin, (req, res) => {
    const fn = req.params.filename;
    const kitDir = safeJoin(__dirname, 'remote-storage-node');
    if (fn === 'storage-node.js' || fn === 'start-rom-server.bat') {
        const fp = safeJoin(kitDir, fn);
        if (!fs.existsSync(fp)) return res.status(404).send('Not found');
        return res.download(fp, fn);
    }
    if (fn === 'setup-and-start.ps1') {
        const fp = safeJoin(kitDir, 'setup-and-start.ps1');
        if (!fs.existsSync(fp)) return res.status(404).send('Not found');
        let content = fs.readFileSync(fp, 'utf8');
        const activeToken = sysSettings.remote_storage_token || '';
        if (activeToken) {
            // PowerShell 単一引用符エスケープ (変数展開 $ やバッククォート注入を完全防止)
            const psEscapedToken = String(activeToken).replace(/'/g, "''");
            content = content.replace('[string]$Token = ""', `[string]$Token = '${psEscapedToken}'`);
        }
        res.setHeader('Content-Disposition', 'attachment; filename="setup-and-start.ps1"');
        res.type('text/plain; charset=utf-8');
        return res.send(content);
    }
    return res.status(404).send('Invalid file');
});

router.get('/api/admin/storage', requireAdmin, async (req, res) => {
    try {
        const uploadsDir = safeJoin(__dirname, 'uploads');
        if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
        
        let freeSpace = 0, totalSpace = 0;
        try {
            if (fs.statfsSync) {
                const stats = fs.statfsSync(uploadsDir);
                freeSpace = stats.bavail * stats.bsize;
                totalSpace = stats.blocks * stats.bsize;
            }
        } catch (e) {}

        const remoteHealthPromise = checkRemoteStorageHealth(null, null, 2500);

        const dirs = fs.readdirSync(uploadsDir);
        let totalUsed = 0;
        const usageMap = {};

        for (const dir of dirs) {
            if (dir === 'temp' || dir === 'users' || dir === 'playlists' || dir === 'live' || dir === 'live_hls') continue;
            const videoDir = safeJoin(uploadsDir, dir);
            if (fs.statSync(videoDir).isDirectory()) {
                const b = await getVideoStorageBreakdown(dir);
                totalUsed += b.totalSize;
                usageMap[dir] = {
                    id: dir,
                    size: b.totalSize,
                    original_size: b.originalSize,
                    hls_size: b.hlsSize,
                    thumb_size: b.thumbSize,
                    audio_size: b.audioSize,
                    has_original: b.hasOriginal,
                    qualities: b.qualities
                };
            }
        }

        const remoteHealth = await remoteHealthPromise;
        db.all("SELECT id, title, transcode_mode, storage_location, remote_size, views, last_viewed_at, created_at FROM videos", [], (err, rows) => {
            const list = [];
            const seen = new Set();
            (rows || []).forEach(r => {
                seen.add(r.id);
                const u = usageMap[r.id] || { id: r.id, size: 0, original_size: 0, hls_size: 0, thumb_size: 0, audio_size: 0, has_original: false, qualities: {} };
                list.push({
                    ...u,
                    title: r.title,
                    transcode_mode: r.transcode_mode || 'pre',
                    storage_location: r.storage_location || 'local',
                    remote_size: r.remote_size || 0,
                    views: r.views || 0,
                    last_viewed_at: r.last_viewed_at || r.created_at
                });
            });
            Object.values(usageMap).forEach(u => {
                if (!seen.has(u.id)) list.push({ ...u, storage_location: 'local', remote_size: 0, views: 0 });
            });
            list.sort((a, b) => ((b.size || 0) + (b.remote_size || 0)) - ((a.size || 0) + (a.remote_size || 0)));
            const remoteVideos = list.filter(v => v.storage_location === 'remote');
            const remoteTotalStoredBytes = remoteVideos.reduce((s, v) => s + (v.remote_size || 0), 0);
            res.json({
                freeSpace,
                totalSpace,
                totalUsed,
                remoteHealth,
                remoteTotalStoredBytes,
                remoteVideoCount: remoteVideos.length,
                activeTransfers: Array.from(remoteTransferStatus.values()),
                videos: list
            });
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

router.get('/api/admin/transcode-settings', requireAdmin, (req, res) => {
    db.all("SELECT * FROM transcode_settings ORDER BY height DESC", (err, rows) => res.json(rows || []));
});

router.put('/api/admin/transcode-settings', requireAdmin, async (req, res) => {
    const { settings } = req.body || {};
    if (!Array.isArray(settings) || settings.length === 0 || settings.length > 20) return res.status(400).json({ error: 'Invalid format' });
    const ALLOWED_PRESETS = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow']);
    const cleanRows = [];
    for (const s of settings) {
        const h = Math.max(144, Math.min(4320, parseInt(s.height, 10) || 720));
        const name = String(s.name || `${h}p`).trim();
        if (!/^[a-zA-Z0-9_-]{1,24}$/.test(name)) return res.status(400).json({ error: `無効な画質名です: ${name}` });
        const br = /^\d{2,6}[kKmM]?$/.test(String(s.bitrate || '')) ? String(s.bitrate) : '2500k';
        const mr = /^\d{2,6}[kKmM]?$/.test(String(s.maxrate || '')) ? String(s.maxrate) : br;
        const bs = /^\d{2,6}[kKmM]?$/.test(String(s.bufsize || '')) ? String(s.bufsize) : '5000k';
        const crf = Math.max(12, Math.min(40, parseInt(s.crf, 10) || 23));
        const preset = ALLOWED_PRESETS.has(String(s.preset || '')) ? String(s.preset) : 'fast';
        const isEnabled = (s.enabled === 0 || s.enabled === false || s.enabled === '0') ? 0 : 1;
        cleanRows.push([name, h, br, crf, preset, mr, bs, isEnabled]);
    }

    try {
        await db.runInTransaction(async (tx) => {
            await tx.run("DELETE FROM transcode_settings");
            for (const r of cleanRows) {
                await tx.run(
                    "INSERT INTO transcode_settings (name, height, bitrate, crf, preset, maxrate, bufsize, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    r
                );
            }
        });
        loadQualities();
        res.json({ message: 'トランスコード最適化設定を更新しました' });
    } catch (err) {
        res.status(500).json({ error: '設定の更新に失敗しました: ' + err.message });
    }
});

// ==========================================
// 動画トランスコード & 圧縮・オンデマンドエンジン
// ==========================================
const DEFAULT_QUALITIES = [
    { name: '2160p', height: 2160, bitrate: '12000k', crf: 19, preset: 'fast', maxrate: '12000k', bufsize: '14000k', enabled: 1 },
    { name: '1440p', height: 1440, bitrate: '8000k', crf: 21, preset: 'fast', maxrate: '9500k', bufsize: '14000k', enabled: 1 },
    { name: '1080p', height: 1080, bitrate: '5000k', crf: 22, preset: 'fast', maxrate: '5500k', bufsize: '8000k', enabled: 1 },
    { name: '720p', height: 720, bitrate: '2500k', crf: 23, preset: 'fast', maxrate: '3000k', bufsize: '4500k', enabled: 1 },
    { name: '480p', height: 480, bitrate: '1100k', crf: 24, preset: 'fast', maxrate: '1400k', bufsize: '2200k', enabled: 1 },
    { name: '360p', height: 360, bitrate: '650k', crf: 25, preset: 'fast', maxrate: '850k', bufsize: '1300k', enabled: 1 },
    { name: '144p', height: 144, bitrate: '220k', crf: 29, preset: 'veryfast', maxrate: '280k', bufsize: '480k', enabled: 1 }
];

function notifySubscribersOfChannel({ channelId, type = 'video', videoId = '', title = '', body = '', url = '' }) {
    const cid = Number(channelId) || 0;
    if (!cid || !title) return;
    db.all('SELECT subscriber_id FROM subscriptions WHERE channel_id = ?', [cid], (err, rows) => {
        if (err || !Array.isArray(rows) || rows.length === 0) return;
        for (const r of rows) {
            const subId = Number(r.subscriber_id) || 0;
            if (!subId || subId === cid) continue;
            db.run(
                'INSERT INTO user_notifications (user_id, actor_id, type, video_id, title, body, url) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [subId, cid, String(type).slice(0, 32), String(videoId).slice(0, 64), String(title).slice(0, 300), String(body).slice(0, 500), String(url).slice(0, 500)],
                () => {}
            );
        }
    });
}
let ALL_QUALITIES = [...DEFAULT_QUALITIES];
let QUALITIES = [...DEFAULT_QUALITIES];

function loadQualities() {
    db.all("SELECT name, height, bitrate, crf, preset, maxrate, bufsize, COALESCE(enabled, 1) as enabled FROM transcode_settings ORDER BY height DESC", (err, rows) => {
        if (!err && rows && rows.length > 0) {
            ALL_QUALITIES = rows;
            const active = rows.filter(r => r.enabled !== 0);
            QUALITIES = active.length > 0 ? active : [rows[rows.length - 1]];
        }
    });
}
setTimeout(loadQualities, 1000);

// サーバー再起動時に孤立データ整理・未完了/中断エラー画質の自動再開 & オンデマンド待機状態の正規化
setTimeout(async () => {
    // 削除済み動画の孤立 encoding_status レコードを掃除
    db.run("DELETE FROM encoding_status WHERE video_id NOT IN (SELECT id FROM videos)");
    db.run("UPDATE encoding_status SET status = 'ondemand', progress = 0, error_msg = NULL WHERE quality != 'audio' AND status IN ('processing', 'error') AND video_id IN (SELECT id FROM videos WHERE transcode_mode = 'ondemand')");

    db.all(
        `SELECT DISTINCT v.id, v.transcode_mode, v.storage_location, v.status
         FROM videos v
         WHERE v.status IN ('processing', 'queued')
            OR (
                COALESCE(v.transcode_mode, 'pre') != 'ondemand'
                AND v.status != 'error'
                AND EXISTS (
                    SELECT 1 FROM encoding_status es
                    WHERE es.video_id = v.id
                      AND (
                          es.status IN ('processing', 'pending')
                          OR (es.status = 'error' AND (es.error_msg IS NULL OR es.error_msg = ''))
                      )
                )
            )`,
        [],
        async (err, rows) => {
            if (err || !rows || rows.length === 0) return;
            for (const r of rows) {
                const outDir = safeJoin(__dirname, 'uploads', r.id);
                const tempCandidates = [
                    safeJoin(__dirname, 'uploads', 'temp', `${r.id}.mp4`),
                    safeJoin(__dirname, 'uploads', 'temp', `${r.id}.webm`),
                    safeJoin(__dirname, 'uploads', 'temp', `${r.id}.mkv`),
                    safeJoin(outDir, 'original.mp4'),
                    safeJoin(outDir, `${r.id}.mp4`)
                ];
                let srcFile = null;
                for (const c of tempCandidates) {
                    if (fs.existsSync(c) && fs.statSync(c).size > 1000) { srcFile = c; break; }
                }
                if (!srcFile && r.storage_location === 'remote' && sysSettings.remote_storage_enabled === 1) {
                    try {
                        const dlDest = safeJoin(outDir, 'original.mp4');
                        await downloadFileFromRemote(r.id, 'original.mp4', dlDest);
                        if (fs.existsSync(dlDest) && fs.statSync(dlDest).size > 1000) {
                            srcFile = dlDest;
                        }
                    } catch (dlErr) {
                        console.warn(`[Auto-Resume Remote Fetch Warn] ${r.id}:`, dlErr.message);
                    }
                }
                if (srcFile) {
                    console.log(`[Auto-Resume Processing] ${r.id} using ${path.basename(srcFile)} (onlyFailed=true, ondemand=${r.transcode_mode === 'ondemand'}, remote=${r.storage_location === 'remote'})`);
                    enqueueTranscode({
                        filePath: srcFile,
                        videoId: r.id,
                        outputDir: outDir,
                        keepOriginal: true,
                        ondemandInit: r.transcode_mode === 'ondemand',
                        onlyFailed: true,
                        wasRemote: r.storage_location === 'remote'
                    });
                }
            }
        }
    );
}, 3500);

// 元動画 original.mp4 を確保 (既存HLSからの可逆リマックスにも対応)
async function ensureOriginalMp4(videoId) {
    const outDir = safeJoin(__dirname, 'uploads', videoId);
    const origPath = safeJoin(outDir, 'original.mp4');
    if (fs.existsSync(origPath) && fs.statSync(origPath).size > 1000) return origPath;

    const candidates = [
        safeJoin(__dirname, 'uploads', 'temp', `${videoId}.mp4`),
        safeJoin(outDir, `${videoId}.mp4`)
    ];
    for (const c of candidates) {
        if (fs.existsSync(c) && fs.statSync(c).size > 1000) {
            try {
                fs.copyFileSync(c, origPath);
                return origPath;
            } catch (e) {}
        }
    }

    // 既存HLSの最高画質から無劣化コピーで original.mp4 を復元
    const qualityDirs = ['2160p', '1440p', '1080p', '720p', '480p', '360p', '144p'];
    let hlsSource = null;
    for (const qn of qualityDirs) {
        const m = safeJoin(outDir, 'video', qn, `${qn}.m3u8`);
        if (fs.existsSync(m)) { hlsSource = m; break; }
    }
    if (!hlsSource) {
        const pl = safeJoin(outDir, 'playlist.m3u8');
        if (fs.existsSync(pl)) hlsSource = pl;
    }
    if (!hlsSource) return null;

    const tmpOrig = safeJoin(outDir, 'original.tmp.mp4');
    await new Promise((resolve, reject) => {
        ffmpeg(hlsSource)
            .outputOptions(['-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart'])
            .output(tmpOrig)
            .on('end', () => {
                try { fs.renameSync(tmpOrig, origPath); } catch (e) {}
                resolve();
            })
            .on('error', (err) => {
                try { if (fs.existsSync(tmpOrig)) fs.unlinkSync(tmpOrig); } catch (e) {}
                reject(err);
            })
            .run();
    }).catch(() => {});

    return (fs.existsSync(origPath) && fs.statSync(origPath).size > 1000) ? origPath : null;
}

// 動画をオンデマンド(リアルタイム変換)モードへ切り替え: 元動画・音声・サムネと先頭N分を残し残余HLSを削除
async function convertVideoToOndemand(videoId) {
    const origPath = await ensureOriginalMp4(videoId);
    if (!origPath) throw new Error('元動画ファイルが見つからず復元もできませんでした');

    cancelOndemandJobsForVideo(videoId);

    const before = await getVideoStorageBreakdown(videoId);
    const videoHlsDir = safeJoin(__dirname, 'uploads', videoId, 'video');
    const preloadMins = Math.max(0, Math.min(30, Number(sysSettings.ondemand_preload_minutes ?? 1)));
    const segTime = Math.max(2, sysSettings.hls_segment_time || 4);
    const preloadSegs = preloadMins > 0 ? Math.ceil((preloadMins * 60) / segTime) : 0;

    if (fs.existsSync(videoHlsDir)) {
        if (preloadSegs <= 0) {
            fs.rmSync(videoHlsDir, { recursive: true, force: true });
        } else {
            // 先頭N分相当のセグメントのみ残し、それ以降のセグメント・プレイリストを削除
            for (const ent of fs.readdirSync(videoHlsDir, { withFileTypes: true })) {
                if (!ent.isDirectory()) continue;
                const qDir = safeJoin(videoHlsDir, ent.name);
                for (const f of fs.readdirSync(qDir)) {
                    if (f.endsWith('.m3u8')) {
                        try { fs.unlinkSync(safeJoin(qDir, f)); } catch (e) {}
                        continue;
                    }
                    const m = f.match(/(\d+)\.ts$/);
                    if (m && parseInt(m[1], 10) >= preloadSegs) {
                        try { fs.unlinkSync(safeJoin(qDir, f)); } catch (e) {}
                    }
                }
            }
        }
    }
    fs.mkdirSync(videoHlsDir, { recursive: true });

    await new Promise((resolve) => {
        db.serialize(() => {
            db.run("UPDATE videos SET transcode_mode = 'ondemand', status = 'ready' WHERE id = ?", [videoId]);
            db.run("DELETE FROM encoding_status WHERE video_id = ? AND quality != 'audio'", [videoId]);
            const stmt = db.prepare("INSERT OR REPLACE INTO encoding_status (video_id, quality, status, progress) VALUES (?, ?, 'ondemand', 0)");
            QUALITIES.forEach(q => stmt.run([videoId, q.name]));
            stmt.finalize(resolve);
        });
    });

    const after = await getVideoStorageBreakdown(videoId);
    return { freedBytes: Math.max(0, before.totalSize - after.totalSize), breakdown: after };
}

// 管理者専用: 動画のトランスコード方式 (pre / ondemand) 切り替え
router.post('/api/admin/videos/:id/transcode-mode', requireAdmin, async (req, res) => {
    const videoId = req.params.id;
    const mode = req.body && req.body.mode === 'ondemand' ? 'ondemand' : 'pre';

    db.get("SELECT * FROM videos WHERE id = ?", [videoId], async (err, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        try {
            if (mode === 'ondemand') {
                const result = await convertVideoToOndemand(videoId);
                return res.json({
                    message: 'リアルタイム変換（省容量）モードへ切り替えました',
                    mode: 'ondemand',
                    freedBytes: result.freedBytes,
                    diskSize: result.breakdown.totalSize
                });
            } else {
                const origPath = await ensureOriginalMp4(videoId);
                if (!origPath) return res.status(400).json({ error: '事前変換用の元動画ファイルが見つかりません' });
                db.run("UPDATE videos SET transcode_mode = 'pre', status = 'queued' WHERE id = ?", [videoId]);
                enqueueTranscode({ filePath: origPath, videoId, outputDir: safeJoin(__dirname, 'uploads', videoId), keepOriginal: sysSettings.keep_original === 1 });
                return res.json({ message: '事前一括変換モードへ切り替え、キューに追加しました', mode: 'pre' });
            }
        } catch (e) {
            return res.status(400).json({ error: e.message });
        }
    });
});

// オンデマンド用: 視聴中のセグメントウィンドウのみをリアルタイム変換 (最大16秒単位)
function cancelOndemandJobsForVideo(videoId, keepPredicate = null) {
    for (const [key, job] of activeOndemandJobs.entries()) {
        if (job.videoId !== videoId) continue;
        if (keepPredicate && keepPredicate(job)) continue;
        job.cancelled = true;
        if (job.cmd && typeof job.cmd.kill === 'function') {
            try { job.cmd.kill('SIGKILL'); } catch (e) {}
        }
        activeOndemandJobs.delete(key);
        console.log(`[OnDemand Cancel] 別画質/シーク/終了のため中断: ${key}`);
    }
}

async function getOrProbeVideoDuration(videoId, fallbackFilePath) {
    const row = await new Promise(r => db.get("SELECT duration FROM videos WHERE id = ?", [videoId], (e, row) => r(row)));
    if (row && row.duration > 0) return row.duration;
    if (!fallbackFilePath || !fs.existsSync(fallbackFilePath)) return 0;
    const probed = await new Promise(resolve => {
        ffmpeg.ffprobe(fallbackFilePath, (err, meta) => {
            const d = (!err && meta && meta.format && meta.format.duration) ? parseFloat(meta.format.duration) : 0;
            resolve(d > 0 ? d : 0);
        });
    });
    if (probed > 0) db.run("UPDATE videos SET duration = ? WHERE id = ?", [probed, videoId]);
    return probed;
}

const ondemandStreamMetaCache = new Map(); // videoId -> { duration, hasAudio, startTime, ts }
const tsFirstPtsCache = new Map(); // filePath -> { mtimeMs, vPts, aPts }
const ptsV2DirCache = new Map(); // qDir -> { all: bool, segs: Set<number> }

function parseTsFirstPtsFast(filePath) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return null;
        const st = fs.statSync(filePath);
        if (st.size < 188) return null;
        const cached = tsFirstPtsCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs) return cached;

        const readLen = Math.min(st.size, 65536);
        const buf = Buffer.allocUnsafe(readLen);
        const fd = fs.openSync(filePath, 'r');
        let bytesRead = 0;
        try {
            bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
        } finally {
            fs.closeSync(fd);
        }
        let vPts = null;
        let aPts = null;
        let i = 0;
        while (i + 188 <= bytesRead) {
            if (buf[i] !== 0x47) { i++; continue; }
            const pusi = (buf[i + 1] >> 6) & 1;
            const afc = (buf[i + 3] >> 4) & 3;
            let off = i + 4;
            if (afc === 2 || afc === 3) off = i + 5 + buf[i + 4];
            if (pusi && (afc === 1 || afc === 3) && off + 14 <= i + 188) {
                if (buf[off] === 0x00 && buf[off + 1] === 0x00 && buf[off + 2] === 0x01) {
                    const sid = buf[off + 3];
                    const flags = buf[off + 7];
                    if ((flags & 0x80) !== 0) {
                        const b0 = buf[off + 9], b1 = buf[off + 10], b2 = buf[off + 11], b3 = buf[off + 12], b4 = buf[off + 13];
                        const pts = (((b0 >> 1) & 0x07) * 1073741824) + (b1 * 4194304) + (((b2 >> 1) & 0x7F) * 32768) + (b3 * 128) + ((b4 >> 1) & 0x7F);
                        const sec = pts / 90000.0;
                        if (sid >= 0xE0 && sid <= 0xEF && vPts === null) vPts = sec;
                        else if (sid >= 0xC0 && sid <= 0xDF && aPts === null) aPts = sec;
                        if (vPts !== null && aPts !== null) break;
                    }
                }
            }
            i += 188;
        }
        const entry = { mtimeMs: st.mtimeMs, vPts, aPts };
        tsFirstPtsCache.set(filePath, entry);
        if (tsFirstPtsCache.size > 4000) {
            const fk = tsFirstPtsCache.keys().next().value;
            if (fk) tsFirstPtsCache.delete(fk);
        }
        return entry;
    } catch (e) {
        return null;
    }
}

function getPtsV2DirEntry(qDir) {
    let entry = ptsV2DirCache.get(qDir);
    if (entry) return entry;
    entry = { all: false, segs: new Set() };
    try {
        const mp = path.join(qDir, '.pts_v2.json');
        if (fs.existsSync(mp)) {
            const raw = JSON.parse(fs.readFileSync(mp, 'utf8'));
            if (raw && raw.all) entry.all = true;
            if (raw && Array.isArray(raw.segs)) raw.segs.forEach(n => entry.segs.add(Number(n)));
        }
    } catch (e) {}
    ptsV2DirCache.set(qDir, entry);
    if (ptsV2DirCache.size > 500) {
        const fk = ptsV2DirCache.keys().next().value;
        if (fk) ptsV2DirCache.delete(fk);
    }
    return entry;
}

function markPtsV2Segments(qDir, startIdx, endIdxInclusive = null) {
    try {
        const entry = getPtsV2DirEntry(qDir);
        if (startIdx === 'all') {
            entry.all = true;
        } else {
            const s = Math.max(0, Number(startIdx) || 0);
            const e = endIdxInclusive === null ? s : Math.max(s, Number(endIdxInclusive) || s);
            for (let k = s; k <= e; k++) entry.segs.add(k);
        }
        fs.mkdirSync(qDir, { recursive: true });
        const mp = path.join(qDir, '.pts_v2.json');
        const payload = entry.all ? { all: true } : { segs: Array.from(entry.segs).sort((a, b) => a - b) };
        fs.writeFileSync(mp, JSON.stringify(payload), 'utf8');
    } catch (e) {}
}

function isPtsV2Segment(qDir, segIdx) {
    const entry = getPtsV2DirEntry(qDir);
    return Boolean(entry && (entry.all || entry.segs.has(segIdx)));
}

function attachSegmentSourcePtsHeaders(res, videoId, qName, segIdx, filePath, isOndemand) {
    try {
        const info = parseTsFirstPtsFast(filePath);
        if (!info || info.vPts === null || !Number.isFinite(info.vPts)) return;
        const qDir = path.dirname(filePath);
        const segTime = Math.max(2, sysSettings.hls_segment_time || 4);
        let sourceStartSec = info.vPts;

        if (isPtsV2Segment(qDir, segIdx)) {
            sourceStartSec = Math.max(0, info.vPts - 0.1);
        } else if (isOndemand) {
            if (segIdx < ONDEMAND_WINDOW_SEGS) {
                const seg0Path = path.join(qDir, `${qName}0.ts`);
                const info0 = segIdx === 0 ? info : parseTsFirstPtsFast(seg0Path);
                if (info0 && info0.vPts !== null) {
                    sourceStartSec = (info0.vPts >= 0.098 && info0.vPts <= 0.105)
                        ? Math.max(0, info.vPts - 0.1)
                        : Math.max(0, info.vPts - info0.vPts);
                } else {
                    sourceStartSec = Math.max(0, info.vPts - 0.1);
                }
            } else {
                const diffFromGrid = info.vPts - (segIdx * segTime);
                if (diffFromGrid >= 0.095 && diffFromGrid <= 0.25) {
                    sourceStartSec = Math.max(0, info.vPts - 0.1);
                } else {
                    sourceStartSec = Math.max(0, info.vPts);
                }
            }
        } else {
            const seg0Path = path.join(qDir, `${qName}0.ts`);
            const info0 = segIdx === 0 ? info : parseTsFirstPtsFast(seg0Path);
            if (info0 && info0.vPts !== null && info0.vPts > 0) {
                sourceStartSec = Math.max(0, info.vPts - info0.vPts);
            } else if (info.vPts >= 1.0 && segIdx === 0) {
                sourceStartSec = 0;
            } else {
                sourceStartSec = Math.max(0, info.vPts - 0.1);
            }
        }

        res.setHeader('X-SC-Source-PTS', sourceStartSec.toFixed(6));
        res.setHeader('X-SC-Raw-VPTS', info.vPts.toFixed(6));
        if (info.aPts !== null && Number.isFinite(info.aPts)) {
            res.setHeader('X-SC-Raw-APTS', info.aPts.toFixed(6));
        }
        return { sourceStartSec, rawVPts: info.vPts, rawAPts: info.aPts };
    } catch (e) {}
    return null;
}

async function getVideoStreamMetaForOndemand(videoId, inputPath, inputHeaders = []) {
    const cached = ondemandStreamMetaCache.get(videoId);
    if (cached && (Date.now() - cached.ts) < 30 * 60 * 1000) return cached;
    const meta = await new Promise((resolve) => {
        const args = ['-v', 'error', '-show_entries', 'format=duration,start_time:stream=codec_type,start_time', '-of', 'json'];
        if (inputHeaders && inputHeaders.length > 0) args.push(...inputHeaders);
        args.push(inputPath);
        execFile('ffprobe', args, { timeout: 15000 }, (err, stdout) => {
            if (err || !stdout) return resolve({ duration: 0, hasAudio: true, startTime: 0 });
            try {
                const parsed = JSON.parse(stdout);
                const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
                const hasAudio = streams.some(s => s && s.codec_type === 'audio');
                const fmtDur = parseFloat(parsed.format && parsed.format.duration) || 0;
                const fmtStart = parseFloat(parsed.format && parsed.format.start_time);
                const vStream = streams.find(s => s && s.codec_type === 'video');
                const vStart = vStream ? parseFloat(vStream.start_time) : NaN;
                const rawStart = Number.isFinite(vStart) ? vStart : (Number.isFinite(fmtStart) ? fmtStart : 0);
                resolve({
                    duration: fmtDur > 0 ? fmtDur : 0,
                    hasAudio,
                    startTime: rawStart > 0.25 ? rawStart : 0
                });
            } catch (e) {
                resolve({ duration: 0, hasAudio: true, startTime: 0 });
            }
        });
    });
    const entry = { ...meta, ts: Date.now() };
    ondemandStreamMetaCache.set(videoId, entry);
    if (ondemandStreamMetaCache.size > 300) {
        const firstKey = ondemandStreamMetaCache.keys().next().value;
        if (firstKey) ondemandStreamMetaCache.delete(firstKey);
    }
    if (meta.duration > 0) db.run("UPDATE videos SET duration = ? WHERE id = ? AND (duration IS NULL OR duration <= 0)", [meta.duration, videoId]);
    return entry;
}

function buildVirtualOndemandM3u8(duration, qName, queryOrBuilder = '') {
    const segTime = Math.max(2, sysSettings.hls_segment_time || 4);
    const totalDur = Math.max(segTime, Number(duration) || segTime);
    const fullSegs = Math.floor(totalDur / segTime);
    const tailDur = totalDur - fullSegs * segTime;
    // 末尾が 0.35 秒未満の端数 (例: 92.074s / 4s -> 残り 0.074s) は FFmpeg が独立セグメントを生成しないため直前セグメントへ吸収し 404 を防止
    const absorbTail = fullSegs >= 1 && tailDur > 0 && tailDur < 0.35;
    const totalSegs = absorbTail ? fullSegs : Math.max(1, Math.ceil(totalDur / segTime));
    const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        `#EXT-X-TARGETDURATION:${segTime + 1}`,
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:VOD'
    ];
    for (let i = 0; i < totalSegs; i++) {
        let segDur = segTime;
        if (i === totalSegs - 1) {
            segDur = absorbTail ? (segTime + tailDur) : Math.max(0.4, totalDur - i * segTime);
        }
        const segFile = `${qName}${i}.ts`;
        const qPart = typeof queryOrBuilder === 'function' ? queryOrBuilder(segFile) : String(queryOrBuilder || '');
        lines.push(`#EXTINF:${segDur.toFixed(6)},`);
        lines.push(`${segFile}${qPart}`);
    }
    lines.push('#EXT-X-ENDLIST');
    return lines.join('\n') + '\n';
}

async function getVideoInputForOndemand(videoId, storageLocation) {
    const localOrig = await ensureOriginalMp4(videoId);
    if (localOrig) return { input: localOrig, inputHeaders: [] };
    if (storageLocation === 'remote') {
        const cfg = getRemoteConfig();
        if (cfg.url && cfg.token) {
            return {
                input: `${cfg.url}/files/${encodeURIComponent(videoId)}/original.mp4`,
                inputHeaders: ['-headers', `X-Storage-Token: ${cfg.token}\r\n`]
            };
        }
    }
    return null;
}

function ensureOndemandWindow(videoId, qName, windowStart, waitForSegIdx = null, opts = {}) {
    const jobKey = `${videoId}_${qName}_${windowStart}`;
    const isPrewarm = Boolean(opts && opts.isPrewarm);

    // 同一動画で ABR 画質切替やシークのビルドが重なって CPU を食い潰すのを防ぐ。
    // Watch Party ではホストとゲストが隣接ウィンドウを同時に要求するため、近接ウィンドウ(±2ウィンドウ以内)の同一画質ジョブは
    // 互いに SIGKILL し合わず共存させ、シークジャンプで遠くなった古いジョブと 4 本超過分の最古ジョブのみ停止する。
    const activeForVideo = Array.from(activeOndemandJobs.entries())
        .filter(([, j]) => j.videoId === videoId && !j.cancelled && `${j.videoId}_${j.qName}_${j.windowStart}` !== jobKey);
    if (activeForVideo.length > 0) {
        if (isPrewarm && activeForVideo.length >= 3) {
            return Promise.resolve();
        }
        const nearWin = ONDEMAND_WINDOW_SEGS * 2;
        const toCancel = activeForVideo.filter(([, j]) => j.qName === qName && Math.abs(j.windowStart - windowStart) > nearWin);
        const remaining = activeForVideo.filter(([k]) => !toCancel.some(([ck]) => ck === k));
        if (remaining.length >= 4) {
            remaining.sort((a, b) => (a[1].startedAt || 0) - (b[1].startedAt || 0));
            toCancel.push(remaining[0]);
        }
        for (const [oldKey, oldest] of toCancel) {
            if (!oldest) continue;
            oldest.cancelled = true;
            try { if (oldest.cmd) oldest.cmd.kill('SIGKILL'); } catch {}
            activeOndemandJobs.delete(oldKey);
        }
    }

    const existingJob = activeOndemandJobs.get(jobKey);
    if (existingJob && existingJob.cancelled) {
        activeOndemandJobs.delete(jobKey);
    }

    if (activeOndemandJobs.has(jobKey)) {
        const existing = activeOndemandJobs.get(jobKey);
        if (waitForSegIdx === null) return existing.promise;
    } else {
        const jobState = { videoId, qName, windowStart, cmd: null, cancelled: false, promise: null, startedAt: Date.now() };
        jobState.promise = (async () => {
            try {
                const videoRow = await new Promise(r => db.get("SELECT orig_width, orig_height, duration, storage_location FROM videos WHERE id = ?", [videoId], (e, row) => r(row)));
                const srcInfo = await getVideoInputForOndemand(videoId, videoRow && videoRow.storage_location);
                if (!srcInfo) {
                    console.warn(`[OnDemand Window] Source unavailable for ${videoId}`);
                    return;
                }

                const origW = (videoRow && videoRow.orig_width) ? videoRow.orig_width : 1920;
                const origH = (videoRow && videoRow.orig_height) ? videoRow.orig_height : 1080;
                const isVertical = origH > origW && origW > 0;
                const streamMeta = await getVideoStreamMetaForOndemand(videoId, srcInfo.input, srcInfo.inputHeaders);
                const totalDur = (videoRow && videoRow.duration > 0) ? videoRow.duration : (streamMeta.duration || await getOrProbeVideoDuration(videoId, srcInfo.input.startsWith('http') ? null : srcInfo.input));
                const hasAudioStream = streamMeta ? streamMeta.hasAudio !== false : true;
                const baseStartOffset = streamMeta && streamMeta.startTime > 0.25 ? streamMeta.startTime : 0;

                const q = ALL_QUALITIES.find(x => x.name === qName) || QUALITIES.find(x => x.name === qName) || {
                    name: qName, height: parseInt(qName, 10) || 720, bitrate: '2500k', crf: 23, preset: 'veryfast', maxrate: '3000k', bufsize: '4500k'
                };

                const segTime = Math.max(2, sysSettings.hls_segment_time || 4);
                const startSec = windowStart * segTime;
                if (totalDur > 0 && startSec >= totalDur) return;

                const endSec = (windowStart + ONDEMAND_WINDOW_SEGS) * segTime;
                const absStart = baseStartOffset + startSec;
                const absEnd = baseStartOffset + endSec;
                const absOutputDir = safeJoin(__dirname, 'uploads', videoId);
                const qDir = safeJoin(absOutputDir, 'video', q.name);
                fs.mkdirSync(qDir, { recursive: true });
                const outM3u8 = safeJoin(qDir, `chunk_${windowStart}.m3u8`);

                console.log(`[OnDemand Window] ${videoId} (${q.name}) seg=${windowStart}..${windowStart + ONDEMAND_WINDOW_SEGS - 1} (${startSec}s~) [${videoRow && videoRow.storage_location === 'remote' ? 'REMOTE' : 'LOCAL'}]`);
                db.run("INSERT OR REPLACE INTO encoding_status (video_id, quality, status, progress) VALUES (?, ?, 'ondemand', 0)", [videoId, q.name]);

                // 拡張ROM保存済み動画のオンデマンド変換は拡張ROM上で直接実行し、生成された数MBのセグメントのみ取得
                const didRemoteOndemand = await tryRemoteOndemandWindow({
                    videoId,
                    qName: q.name,
                    windowStart,
                    windowSegs: ONDEMAND_WINDOW_SEGS,
                    segTime,
                    baseStartOffset,
                    isVertical,
                    hasAudioStream,
                    quality: q,
                    storageLocation: videoRow && videoRow.storage_location,
                    absOutputDir
                });
                if (didRemoteOndemand) {
                    return;
                }

                const vfScale = isVertical ? `scale=${q.height}:-2:flags=fast_bilinear` : `scale=-2:${q.height}:flags=fast_bilinear`;
                const vfTrimBase = baseStartOffset > 0
                    ? `trim=start=${absStart}:end=${absEnd},setpts=PTS-${baseStartOffset}/TB`
                    : `trim=start=${absStart}:end=${absEnd}`;
                const vfChain = `${vfTrimBase},${vfScale}`;
                const odAudioBitrate = (q.height || 720) >= 720 ? '256k' : ((q.height || 720) >= 480 ? '192k' : ((q.height || 720) >= 360 ? '128k' : '96k'));
                const audioOpts = hasAudioStream
                    ? [
                        '-af', baseStartOffset > 0
                            ? `atrim=start=${absStart}:end=${absEnd},asetpts=PTS-${baseStartOffset}/TB`
                            : `atrim=start=${absStart}:end=${absEnd}`,
                        '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', odAudioBitrate
                    ]
                    : ['-an'];
                const kfList = Array.from({ length: ONDEMAND_WINDOW_SEGS }, (_, k) => String(startSec + k * segTime)).join(',');
                const h264Level = (q.height || 720) > 1080 ? '4.2' : '4.1';
                const cpuCount = os.cpus().length || 2;
                const autoThreads = Math.min(4, Math.max(2, cpuCount));
                const threadsOpt = sysSettings.ffmpeg_threads > 0 ? ['-threads', String(sysSettings.ffmpeg_threads)] : ['-threads', String(autoThreads)];
                const crfVal = Number(q.crf || 0);
                const rateCtrl = crfVal > 0
                    ? ['-crf', String(crfVal)]
                    : ['-b:v', String(q.bitrate || '2500k')];
                const odPreset = 'ultrafast';

                const hlsSplitTime = (Math.max(1, segTime - 0.15)).toFixed(2);
                const preSeek = absStart > 0 ? Math.max(0, absStart - 2) : 0;
                const maxReadSec = ((absEnd - preSeek) + 2.0).toFixed(2);
                const maxOutSec = (ONDEMAND_WINDOW_SEGS * segTime + 0.6).toFixed(2);

                // ハードウェアエンコード (VAAPI/NVENC/QSV) が使える場合は最優先で高速 RT 変換し、失敗時のみ高速チューニング済み CPU libx264 へ即フォールバック
                const hwMode = resolveEffectiveHwAccel();
                const runWindowEncode = (useHw) => new Promise((resolve, reject) => {
                    const inputOpts = [...srcInfo.inputHeaders, '-copyts'];
                    if (preSeek > 0) inputOpts.push('-ss', String(preSeek));
                    inputOpts.push('-t', maxReadSec);

                    let videoOpts;
                    if (useHw === 'vaapi') {
                        inputOpts.push('-vaapi_device', '/dev/dri/renderD128');
                        let targetW, targetH;
                        if (isVertical && origW > 0 && origH > 0) {
                            targetW = q.height;
                            targetH = Math.round(q.height * origH / origW);
                        } else if (origW > 0 && origH > 0) {
                            targetH = q.height;
                            targetW = Math.round(q.height * origW / origH);
                        } else {
                            targetH = q.height;
                            targetW = Math.round(q.height * 16 / 9);
                        }
                        targetW = Math.max(2, targetW - (targetW % 2));
                        targetH = Math.max(2, targetH - (targetH % 2));
                        videoOpts = [
                            '-c:v', 'h264_vaapi',
                            '-vf', `${vfTrimBase},format=nv12,hwupload,scale_vaapi=w=${targetW}:h=${targetH}`,
                            '-b:v', String(q.bitrate || q.maxrate || '2500k'),
                            '-maxrate', String(q.maxrate || q.bitrate || '3000k'),
                            '-bufsize', String(q.bufsize || '4500k')
                        ];
                    } else if (useHw === 'nvenc') {
                        videoOpts = [
                            '-c:v', 'h264_nvenc', '-pix_fmt', 'yuv420p',
                            '-vf', vfChain,
                            '-b:v', String(q.bitrate || q.maxrate || '2500k'),
                            '-maxrate', String(q.maxrate || q.bitrate || '3000k'),
                            '-bufsize', String(q.bufsize || '4500k'),
                            '-preset', 'p1', '-tune', 'll'
                        ];
                    } else if (useHw === 'qsv') {
                        inputOpts.push('-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw');
                        videoOpts = [
                            '-c:v', 'h264_qsv', '-pix_fmt', 'nv12',
                            '-vf', vfChain,
                            '-b:v', String(q.bitrate || q.maxrate || '2500k'),
                            '-maxrate', String(q.maxrate || q.bitrate || '3000k'),
                            '-bufsize', String(q.bufsize || '4500k'),
                            '-preset', 'veryfast'
                        ];
                    } else {
                        videoOpts = [
                            '-c:v', 'libx264', '-profile:v', 'high', '-level:v', h264Level, '-pix_fmt', 'yuv420p',
                            '-vf', vfChain,
                            ...rateCtrl,
                            '-maxrate', String(q.maxrate || q.bitrate || '3000k'),
                            '-bufsize', String(q.bufsize || '4500k'),
                            '-preset', odPreset,
                            '-tune', 'zerolatency',
                            '-x264-params', 'sliced-threads=1:rc-lookahead=0:sync-lookahead=0:bframes=0:ref=1',
                            ...threadsOpt
                        ];
                    }

                    const ff = ffmpeg(srcInfo.input);
                    if (inputOpts.length > 0) ff.inputOptions(inputOpts);
                    ff.outputOptions([
                        ...videoOpts,
                        ...audioOpts,
                        '-t', maxOutSec,
                        '-flush_packets', '1',
                        '-max_muxing_queue_size', '1024',
                        '-g', '9999', '-force_key_frames', kfList, '-sc_threshold', '0', '-flags', '+cgop',
                        '-output_ts_offset', '0.1',
                        '-muxdelay', '0', '-muxpreload', '0',
                        '-avoid_negative_ts', 'disabled',
                        '-start_number', String(windowStart),
                        '-hls_time', hlsSplitTime,
                        '-hls_list_size', '0',
                        '-hls_segment_filename', safeJoin(qDir, `${q.name}%d.ts`),
                        '-hls_flags', 'temp_file+independent_segments',
                        '-f', 'hls'
                    ])
                    .output(outM3u8)
                    .on('start', () => {
                        jobState.cmd = ff;
                        markPtsV2Segments(qDir, windowStart, windowStart + ONDEMAND_WINDOW_SEGS - 1);
                    })
                    .on('end', () => {
                        try { if (fs.existsSync(outM3u8)) fs.unlinkSync(outM3u8); } catch (e) {}
                        resolve();
                    })
                    .on('error', err => {
                        try { if (fs.existsSync(outM3u8)) fs.unlinkSync(outM3u8); } catch (e) {}
                        if (jobState.cancelled || activeOndemandJobs.get(jobKey) !== jobState || /SIGKILL/i.test(String(err && err.message || ''))) {
                            return resolve();
                        }
                        reject(err);
                    })
                    .run();
                });

                try {
                    await runWindowEncode(hwMode);
                } catch (hwErr) {
                    if (hwMode !== 'cpu' && !jobState.cancelled && activeOndemandJobs.get(jobKey) === jobState) {
                        console.warn(`[OnDemand HW Fallback] ${jobKey} (${hwMode} -> cpu):`, hwErr.message);
                        await runWindowEncode('cpu').catch(cpuErr => {
                            console.error(`[OnDemand Window Error] ${jobKey}:`, cpuErr.message);
                        });
                    } else {
                        console.error(`[OnDemand Window Error] ${jobKey}:`, hwErr.message);
                    }
                }
            } finally {
                if (activeOndemandJobs.get(jobKey) === jobState) {
                    activeOndemandJobs.delete(jobKey);
                }
            }
        })();
        jobState.promise.catch(() => {});
        activeOndemandJobs.set(jobKey, jobState);
    }

    if (waitForSegIdx === null) return activeOndemandJobs.get(jobKey).promise;

    // 指定セグメント .ts ファイルが temp_file リネームで確定するまで最大45秒待機
    const targetTs = safeJoin(__dirname, 'uploads', videoId, 'video', qName, `${qName}${waitForSegIdx}.ts`);
    return (async () => {
        const deadline = Date.now() + 45000;
        while (Date.now() < deadline) {
            if (fs.existsSync(targetTs) && fs.statSync(targetTs).size > 500) return targetTs;
            const curJob = activeOndemandJobs.get(jobKey);
            if (!curJob || curJob.cancelled) {
                // temp_file -> .ts リネーム完了直後の競合を吸収するため120msだけ再確認
                await new Promise(r => setTimeout(r, 120));
                break;
            }
            await new Promise(r => setTimeout(r, 40));
        }
        return (fs.existsSync(targetTs) && fs.statSync(targetTs).size > 500) ? targetTs : null;
    })();
}

// 一時ファイル掃除 + 低視聴動画自動オンデマンド化
async function runStorageOptimization({ purgeLowView = true, cleanupTemp = true } = {}) {
    let tempDeleted = 0;
    let purgedCount = 0;
    let freedBytes = 0;

    if (cleanupTemp) {
        const tempDir = safeJoin(__dirname, 'uploads', 'temp');
        const maxAgeMs = Math.max(1, sysSettings.auto_cleanup_temp_hours || 24) * 3600 * 1000;
        if (fs.existsSync(tempDir)) {
            const activeIds = new Set(Array.from(activeTranscodeWorkers.keys()));
            transcodeQueue.forEach(j => activeIds.add(j.videoId));
            for (const f of fs.readdirSync(tempDir)) {
                const fp = safeJoin(tempDir, f);
                try {
                    const st = fs.statSync(fp);
                    if (Date.now() - st.mtimeMs > maxAgeMs) {
                        const isInUse = Array.from(activeIds).some(id => f.includes(id));
                        if (!isInUse) {
                            freedBytes += st.size;
                            fs.unlinkSync(fp);
                            tempDeleted++;
                        }
                    }
                } catch (e) {}
            }
        }
    }

    if (purgeLowView) {
        const days = sysSettings.ondemand_auto_purge_days || 30;
        const maxViews = sysSettings.ondemand_auto_purge_max_views || 5;
        if (days > 0) {
            const cutoffLocal = db.formatLocalDateTime(new Date(Date.now() - days * 86400 * 1000));
            const candidates = await new Promise(resolve => {
                db.all(
                    `SELECT id FROM videos
                     WHERE status = 'ready'
                       AND COALESCE(transcode_mode, 'pre') = 'pre'
                       AND views <= ?
                       AND COALESCE(last_viewed_at, created_at) <= ?`,
                    [maxViews, cutoffLocal],
                    (err, rows) => resolve(rows || [])
                );
            });
            for (const c of candidates) {
                try {
                    const res = await convertVideoToOndemand(c.id);
                    purgedCount++;
                    freedBytes += res.freedBytes;
                } catch (e) {}
            }
        }
    }

    // 拡張ROM (Tailscale Funnel) 自動オフロード: ローカル空き容量が閾値を下回ったら古いローカル動画を移動
    let offloadedCount = 0;
    if (sysSettings.remote_storage_enabled === 1) {
        try {
            const uploadsDir = safeJoin(__dirname, 'uploads');
            const stats = fs.statfsSync ? fs.statfsSync(uploadsDir) : null;
            const freeBytes = stats ? stats.bavail * stats.bsize : Infinity;
            const thresholdBytes = (sysSettings.remote_storage_auto_offload_gb || 20) * 1024 * 1024 * 1024;
            if (freeBytes < thresholdBytes || sysSettings.remote_storage_mode === 'always') {
                const health = await checkRemoteStorageHealth(null, null, 3000);
                if (health.ok) {
                    const localRows = await new Promise(resolve => {
                        db.all(
                            "SELECT id FROM videos WHERE status = 'ready' AND COALESCE(storage_location, 'local') = 'local' ORDER BY COALESCE(last_viewed_at, created_at) ASC LIMIT 5",
                            [],
                            (err, rows) => resolve(rows || [])
                        );
                    });
                    for (const row of localRows) {
                        const curStats = fs.statfsSync ? fs.statfsSync(uploadsDir) : null;
                        if (sysSettings.remote_storage_mode !== 'always' && curStats && (curStats.bavail * curStats.bsize) >= thresholdBytes) break;
                        try {
                            const off = await offloadVideoToRemote(row.id);
                            offloadedCount++;
                            freedBytes += Math.max(0, off.uploadedTotal - off.localRemaining);
                        } catch (e) {}
                    }
                }
            }
        } catch (e) {}
    }

    return { tempDeleted, purgedCount, offloadedCount, freedBytes };
}

router.post('/api/admin/system/optimize-storage', requireAdmin, async (req, res) => {
    try {
        const purgeLowView = req.body && req.body.purgeLowView !== false;
        const result = await runStorageOptimization({ purgeLowView, cleanupTemp: true });
        res.json({
            message: `最適化完了: 一時ファイル ${result.tempDeleted}件削除, 低再生動画 ${result.purgedCount}本を省容量化 (${(result.freedBytes / 1024 / 1024).toFixed(1)} MB 削減)`,
            ...result
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 1時間ごとのバックグラウンド自動最適化
setTimeout(() => {
    setInterval(() => {
        runStorageOptimization({
            purgeLowView: sysSettings.ondemand_enabled === 1 && sysSettings.ondemand_auto_purge_days > 0,
            cleanupTemp: sysSettings.auto_cleanup_temp_hours > 0
        }).catch(() => {});
    }, 3600 * 1000);
}, 60 * 1000);

// ==========================================
// トランスコードジョブキュー (並列制限 + CPU負荷スロットリング)
// ==========================================
let queueRetryTimer = null;

function enqueueTranscode(job) {
    if (activeTranscodeWorkers.has(job.videoId) || transcodeQueue.some(j => j.videoId === job.videoId)) {
        return;
    }
    console.log(`[Queue] 動画ジョブをキューに追加: ID=${job.videoId} (待機中: ${transcodeQueue.length}件, 実行中: ${activeTranscodeWorkers.size}件)`);
    db.run("UPDATE videos SET status = 'queued' WHERE id = ? AND (status = 'processing' OR status IS NULL OR status = 'downloading')", [job.videoId]);
    transcodeQueue.push({ priority: 0, paused: false, addedAt: Date.now(), ...job });
    transcodeQueue.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    processTranscodeQueue();
}

function processTranscodeQueue() {
    if (queueControlState.transcodesPaused) return;
    const maxLocalConcurrent = Math.max(1, sysSettings.max_concurrent_transcodes || 1);

    while (transcodeQueue.length > 0) {
        const localActiveCount = Array.from(activeTranscodeWorkers.values()).filter(w => w.node !== 'remote').length;
        const remoteActiveCount = Array.from(activeTranscodeWorkers.values()).filter(w => w.node === 'remote').length;
        const canStartLocalSlot = localActiveCount < maxLocalConcurrent &&
            !(localActiveCount > 0 && currentCpuPercent >= (sysSettings.cpu_throttle_threshold || 85));

        // 実行可能なキュー項目を先頭から検索 (メイン指定・拡張ROM指定が互いをブロックしない)
        let pickedIdx = -1;
        let pickedDecision = null;
        for (let i = 0; i < transcodeQueue.length; i++) {
            const cand = transcodeQueue[i];
            if (!cand || cand.paused) continue;
            const dec = getRemoteTranscodeDispatchDecision(cand, localActiveCount, remoteActiveCount, maxLocalConcurrent);
            if (dec.useRemote) {
                pickedIdx = i;
                pickedDecision = dec;
                break;
            }
            if (dec.allowLocal && canStartLocalSlot) {
                pickedIdx = i;
                pickedDecision = dec;
                break;
            }
        }

        if (pickedIdx < 0) {
            if (localActiveCount > 0 && currentCpuPercent >= (sysSettings.cpu_throttle_threshold || 85)) {
                console.log(`[Queue Throttle] CPU負荷が高いため待機 (${currentCpuPercent}% >= ${sysSettings.cpu_throttle_threshold}%)`);
                if (!queueRetryTimer) {
                    queueRetryTimer = setTimeout(() => {
                        queueRetryTimer = null;
                        processTranscodeQueue();
                    }, 5000);
                }
            }
            break;
        }

        const job = transcodeQueue.splice(pickedIdx, 1)[0];
        const useRemote = Boolean(pickedDecision && pickedDecision.useRemote);
        const workerEntry = {
            startedAt: Date.now(),
            priority: job.priority || 0,
            node: useRemote ? 'remote' : 'local',
            nodeName: useRemote ? (pickedDecision.nodeName || '拡張ROM') : 'メイン',
            targetNode: job.targetNode || 'auto',
            hwUsed: useRemote ? 'auto' : resolveEffectiveHwAccel(),
            remoteJobId: null,
            cancelled: false,
            migratingTo: null,
            jobSpec: job
        };
        activeTranscodeWorkers.set(job.videoId, workerEntry);
        console.log(`[Queue] トランスコード開始: ID=${job.videoId} [${workerEntry.nodeName}] (ローカル:${localActiveCount + (useRemote ? 0 : 1)}/${maxLocalConcurrent}, 拡張ROM:${remoteActiveCount + (useRemote ? 1 : 0)}, 残り:${transcodeQueue.length}件)`);
        db.run("UPDATE videos SET status = 'processing' WHERE id = ?", [job.videoId]);

        (async () => {
            try {
                let storedDirectlyInRom = false;
                if (useRemote) {
                    try {
                        const rRes = await processVideoOnRemoteNode(job, workerEntry);
                        storedDirectlyInRom = Boolean(rRes && rRes.storeOutputInRom);
                    } catch (remErr) {
                        if (workerEntry.cancelled || workerEntry.migratingTo) throw remErr;
                        console.warn(`[Remote Compute Fallback -> Local] ${job.videoId}: ${remErr.message}`);
                        workerEntry.node = 'local';
                        workerEntry.nodeName = 'メイン(フォールバック)';
                        workerEntry.remoteJobId = null;
                        workerEntry.hwUsed = resolveEffectiveHwAccel();
                        await processVideo(job.filePath, job.videoId, job.outputDir, job.keepOriginal, {
                            ondemandInit: job.ondemandInit,
                            onlyFailed: Boolean(job.onlyFailed),
                            wasRemote: Boolean(job.wasRemote)
                        });
                    }
                } else {
                    await processVideo(job.filePath, job.videoId, job.outputDir, job.keepOriginal, {
                        ondemandInit: job.ondemandInit,
                        onlyFailed: Boolean(job.onlyFailed),
                        wasRemote: Boolean(job.wasRemote)
                    });
                }

                if (workerEntry.migratingTo) {
                    const nextTarget = workerEntry.migratingTo;
                    console.log(`[Queue Migrate] ${job.videoId} -> ${nextTarget} へ引き継ぎ再投入`);
                    transcodeQueue.unshift({
                        ...job,
                        onlyFailed: true,
                        targetNode: nextTarget,
                        priority: 20,
                        paused: false
                    });
                    return;
                }

                console.log(`[Queue] トランスコード正常完了: ID=${job.videoId} [${workerEntry.nodeName}]`);
                if (!storedDirectlyInRom && sysSettings.remote_storage_enabled === 1) {
                    const curRow = await new Promise(r => db.get("SELECT storage_location FROM videos WHERE id = ?", [job.videoId], (e, row) => r(row)));
                    const shouldAutoOffload = job.wasRemote || (curRow && curRow.storage_location === 'remote') || sysSettings.remote_storage_mode === 'always' || (() => {
                        try {
                            const st = fs.statfsSync ? fs.statfsSync(safeJoin(__dirname, 'uploads')) : null;
                            return st && (st.bavail * st.bsize) < (sysSettings.remote_storage_auto_offload_gb || 20) * 1024 * 1024 * 1024;
                        } catch (e) { return false; }
                    })();
                    if (shouldAutoOffload) {
                        const rCfg = getRemoteConfig();
                        if (rCfg && rCfg.url && rCfg.token) {
                            offloadVideoToRemote(job.videoId).catch(offErr => {
                                console.warn(`[Auto-Offload Warn] ${job.videoId}:`, offErr.message);
                            });
                        }
                    }
                }
            } catch (err) {
                if (workerEntry.migratingTo) {
                    const nextTarget = workerEntry.migratingTo;
                    console.log(`[Queue Migrate] ${job.videoId} -> ${nextTarget} へ移動再投入`);
                    transcodeQueue.unshift({
                        ...job,
                        onlyFailed: true,
                        targetNode: nextTarget,
                        priority: 20,
                        paused: false
                    });
                } else {
                    console.error(`[Queue Error] トランスコード処理例外 (${job.videoId}):`, err);
                    db.run("UPDATE videos SET status = 'error' WHERE id = ?", [job.videoId]);
                    sendWebhookNotification('error', `動画変換エラー (${job.videoId})`, err.message || 'トランスコード例外', 0xef4444);
                }
            } finally {
                activeTranscodeWorkers.delete(job.videoId);
                invalidateStorageCache(job.videoId);
                setImmediate(processTranscodeQueue);
                scheduleDownloadQueuePump(200);
            }
        })();
    }
}

// オンデマンド動画の先頭N分を事前にHLSセグメント変換しておく（再生開始時の待機時間をなくす）
async function preloadOndemandHeadSegments(videoId, absOutputDir, workingInput, targetQualities, { isVertical, probedDuration, hasAudioStream }) {
    const preloadMins = Math.max(0, Math.min(30, Number(sysSettings.ondemand_preload_minutes ?? 1)));
    if (preloadMins <= 0 || !targetQualities || targetQualities.length === 0) return;

    const preloadSecs = preloadMins * 60;
    const effectiveDur = probedDuration > 0 ? Math.min(preloadSecs, probedDuration) : preloadSecs;
    const segTime = Math.max(2, sysSettings.hls_segment_time || 4);
    const preloadSegCount = Math.max(1, Math.ceil(effectiveDur / segTime));
    const alignedEndSec = preloadSegCount * segTime;
    const streamMeta = await getVideoStreamMetaForOndemand(videoId, workingInput);
    const baseStartOffset = streamMeta && streamMeta.startTime > 0.25 ? streamMeta.startTime : 0;
    const absStart = baseStartOffset;
    const absEnd = baseStartOffset + alignedEndSec;
    const kfList = Array.from({ length: preloadSegCount }, (_, k) => String(k * segTime)).join(',');
    const threadsOpt = sysSettings.ffmpeg_threads > 0 ? ['-threads', String(sysSettings.ffmpeg_threads)] : ['-threads', '2'];

    console.log(`[OnDemand Preload Start] ${videoId}: 先頭 ${preloadMins}分 (${Math.round(effectiveDur)}s / ${preloadSegCount}seg) を事前変換 -> [${targetQualities.map(q => q.name).join(', ')}]`);

    for (const q of targetQualities) {
        const qDir = safeJoin(absOutputDir, 'video', q.name);
        fs.mkdirSync(qDir, { recursive: true });
        const segZero = safeJoin(qDir, `${q.name}0.ts`);
        if (fs.existsSync(segZero) && fs.statSync(segZero).size > 1000) {
            continue;
        }
        const vfScale = isVertical ? `scale=${q.height}:-2` : `scale=-2:${q.height}`;
        const vfChain = baseStartOffset > 0
            ? `trim=start=${absStart}:end=${absEnd},setpts=PTS-${baseStartOffset}/TB,${vfScale}`
            : `trim=start=${absStart}:end=${absEnd},${vfScale}`;
        const outM3u8 = safeJoin(qDir, `preload_0.m3u8`);
        const crfVal = q.crf || 23;
        const maxrateVal = q.maxrate || q.bitrate || '3500k';
        const bufsizeVal = q.bufsize || '5000k';
        const rateControlOpts = crfVal > 0
            ? ['-crf', String(crfVal), '-maxrate', String(maxrateVal), '-bufsize', String(bufsizeVal)]
            : ['-b:v', String(q.bitrate), '-maxrate', String(maxrateVal), '-bufsize', String(bufsizeVal)];
        const audioOpts = hasAudioStream
            ? [
                '-af', baseStartOffset > 0
                    ? `atrim=start=${absStart}:end=${absEnd},asetpts=PTS-${baseStartOffset}/TB`
                    : `atrim=start=${absStart}:end=${absEnd}`,
                '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k'
            ]
            : ['-an'];
        const h264Level = (q.height || 720) > 1080 ? '4.2' : '4.1';
        const hlsSplitTime = (Math.max(1, segTime - 0.15)).toFixed(2);

        await new Promise((resolve) => {
            ffmpeg(workingInput)
                .inputOptions(['-copyts'])
                .outputOptions([
                    '-c:v', 'libx264', '-profile:v', 'high', '-level:v', h264Level, '-pix_fmt', 'yuv420p',
                    '-vf', vfChain,
                    ...audioOpts,
                    ...rateControlOpts,
                    '-preset', 'veryfast',
                    ...threadsOpt,
                    '-max_muxing_queue_size', '1024',
                    '-g', '9999', '-force_key_frames', kfList, '-sc_threshold', '0', '-flags', '+cgop',
                    '-output_ts_offset', '0.1',
                    '-muxdelay', '0', '-muxpreload', '0',
                    '-avoid_negative_ts', 'disabled',
                    '-start_number', '0',
                    '-hls_time', hlsSplitTime,
                    '-hls_list_size', '0',
                    '-hls_segment_filename', safeJoin(qDir, `${q.name}%d.ts`),
                    '-hls_flags', 'temp_file+independent_segments',
                    '-f', 'hls'
                ])
                .output(outM3u8)
                .on('start', () => {
                    markPtsV2Segments(qDir, 0, preloadSegCount - 1);
                })
                .on('end', () => {
                    try { if (fs.existsSync(outM3u8)) fs.unlinkSync(outM3u8); } catch (e) {}
                    resolve();
                })
                .on('error', (err) => {
                    console.warn(`[OnDemand Preload Warn] ${videoId} (${q.name}):`, err.message);
                    try { if (fs.existsSync(outM3u8)) fs.unlinkSync(outM3u8); } catch (e) {}
                    resolve();
                })
                .run();
        });
    }
    console.log(`[OnDemand Preload OK] ${videoId}: 先頭 ${preloadMins}分 の事前変換完了`);
}

async function processVideo(filePath, videoId, outputDir, keepOriginal = null, options = {}) {
    const isLiveArchive = videoId.startsWith('arch_');
    const absOutputDir = path.isAbsolute(outputDir) ? outputDir : safeJoin(__dirname, outputDir);
    initVideoDirs(absOutputDir);
    const patchTcWorker = (patch) => {
        const w = activeTranscodeWorkers.get(videoId);
        if (w && patch) Object.assign(w, patch);
    };
    patchTcWorker({ stage: 'probing', stageDetail: '元動画の解像度・音声情報を解析中...', stageProgress: 0 });

    const ondemandInit = Boolean(options && options.ondemandInit);
    const shouldKeepOrig = (keepOriginal !== null && keepOriginal !== undefined)
        ? Boolean(keepOriginal)
        : (ondemandInit || sysSettings.keep_original === 1);

    // original.mp4 として保存する場合、temp 等から uploads/<id>/original.mp4 へ瞬時移動 (同一FSはO(1) rename、異FSは非同期copyでイベントループを一切止めない)
    let workingInput = filePath;
    const origDest = safeJoin(absOutputDir, 'original.mp4');
    if (shouldKeepOrig && path.resolve(filePath) !== path.resolve(origDest)) {
        try {
            const isTempSrc = filePath.includes(`${path.sep}temp${path.sep}`) || filePath.includes('/temp/');
            if (!fs.existsSync(origDest) || fs.statSync(origDest).size < 1000) {
                if (isTempSrc) {
                    try {
                        await fs.promises.rename(filePath, origDest);
                    } catch (mvErr) {
                        await fs.promises.copyFile(filePath, origDest);
                        try { await fs.promises.unlink(filePath); } catch (e) {}
                    }
                } else {
                    await fs.promises.copyFile(filePath, origDest);
                }
            }
            if (fs.existsSync(origDest) && fs.statSync(origDest).size > 1000) {
                if (isTempSrc && fs.existsSync(filePath)) {
                    try { await fs.promises.unlink(filePath); } catch (e) {}
                }
                workingInput = origDest;
            }
        } catch (e) {
            console.warn(`[Original Keep Warn] ${videoId}:`, e.message);
        }
    }

    if (!workingInput || !fs.existsSync(workingInput) || fs.statSync(workingInput).size < 500) {
        throw new Error(`元動画ファイルが見つからないか破損しています: ${workingInput}`);
    }

    // 元動画の解像度・縦横比を ffprobe で解析
    const probeData = await new Promise((resolve) => {
        ffmpeg.ffprobe(workingInput, (err, metadata) => {
            if (err || !metadata) resolve(null);
            else resolve(metadata);
        });
    });

    let origWidth = 1920;
    let origHeight = 1080;
    let isVertical = false;
    let probedDuration = 0;

    if (probeData && probeData.format && probeData.format.duration) {
        probedDuration = parseFloat(probeData.format.duration) || 0;
        if (probedDuration > 0) db.run("UPDATE videos SET duration = ? WHERE id = ?", [probedDuration, videoId]);
    }

    if (probeData && probeData.streams) {
        const vStream = probeData.streams.find(s => s.codec_type === 'video');
        if (vStream) {
            origWidth = vStream.width || 1920;
            origHeight = vStream.height || 1080;
            const rot = (vStream.tags && (vStream.tags.rotate || vStream.tags.rotation)) ||
                        (vStream.side_data_list && vStream.side_data_list[0] && vStream.side_data_list[0].rotation);
            if (rot === 90 || rot === 270 || rot === -90 || rot === -270) {
                const temp = origWidth;
                origWidth = origHeight;
                origHeight = temp;
            }
            if (origHeight > origWidth) {
                isVertical = true;
            }
        }
    }

    // 基準解像度 (横動画なら高さ、縦動画なら幅)
    const origBaseRes = isVertical ? origWidth : origHeight;
    console.log(`[Video Probe] ${videoId}: ${origWidth}x${origHeight} (isVertical: ${isVertical}, baseRes: ${origBaseRes}p, isLiveArchive: ${isLiveArchive}, ondemand: ${ondemandInit})`);

    // 元動画の解像度をDBに保存 (master.m3u8 の RESOLUTION 生成に使用)
    db.run("UPDATE videos SET orig_width = ?, orig_height = ? WHERE id = ?", [origWidth, origHeight, videoId]);

    const onlyFailed = Boolean(options && options.onlyFailed);
    const wasRemote = Boolean(options && options.wasRemote);
    const existingStatusMap = {};
    if (onlyFailed) {
        const exRows = await new Promise(r => db.all("SELECT quality, status, progress FROM encoding_status WHERE video_id = ?", [videoId], (e, rows) => r(rows || [])));
        exRows.forEach(er => { existingStatusMap[er.quality] = er; });
    }

    const audioStreamInfo = (probeData && probeData.streams) ? probeData.streams.find(s => s.codec_type === 'audio') : null;
    const hasAudioStream = Boolean(audioStreamInfo);
    const canStreamCopyAudio = Boolean(isLiveArchive || (audioStreamInfo && String(audioStreamInfo.codec_name || '').toLowerCase() === 'aac' && (Number(audioStreamInfo.channels) || 2) <= 2));

    // 🎵 音楽モード用 高品質音声ファイル (audio.m4a) をアップロード直後に最優先で高速生成
    const audioOut = safeJoin(absOutputDir, 'audio.m4a');
    const existingAudioReady = onlyFailed && existingStatusMap['audio'] && existingStatusMap['audio'].status === 'ready' && (wasRemote || (fs.existsSync(audioOut) && fs.statSync(audioOut).size > 1000));
    if (!hasAudioStream) {
        db.run("INSERT OR REPLACE INTO encoding_status (video_id, quality, status, progress, error_msg) VALUES (?, 'audio', 'ready', 100, NULL)", [videoId]);
    } else if (!existingAudioReady) {
        patchTcWorker({ stage: 'audio', currentQuality: 'audio', stageDetail: canStreamCopyAudio ? '音声トラック (audio.m4a) を高速抽出中...' : '音声トラック (audio.m4a) を抽出中...', stageProgress: 0, totalSec: probedDuration || 0 });
        db.run("INSERT OR REPLACE INTO encoding_status (video_id, quality, status, progress, error_msg) VALUES (?, 'audio', 'processing', 0, NULL)", [videoId]);
        const runAudioExtract = (useCopy) => new Promise((resolve) => {
            let audioStderr = [];
            let cmd = ffmpeg(workingInput).noVideo();
            if (useCopy) {
                cmd = cmd.audioCodec('copy').outputOptions(['-movflags', '+faststart']);
            } else {
                cmd = cmd.audioCodec('aac')
                    .audioBitrate('192k')
                    .audioChannels(2)
                    .audioFrequency(48000)
                    .outputOptions(['-movflags', '+faststart']);
            }
            registerVideoProcess(videoId, cmd);
            cmd.output(audioOut)
                .on('stderr', line => {
                    audioStderr.push(line);
                    if (audioStderr.length > 15) audioStderr.shift();
                })
                .on('progress', (p) => {
                    const curS = p.timemark ? timeToSec(p.timemark) : 0;
                    const pct = (probedDuration > 0 && curS > 0)
                        ? Math.min(99, Math.round((curS / probedDuration) * 100))
                        : Math.min(99, Math.round(p.percent || 50));
                    patchTcWorker({ stageProgress: pct, currentSec: curS, stageDetail: `音声トラック (audio.m4a) を抽出中 (${pct}%)` });
                    db.run("UPDATE encoding_status SET progress = ? WHERE video_id = ? AND quality = 'audio'", [pct, videoId]);
                })
                .on('end', () => {
                    unregisterVideoProcess(videoId, cmd);
                    if (fs.existsSync(audioOut) && fs.statSync(audioOut).size > 1000) {
                        console.log(`[Upload Audio Export OK] ${videoId} (copy=${useCopy})`);
                        db.run("UPDATE encoding_status SET status = 'ready', progress = 100, error_msg = NULL WHERE video_id = ? AND quality = 'audio'", [videoId]);
                        return resolve({ ok: true });
                    }
                    resolve({ ok: false, detail: 'Empty audio output' });
                })
                .on('error', (err) => {
                    unregisterVideoProcess(videoId, cmd);
                    const detail = [err.message, ...audioStderr.slice(-3)].filter(Boolean).join(' | ').slice(0, 400);
                    resolve({ ok: false, detail });
                })
                .run();
        });
        let aRes = await runAudioExtract(canStreamCopyAudio);
        if (!aRes.ok && canStreamCopyAudio) {
            patchTcWorker({ stageDetail: '音声トラック (audio.m4a) を再変換中...', stageProgress: 0 });
            aRes = await runAudioExtract(false);
        }
        if (!aRes.ok) {
            console.warn(`[Upload Audio Export Warn] ${videoId}:`, aRes.detail);
            db.run("UPDATE encoding_status SET status = 'error', error_msg = ? WHERE video_id = ? AND quality = 'audio'", [aRes.detail || 'Audio export failed', videoId]);
        }
    }

    // 変換対象画質の選定
    let targetQualities;
    if (isLiveArchive) {
        const mainResName = origBaseRes >= 1080 ? '720p' : (origBaseRes >= 720 ? '720p' : '360p');
        targetQualities = QUALITIES.filter(q => q.name === mainResName || q.name === '360p');
        if (targetQualities.length === 0) targetQualities = [QUALITIES.find(q => q.name === '360p') || QUALITIES[0]];
        targetQualities = targetQualities.filter((q, idx, arr) => arr.findIndex(x => x.name === q.name) === idx);
    } else {
        targetQualities = QUALITIES.filter(q => q.height <= origBaseRes + 20);
        if (targetQualities.length === 0) {
            targetQualities = [QUALITIES[QUALITIES.length - 1]];
        }
    }

    const priorityOrder = ['360p', '480p', '720p', '1080p', '1440p', '2160p', '144p'];
    targetQualities.sort((a, b) => {
        const idxA = priorityOrder.indexOf(a.name);
        const idxB = priorityOrder.indexOf(b.name);
        return (idxA === -1 ? 99 : idxA) - (idxB === -1 ? 99 : idxB);
    });
    console.log(`[Target Qualities] ${videoId} (isLiveArchive: ${isLiveArchive}, ondemand: ${ondemandInit}):`, targetQualities.map(q => q.name));

    // サムネイル(ポスター)生成とシークスプライト生成を分離（RT変換時はポスター完了で即視聴可能にする）
    const posterScale = isVertical ? 'scale=1080:-2' : 'scale=-2:1080';
    const posterFile = `${absOutputDir}/thumb/poster/thumbnail.jpg`;
    const rootThumb = `${absOutputDir}/thumbnail.jpg`;
    const existingSeekOne = `${absOutputDir}/thumb/seek/thumb_1.jpg`;
    const existingSpritePath = `${absOutputDir}/thumb/seek/sprite.jpg`;
    const hasPosterAlready = (fs.existsSync(posterFile) && fs.statSync(posterFile).size > 1000) || (fs.existsSync(rootThumb) && fs.statSync(rootThumb).size > 1000);
    const hasSeekAlready = wasRemote || (fs.existsSync(existingSpritePath) && fs.statSync(existingSpritePath).size > 1000) || fs.existsSync(existingSeekOne);

    const posterPromise = new Promise((resolve) => {
        if (hasPosterAlready) {
            if (!fs.existsSync(posterFile) && fs.existsSync(rootThumb)) {
                try { fs.copyFileSync(rootThumb, posterFile); } catch(e) {}
            }
            if (fs.existsSync(posterFile) && !fs.existsSync(rootThumb)) {
                try { fs.copyFileSync(posterFile, rootThumb); } catch(e) {}
            }
            return resolve();
        }
        ffmpeg(workingInput)
            .inputOptions(['-ss 00:00:01'])
            .outputOptions(['-vframes 1', `-vf ${posterScale}`, '-q:v 2'])
            .output(posterFile)
            .on('codecData', data => {
                const totalSeconds = timeToSec(data.duration);
                if (totalSeconds > 0) db.run("UPDATE videos SET duration = ? WHERE id = ?", [totalSeconds, videoId]);
            })
            .on('end', () => {
                try { fs.copyFileSync(posterFile, rootThumb); } catch(e) {}
                resolve();
            })
            .on('error', () => {
                ffmpeg(workingInput)
                    .outputOptions(['-vframes 1', `-vf ${posterScale}`, '-q:v 2'])
                    .output(posterFile)
                    .on('end', () => {
                        try { fs.copyFileSync(posterFile, rootThumb); } catch(e) {}
                        resolve();
                    })
                    .on('error', () => resolve())
                    .run();
            }).run();
    });

    const startSeekSpriteGeneration = (reportToWorker = false) => {
        if (hasSeekAlready) return Promise.resolve();
        const durSec = Number(probedDuration) > 0 ? Number(probedDuration) : 0;
        const seekIntervalSec = computeSeekIntervalSec(durSec, isLiveArchive);
        const seekFpsVal = Number((1 / seekIntervalSec).toFixed(4));
        const seekInterval = `fps=${seekFpsVal}`;
        const isShortClip = durSec > 0 && durSec <= 30;
        const seekScale = isVertical ? 'scale=144:-2' : 'scale=-2:144';
        const seekThreads = sysSettings.ffmpeg_threads > 0 ? ['-threads', String(sysSettings.ffmpeg_threads)] : ['-threads', '2'];

        if (sysSettings.generate_seek_sprites !== 1) {
            return new Promise((resolve) => {
                const cmd = ffmpeg(workingInput);
                if (!isShortClip) cmd.inputOptions(['-skip_frame', 'nokey']);
                cmd.outputOptions(['-vf', `${seekInterval},${seekScale}`, '-vsync', 'vfr', ...seekThreads])
                    .output(`${absOutputDir}/thumb/seek/thumb_%d.jpg`)
                    .on('end', () => resolve())
                    .on('error', () => {
                        ffmpeg(workingInput)
                            .outputOptions(['-vf', `${seekInterval},${seekScale}`, ...seekThreads])
                            .output(`${absOutputDir}/thumb/seek/thumb_%d.jpg`)
                            .on('end', () => resolve())
                            .on('error', () => resolve())
                            .run();
                    });
                cmd.run();
            });
        }

        const seekDir = safeJoin(absOutputDir, 'thumb', 'seek');
        fs.mkdirSync(seekDir, { recursive: true });
        const spritePath = safeJoin(seekDir, 'sprite.jpg');
        const vttPath = safeJoin(seekDir, 'seek.vtt');
        const tileW = isVertical ? 90 : 160;
        const tileH = isVertical ? 160 : 90;
        const estFrames = Math.max(1, Math.min(600, Math.ceil((durSec || 600) / seekIntervalSec)));
        const cols = Math.min(10, estFrames);
        const rows = Math.max(1, Math.ceil(estFrames / cols));

        const writeSeekVtt = (frameCountOverride = null, intervalOverride = null) => {
            try {
                const fCount = Math.max(1, frameCountOverride || estFrames);
                const iv = intervalOverride || seekIntervalSec;
                const cCols = Math.min(10, fCount);
                const fmtVttTime = (sec) => {
                    const totalMs = Math.max(0, Math.round(sec * 1000));
                    const h = Math.floor(totalMs / 3600000);
                    const m = Math.floor((totalMs % 3600000) / 60000);
                    const s = Math.floor((totalMs % 60000) / 1000);
                    const ms = totalMs % 1000;
                    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
                };
                const lines = ['WEBVTT', ''];
                for (let i = 0; i < fCount; i++) {
                    const start = i * iv;
                    const end = (i === fCount - 1 && durSec > 0) ? Math.max(start + iv, durSec) : ((i + 1) * iv);
                    const x = (i % cCols) * tileW;
                    const y = Math.floor(i / cCols) * tileH;
                    lines.push(`${fmtVttTime(start)} --> ${fmtVttTime(end)}`);
                    lines.push(`sprite.jpg#xywh=${x},${y},${tileW},${tileH}`);
                    lines.push('');
                }
                fs.writeFileSync(vttPath, lines.join('\n'), 'utf8');
                db.run("UPDATE videos SET has_sprite = 1 WHERE id = ?", [videoId]);
            } catch (e) {}
        };

        const runSpriteCmd = (useFastKeyframes) => new Promise((resolve) => {
            const cmd = ffmpeg(workingInput);
            if (useFastKeyframes) cmd.inputOptions(['-skip_frame', 'nokey']);
            cmd.outputOptions([
                '-vf', `${seekInterval},scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2,tile=${cols}x${rows}`,
                '-frames:v', '1',
                '-q:v', '5',
                ...seekThreads
            ])
                .output(spritePath)
                .on('progress', (p) => {
                    if (!reportToWorker) return;
                    const curS = p.timemark ? timeToSec(p.timemark) : 0;
                    const pct = durSec > 0 && curS > 0 ? Math.min(99, Math.round((curS / durSec) * 100)) : 0;
                    patchTcWorker({ stage: 'sprite', currentQuality: null, stageProgress: pct, stageDetail: `シークバー画像を生成中${pct > 0 ? ` (${pct}%)` : '...'}` });
                })
                .on('end', () => {
                    if (fs.existsSync(spritePath) && fs.statSync(spritePath).size > 200) {
                        writeSeekVtt();
                        return resolve(true);
                    }
                    resolve(false);
                })
                .on('error', () => resolve(false));
            cmd.run();
        });

        // 極端に短い動画(1秒未満等)で fps/tile が空出力になった場合の確実な1枚フォールバック
        const runSingleFrameFallback = () => new Promise((resolve) => {
            ffmpeg(workingInput)
                .outputOptions([
                    '-vf', `scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2`,
                    '-frames:v', '1',
                    '-q:v', '5',
                    ...seekThreads
                ])
                .output(spritePath)
                .on('end', () => {
                    if (fs.existsSync(spritePath) && fs.statSync(spritePath).size > 200) {
                        writeSeekVtt(1, Math.max(1, durSec || 10));
                        return resolve(true);
                    }
                    resolve(false);
                })
                .on('error', () => resolve(false))
                .run();
        });

        // 30秒以下の短尺はキーフレームスキップせず全フレームから正確に抽出、失敗時は1枚フォールバックで確実に生成
        const firstPass = isShortClip ? runSpriteCmd(false) : runSpriteCmd(true).then(ok => ok ? true : runSpriteCmd(false));
        return firstPass.then(ok => ok ? true : runSingleFrameFallback());
    };

    // オンデマンド初期化モード (RT変換): 音声とポスター完了で即座に視聴可能 (ready) にし、シーク画像は裏で高速生成
    if (ondemandInit) {
        await new Promise(resolve => {
            db.run("DELETE FROM encoding_status WHERE video_id = ? AND quality != 'audio'", [videoId], () => {
                if (targetQualities.length === 0) return resolve();
                let rem = targetQualities.length;
                for (const q of targetQualities) {
                    db.run("INSERT OR REPLACE INTO encoding_status (video_id, quality, status, progress) VALUES (?, ?, 'ondemand', 0)", [videoId, q.name], () => {
                        rem--;
                        if (rem <= 0) resolve();
                    });
                }
            });
        });
        patchTcWorker({ stage: 'poster', currentQuality: null, stageDetail: 'サムネイルを生成中...', stageProgress: 90 });
        await posterPromise;
        db.run("UPDATE videos SET status = 'ready', transcode_mode = 'ondemand' WHERE id = ?", [videoId]);
        const preloadMins = Math.max(0, Math.min(30, Number(sysSettings.ondemand_preload_minutes ?? 1)));
        if (preloadMins > 0) {
            patchTcWorker({ stage: 'ondemand_preload', currentQuality: null, stageDetail: `先頭${preloadMins}分を事前変換中...`, stageProgress: 0 });
            await preloadOndemandHeadSegments(videoId, absOutputDir, workingInput, targetQualities, { isVertical, probedDuration, hasAudioStream });
        }
        // RTモードは original.mp4 を保持し続けるため、シークスプライトは変換完了・視聴可能にした後でバックグラウンド高速生成
        startSeekSpriteGeneration(false).catch(() => {});
        console.log(`[OnDemand Init Ready] ${videoId}: RT変換準備完了 (音声 + サムネ + 先頭${preloadMins}分; スプライトは裏で生成)`);
        return;
    }

    const thumbPromise = Promise.all([posterPromise, startSeekSpriteGeneration(false)]);

    // 無効化・対象外画質の古いレコードを削除
    const targetNames = targetQualities.map(q => q.name);
    await new Promise(resolve => {
        if (targetNames.length > 0) {
            const ph = targetNames.map(() => '?').join(',');
            db.run(`DELETE FROM encoding_status WHERE video_id = ? AND quality != 'audio' AND quality NOT IN (${ph})`, [videoId, ...targetNames], () => resolve());
        } else {
            resolve();
        }
    });

    const isQualityAlreadyReady = (qName) => {
        if (!onlyFailed) return false;
        const st = existingStatusMap[qName];
        if (!st || st.status !== 'ready') return false;
        if (wasRemote) return true;
        const m3u8Path = safeJoin(absOutputDir, 'video', qName, `${qName}.m3u8`);
        return fs.existsSync(m3u8Path) && fs.statSync(m3u8Path).size > 20;
    };

    const qualitiesToEncode = targetQualities.filter(q => !isQualityAlreadyReady(q.name));
    for (const q of targetQualities) {
        if (!isQualityAlreadyReady(q.name)) {
            db.run("INSERT OR REPLACE INTO encoding_status (video_id, quality, status, progress, error_msg) VALUES (?, ?, 'pending', 0, NULL)", [videoId, q.name]);
        }
    }

    const segTime = Math.max(2, sysSettings.hls_segment_time || 4);
    let isFirst = targetQualities.every(q => !isQualityAlreadyReady(q.name));
    for (const q of qualitiesToEncode) {
        await new Promise((resolve) => {
            const qDir = safeJoin(absOutputDir, 'video', q.name);
            fs.mkdirSync(qDir, { recursive: true });

            let totalSeconds = probedDuration || 0;
            let stderrTail = [];
            let latestSpeed = '';
            patchTcWorker({ stage: `encode:${q.name}`, currentQuality: q.name, stageProgress: 0, totalSec: totalSeconds, currentSec: 0, speed: '', etaSec: 0, stageDetail: `${q.name} 変換を開始中...` });
            db.run("UPDATE encoding_status SET status = 'processing', error_msg = NULL WHERE video_id = ? AND quality = ?", [videoId, q.name]);

            const vfScale = isVertical ? `scale=${q.height}:-2` : `scale=-2:${q.height}`;
            const encPreset = isLiveArchive ? 'veryfast' : (q.preset || 'fast');
            const encThreads = sysSettings.ffmpeg_threads > 0
                ? ['-threads', String(sysSettings.ffmpeg_threads)]
                : (isLiveArchive ? ['-threads', '2'] : []);
            const crfVal = q.crf || 0;
            const maxrateVal = q.maxrate || q.bitrate || '3500k';
            const bufsizeVal = q.bufsize || '5000k';
            const rateControlOpts = crfVal > 0
                ? [`-crf ${crfVal}`, `-maxrate ${maxrateVal}`, `-bufsize ${bufsizeVal}`]
                : [`-b:v ${q.bitrate}`, `-maxrate ${maxrateVal}`, `-bufsize ${bufsizeVal}`];
            const hlsAudioBitrate = (q.height || 720) >= 720 ? '256k' : ((q.height || 720) >= 480 ? '192k' : ((q.height || 720) >= 360 ? '128k' : '96k'));
            const audioOpts = hasAudioStream
                ? (sysSettings.loudnorm_enabled === 1
                    ? ['-c:a aac', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ac 2', '-ar 48000', `-b:a ${hlsAudioBitrate}`]
                    : ['-c:a aac', '-ac 2', '-ar 48000', `-b:a ${hlsAudioBitrate}`])
                : ['-an'];
            const useHevc = sysSettings.hls_codec === 'hevc';

            // MKV/MP4 内蔵ソフト字幕があればバックグラウンドで .vtt 抽出 & セリフ検索インデックス化
            if (isFirst) {
                extractEmbeddedSubtitles(workingInput, videoId, __dirname, db, fts5Available).catch(() => {});
            }

            const runEncodeAttempt = (useHwMode) => {
                const inputOpts = [];
                let videoOpts = [];
                if (useHwMode === 'nvenc') {
                    videoOpts = [
                        `-c:v ${useHevc ? 'hevc_nvenc' : 'h264_nvenc'}`, '-pix_fmt yuv420p', `-vf ${vfScale}`,
                        `-b:v ${q.bitrate || maxrateVal}`, `-maxrate ${maxrateVal}`, `-bufsize ${bufsizeVal}`,
                        '-preset p4'
                    ];
                } else if (useHwMode === 'qsv') {
                    inputOpts.push('-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw');
                    videoOpts = [
                        `-c:v ${useHevc ? 'hevc_qsv' : 'h264_qsv'}`, '-pix_fmt nv12', `-vf ${vfScale}`,
                        `-b:v ${q.bitrate || maxrateVal}`, `-maxrate ${maxrateVal}`, `-bufsize ${bufsizeVal}`,
                        '-preset fast'
                    ];
                } else if (useHwMode === 'vaapi') {
                    inputOpts.push('-vaapi_device', '/dev/dri/renderD128');
                    videoOpts = [
                        `-c:v ${useHevc ? 'hevc_vaapi' : 'h264_vaapi'}`, `-vf format=nv12,hwupload,${vfScale.replace('scale=', 'scale_vaapi=')}`,
                        `-b:v ${q.bitrate || maxrateVal}`, `-maxrate ${maxrateVal}`, `-bufsize ${bufsizeVal}`
                    ];
                } else {
                    const h264Level = (q.height || 720) > 1080 ? '4.2' : '4.1';
                    videoOpts = [
                        `-c:v ${useHevc ? 'libx265' : 'libx264'}`,
                        ...(useHevc ? [] : ['-profile:v high', `-level:v ${h264Level}`]),
                        '-pix_fmt yuv420p', `-vf ${vfScale}`,
                        ...rateControlOpts,
                        `-preset ${encPreset}`,
                        ...encThreads
                    ];
                }

                const hlsSplitTime = (Math.max(1, segTime - 0.15)).toFixed(2);
                const cmd = ffmpeg(workingInput);
                if (inputOpts.length > 0) cmd.inputOptions(inputOpts);
                registerVideoProcess(videoId, cmd);
                cmd.outputOptions([
                        ...videoOpts,
                        ...audioOpts,
                        '-max_muxing_queue_size 1024',
                        '-g 9999', `-force_key_frames expr:gte(t,n_forced*${segTime})`, '-sc_threshold 0', '-flags +cgop',
                        '-output_ts_offset 0.1', '-muxdelay 0', '-muxpreload 0', '-avoid_negative_ts disabled',
                        '-start_number 0', `-hls_time ${hlsSplitTime}`, '-hls_list_size 0', '-hls_flags independent_segments', '-f hls'
                    ])
                    .output(`${qDir}/${q.name}.m3u8`)
                    .on('start', () => {
                        markPtsV2Segments(qDir, 'all');
                    })
                    .on('stderr', (line) => {
                        stderrTail.push(line);
                        if (stderrTail.length > 18) stderrTail.shift();
                        const spM = String(line).match(/speed=\s*([^\s]+)/);
                        if (spM) latestSpeed = spM[1];
                    })
                    .on('codecData', data => {
                        const d = timeToSec(data.duration);
                        if (d > 0) {
                            totalSeconds = d;
                            db.run("UPDATE videos SET duration = ? WHERE id = ?", [totalSeconds, videoId]);
                        }
                    })
                    .on('progress', (p) => {
                        const curS = p.timemark ? timeToSec(p.timemark) : 0;
                        let pct = (totalSeconds > 0 && curS > 0) ? (curS / totalSeconds) * 100 : (p.percent || 0);
                        const rounded = Math.max(0, Math.min(99, Math.round(pct)));
                        const spNum = parseFloat(String(latestSpeed || '').replace(/x$/i, '')) || 0;
                        const etaSec = (totalSeconds > curS && spNum > 0.05) ? Math.ceil((totalSeconds - curS) / spNum) : 0;
                        patchTcWorker({
                            stage: `encode:${q.name}`,
                            currentQuality: q.name,
                            stageProgress: rounded,
                            currentSec: curS,
                            totalSec: totalSeconds,
                            speed: latestSpeed,
                            etaSec,
                            stageDetail: `${q.name} 変換中 (${rounded}%${totalSeconds > 0 ? ` · ${fmtSecClock(curS)} / ${fmtSecClock(totalSeconds)}` : ''}${latestSpeed ? ` · ${latestSpeed}` : ''}${etaSec > 0 ? ` · 残り${fmtEtaShort(etaSec)}` : ''})`
                        });
                        if (pct) db.run("UPDATE encoding_status SET status = 'processing', progress = ? WHERE video_id = ? AND quality = ?", [rounded, videoId, q.name]);
                    })
                    .on('end', () => {
                        unregisterVideoProcess(videoId, cmd);
                        db.run("UPDATE encoding_status SET status = 'ready', progress = 100, error_msg = NULL WHERE video_id = ? AND quality = ?", [videoId, q.name]);
                        if (isFirst) {
                            db.run("UPDATE videos SET status = 'ready' WHERE id = ?", [videoId], function () {
                                db.get("SELECT title, visibility, uploader_id FROM videos WHERE id = ?", [videoId], (ve, vr) => {
                                    if (vr && vr.visibility === 'public' && vr.uploader_id) {
                                        db.get("SELECT display_name, username FROM users WHERE id = ?", [vr.uploader_id], (ue, ur) => {
                                            const nm = (ur && (ur.display_name || ur.username)) || 'チャンネル';
                                            notifySubscribersOfChannel({
                                                channelId: vr.uploader_id,
                                                type: 'video',
                                                videoId,
                                                title: `${nm} が新しい動画を公開しました`,
                                                body: vr.title || '新着動画',
                                                url: `/video/watch.html?id=${encodeURIComponent(videoId)}`
                                            });
                                        });
                                    }
                                });
                            });
                            isFirst = false;
                        }
                        resolve();
                    })
                    .on('error', (err) => {
                        unregisterVideoProcess(videoId, cmd);
                        if (useHwMode !== 'cpu') {
                            console.warn(`[HW Encode Fallback] ${videoId}/${q.name} (${useHwMode}) failed -> retrying libx264: ${err.message}`);
                            stderrTail = [];
                            return runEncodeAttempt('cpu');
                        }
                        const lastErrLines = stderrTail.filter(l => /error|invalid|failed|cannot|no such|conversion/i.test(l)).slice(-3);
                        const detail = [err.message, ...lastErrLines].filter(Boolean).join(' | ').slice(0, 500);
                        console.error(`[エンコードエラー (${videoId} / ${q.name})]: ${detail}`);
                        if (typeof logYtError === 'function') logYtError(`FFmpeg Encode Error (${q.name}): ${detail}`, videoId);
                        db.run("UPDATE encoding_status SET status = 'error', error_msg = ? WHERE video_id = ? AND quality = ?", [detail, videoId, q.name]);
                        resolve();
                    }).run();
            };

            runEncodeAttempt(resolveEffectiveHwAccel());
        });
    }

    patchTcWorker({ stage: 'thumb', currentQuality: null, stageDetail: 'サムネイル・シーク画像の完了待ち...' });
    await thumbPromise;

    await new Promise(resolve => {
        db.get("SELECT COUNT(*) as ready_count FROM encoding_status WHERE video_id = ? AND quality != 'audio' AND status = 'ready'", [videoId], (err, row) => {
            if (!row || row.ready_count === 0) {
                db.run("UPDATE videos SET status = 'error' WHERE id = ?", [videoId], () => resolve());
            } else {
                db.run("UPDATE videos SET status = 'ready' WHERE id = ? AND status IN ('processing', 'queued')", [videoId], () => resolve());
            }
        });
    });

    if (!shouldKeepOrig && fs.existsSync(workingInput) && path.resolve(workingInput) !== path.resolve(origDest)) {
        try { fs.unlinkSync(workingInput); } catch(e) {}
    } else if (!shouldKeepOrig && fs.existsSync(origDest)) {
        try { fs.unlinkSync(origDest); } catch(e) {}
    }
    if (filePath !== workingInput && fs.existsSync(filePath) && (filePath.includes(`${path.sep}temp${path.sep}`) || filePath.includes('/temp/'))) {
        try { fs.unlinkSync(filePath); } catch(e) {}
    }
}

function initVideoDirs(outputDir) {
    const abs = path.isAbsolute(outputDir) ? outputDir : safeJoin(__dirname, outputDir);
    fs.mkdirSync(abs, { recursive: true });
    fs.mkdirSync(safeJoin(abs, 'video'), { recursive: true });
    QUALITIES.forEach(q => fs.mkdirSync(safeJoin(abs, 'video', q.name), { recursive: true }));
    fs.mkdirSync(safeJoin(abs, 'thumb', 'seek'), { recursive: true });
    fs.mkdirSync(safeJoin(abs, 'thumb', 'poster'), { recursive: true });
}

const spriteRegenInFlight = new Set();
const directVideoCodecCache = new Map();

async function getDirectVideoCodec(videoId) {
    if (!isSafeId(videoId)) return '';
    if (directVideoCodecCache.has(videoId)) return directVideoCodecCache.get(videoId);
    const vDir = safeJoin(__dirname, 'uploads', videoId);
    const metaPath = safeJoin(vDir, 'video_meta.json');
    try {
        if (fs.existsSync(metaPath)) {
            const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            if (parsed && typeof parsed.videoCodec === 'string') {
                directVideoCodecCache.set(videoId, parsed.videoCodec);
                return parsed.videoCodec;
            }
        }
    } catch (e) {}
    const origPath = safeJoin(vDir, 'original.mp4');
    if (!fs.existsSync(origPath)) return '';
    const codec = await new Promise((resolve) => {
        execFile('ffprobe', [
            '-v', 'error',
            '-select_streams', 'v:0',
            '-show_entries', 'stream=codec_name',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            origPath
        ], { timeout: 6000 }, (err, stdout) => {
            if (err || !stdout) return resolve('');
            resolve(String(stdout).trim().split(/\r?\n/)[0].toLowerCase());
        });
    });
    if (codec) {
        directVideoCodecCache.set(videoId, codec);
        try { fs.writeFileSync(metaPath, JSON.stringify({ videoCodec: codec }), 'utf8'); } catch (e) {}
    }
    return codec;
}

function computeSeekIntervalSec(durSec, isLiveArchive = false) {
    const d = Number(durSec) || 0;
    if (isLiveArchive) return Math.max(30, d > 18000 ? Math.ceil(d / 600) : 30);
    if (d > 0 && d <= 10) return Math.max(0.5, Math.round((d / 6) * 10) / 10);
    if (d > 0 && d <= 30) return 2;
    if (d > 0 && d <= 120) return 5;
    if (d > 6000) return Math.ceil(d / 600);
    return 10;
}

async function regenerateSeekSpriteForVideo(videoId) {
    if (!isSafeId(videoId) || spriteRegenInFlight.has(videoId)) return false;
    spriteRegenInFlight.add(videoId);
    try {
        const row = await new Promise(r => db.get("SELECT id, duration, orig_width, orig_height, storage_location FROM videos WHERE id = ?", [videoId], (e, x) => r(x || null)));
        if (!row) return false;
        const absOutputDir = safeJoin(__dirname, 'uploads', videoId);
        const origPath = await ensureOriginalMp4(videoId);
        if (!origPath || !fs.existsSync(origPath)) return false;
        const durSec = Number(row.duration) > 0 ? Number(row.duration) : await getOrProbeVideoDuration(videoId, origPath);
        if (!durSec || durSec <= 0) return false;
        const isVertical = (Number(row.orig_height) || 0) > (Number(row.orig_width) || 0) && (Number(row.orig_width) || 0) > 0;
        const seekIntervalSec = computeSeekIntervalSec(durSec, false);
        const seekFpsVal = Number((1 / seekIntervalSec).toFixed(5));
        const tileW = isVertical ? 90 : 160;
        const tileH = isVertical ? 160 : 90;
        const estFrames = Math.max(1, Math.min(600, Math.ceil(durSec / seekIntervalSec)));
        const cols = Math.min(10, estFrames);
        const rows = Math.max(1, Math.ceil(estFrames / cols));
        const seekDir = safeJoin(absOutputDir, 'thumb', 'seek');
        fs.mkdirSync(seekDir, { recursive: true });
        const spriteVer = Date.now();
        const spriteTmp = safeJoin(seekDir, `sprite.tmp.${spriteVer}.jpg`);
        const spritePath = safeJoin(seekDir, 'sprite.jpg');
        const vttPath = safeJoin(seekDir, 'seek.vtt');
        const threads = sysSettings.ffmpeg_threads > 0 ? ['-threads', String(sysSettings.ffmpeg_threads)] : ['-threads', '2'];
        console.log(`[SeekSprite Regen Start] ${videoId}: dur=${Math.round(durSec)}s interval=${seekIntervalSec}s frames=${estFrames}`);

        const ok = await new Promise((resolve) => {
            ffmpeg(origPath)
                .inputOptions(['-skip_frame', 'nokey'])
                .outputOptions([
                    '-vf', `fps=${seekFpsVal},scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2,tile=${cols}x${rows}`,
                    '-frames:v', '1',
                    '-q:v', '5',
                    ...threads
                ])
                .output(spriteTmp)
                .on('end', () => resolve(fs.existsSync(spriteTmp) && fs.statSync(spriteTmp).size > 200))
                .on('error', (ffErr) => {
                    console.warn(`[SeekSprite Regen FFmpeg Error] ${videoId}:`, ffErr && ffErr.message);
                    resolve(false);
                })
                .run();
        });
        if (!ok) {
            try { if (fs.existsSync(spriteTmp)) fs.unlinkSync(spriteTmp); } catch (e) {}
            return false;
        }
        try { fs.renameSync(spriteTmp, spritePath); } catch (e) { return false; }

        const fmtVttTime = (sec) => {
            const totalMs = Math.max(0, Math.round(sec * 1000));
            const h = Math.floor(totalMs / 3600000);
            const m = Math.floor((totalMs % 3600000) / 60000);
            const s = Math.floor((totalMs % 60000) / 1000);
            const ms = totalMs % 1000;
            return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
        };
        const lines = ['WEBVTT', ''];
        for (let i = 0; i < estFrames; i++) {
            const start = i * seekIntervalSec;
            const end = (i === estFrames - 1) ? Math.max(start + seekIntervalSec, durSec) : ((i + 1) * seekIntervalSec);
            const x = (i % cols) * tileW;
            const y = Math.floor(i / cols) * tileH;
            lines.push(`${fmtVttTime(start)} --> ${fmtVttTime(end)}`);
            lines.push(`sprite.jpg?v=${spriteVer}#xywh=${x},${y},${tileW},${tileH}`);
            lines.push('');
        }
        fs.writeFileSync(vttPath, lines.join('\n'), 'utf8');
        db.run("UPDATE videos SET has_sprite = 1 WHERE id = ?", [videoId]);
        console.log(`[SeekSprite Regenerated] ${videoId}: dur=${Math.round(durSec)}s interval=${seekIntervalSec}s frames=${estFrames}`);
        return true;
    } catch (e) {
        console.warn(`[SeekSprite Regen Warn] ${videoId}:`, e && e.message);
        return false;
    } finally {
        spriteRegenInFlight.delete(videoId);
    }
}

router.post('/api/videos/:id/regenerate-sprite', requireAuth, async (req, res) => {
    const vid = String(req.params.id || '').trim();
    if (!isSafeId(vid)) return res.status(400).json({ error: 'Invalid video id' });
    const v = await new Promise(r => db.get("SELECT id, uploader_id FROM videos WHERE id = ?", [vid], (e, row) => r(row || null)));
    if (!v) return res.status(404).json({ error: '動画が見つかりません' });
    if (req.user.role !== 'admin' && Number(v.uploader_id) !== Number(req.user.id)) {
        return res.status(403).json({ error: '権限がありません' });
    }
    regenerateSeekSpriteForVideo(vid);
    res.json({ ok: true, message: 'シークバー画像の再生成を開始しました' });
});

// 🎵 音声ファイル (audio.m4a) のオンデマンド・バックグラウンド抽出
function generateAudioFile(videoId, callback) {
    const outputAudio = safeJoin(__dirname, 'uploads', videoId, 'audio.m4a');
    if (fs.existsSync(outputAudio)) return callback(null, outputAudio);

    // 入力ソース候補 (1080p.m3u8 -> 720p.m3u8 -> playlist.m3u8 -> tsセグメント)
    const candidates = [
        safeJoin(__dirname, 'uploads', videoId, 'video', '1080p', '1080p.m3u8'),
        safeJoin(__dirname, 'uploads', videoId, 'video', '720p', '720p.m3u8'),
        safeJoin(__dirname, 'uploads', videoId, 'video', '480p', '480p.m3u8'),
        safeJoin(__dirname, 'uploads', videoId, 'playlist.m3u8'),
        safeJoin(__dirname, 'uploads', videoId, 'video', '1080p', '1080p0.ts'),
        safeJoin(__dirname, 'uploads', videoId, 'video', '720p', '720p0.ts')
    ];
    let inputSource = candidates.find(p => fs.existsSync(p));
    if (!inputSource) return callback(new Error('No video source found for audio extraction'));

    ffmpeg(inputSource)
        .noVideo()
        .audioCodec('aac')
        .audioBitrate('192k')
        .audioChannels(2)
        .audioFrequency(48000)
        .outputOptions(['-movflags', '+faststart'])
        .output(outputAudio)
        .on('end', () => {
            console.log(`[Audio Mode Export OK] ${videoId} -> ${outputAudio}`);
            callback(null, outputAudio);
        })
        .on('error', (err) => {
            console.error(`[Audio Mode Export Error] ${videoId}:`, err.message);
            callback(err);
        })
        .run();
}

// アップロードAPI
const upload = multer({
    dest: 'uploads/temp/',
    limits: { fileSize: 50 * 1024 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(String(file.originalname || '')).toLowerCase();
        if (!ALLOWED_MEDIA_EXTS.has(ext)) {
            return cb(new Error('許可されていないファイル形式です（動画・音声ファイルを選択してください）'));
        }
        cb(null, true);
    }
});
function shouldRunUploadAiAnalyze(req) {
    if (!req || !req.user || req.user.role !== 'admin') return false;
    if (!pluginManager || typeof pluginManager.isAutoAnalyzeReady !== 'function' || !pluginManager.isAutoAnalyzeReady()) return false;
    const v = req.body && (req.body.ai_auto_analyze ?? req.body.aiAutoAnalyze);
    return v === true || v === 1 || v === '1' || v === 'true';
}

router.post('/api/upload', requireUploader, upload.single('video'), async (req, res) => {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'ファイルがありません' });
    if (isLikelyDangerousTextUpload(file.path)) {
        unlinkQuietly(file.path);
        return res.status(400).json({ error: '不正なファイル内容（プレイリスト・スクリプト・HTML等）が検出されたため拒否しました' });
    }

    let { title, visibility, allowed_users, description, password, show_on_home, scheduled_at, category, tags, rating, transcode_mode } = req.body;
    if (!title || title.trim() === '') title = file ? file.originalname.replace(/\.[^/.]+$/, "") : '無題';
    const actualVis = ['public', 'unlisted', 'private', 'specific', 'friends', 'password'].includes(visibility) ? visibility : 'public';
    let showOnHome = (actualVis === 'public' || actualVis === 'friends')
        ? 1
        : ((actualVis === 'private' || actualVis === 'specific' || actualVis === 'unlisted')
            ? 0
            : ((show_on_home === '1' || show_on_home === 1 || show_on_home === true) ? 1 : 0));
    const schedAt = db.normalizeDateTimeValue(scheduled_at);
    const tagStr = Array.isArray(tags) ? tags.join(', ') : String(tags || '').trim();
    const allowedUsersStr = normalizeAllowedUsersInput(allowed_users);
    const hashedVidPass = password ? await hashVideoPassword(password) : '';

    // リアルタイム変換(ondemand)モードは管理者のみ明示指定可能
    const requestedMode = (req.user && req.user.role === 'admin' && transcode_mode === 'ondemand')
        ? 'ondemand'
        : ((req.user && req.user.role === 'admin' && transcode_mode === 'pre')
            ? 'pre'
            : (sysSettings.ondemand_enabled === 1 ? 'ondemand' : 'pre'));

    const videoId = generateId();
    const outputDir = safeJoin(__dirname, 'uploads', videoId);
    initVideoDirs(outputDir);

    const aiAutoAnalyze = shouldRunUploadAiAnalyze(req);
    db.run(
        "INSERT INTO videos (id, title, visibility, allowed_users, uploader_id, status, transcode_mode, description, password, show_on_home, scheduled_at, category, tags, rating, created_at) VALUES (?, ?, ?, ?, ?, 'processing', ?, ?, ?, ?, ?, ?, ?, ?, ?)", 
        [videoId, stripHtmlAndCss(title, 300).trim() || '無題', actualVis, allowedUsersStr, req.user.id, requestedMode, stripHtmlAndCss(description || '', 10000), hashedVidPass, showOnHome, schedAt, category || 'movie', stripHtmlAndCss(tagStr, 500).trim(), rating || 'G', db.formatLocalDateTime()],
        () => {
            syncVideoFtsRow(videoId);
            if (aiAutoAnalyze) {
                pluginManager.analyzeAndSaveVideo(videoId, { save: true }).catch(err => {
                    console.warn(`[Upload AI Analyze Warn] ${videoId}:`, err && err.message);
                });
            }
        }
    );
    
    res.json({ message: '処理キューに追加しました', videoId, transcode_mode: requestedMode });
    enqueueTranscode({
        filePath: file.path,
        videoId,
        outputDir,
        keepOriginal: requestedMode === 'ondemand' || sysSettings.keep_original === 1,
        ondemandInit: requestedMode === 'ondemand'
    });
});

// ==========================================
// 大容量ファイル対応 チャンク分割・レジュームアップロード API (最大 50GB)
// ==========================================
const MAX_CHUNK_UPLOAD_BYTES = 50 * 1024 * 1024 * 1024;
const MAX_CHUNK_COUNT = 10000;
const chunkUploadMulter = multer({ storage: multer.memoryStorage(), limits: { fileSize: 32 * 1024 * 1024 } });
const CHUNKS_ROOT = safeJoin(__dirname, 'uploads', 'temp', 'chunks');

router.post('/api/upload/chunk/init', requireUploader, (req, res) => {
    try {
        const { filename, totalSize, totalChunks } = req.body || {};
        const safeOrigName = path.basename(String(filename || 'video.mp4'));
        const ext = path.extname(safeOrigName).toLowerCase() || '.mp4';
        if (!ALLOWED_MEDIA_EXTS.has(ext)) {
            return res.status(400).json({ error: '許可されていないファイル形式です（動画・音声ファイルを選択してください）' });
        }
        const parsedSize = Math.max(0, Number(totalSize || 0));
        if (parsedSize > MAX_CHUNK_UPLOAD_BYTES) {
            return res.status(400).json({ error: 'ファイルサイズが上限 (50GB) を超えています' });
        }
        const recommendedChunkSize = parsedSize >= 2 * 1024 * 1024 * 1024 ? 16 * 1024 * 1024 : 8 * 1024 * 1024;
        const parsedChunks = Math.max(1, Math.min(MAX_CHUNK_COUNT, parseInt(totalChunks, 10) || Math.ceil(Math.max(1, parsedSize) / recommendedChunkSize)));
        const uploadId = 'up_' + Date.now() + '_' + generateId(8);
        const dir = resolveInside(CHUNKS_ROOT, uploadId);
        if (!dir) return res.status(400).json({ error: 'Invalid uploadId' });
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
            uploadId,
            userId: req.user.id,
            filename: safeOrigName,
            totalSize: parsedSize,
            totalChunks: parsedChunks,
            createdAt: Date.now()
        }), 'utf8');
        res.json({ uploadId, chunkSize: recommendedChunkSize, maxBytes: MAX_CHUNK_UPLOAD_BYTES });
    } catch (e) {
        console.error('[Chunk Init Error]:', e);
        res.status(500).json({ error: `チャンク初期化エラー: ${e.message || 'ディスク書き込み失敗'}` });
    }
});

function readOwnedChunkMeta(uploadIdRaw, user) {
    const uid = String(uploadIdRaw || '').trim();
    if (!/^up_\d+_[a-zA-Z0-9_-]{4,24}$/.test(uid)) return { error: 400, msg: 'アップロードIDが不正です' };
    const dir = resolveInside(CHUNKS_ROOT, uid);
    if (!dir || !fs.existsSync(dir)) return { error: 404, msg: 'アップロードセッションが見つかりません' };
    const metaPath = path.join(dir, 'meta.json');
    if (!fs.existsSync(metaPath)) return { error: 404, msg: 'アップロードセッションが見つかりません' };
    try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (Number(meta.userId) !== Number(user.id) && user.role !== 'admin') {
            return { error: 403, msg: '他のユーザーのアップロードセッションにはアクセスできません' };
        }
        return { uid, dir, meta };
    } catch (e) {
        return { error: 500, msg: 'メタデータ読込エラー' };
    }
}

router.get('/api/upload/chunk/:uploadId/status', requireUploader, (req, res) => {
    const info = readOwnedChunkMeta(req.params.uploadId, req.user);
    if (info.error) return res.status(info.error).json({ error: info.msg });
    const received = fs.readdirSync(info.dir)
        .filter(f => f.startsWith('part_'))
        .map(f => parseInt(f.slice(5), 10))
        .filter(n => !isNaN(n))
        .sort((a, b) => a - b);
    res.json({ uploadId: info.uid, receivedChunks: received });
});

router.post('/api/upload/chunk/:uploadId', requireUploader, chunkUploadMulter.single('chunk'), async (req, res) => {
    const info = readOwnedChunkMeta(req.params.uploadId, req.user);
    if (info.error) return res.status(info.error).json({ error: info.msg });
    const idx = parseInt(req.body.chunkIndex, 10);
    const maxIdx = Math.min(MAX_CHUNK_COUNT, Math.max(1, Number(info.meta.totalChunks || 1) + 5));
    if (isNaN(idx) || idx < 0 || idx > maxIdx || !req.file) {
        return res.status(400).json({ error: 'チャンクが不正です' });
    }
    try {
        const partPath = path.join(info.dir, `part_${idx}`);
        const tmpPart = `${partPath}.tmp`;
        await fs.promises.writeFile(tmpPart, req.file.buffer);
        await fs.promises.rename(tmpPart, partPath);
        res.json({ ok: true, chunkIndex: idx });
    } catch (e) {
        console.error(`[Chunk Write Error] ${info.uid} #${idx}:`, e);
        res.status(500).json({ error: `チャンク #${idx} の保存に失敗しました: ${e.message || ''}` });
    }
});

router.post('/api/upload/chunk/:uploadId/complete', requireUploader, async (req, res) => {
    const info = readOwnedChunkMeta(req.params.uploadId, req.user);
    if (info.error) return res.status(info.error).json({ error: info.msg });
    const { dir, meta } = info;
    try {
        const totalChunks = Math.max(1, Math.min(MAX_CHUNK_COUNT, Number(req.body.totalChunks || meta.totalChunks || 1)));
        for (let i = 0; i < totalChunks; i++) {
            if (!fs.existsSync(path.join(dir, `part_${i}`))) {
                return res.status(400).json({ error: `チャンク #${i} が不足しています。再送してください。`, missingChunk: i });
            }
        }
        const videoId = generateId();
        const rawExt = path.extname(path.basename(meta.filename || '.mp4')).toLowerCase();
        const ext = ALLOWED_MEDIA_EXTS.has(rawExt) ? rawExt : '.mp4';
        const mergedPath = safeJoin(__dirname, 'uploads', 'temp', `${videoId}${ext}`);

        let { title, visibility, allowed_users, description, password, show_on_home, scheduled_at, category, tags, rating, transcode_mode } = req.body || {};
        if (!title || String(title).trim() === '') title = String(meta.filename || '無題').replace(/\.[^/.]+$/, '');
        const actualVis = ['public', 'unlisted', 'private', 'specific', 'friends', 'password'].includes(visibility) ? visibility : 'public';
        let showOnHome = (actualVis === 'public' || actualVis === 'friends')
            ? 1
            : ((actualVis === 'private' || actualVis === 'specific' || actualVis === 'unlisted')
                ? 0
                : ((show_on_home === '1' || show_on_home === 1 || show_on_home === true) ? 1 : 0));
        const schedAt = db.normalizeDateTimeValue(scheduled_at);
        const tagStr = Array.isArray(tags) ? tags.join(', ') : String(tags || '').trim();
        const allowedUsersStr = normalizeAllowedUsersInput(allowed_users);
        const hashedVidPass = password ? await hashVideoPassword(password) : '';
        const cleanRating = ['G', 'PG12', 'R15+', 'R18+'].includes(rating) ? rating : 'G';
        const requestedMode = (req.user && req.user.role === 'admin' && transcode_mode === 'ondemand')
            ? 'ondemand'
            : ((req.user && req.user.role === 'admin' && transcode_mode === 'pre')
                ? 'pre'
                : (sysSettings.ondemand_enabled === 1 ? 'ondemand' : 'pre'));

        const aiAutoAnalyze = shouldRunUploadAiAnalyze(req);
        const outputDir = safeJoin(__dirname, 'uploads', videoId);
        initVideoDirs(outputDir);

        await new Promise((resolve, reject) => {
            db.run(
                "INSERT INTO videos (id, title, visibility, allowed_users, uploader_id, status, transcode_mode, description, password, show_on_home, scheduled_at, category, tags, rating, created_at) VALUES (?, ?, ?, ?, ?, 'processing', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [videoId, title, actualVis, allowedUsersStr, req.user.id, requestedMode, description || '', hashedVidPass, showOnHome, schedAt, category || 'movie', tagStr, cleanRating, db.formatLocalDateTime()],
                (dbErr) => {
                    if (dbErr) return reject(dbErr);
                    syncVideoFtsRow(videoId);
                    resolve();
                }
            );
        });

        // 15GB超の大容量結合でプロキシ/ブラウザが504タイムアウトしないよう即時応答し、バックグラウンドでストリーム結合 (省ディスク・省メモリ)
        res.json({ message: 'アップロード完了・ファイル結合と変換を開始しました', videoId, transcode_mode: requestedMode });

        (async () => {
            try {
                await new Promise((resolve, reject) => {
                    const ws = fs.createWriteStream(mergedPath);
                    ws.on('error', reject);
                    ws.on('finish', resolve);
                    (async () => {
                        try {
                            for (let i = 0; i < totalChunks; i++) {
                                const partPath = path.join(dir, `part_${i}`);
                                await new Promise((resPart, rejPart) => {
                                    const rs = fs.createReadStream(partPath, { highWaterMark: 1024 * 1024 });
                                    rs.on('error', rejPart);
                                    rs.on('end', resPart);
                                    rs.pipe(ws, { end: false });
                                });
                                // 結合済みチャンクを即時削除してディスク使用量の倍増を防止 (15GB結合でも空き容量15GBで完走)
                                try { await fs.promises.unlink(partPath); } catch (e) {}
                            }
                            ws.end();
                        } catch (e) { ws.destroy(e); }
                    })();
                });
                try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
                if (isLikelyDangerousTextUpload(mergedPath)) {
                    unlinkQuietly(mergedPath);
                    db.run("UPDATE videos SET status = 'error' WHERE id = ?", [videoId]);
                    return;
                }
                if (aiAutoAnalyze) {
                    pluginManager.analyzeAndSaveVideo(videoId, { save: true }).catch(err => {
                        console.warn(`[Chunk Upload AI Analyze Warn] ${videoId}:`, err && err.message);
                    });
                }
                enqueueTranscode({
                    filePath: mergedPath,
                    videoId,
                    outputDir,
                    keepOriginal: requestedMode === 'ondemand' || sysSettings.keep_original === 1,
                    ondemandInit: requestedMode === 'ondemand'
                });
            } catch (bgErr) {
                console.error(`[Chunk Async Merge Error] ${videoId}:`, bgErr);
                unlinkQuietly(mergedPath);
                try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
                db.run("UPDATE videos SET status = 'error' WHERE id = ?", [videoId]);
            }
        })();
    } catch (e) {
        console.error('[Chunk Complete Error]:', e);
        res.status(500).json({ error: `チャンク結合エラーが発生しました: ${e.message || ''}` });
    }
});

// ログ保存ヘルパー (logsディレクトリに一本化 + 5MB超で自動ローテーション)
function getLogDirs() {
    return [safeJoin(__dirname, 'logs')];
}

function appendRotatedLog(filePath, content, maxBytes = 5 * 1024 * 1024) {
    try {
        if (fs.existsSync(filePath)) {
            const st = fs.statSync(filePath);
            if (st.size > maxBytes) {
                const tail = fs.readFileSync(filePath, 'utf8').slice(-200000);
                fs.writeFileSync(filePath, tail, 'utf8');
            }
        }
        fs.appendFileSync(filePath, content, 'utf8');
    } catch (e) {}
}

// 起動時に log ディレクトリを確実に用意し、過去の直近エラーがあれば復元保存
function initLogSystem() {
    try {
        getLogDirs().forEach(d => {
            if (!fs.existsSync(d)) {
                try { fs.mkdirSync(d, { recursive: true, mode: 0o750 }); } catch(e) {}
            }
        });
        // 過去の直近YouTubeダウンロードエラーがあれば自動同期
        db.all("SELECT id, title, description, created_at FROM videos WHERE status = 'error' AND title LIKE '%YouTube%' ORDER BY created_at DESC LIMIT 5", [], (err, rows) => {
            if (!err && rows && rows.length > 0) {
                let report = '';
                rows.forEach(r => {
                    report += `================================================================================\n` +
                              `[${r.created_at}] [YOUTUBE DOWNLOAD ERROR] 直近の失敗記録\n` +
                              `Video ID: ${r.id}\n` +
                              `Error Details:\n${r.description || '(エラー詳細なし)'}\n` +
                              `================================================================================\n\n`;
                });
                getLogDirs().forEach(d => {
                    try {
                        const errFile = safeJoin(d, 'youtube_error.log');
                        if (!fs.existsSync(errFile) || fs.statSync(errFile).size === 0) {
                            fs.writeFileSync(errFile, report, 'utf8');
                        }
                    } catch(e) {}
                });
            }
        });
    } catch(e) {
        console.error('initLogSystem error:', e);
    }
}
setTimeout(initLogSystem, 500);

function logYtDownload(msg, videoId = null) {
    const timestamp = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
    const line = `[${timestamp}] ${videoId ? `[${videoId}] ` : ''}${msg}\n`;
    const isProgressNoise = /\[STDOUT\]\s*\[download\]\s+\d+(\.\d+)?%/.test(msg);
    if (!isProgressNoise) console.log(line.trim());
    const d = safeJoin(__dirname, 'logs');
    try {
        if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true, mode: 0o750 });
        if (!isProgressNoise) appendRotatedLog(safeJoin(d, 'yt_download.log'), line);
        if (videoId) {
            appendRotatedLog(safeJoin(d, `yt_${videoId}.log`), line, 1024 * 1024);
        }
    } catch (e) {}
}

// エラー専用ログ保存 (logs/youtube_error.log に詳細な解析レポートを追記)
function logYtError(errorTitle, details, videoId = null) {
    const timestamp = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
    const banner = `\n` +
        `================================================================================\n` +
        `[${timestamp}] [YOUTUBE DOWNLOAD ERROR] ${errorTitle}\n` +
        (videoId ? `Video ID: ${videoId}\n` : '') +
        `--------------------------------------------------------------------------------\n` +
        `${details.trim()}\n` +
        `================================================================================\n`;
    console.error(banner);
    const d = safeJoin(__dirname, 'logs');
    try {
        if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true, mode: 0o750 });
        appendRotatedLog(safeJoin(d, 'youtube_error.log'), banner);
        if (videoId) {
            appendRotatedLog(safeJoin(d, `error_${videoId}.log`), banner, 512 * 1024);
        }
    } catch (e) {}
}

// リモート画像 (サムネイル等) をダウンロードして保存するヘルパー (SSRF & リダイレクト検証付き)
async function downloadImage(imgUrl, destPath) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18000);
    try {
        const { resp } = await safeFetchExternal(imgUrl, {
            method: 'GET',
            headers: {
                'User-Agent': SNIFFER_UA,
                'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                'Referer': imgUrl.includes('abema') ? 'https://abema.tv/' : ''
            },
            signal: controller.signal
        }, 4);
        if (!resp.ok) throw new Error(`Status ${resp.status}`);
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length < 100 || buf.length > 20 * 1024 * 1024) throw new Error('Invalid image buffer size');
        fs.writeFileSync(destPath, buf);
    } finally {
        clearTimeout(timer);
    }
}

// Netscape Cookieファイルのドメイン一覧を抽出し、対象URLと一致するか判定
function getCookieDomains(filePath) {
    const domains = new Set();
    try {
        const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
            let trimmed = line.trim();
            if (!trimmed) continue;
            if (trimmed.startsWith('#HttpOnly_')) {
                trimmed = trimmed.slice('#HttpOnly_'.length);
            } else if (trimmed.startsWith('#')) {
                continue;
            }
            const cols = trimmed.split('\t');
            if (cols.length >= 1 && cols[0]) {
                domains.add(cols[0].replace(/^\./, '').toLowerCase());
            }
        }
    } catch (e) {}
    return domains;
}

function cookieFileMatchesHost(filePath, targetHost) {
    if (!targetHost) return true;
    const host = targetHost.toLowerCase();
    const fname = path.basename(filePath).toLowerCase();
    // TVer / ABEMA は通常Cookie不要（関係ないYouTube Cookie等による干渉を防止）
    if (/(^|\.)(tver\.jp|abema\.tv)$/.test(host)) {
        if (fname.includes('tver') || fname.includes('abema')) return true;
        const doms = getCookieDomains(filePath);
        return Array.from(doms).some(d => host === d || host.endsWith('.' + d));
    }
    const doms = getCookieDomains(filePath);
    if (doms.size === 0) return true;
    // youtu.be 短縮URL・youtube-nocookie・ymusicapp 等の YouTube 関連ドメインでは YouTube Cookie を許可
    const isYtFamily = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|ymusicapp\.com)$/i.test(host);
    const checkHosts = isYtFamily ? [host, 'youtube.com', 'google.com'] : [host];
    return checkHosts.some(h => Array.from(doms).some(d => h === d || h.endsWith('.' + d) || d.endsWith('.' + h)));
}

// cookies/ ディレクトリまたは cookies.txt から対象サイトに一致するCookieを取得し、安全な一時作業コピーを準備
function prepareCookieFile(videoId, targetUrl = '') {
    try {
        let targetHost = '';
        if (targetUrl) {
            try { targetHost = new URL(targetUrl).hostname.toLowerCase(); } catch (e) {}
        }
        const cookieDirs = [
            safeJoin(__dirname, 'cookies'),
            '/var/www/html/video/cookies',
            '/mnt/data/www/html/video/cookies'
        ];
        const allFiles = [];
        const seenReal = new Set();
        for (const dir of cookieDirs) {
            if (fs.existsSync(dir)) {
                const files = fs.readdirSync(dir)
                    .filter(f => f.endsWith('.txt'))
                    .map(f => safeJoin(dir, f));
                files.forEach(f => {
                    let key = f;
                    try { key = fs.realpathSync(f); } catch (e) {}
                    if (!seenReal.has(key)) {
                        seenReal.add(key);
                        allFiles.push(f);
                    }
                });
            }
        }
        const rootCookie = safeJoin(__dirname, 'cookies.txt');
        if (fs.existsSync(rootCookie)) {
            let key = rootCookie;
            try { key = fs.realpathSync(rootCookie); } catch (e) {}
            if (!seenReal.has(key)) {
                seenReal.add(key);
                allFiles.push(rootCookie);
            }
        }
        allFiles.sort((a, b) => {
            if (ytAuthManager) {
                const rank = (fp) => {
                    const h = ytAuthManager.analyzeCookieFile(fp).health;
                    if (h === 'valid') return 0;
                    if (h === 'expiring_soon') return 1;
                    if (h === 'incomplete') return 2;
                    return 3;
                };
                const diff = rank(a) - rank(b);
                if (diff !== 0) return diff;
            }
            return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
        });

        let foundFile = null;
        if (targetHost) {
            foundFile = allFiles.find(f => cookieFileMatchesHost(f, targetHost)) || null;
        } else if (allFiles.length > 0) {
            foundFile = allFiles[0];
        }

        if (foundFile) {
            const tempDir = safeJoin(__dirname, 'uploads', 'temp');
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
            const tempCookie = safeJoin(tempDir, `cookie_${videoId || generateId(6)}.txt`);

            // Netscape HTTP Cookie File 形式を 100% 保持するためそのまま複製コピー
            fs.copyFileSync(foundFile, tempCookie);
            try { fs.chmodSync(tempCookie, 0o600); } catch(e) {}
            return { original: foundFile, temp: tempCookie };
        }
    } catch(err) {
        console.error('prepareCookieFile error:', err);
    }
    return null;
}

// yt-dlp 実行中にローテーション更新された最新 Cookie (__Secure-1PSIDTS等) を安全に元ファイルへ書き戻す
function syncRotatedCookieBack(cookieInfo, succeeded) {
    if (!cookieInfo || !cookieInfo.temp) return;
    try {
        if (succeeded && cookieInfo.original && fs.existsSync(cookieInfo.temp) && fs.existsSync(cookieInfo.original)) {
            const origStat = fs.statSync(cookieInfo.original);
            const tempStat = fs.statSync(cookieInfo.temp);
            // 異常な空ファイル・極端な縮小でなければ最新ローテーション値を反映
            if (tempStat.size >= Math.max(200, Math.floor(origStat.size * 0.6))) {
                fs.copyFileSync(cookieInfo.temp, cookieInfo.original);
                try { fs.chmodSync(cookieInfo.original, 0o600); } catch (e) {}
                if (ytAuthManager) ytAuthManager.clearCookieError(cookieInfo.original);
            }
        }
    } catch (e) {}
    try {
        if (fs.existsSync(cookieInfo.temp)) fs.unlinkSync(cookieInfo.temp);
    } catch (e) {}
}

// cookies/ ディレクトリの書き込み権限を確認し、root所有等で書き込めない場合は退避して再作成する
function ensureWritableCookieDir() {
    const cookieDir = safeJoin(__dirname, 'cookies');
    if (!fs.existsSync(cookieDir)) {
        fs.mkdirSync(cookieDir, { recursive: true });
        return cookieDir;
    }
    try {
        fs.accessSync(cookieDir, fs.constants.W_OK);
        return cookieDir;
    } catch (e) {
        const legacyDir = safeJoin(__dirname, `cookies_legacy_${Date.now()}`);
        fs.renameSync(cookieDir, legacyDir);
        fs.mkdirSync(cookieDir, { recursive: true });
        try {
            for (const f of fs.readdirSync(legacyDir)) {
                if (f.endsWith('.txt')) {
                    try {
                        fs.copyFileSync(safeJoin(legacyDir, f), safeJoin(cookieDir, f));
                    } catch (ce) {}
                }
            }
        } catch (le) {}
        return cookieDir;
    }
}
setTimeout(() => { try { ensureWritableCookieDir(); } catch (e) {} }, 1200);

// ブラウザ拡張機能等のJSON形式CookieをNetscape HTTP Cookie File形式へ変換
function normalizeCookieContent(rawContent) {
    const text = String(rawContent || '').replace(/^\uFEFF/, '').trim();
    if (!text) return null;
    if (text.startsWith('[') || text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.cookies) ? parsed.cookies : []);
            if (arr.length > 0 && arr[0].domain && arr[0].name !== undefined) {
                const lines = ['# Netscape HTTP Cookie File'];
                for (const c of arr) {
                    const dom = String(c.domain || '');
                    const incSub = dom.startsWith('.') ? 'TRUE' : 'FALSE';
                    const cPath = String(c.path || '/');
                    const sec = c.secure ? 'TRUE' : 'FALSE';
                    const exp = Math.floor(Number(c.expirationDate || c.expires || (Date.now() / 1000 + 86400 * 365)));
                    lines.push([dom, incSub, cPath, sec, exp, String(c.name), String(c.value ?? '')].join('\t'));
                }
                return lines.join('\n') + '\n';
            }
        } catch (e) {}
    }
    const hasNetscapeLines = text.split(/\r?\n/).some(line => {
        const t = line.trim();
        if (!t) return false;
        if (t.startsWith('# Netscape') || t.startsWith('# HTTP Cookie File')) return true;
        if (t.startsWith('#') && !t.startsWith('#HttpOnly_')) return false;
        return t.split(/\t|\s{2,}/).length >= 6;
    });
    return hasNetscapeLines ? (text + '\n') : null;
}

// 管理者用 サイト認証Cookie管理API (YouTube / ニコニコ / X / Instagram 等対応)
let ytAuthManager = null;

router.get('/api/admin/cookies', requireAdmin, (req, res) => {
    try {
        const cookieDir = ensureWritableCookieDir();
        const out = [];
        const pushEntry = (fp, name, scope) => {
            if (ytAuthManager) {
                const info = ytAuthManager.analyzeCookieFile(fp);
                info.name = name;
                info.scope = scope;
                out.push(info);
                return;
            }
            const st = fs.statSync(fp);
            out.push({
                name,
                scope,
                size: st.size,
                updatedAt: st.mtime,
                domains: Array.from(getCookieDomains(fp)).slice(0, 12)
            });
        };
        if (fs.existsSync(cookieDir)) {
            fs.readdirSync(cookieDir).filter(f => f.endsWith('.txt')).forEach(f => {
                pushEntry(safeJoin(cookieDir, f), f, 'dir');
            });
        }
        const rootCookie = safeJoin(__dirname, 'cookies.txt');
        if (fs.existsSync(rootCookie)) {
            pushEntry(rootCookie, 'cookies.txt', 'root');
        }
        res.json({ files: out });
    } catch (err) {
        res.status(500).json({ error: `Cookie一覧の取得に失敗しました: ${err.message}` });
    }
});

router.post('/api/admin/cookies', requireAdmin, (req, res) => {
    try {
        const rawName = String((req.body && req.body.name) || 'site_cookies.txt').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
        const safeName = rawName.replace(/\.json$/i, '.txt').endsWith('.txt') ? rawName.replace(/\.json$/i, '.txt') : `${rawName}.txt`;
        const normalized = normalizeCookieContent(req.body && req.body.content);
        if (!normalized) {
            return res.status(400).json({ error: 'Netscape形式 (.txt) またはブラウザ拡張機能で出力した JSON 形式の Cookie を入力してください。' });
        }
        const cookieDir = ensureWritableCookieDir();
        const dest = safeJoin(cookieDir, safeName);
        fs.writeFileSync(dest, normalized, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(dest, 0o600); } catch (e) {}
        if (ytAuthManager) {
            ytAuthManager.clearCookieError(safeName);
            if (/youtube\.com|google\.com/i.test(normalized)) {
                ytAuthManager.importCookiesToBrowserProfile(normalized).catch(() => {});
            }
        }
        res.json({ ok: true, message: `${safeName} を保存しました。`, name: safeName });
    } catch (err) {
        console.error('[Cookie Save Error]:', err);
        res.status(500).json({ error: `Cookieの保存に失敗しました: ${err.message}` });
    }
});

router.delete('/api/admin/cookies/:name', requireAdmin, (req, res) => {
    try {
        const safeName = path.basename(req.params.name || '');
        const scope = String((req.query && req.query.scope) || '');
        if (!safeName || !safeName.endsWith('.txt')) {
            return res.status(400).json({ error: '対象ファイル名が不正です' });
        }
        let removed = false;
        if (scope === 'root' && safeName === 'cookies.txt') {
            const rootFp = safeJoin(__dirname, 'cookies.txt');
            if (fs.existsSync(rootFp)) {
                fs.unlinkSync(rootFp);
                removed = true;
            }
        } else {
            const cookieDir = ensureWritableCookieDir();
            const fp = safeJoin(cookieDir, safeName);
            if (fs.existsSync(fp)) {
                fs.unlinkSync(fp);
                removed = true;
            }
        }
        if (!removed) {
            return res.status(404).json({ error: `${safeName} が見つかりませんでした` });
        }
        if (ytAuthManager) ytAuthManager.clearCookieError(safeName);
        res.json({ ok: true, message: `${safeName} を削除しました。` });
    } catch (err) {
        console.error('[Cookie Delete Error]:', err);
        res.status(500).json({ error: `Cookieの削除に失敗しました: ${err.message}` });
    }
});

router.get('/api/admin/yt-dlp-logs', requireAdmin, (req, res) => {
    const errPath = safeJoin(__dirname, 'log', 'youtube_error.log');
    const logPath = safeJoin(__dirname, 'log', 'yt_download.log');
    let out = '';
    if (fs.existsSync(errPath)) {
        out += '=== [ youtube_error.log ] ===\n' + fs.readFileSync(errPath, 'utf8') + '\n\n';
    }
    if (fs.existsSync(logPath)) {
        out += '=== [ yt_download.log (末尾100行) ] ===\n' + fs.readFileSync(logPath, 'utf8').split('\n').slice(-100).join('\n');
    }
    if (!out) return res.type('text/plain; charset=utf-8').send('まだログはありません。');
    res.type('text/plain; charset=utf-8').send(out);
});

const SNIFFER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function decodeHtmlEntities(str) {
    if (!str) return '';
    return String(str)
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

function unescapeUrlString(raw) {
    if (!raw) return '';
    let s = String(raw).trim();
    s = s.replace(/\\u002F/gi, '/')
         .replace(/\\u0026/gi, '&')
         .replace(/\\u003D/gi, '=')
         .replace(/\\u003A/gi, ':')
         .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
         .replace(/\\\//g, '/')
         .replace(/\\&/g, '&');
    s = decodeHtmlEntities(s);
    return s.replace(/[\s"'<>\\`]+$/g, '');
}

// Dean Edwards packer (eval(function(p,a,c,k,e,d){...})) を eval を使わず安全に展開
function unpackPackedJS(source) {
    if (!source || !source.includes('eval(function(p,a,c,k,e,')) return '';
    const unpackedBlocks = [];
    const packerRegex = /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\(\s*(['"])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])([\s\S]*?)\5\.split\(\s*['"]\|['"]\s*\)/g;
    let m;
    while ((m = packerRegex.exec(source)) !== null) {
        try {
            let p = m[2].replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\');
            const a = parseInt(m[3], 10);
            let c = parseInt(m[4], 10);
            const k = m[6].split('|');
            if (!a || a > 62 || k.length === 0) continue;
            const e = (n) => {
                const prefix = n < a ? '' : e(Math.floor(n / a));
                const rem = n % a;
                return prefix + (rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36));
            };
            const dict = {};
            while (c--) {
                dict[e(c)] = k[c] || e(c);
            }
            const decoded = p.replace(/\b\w+\b/g, (w) => (dict[w] !== undefined ? dict[w] : w));
            unpackedBlocks.push(decoded);
        } catch (err) {}
    }
    return unpackedBlocks.join('\n');
}

// クラウドドライブ共有URLや短縮リンク等の事前正規化
function normalizeSpecialVideoUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        const host = u.hostname.toLowerCase();
        // Dropbox 共有リンク -> 直接取得用 dl=1
        if (host.includes('dropbox.com')) {
            u.searchParams.set('dl', '1');
            return { url: u.href, hintType: 'mp4', note: 'Dropbox Direct' };
        }
        // Google Drive 共有URL (/file/d/<ID>/view -> uc?export=download&id=<ID>)
        if (host === 'drive.google.com') {
            const m = u.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
            const id = (m && m[1]) || u.searchParams.get('id');
            if (id) {
                return { url: `https://drive.google.com/uc?export=download&id=${id}`, driveId: id, hintType: 'mp4', note: 'Google Drive Direct' };
            }
        }
        // Cloudflare Stream iframe -> HLS manifest
        if ((host === 'iframe.videodelivery.net' || host.endsWith('.cloudflarestream.com')) && !u.pathname.includes('.m3u8')) {
            const parts = u.pathname.split('/').filter(Boolean);
            const streamId = parts[0];
            if (streamId && streamId.length >= 16) {
                return { url: `${u.origin}/${streamId}/manifest/video.m3u8`, hintType: 'hls', note: 'Cloudflare Stream HLS' };
            }
        }
    } catch (e) {}
    return null;
}

async function fetchTextWithCurlFallback(targetUrl, referer = '', timeoutSec = 15) {
    const ssrf = await validateSafeExternalUrl(targetUrl);
    if (!ssrf.ok) return '';
    return new Promise((resolve) => {
        const args = [
            '-s', '-4',
            '--proto', '=http,https',
            '--max-time', String(timeoutSec),
            '-A', SNIFFER_UA,
            '-H', 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            '-H', 'Accept-Language: ja,en-US;q=0.9,en;q=0.8'
        ];
        const safeRef = sanitizeHeaderValue(referer);
        if (safeRef) args.push('-e', safeRef);
        args.push(targetUrl);
        execFile('curl', args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
            if (err || !stdout) return resolve('');
            resolve(String(stdout));
        });
    });
}

async function fetchWebResource(targetUrl, referer = '', timeoutMs = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let finalUrl = targetUrl;
    let contentType = '';
    let text = '';
    try {
        const headers = {
            'User-Agent': SNIFFER_UA,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8'
        };
        const safeRef = sanitizeHeaderValue(referer);
        if (safeRef) headers['Referer'] = safeRef;
        const { resp, finalUrl: resolvedUrl } = await safeFetchExternal(targetUrl, {
            method: 'GET',
            headers,
            signal: controller.signal
        }, 5);
        finalUrl = resolvedUrl || targetUrl;
        contentType = (resp.headers.get('content-type') || '').toLowerCase();
        if (contentType.includes('mpegurl') || contentType.includes('dash+xml') || contentType.startsWith('video/')) {
            return { finalUrl, contentType, text: '', isDirectMedia: true };
        }
        text = await resp.text();
    } catch (e) {
        text = '';
    } finally {
        clearTimeout(timer);
    }

    if (/abema\.tv/i.test(targetUrl) && (!text || text.includes('エラー | ABEMA') || text.length < 5000)) {
        const curlHtml = await fetchTextWithCurlFallback(targetUrl, referer, Math.max(5, Math.floor(timeoutMs / 1000)));
        if (curlHtml && curlHtml.length > 5000 && !curlHtml.includes('エラー | ABEMA')) {
            text = curlHtml;
        }
    }
    return { finalUrl, contentType, text, isDirectMedia: false };
}

function resolveAbsUrl(candidate, baseUrl) {
    if (!candidate) return null;
    let clean = unescapeUrlString(candidate);
    if (!clean || clean.startsWith('data:') || clean.startsWith('blob:') || clean.startsWith('javascript:')) return null;
    try {
        if (clean.startsWith('//')) {
            const b = new URL(baseUrl);
            clean = `${b.protocol}${clean}`;
        }
        const u = new URL(clean, baseUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
        return u.href;
    } catch (e) {
        return null;
    }
}

function upgradeAbemaThumbUrl(rawUrl) {
    if (!rawUrl || !rawUrl.includes('abema-tv.com/image/')) return rawUrl;
    try {
        const u = new URL(rawUrl);
        if (!u.searchParams.has('width') || parseInt(u.searchParams.get('width'), 10) < 720) {
            u.searchParams.set('width', '1280');
            u.searchParams.set('height', '720');
        }
        u.searchParams.set('quality', '90');
        return u.href;
    } catch (e) {
        return rawUrl;
    }
}

function extractAbemaEpisodeId(rawUrl) {
    const m = String(rawUrl || '').match(/abema\.tv\/video\/episode\/([a-zA-Z0-9_-]+)/i);
    return m ? m[1] : '';
}

async function checkHttpHeadOk(targetUrl, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetch(targetUrl, {
            method: 'HEAD',
            headers: { 'User-Agent': SNIFFER_UA },
            redirect: 'follow',
            signal: controller.signal
        });
        return resp.ok;
    } catch (e) {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

async function findAbemaCdnThumbUrl(epId) {
    if (!epId) return '';
    const candidates = [
        `https://image.p-c2-x.abema-tv.com/image/programs/${epId}/thumb002.png?height=720&quality=90&width=1280`,
        `https://image.p-c2-x.abema-tv.com/image/programs/${epId}/thumb001.png?height=720&quality=90&width=1280`
    ];
    for (const url of candidates) {
        if (await checkHttpHeadOk(url)) return url;
    }
    return '';
}

async function findAbemaCdnSeasonUrl(seasonId) {
    if (!seasonId) return '';
    const url = `https://image.p-c2-x.abema-tv.com/image/seasons/${seasonId}/default_thumb.png?height=720&quality=90&width=1280`;
    return (await checkHttpHeadOk(url)) ? url : '';
}

async function findAbemaCdnSeriesUrl(seriesId) {
    if (!seriesId) return '';
    const url = `https://image.p-c2-x.abema-tv.com/image/series/${seriesId}/thumb.png?height=720&quality=90&width=1280`;
    return (await checkHttpHeadOk(url)) ? url : '';
}

async function runYtDlpSingleMetaJson(targetUrl) {
    const isYouTube = /youtube\.com|youtu\.be|ymusicapp\.com/i.test(String(targetUrl || ''));
    if (isYouTube && ytAuthManager) {
        await ytAuthManager.tryAutoRefreshBeforeDownload(targetUrl).catch(() => {});
    }
    const execMetaAttempt = (useCookie, clientOverride = '') => new Promise((resolve) => {
        const cookieInfo = useCookie ? prepareCookieFile('meta_' + Date.now(), targetUrl) : null;
        const authArgs = ytAuthManager
            ? ytAuthManager.getYtDlpAuthArgs({ isYouTube, hasCookies: Boolean(cookieInfo), clientOverride })
            : [];
        const args = [
            '--no-update',
            '--cache-dir', getYtDlpCacheDir(),
            '--no-warnings',
            '--skip-download',
            '--no-playlist',
            '--js-runtimes', 'deno:/usr/local/bin/deno',
            '--remote-components', 'ejs:github',
            ...authArgs,
            '--dump-single-json'
        ];
        if (cookieInfo && cookieInfo.temp) args.push('--cookies', cookieInfo.temp);
        args.push(targetUrl);
        execFile('yt-dlp', args, { env: getYtDlpSpawnEnv(), maxBuffer: 10 * 1024 * 1024, timeout: 25000 }, (err, stdout, stderr) => {
            syncRotatedCookieBack(cookieInfo, Boolean(!err && stdout));
            if (err || !stdout) return resolve({ ok: false, stderr: String(stderr || ''), cookieOriginal: cookieInfo ? cookieInfo.original : null });
            try {
                return resolve({ ok: true, json: JSON.parse(stdout) });
            } catch (e) {
                return resolve({ ok: false, stderr: String(stderr || '') });
            }
        });
    });

    // PO Token 稼働時はまず Cookie 非消費で試行し、Google セッション失効を防止
    const skipFirst = Boolean(isYouTube && ytAuthManager && typeof ytAuthManager.shouldSkipCookieForPublicYouTube === 'function' && ytAuthManager.shouldSkipCookieForPublicYouTube());
    const r1 = await execMetaAttempt(!skipFirst);
    if (r1.ok) return r1.json;
    if (skipFirst) {
        const rWithCookie = await execMetaAttempt(true);
        if (rWithCookie.ok) return rWithCookie.json;
    }
    if (isYouTube && ytAuthManager) {
        const cls = ytAuthManager.classifyYtDlpError(r1.stderr);
        if (cls.shouldTryAuthRecovery) {
            if (r1.cookieOriginal) ytAuthManager.markCookieBotRejected(r1.cookieOriginal, r1.stderr);
            for (const cli of ytAuthManager.getFallbackClientOrder()) {
                const r2 = await execMetaAttempt(false, cli);
                if (r2.ok) return r2.json;
            }
        }
    }
    return null;
}

function extractMetaFromHtml(html, baseUrl) {
    const pickMeta = (prop) => {
        const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i');
        const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i');
        const m = html.match(re1) || html.match(re2);
        return m ? decodeHtmlEntities(m[1]).trim() : '';
    };
    const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = pickMeta('og:title') || pickMeta('twitter:title') || (titleTagMatch ? decodeHtmlEntities(titleTagMatch[1]).replace(/\s+/g, ' ').trim() : '');
    const description = pickMeta('og:description') || pickMeta('description') || pickMeta('twitter:description') || '';
    let thumbnail = pickMeta('og:image') || pickMeta('twitter:image') || '';
    if (!thumbnail) {
        const ldRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
        let lm;
        while ((lm = ldRegex.exec(html)) !== null) {
            try {
                const parsed = JSON.parse(lm[1]);
                const arr = Array.isArray(parsed) ? parsed : [parsed];
                for (const item of arr) {
                    if (item && item.thumbnailUrl) {
                        const t = Array.isArray(item.thumbnailUrl) ? item.thumbnailUrl[item.thumbnailUrl.length - 1] : item.thumbnailUrl;
                        if (typeof t === 'string' && t.startsWith('http')) { thumbnail = t; break; }
                    }
                }
                if (thumbnail) break;
            } catch (e) {}
        }
    }
    if (!thumbnail && /abema\.tv/i.test(baseUrl || '')) {
        const progMatch = html.match(/https:\/\/image\.p-c2-x\.abema-tv\.com\/image\/programs\/[^"'\s<>\\]+/);
        if (progMatch) {
            thumbnail = decodeHtmlEntities(progMatch[0]);
        } else {
            const compMatch = html.match(/"thumbComponent":\{"urlPrefix":"([^"]+)","filename":"([^"]+)"(?:,"query":"([^"]*)")?/);
            if (compMatch) {
                thumbnail = `${compMatch[1]}/${compMatch[2]}${compMatch[3] ? '?' + compMatch[3] : ''}`;
            }
        }
    }
    if (!thumbnail) {
        const posterMatch = html.match(/<video[^>]+poster=["']([^"']+)["']/i);
        if (posterMatch) thumbnail = posterMatch[1];
    }
    thumbnail = thumbnail ? (resolveAbsUrl(thumbnail, baseUrl) || '') : '';
    thumbnail = upgradeAbemaThumbUrl(thumbnail);
    return { title, description, thumbnail };
}

function findMediaUrlsInText(text, baseUrl) {
    const unpacked = unpackPackedJS(text);
    const combinedRaw = unpacked ? `${text}\n${unpacked}` : text;
    // URLエンコードされた埋込URL (https%3A%2F%2F...) も展開して検出対象に加える
    let pctDecoded = '';
    const encMatches = combinedRaw.match(/https?%3A%2F%2F[A-Za-z0-9%._~:/?#\[\]@!$&'()*+,;=-]+/gi);
    if (encMatches) {
        pctDecoded = encMatches.map(s => {
            try { return decodeURIComponent(s); } catch (e) { return ''; }
        }).join('\n');
    }
    const normalized = unescapeUrlString(pctDecoded ? `${combinedRaw}\n${pctDecoded}` : combinedRaw);
    const results = new Map(); // url -> { url, type, referer, score }
    const embedSet = new Set();

    const addCandidate = (rawUrl, hintType = '', bonusScore = 0) => {
        if (!rawUrl || /[\{\}\[\]<>\\\s]/.test(String(rawUrl))) return;
        const abs = resolveAbsUrl(rawUrl, baseUrl);
        if (!abs) return;
        try {
            const parsed = new URL(abs);
            if (!/^[a-z0-9.-]+$/i.test(parsed.hostname) || !parsed.hostname.includes('.')) return;
        } catch (e) {
            return;
        }
        const lower = abs.toLowerCase();
        if (/(\.jpg|\.jpeg|\.png|\.gif|\.webp|\.svg|\.css|\.woff2?|\.js|doubleclick|googlesyndication|googletagmanager|analytics)(\?|$)/i.test(lower)) return;

        let type = hintType;
        if (!type) {
            if (/\.m3u8(\?|$|#)/i.test(lower) || /m3u8/i.test(lower)) type = 'hls';
            else if (/\.mpd(\?|$|#)/i.test(lower) || /mpegdash|\/manifest\.mpd/i.test(lower)) type = 'dash';
            else if (/\.(mp4|m4v|webm|mov|mkv|flv|ts)(\?|$|#)/i.test(lower)) type = 'mp4';
        }
        if (!type) return;

        let score = bonusScore;
        if (type === 'hls') score += 100;
        else if (type === 'dash') score += 85;
        else if (type === 'mp4') score += 60;
        if (/master|playlist|index|manifest|chunklist|1080|720|hd/i.test(lower)) score += 15;
        if (/preview|teaser|trailer|sample|ad_|ads_|thumb/i.test(lower)) score -= 25;

        const prev = results.get(abs);
        if (!prev || score > prev.score) {
            results.set(abs, { url: abs, type, referer: baseUrl, score });
        }
    };

    // 1. 直接URLパターン (.m3u8 / .mpd / .mp4 / .mov / .mkv / .flv / .webm)
    const directRegex = /((?:https?:|\/\/)[^\s"'`<>\\)]+?\.(?:m3u8|mpd|mp4|m4v|webm|mov|mkv|flv)(?:\?[^\s"'`<>\\)]*)?)/gi;
    let m;
    while ((m = directRegex.exec(normalized)) !== null) {
        addCandidate(m[1], '', 10);
    }

    // 2. 相対パス含む動画属性・JSONキーパターン (拡張子明示またはHLS/DASH/Videoキー指定)
    const attrRegex = /(?:src|file|source|url|hls|hlsUrl|hls_url|streamUrl|stream_url|manifest|manifestUrl|manifest_url|dashUrl|dash_url|playlist|video_url|play_url|playUrl|videoUrl|contentUrl|data-src|data-hls|data-m3u8|data-mp4|data-stream|data-video-src|data-file)\s*[:=]\s*["']([^"'\s<>]+\.(?:m3u8|mpd|mp4|m4v|webm|mov|mkv|flv)(?:\?[^"'\s<>]*)?)["']/gi;
    while ((m = attrRegex.exec(normalized)) !== null) {
        addCandidate(m[1], '', 22);
    }

    // 3. 拡張子なしCDNエンドポイント (<source type="application/x-mpegURL" src="..."> や hlsUrl: "https://.../manifest")
    const typedSourceRegex = /<source[^>]+(?:src=["']([^"']+)["'][^>]+type=["'](application\/(?:x-mpegURL|vnd\.apple\.mpegurl|dash\+xml)|video\/[^"']+)["']|type=["'](application\/(?:x-mpegURL|vnd\.apple\.mpegurl|dash\+xml)|video\/[^"']+)["'][^>]+src=["']([^"']+)["'])/gi;
    while ((m = typedSourceRegex.exec(normalized)) !== null) {
        const sUrl = m[1] || m[4];
        const sMime = (m[2] || m[3] || '').toLowerCase();
        const hType = sMime.includes('mpegurl') ? 'hls' : (sMime.includes('dash') ? 'dash' : 'mp4');
        if (sUrl) addCandidate(sUrl, hType, 35);
    }
    const hintKeyRegex = /(?:hlsUrl|hls_url|m3u8Url|m3u8_url)\s*[:=]\s*["']((?:https?:|\/\/)[^"'\s<>]+)["']/gi;
    while ((m = hintKeyRegex.exec(normalized)) !== null) {
        addCandidate(m[1], 'hls', 30);
    }

    // 4. OpenGraph / Twitter Card 動画メタタグ
    const metaVidRegex = /<meta[^>]+(?:property|name)=["'](?:og:video|og:video:url|og:video:secure_url|twitter:player:stream)["'][^>]+content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:video|og:video:url|og:video:secure_url|twitter:player:stream)["']/gi;
    while ((m = metaVidRegex.exec(normalized)) !== null) {
        const mv = m[1] || m[2];
        if (mv) {
            if (/\.(m3u8|mpd|mp4|m4v|webm|mov)(\?|$)/i.test(mv)) addCandidate(mv, '', 35);
            else {
                const abs = resolveAbsUrl(mv, baseUrl);
                if (abs) embedSet.add(abs);
            }
        }
    }

    // 5. JSON-LD (application/ld+json) の contentUrl / embedUrl 解析
    const ldJsonRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    const walkJsonLd = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(walkJsonLd); return; }
        if (typeof node.contentUrl === 'string') addCandidate(node.contentUrl, '', 40);
        if (typeof node.embedUrl === 'string') {
            const abs = resolveAbsUrl(node.embedUrl, baseUrl);
            if (abs) embedSet.add(abs);
        }
        Object.values(node).forEach(v => { if (v && typeof v === 'object') walkJsonLd(v); });
    };
    while ((m = ldJsonRegex.exec(text)) !== null) {
        try { walkJsonLd(JSON.parse(m[1])); } catch (e) {}
    }

    // 6. Mux Player / Cloudflare Stream タグのダイレクト抽出
    const muxRegex = /<mux-player[^>]+playback-id=["']([a-zA-Z0-9_-]+)["']/gi;
    while ((m = muxRegex.exec(text)) !== null) {
        addCandidate(`https://stream.mux.com/${m[1]}.m3u8`, 'hls', 40);
    }

    // 7. Base64エンコードされたm3u8/mp4 URL (atob('...') 等)
    const b64Regex = /atob\(\s*["']([A-Za-z0-9+/=]{16,})["']\s*\)/g;
    while ((m = b64Regex.exec(combinedRaw)) !== null) {
        try {
            const decoded = Buffer.from(m[1], 'base64').toString('utf8');
            if (/\.m3u8|\.mp4|\.mpd/i.test(decoded)) addCandidate(decoded, '', 18);
        } catch (e) {}
    }

    return { candidates: Array.from(results.values()), embedUrls: Array.from(embedSet) };
}

async function extractStreamFromWebpage(targetUrl, depth = 0, visited = new Set(), referer = '') {
    if (!targetUrl || visited.has(targetUrl) || depth > 2) {
        return { streamUrl: null, streamType: null, candidates: [], embedUrls: [], title: '', description: '', thumbnail: '', referer: targetUrl };
    }
    visited.add(targetUrl);

    const special = normalizeSpecialVideoUrl(targetUrl);
    const effectiveUrl = special ? special.url : targetUrl;
    if (special && special.hintType && special.url.includes('.m3u8')) {
        return {
            streamUrl: special.url, streamType: special.hintType,
            candidates: [{ url: special.url, type: special.hintType, referer: referer || targetUrl, score: 200 }],
            embedUrls: [], title: '', description: '', thumbnail: '', referer: referer || targetUrl
        };
    }

    // 最初から直リンクの場合
    if (/\.(m3u8|mpd)(\?|$|#)/i.test(effectiveUrl)) {
        const sType = /\.mpd(\?|$|#)/i.test(effectiveUrl) ? 'dash' : 'hls';
        return { streamUrl: effectiveUrl, streamType: sType, candidates: [{ url: effectiveUrl, type: sType, referer: referer || targetUrl, score: 200 }], embedUrls: [], title: '', description: '', thumbnail: '', referer: referer || targetUrl };
    }
    if (/\.(mp4|m4v|webm|mov|mkv|flv|ts)(\?|$|#)/i.test(effectiveUrl)) {
        return { streamUrl: effectiveUrl, streamType: 'mp4', candidates: [{ url: effectiveUrl, type: 'mp4', referer: referer || targetUrl, score: 150 }], embedUrls: [], title: '', description: '', thumbnail: '', referer: referer || targetUrl };
    }

    let fetched;
    try {
        fetched = await fetchWebResource(effectiveUrl, referer);
    } catch (e) {
        return { streamUrl: null, streamType: null, candidates: [], embedUrls: [], title: '', description: '', thumbnail: '', referer: targetUrl, error: e.message };
    }

    if (fetched.isDirectMedia) {
        const sType = fetched.contentType.includes('mpegurl') ? 'hls' : (fetched.contentType.includes('dash') ? 'dash' : 'mp4');
        return {
            streamUrl: fetched.finalUrl,
            streamType: sType,
            candidates: [{ url: fetched.finalUrl, type: sType, referer: referer || targetUrl, score: 200 }],
            embedUrls: [], title: '', description: '', thumbnail: '', referer: referer || targetUrl
        };
    }

    const html = fetched.text || '';
    const baseUrl = fetched.finalUrl || effectiveUrl;
    const meta = extractMetaFromHtml(html, baseUrl);
    const scan = findMediaUrlsInText(html, baseUrl);
    let allCandidates = scan.candidates;
    const allEmbedUrls = new Set(scan.embedUrls);

    // Google Drive ウイルススキャン確認画面 (大ファイル) の確認URL自動抽出
    if (/drive\.google\.com|drive\.usercontent\.google\.com/i.test(baseUrl) && html.includes('confirm=')) {
        const confMatch = html.match(/action=["'](https:\/\/drive\.usercontent\.google\.com\/download[^"']*|\/uc\?[^"']+)["'][\s\S]*?name=["']confirm["']\s+value=["']([^"']+)["']/i);
        const uuidMatch = html.match(/name=["']uuid["']\s+value=["']([^"']+)["']/i);
        if (confMatch && special && special.driveId) {
            const uParam = uuidMatch ? `&uuid=${encodeURIComponent(uuidMatch[1])}` : '';
            const gdUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(special.driveId)}&export=download&confirm=${encodeURIComponent(confMatch[2])}${uParam}`;
            allCandidates.push({ url: gdUrl, type: 'mp4', referer: baseUrl, score: 180 });
        }
    }

    // iframe / embed の再帰探索 (動画埋め込みプレイヤーから m3u8/mpd/外部動画ホストを発掘)
    if (depth < 2) {
        const iframeUrls = [];
        const iframeRegex = /<(?:iframe|embed)[^>]+(?:src|data-src|data-lazy-src)=["']([^"']+)["']/gi;
        let im;
        while ((im = iframeRegex.exec(html)) !== null) {
            const abs = resolveAbsUrl(im[1], baseUrl);
            if (abs && !visited.has(abs) && !/(googletagmanager|doubleclick|facebook\.com\/plugins|platform\.twitter\.com\/widgets|accounts\.google\.com\/ServiceLogin)/i.test(abs)) {
                iframeUrls.push(abs);
                allEmbedUrls.add(abs);
            }
        }
        // twitter-tweet blockquote や既知埋込URLテキストも embedUrls に収集
        const knownEmbedRegex = /(https?:\/\/(?:www\.)?(?:youtube\.com\/embed\/|player\.vimeo\.com\/video\/|dailymotion\.com\/embed\/|embed\.nicovideo\.jp\/watch\/|player\.twitch\.tv\/|kick\.com\/)[^\s"'<>]+)/gi;
        while ((im = knownEmbedRegex.exec(html)) !== null) {
            const abs = resolveAbsUrl(im[1], baseUrl);
            if (abs) allEmbedUrls.add(abs);
        }

        for (const iUrl of iframeUrls.slice(0, 6)) {
            const sub = await extractStreamFromWebpage(iUrl, depth + 1, visited, baseUrl);
            if (sub.candidates && sub.candidates.length > 0) {
                allCandidates = allCandidates.concat(sub.candidates);
            }
            if (sub.embedUrls && sub.embedUrls.length > 0) {
                sub.embedUrls.forEach(eu => allEmbedUrls.add(eu));
            }
            if (!meta.title && sub.title) meta.title = sub.title;
            if (!meta.thumbnail && sub.thumbnail) meta.thumbnail = sub.thumbnail;
        }
    }

    // HTML/iframe内で見つからなければ外部JSプレイヤー設定ファイルも最大4件スキャン
    if (allCandidates.length === 0 && depth === 0) {
        const scriptRegex = /<script[^>]+src=["']([^"']+)["']/gi;
        const jsUrls = [];
        let sm;
        while ((sm = scriptRegex.exec(html)) !== null) {
            const abs = resolveAbsUrl(sm[1], baseUrl);
            if (abs && !/(jquery|bootstrap|gtag|analytics|adsense|polyfill|swiper|lucide|fontawesome)/i.test(abs)) {
                jsUrls.push(abs);
            }
        }
        for (const jUrl of jsUrls.slice(0, 4)) {
            try {
                const jsRes = await fetchWebResource(jUrl, baseUrl, 8000);
                if (jsRes && jsRes.text) {
                    const jsScan = findMediaUrlsInText(jsRes.text, baseUrl);
                    allCandidates = allCandidates.concat(jsScan.candidates);
                }
            } catch (e) {}
        }
    }

    // 重複除去 & スコア順ソート
    const dedup = new Map();
    allCandidates.forEach(c => {
        const prev = dedup.get(c.url);
        if (!prev || c.score > prev.score) dedup.set(c.url, c);
    });
    const sorted = Array.from(dedup.values()).sort((a, b) => b.score - a.score);
    const best = sorted[0] || null;

    return {
        streamUrl: best ? best.url : null,
        streamType: best ? best.type : null,
        referer: best ? best.referer : baseUrl,
        candidates: sorted.slice(0, 15),
        embedUrls: Array.from(allEmbedUrls).slice(0, 10),
        title: meta.title,
        description: meta.description,
        thumbnail: meta.thumbnail
    };
}

async function downloadDirectStreamToMp4(streamUrl, outputMp4Path, referer = '', videoId = null) {
    const ssrf = await validateSafeExternalUrl(streamUrl);
    if (!ssrf.ok) throw new Error(ssrf.error || '許可されていないストリームURLです');
    return new Promise((resolve, reject) => {
        const headerLines = [`User-Agent: ${SNIFFER_UA}`];
        const safeRef = sanitizeHeaderValue(referer);
        if (safeRef) headerLines.push(`Referer: ${safeRef}`);
        const headersStr = headerLines.join('\r\n') + '\r\n';

        const args = [
            '-y',
            '-protocol_whitelist', 'http,https,tcp,tls,crypto',
            '-headers', headersStr,
            '-i', streamUrl,
            '-c', 'copy',
            '-bsf:a', 'aac_adtstoasc',
            '-movflags', '+faststart',
            outputMp4Path
        ];
        if (videoId) {
            logYtDownload(`[FFMPEG SNIFFER DL] ffmpeg -headers ... -i "${streamUrl}" -> ${path.basename(outputMp4Path)}`, videoId);
            updateDownloadProgress(videoId, { phase: 'ストリーム取得中' });
        }

        const ff = spawn('ffmpeg', args);
        if (videoId) registerVideoProcess(videoId, ff);
        const ffProgState = { totalSec: 0 };
        let stderr = '';
        ff.stderr.on('data', d => {
            const s = d.toString();
            stderr += s.slice(-2000);
            if (videoId) parseFfmpegDownloadProgress(videoId, s, ffProgState);
        });
        ff.on('error', err => {
            if (videoId) unregisterVideoProcess(videoId, ff);
            reject(err);
        });
        ff.on('close', code => {
            if (videoId) unregisterVideoProcess(videoId, ff);
            if (code === 0 && fs.existsSync(outputMp4Path) && fs.statSync(outputMp4Path).size > 1000) {
                if (videoId) updateDownloadProgress(videoId, { progress: 100, phase: '完了' });
                return resolve(outputMp4Path);
            }
            // -c copy が音声フィルタやコーデック非互換で失敗した場合、再エンコードで救済
            if (videoId) {
                logYtDownload(`[FFMPEG SNIFFER RETRY] -c copy failed (code=${code}), retrying with libx264/aac`, videoId);
                updateDownloadProgress(videoId, { progress: 0, phase: 'ストリーム再取得中' });
            }
            const fallbackArgs = [
                '-y',
                '-protocol_whitelist', 'http,https,tcp,tls,crypto',
                '-headers', headersStr,
                '-i', streamUrl,
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
                '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
                outputMp4Path
            ];
            const ff2 = spawn('ffmpeg', fallbackArgs);
            if (videoId) registerVideoProcess(videoId, ff2);
            const ff2ProgState = { totalSec: 0 };
            let stderr2 = '';
            ff2.stderr.on('data', d => {
                const s = d.toString();
                stderr2 += s.slice(-2000);
                if (videoId) parseFfmpegDownloadProgress(videoId, s, ff2ProgState);
            });
            ff2.on('error', err => {
                if (videoId) unregisterVideoProcess(videoId, ff2);
                reject(err);
            });
            ff2.on('close', code2 => {
                if (videoId) unregisterVideoProcess(videoId, ff2);
                if (code2 === 0 && fs.existsSync(outputMp4Path) && fs.statSync(outputMp4Path).size > 1000) {
                    if (videoId) updateDownloadProgress(videoId, { progress: 100, phase: '完了' });
                    return resolve(outputMp4Path);
                }
                reject(new Error(stderr2.trim().split('\n').slice(-4).join(' ') || stderr.trim().split('\n').slice(-4).join(' ') || `ffmpeg exit code ${code2}`));
            });
        });
    });
}

function getYtDlpCacheDir() {
    const cacheDir = safeJoin(__dirname, 'uploads', 'temp', 'ytdlp_cache');
    try { fs.mkdirSync(cacheDir, { recursive: true }); } catch (e) {}
    return cacheDir;
}

function getYtDlpSpawnEnv() {
    const cacheDir = getYtDlpCacheDir();
    const dataPyDeps = safeJoin(__dirname, 'data', 'pydeps');
    const bundledPyDeps = safeJoin(__dirname, 'vendor', 'pydeps');
    const pyPaths = [
        dataPyDeps,
        bundledPyDeps,
        '/var/www/.local/lib/python3.12/site-packages',
        process.env.PYTHONPATH || ''
    ].filter(Boolean).join(':');
    return Object.assign({}, process.env, {
        PYTHONPATH: pyPaths,
        HOME: '/var/www',
        XDG_CACHE_HOME: cacheDir
    });
}

async function saveRemoteThumbnailAsJpg(imgUrl, destPoster, destRoot, videoId) {
    if (!imgUrl || typeof imgUrl !== 'string' || !imgUrl.startsWith('http')) return false;
    const cleanUrl = upgradeAbemaThumbUrl(decodeHtmlEntities(imgUrl).trim());
    const tempBase = safeJoin(__dirname, 'uploads', 'temp', `thumb_${videoId || 'pl'}_${Date.now()}_${Math.floor(Math.random() * 10000)}`);
    let tempImg = tempBase;
    const tmpJpg = `${destPoster}.conv_${Date.now()}.jpg`;
    try {
        await downloadImage(cleanUrl, tempBase);
        if (!fs.existsSync(tempBase) || fs.statSync(tempBase).size < 500) {
            try { fs.unlinkSync(tempBase); } catch (e) {}
            return false;
        }
        const buf = Buffer.alloc(4);
        const fd = fs.openSync(tempBase, 'r');
        fs.readSync(fd, buf, 0, 4, 0);
        fs.closeSync(fd);
        const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8;
        const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
        const isRiff = buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46;

        if (!isJpeg && !isPng && !isRiff && !hasValidImageMagicBytes(tempBase)) {
            unlinkQuietly(tempBase);
            return false;
        }
        fs.mkdirSync(path.dirname(destPoster), { recursive: true });
        if (isJpeg) {
            fs.copyFileSync(tempBase, destPoster);
        } else {
            const ext = isPng ? '.png' : (isRiff ? '.webp' : '.img');
            tempImg = `${tempBase}${ext}`;
            fs.renameSync(tempBase, tempImg);
            await new Promise((resolve) => {
                ffmpeg(tempImg)
                    .outputOptions(['-q:v', '2'])
                    .output(tmpJpg)
                    .on('end', () => {
                        try {
                            if (fs.existsSync(tmpJpg) && fs.statSync(tmpJpg).size > 500 && hasValidImageMagicBytes(tmpJpg)) {
                                fs.renameSync(tmpJpg, destPoster);
                            } else if (hasValidImageMagicBytes(tempImg)) {
                                fs.copyFileSync(tempImg, destPoster);
                            }
                        } catch (e) {}
                        resolve();
                    })
                    .on('error', () => {
                        try {
                            if (hasValidImageMagicBytes(tempImg)) fs.copyFileSync(tempImg, destPoster);
                        } catch (e) {}
                        resolve();
                    })
                    .run();
            });
        }
        if (fs.existsSync(destPoster) && fs.statSync(destPoster).size > 500) {
            if (destRoot) {
                try { fs.copyFileSync(destPoster, destRoot); } catch (e) {}
            }
            if (videoId) db.run("UPDATE videos SET thumbnail = 'thumbnail.jpg' WHERE id = ?", [videoId]);
            return true;
        }
        return false;
    } catch (e) {
        console.warn(`[Remote Thumb Save Warn] ${videoId || 'pl'}:`, e.message);
        return false;
    } finally {
        try { if (fs.existsSync(tempBase)) fs.unlinkSync(tempBase); } catch (e) {}
        try { if (fs.existsSync(tempImg)) fs.unlinkSync(tempImg); } catch (e) {}
        try { if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg); } catch (e) {}
    }
}

// URLから直接 m3u8 / mp4 ストリームを解析・事前テストする API
router.post('/api/extract-stream', requireUploader, async (req, res) => {
    const rawUrl = req.body && req.body.url ? String(req.body.url).trim() : '';
    const customRef = req.body && req.body.referer ? String(req.body.referer).trim() : '';
    if (!rawUrl || !/^https?:\/\/\S+/i.test(rawUrl)) {
        return res.status(400).json({ error: '有効なURL（http:// または https://）を入力してください' });
    }
    const safeCheck = await validateSafeExternalUrl(rawUrl);
    if (!safeCheck.ok) return res.status(400).json({ error: safeCheck.error });
    try {
        const result = await extractStreamFromWebpage(rawUrl, 0, new Set(), customRef);
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

function runYtDlpToFile(targetUrl, outputTemplate, { format, referer = '', cookiePath = null, videoId = null } = {}) {
    return new Promise((resolve, reject) => {
        const spawnEnv = getYtDlpSpawnEnv();
        const cacheDir = getYtDlpCacheDir();
        const isAbema = isAbemaTargetUrl(targetUrl);
        const args = [
            '--no-update',
            '--newline',
            '--progress',
            '--cache-dir', cacheDir,
            '--no-exec',
            '--max-filesize', '8G',
            '--geo-bypass',
            '--retries', '5',
            '--fragment-retries', '5',
            '--extractor-retries', isAbema ? '5' : '3',
            '--retry-sleep', isAbema ? 'http:exp=5:90' : 'http:exp=3:60',
            ...(isAbema ? ['--sleep-requests', '2'] : []),
            '--concurrent-fragments', isAbema ? '2' : '4',
            '--js-runtimes', 'deno:/usr/local/bin/deno',
            '--remote-components', 'ejs:github',
            '-f', format || 'bestvideo+bestaudio/best/bv*+ba/b',
            '--audio-quality', '0',
            '--merge-output-format', 'mp4',
            '-o', outputTemplate,
            '--no-playlist'
        ];
        if (referer) args.push('--referer', referer);
        if (cookiePath) args.push('--cookies', cookiePath);
        args.push(targetUrl);

        if (videoId) {
            logYtDownload(`[YTDLP FALLBACK] yt-dlp ... "${targetUrl}"`, videoId);
            updateDownloadProgress(videoId, { phase: '動画情報を解析中' });
        }
        const proc = spawn('yt-dlp', args, { env: spawnEnv });
        if (videoId) registerVideoProcess(videoId, proc);
        const dlProgState = { streamCount: 0, streamLabel: '', isSubtitle: false, lastLogPct: -10, lastLogTs: 0 };
        let stderr = '';
        proc.stdout.on('data', d => {
            if (videoId) parseYtDlpProgressText(videoId, d.toString(), dlProgState);
        });
        proc.stderr.on('data', d => {
            const s = d.toString();
            stderr += s.slice(-1500);
            if (videoId) parseYtDlpProgressText(videoId, s, dlProgState);
        });
        proc.on('error', err => {
            if (videoId) unregisterVideoProcess(videoId, proc);
            reject(err);
        });
        proc.on('close', code => {
            if (videoId) unregisterVideoProcess(videoId, proc);
            if (code === 0) {
                if (videoId) updateDownloadProgress(videoId, { progress: 100, phase: '完了' });
                resolve();
            } else {
                reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `yt-dlp exit code ${code}`));
            }
        });
    });
}

async function runYtDlpMetadataJson(targetUrl, { referer = '', cookiePath = null, maxItems = 100 } = {}) {
    const isYouTube = /youtube\.com|youtu\.be|ymusicapp\.com/i.test(String(targetUrl || ''));
    if (isYouTube && ytAuthManager) {
        await ytAuthManager.tryAutoRefreshBeforeDownload(targetUrl).catch(() => {});
    }
    const runOnce = (useCookiePath, clientOverride = '') => new Promise((resolve, reject) => {
        const spawnEnv = getYtDlpSpawnEnv();
        const cacheDir = getYtDlpCacheDir();
        const authArgs = ytAuthManager
            ? ytAuthManager.getYtDlpAuthArgs({ isYouTube, hasCookies: Boolean(useCookiePath), clientOverride })
            : [];
        const args = [
            '--no-update',
            '--cache-dir', cacheDir,
            '--geo-bypass',
            '--flat-playlist',
            '--dump-single-json',
            '--no-warnings',
            '--js-runtimes', 'deno:/usr/local/bin/deno',
            '--remote-components', 'ejs:github',
            ...authArgs
        ];
        if (maxItems > 0) args.push('--playlist-end', String(maxItems));
        if (referer) args.push('--referer', referer);
        if (useCookiePath) args.push('--cookies', useCookiePath);
        args.push(targetUrl);

        const proc = spawn('yt-dlp', args, { env: spawnEnv });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', d => { stdout += d.toString(); });
        proc.stderr.on('data', d => { stderr += d.toString().slice(-2000); });
        proc.on('error', reject);
        proc.on('close', code => {
            if (code === 0 && stdout.trim()) {
                try {
                    return resolve(JSON.parse(stdout));
                } catch (pe) {
                    return reject(new Error('メタデータJSONの解析に失敗しました: ' + pe.message));
                }
            }
            reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `yt-dlp metadata exit code ${code}`));
        });
    });

    try {
        return await runOnce(cookiePath);
    } catch (firstErr) {
        if (isYouTube && ytAuthManager && ytAuthManager.classifyYtDlpError(firstErr.message).shouldTryAuthRecovery) {
            for (const cli of ytAuthManager.getFallbackClientOrder()) {
                try { return await runOnce(null, cli); } catch (e) {}
            }
        }
        throw firstErr;
    }
}

function startSingleWebDownloadTask(opts) {
    return new Promise((resolveTask) => {
        const {
            videoId,
            rawTrimmedUrl,
            trimmedUrl,
            platform,
            specialNorm,
            quality,
            customReferer,
            title,
            description,
            tagStr,
            requestedMode,
            defaultTitle,
            outputDir
        } = opts;

        const tempDir = safeJoin(__dirname, 'uploads', 'temp');
        if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
        initVideoDirs(outputDir);

        const startTranscodeAfterDownload = (downloadedFile) => {
            enqueueTranscode({
                filePath: downloadedFile,
                videoId,
                outputDir,
                keepOriginal: requestedMode === 'ondemand' || sysSettings.keep_original === 1,
                ondemandInit: requestedMode === 'ondemand'
            });
        };

        const isYouTube = /youtube\.com|youtu\.be|ymusicapp\.com/i.test(trimmedUrl);
        const isAbema = isAbemaTargetUrl(trimmedUrl);
        const isDirectStreamUrl = /\.(m3u8|mpd|mp4|m4v|webm|mov|mkv|flv|ts)(\?|$|#)/i.test(trimmedUrl);
        const userReferer = customReferer && String(customReferer).trim() ? String(customReferer).trim() : '';

        if (isDirectStreamUrl) {
            const directOut = safeJoin(tempDir, `${videoId}.mp4`);
            const isDashOrHls = /\.(m3u8|mpd)(\?|$|#)/i.test(trimmedUrl);
            const dlPromise = isDashOrHls
                ? runYtDlpToFile(trimmedUrl, safeJoin(tempDir, `${videoId}.%(ext)s`), {
                    format: 'bestvideo+bestaudio/best/bv*+ba/b',
                    referer: userReferer || rawTrimmedUrl,
                    videoId
                }).catch(() => downloadDirectStreamToMp4(trimmedUrl, directOut, userReferer || trimmedUrl, videoId))
                : downloadDirectStreamToMp4(trimmedUrl, directOut, userReferer || trimmedUrl, videoId);

            dlPromise
                .then(() => {
                    let outFile = directOut;
                    if (!fs.existsSync(outFile) || fs.statSync(outFile).size < 1000) {
                        const exts = ['.mp4', '.mkv', '.webm', '.mov', '.ts'];
                        for (const ext of exts) {
                            const c = safeJoin(tempDir, `${videoId}${ext}`);
                            if (fs.existsSync(c) && fs.statSync(c).size > 1000) { outFile = c; break; }
                        }
                    }
                    logYtDownload(`[SUCCESS] Direct stream downloaded: ${path.basename(outFile)}`, videoId);
                    startTranscodeAfterDownload(outFile);
                    resolveTask({ ok: true, videoId });
                })
                .catch(err => {
                    logYtDownload(`[FAILED] Direct stream failed: ${err.message}`, videoId);
                    logYtError('直接ストリーム取得失敗', err.message, videoId);
                    db.run("UPDATE videos SET status = 'error', description = ? WHERE id = ?", [`[ストリーム取得エラー]: ${err.message.substring(0, 300)}`, videoId]);
                    resolveTask({ ok: false, videoId, error: err.message });
                });
            return;
        }

        const useBestQuality = isYouTube || !quality || quality === 'best';
        const maxH = parseInt(quality, 10) || 2160;
        const format = useBestQuality
            ? 'bestvideo+bestaudio/best/bv*+ba/b'
            : `bestvideo[height<=${maxH}]+bestaudio/best[height<=${maxH}]/bestvideo[height<=${maxH}][ext=mp4]+bestaudio[ext=m4a]/bv*+ba/b`;
        const outputTemplate = safeJoin(tempDir, `${videoId}.%(ext)s`);
        const cacheDir = getYtDlpCacheDir();

        (async () => {
        const autoSkipCookieFirst = Boolean(
            isYouTube && !opts._authRetryStep && opts._skipCookie === undefined && ytAuthManager &&
            typeof ytAuthManager.shouldSkipCookieForPublicYouTube === 'function' &&
            ytAuthManager.shouldSkipCookieForPublicYouTube()
        );
        const effectiveSkipCookie = Boolean(opts._skipCookie || autoSkipCookieFirst);

        if (isYouTube && !effectiveSkipCookie && !opts._authRetryStep && ytAuthManager) {
            try {
                const refreshed = await ytAuthManager.tryAutoRefreshBeforeDownload(trimmedUrl);
                if (refreshed) logYtDownload(`[KEEP-ALIVE] Pre-download YouTube cookie refresh succeeded.`, videoId);
            } catch (e) {}
        }

        const cookieInfo = effectiveSkipCookie ? null : prepareCookieFile(videoId, trimmedUrl);
        const ytAuthArgs = (isYouTube && ytAuthManager)
            ? ytAuthManager.getYtDlpAuthArgs({
                isYouTube: true,
                hasCookies: Boolean(cookieInfo && cookieInfo.temp),
                clientOverride: opts._ytClientOverride || ''
            })
            : [];

        const args = [
            '--no-update',
            '--newline',
            '--progress',
            '--cache-dir', cacheDir,
            '--no-exec',
            '--max-filesize', '8G',
            '--geo-bypass',
            '--retries', '5',
            '--fragment-retries', '5',
            '--extractor-retries', isAbema ? '5' : '3',
            '--retry-sleep', isAbema ? 'http:exp=5:90' : 'http:exp=3:60',
            ...(isAbema ? ['--sleep-requests', '2'] : []),
            '--concurrent-fragments', isAbema ? '2' : '4',
            '--js-runtimes', 'deno:/usr/local/bin/deno',
            '--remote-components', 'ejs:github',
            ...ytAuthArgs,
            '-f', format,
            '--audio-quality', '0',
            '--merge-output-format', 'mp4',
            '--write-thumbnail',
            '--convert-thumbnails', 'jpg',
            ...(opts._skipSubs ? [] : [
                '--write-subs',
                '--write-auto-subs',
                '--sub-langs', 'ja,en',
                '--sub-format', 'vtt',
                '--sleep-subtitles', '2',
                '--ignore-errors'
            ]),
            '--write-info-json',
            '-o', outputTemplate,
            '--no-playlist'
        ];
        if (userReferer) args.push('--referer', userReferer);
        if (cookieInfo && cookieInfo.temp) args.push('--cookies', cookieInfo.temp);
        args.push(trimmedUrl);

        const commandStr = `yt-dlp ${args.map(a => /\s/.test(a) ? `"${a}"` : a).join(' ')}`;
        logYtDownload(`========================================`, videoId);
        logYtDownload(`[START] Web Video Download Task (${platform})`, videoId);
        logYtDownload(`URL: ${trimmedUrl}`, videoId);
        logYtDownload(`Quality: ${maxH}p, Format: ${format}`, videoId);
        if (cookieInfo) {
            logYtDownload(`[COOKIE] Loaded site-matched cookie from: ${cookieInfo.original} (safe temp copy: ${cookieInfo.temp})`, videoId);
        } else {
            logYtDownload(`[COOKIE] No domain-matched cookie applied for ${platform}.`, videoId);
        }
        logYtDownload(`Output Template: ${outputTemplate}`, videoId);
        logYtDownload(`Command Args: ${commandStr}`, videoId);

        let stderrBuffer = '';
        let stdoutBuffer = '';
        let ytdlp;
        try {
            ytdlp = spawn('yt-dlp', args, { env: getYtDlpSpawnEnv() });
            registerVideoProcess(videoId, ytdlp);
        } catch (spawnErr) {
            const errDetail = `プロセス起動失敗 (spawn error):\n${spawnErr.stack || spawnErr.message}\nCommand: ${commandStr}`;
            logYtDownload(`[SPAWN FATAL ERROR]: ${spawnErr.message}`, videoId);
            logYtError('プロセス起動エラー', errDetail, videoId);
            db.run("UPDATE videos SET status = 'error', description = ? WHERE id = ?", [`起動エラー: ${spawnErr.message}`, videoId]);
            if (cookieInfo && cookieInfo.temp && fs.existsSync(cookieInfo.temp)) {
                try { fs.unlinkSync(cookieInfo.temp); } catch (e) {}
            }
            resolveTask({ ok: false, videoId, error: spawnErr.message });
            return;
        }

        const dlProgState = { streamCount: 0, streamLabel: '', isSubtitle: false, lastLogPct: -10, lastLogTs: 0 };
        updateDownloadProgress(videoId, { progress: 0, phase: '動画情報を解析中' });
        ytdlp.stdout.on('data', data => {
            const str = data.toString();
            stdoutBuffer += str.slice(-4000);
            if (stdoutBuffer.length > 32000) stdoutBuffer = stdoutBuffer.slice(-16000);
            const logLines = parseYtDlpProgressText(videoId, str, dlProgState);
            if (logLines.length > 0) logYtDownload(`[STDOUT] ${logLines.join('\n')}`, videoId);
        });
        ytdlp.stderr.on('data', data => {
            const str = data.toString();
            stderrBuffer += str;
            if (stderrBuffer.length > 32000) stderrBuffer = stderrBuffer.slice(-16000);
            parseYtDlpProgressText(videoId, str, dlProgState);
            logYtDownload(`[STDERR] ${str.trim()}`, videoId);
        });
        ytdlp.on('error', err => {
            const errDetail = `プロセスエラーイベント:\n${err.stack || err.message}\nCommand: ${commandStr}\nSTDERR:\n${stderrBuffer}`;
            logYtDownload(`[PROCESS ERROR]: ${err.message}`, videoId);
            logYtError('プロセスエラー', errDetail, videoId);
            db.run("UPDATE videos SET status = 'error', description = ? WHERE id = ?", [`エラー: ${err.message}`, videoId]);
        });

        ytdlp.on('close', async (code, signal) => {
            unregisterVideoProcess(videoId, ytdlp);
            logYtDownload(`[EXIT] Process closed with code: ${code}, signal: ${signal}`, videoId);
            syncRotatedCookieBack(cookieInfo, code === 0);

            const infoJsonPath = safeJoin(tempDir, `${videoId}.info.json`);
            let meta = null;
            if (fs.existsSync(infoJsonPath)) {
                try {
                    meta = JSON.parse(fs.readFileSync(infoJsonPath, 'utf8'));
                    logYtDownload(`[METADATA] Extracted info.json: title="${meta.title || ''}"`, videoId);
                } catch (e) {}
            }

            const isDefaultTitle = !title || title.trim() === '' || /^エラー\s*\|/i.test(title.trim()) || /^エラー\s*\|/i.test(defaultTitle.trim()) || ['YouTubeダウンロード', 'TVerダウンロード', 'ABEMAダウンロード', 'ニコニコ動画ダウンロード', 'X(Twitter)ダウンロード', 'Google Drive Directダウンロード', 'Dropbox Directダウンロード', 'Cloudflare Stream HLSダウンロード', 'WEBダウンロード', 'WEB動画ダウンロード', 'HLS/Streamダウンロード'].includes(defaultTitle.trim());
            const isDefaultDesc = !description || description.trim() === '';

            if (meta) {
                const updates = [];
                const upParams = [];
                if (isDefaultTitle && meta.title && meta.title.trim()) {
                    updates.push("title = ?");
                    upParams.push(meta.title.trim());
                }
                let mergedDesc = (isDefaultDesc && meta.description && meta.description.trim()) ? meta.description.trim() : '';
                // yt-dlp の公式 chapters 配列があればタイムスタンプ形式に整形して自動取り込み
                if (Array.isArray(meta.chapters) && meta.chapters.length >= 2) {
                    const hasTs = /(?:^|\n)\s*\d{1,2}:\d{2}/.test(mergedDesc || description || '');
                    if (!hasTs) {
                        const fmtChTime = (sec) => {
                            const s = Math.max(0, Math.floor(Number(sec) || 0));
                            const h = Math.floor(s / 3600);
                            const m = Math.floor((s % 3600) / 60);
                            const r = s % 60;
                            return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
                        };
                        const chLines = meta.chapters
                            .filter(c => c && c.start_time !== undefined)
                            .map(c => `${fmtChTime(c.start_time)} ${String(c.title || 'チャプター').trim()}`);
                        if (chLines.length >= 2) {
                            const baseDesc = mergedDesc || (description || '').trim();
                            mergedDesc = `${baseDesc ? baseDesc + '\n\n' : ''}チャプター:\n${chLines.join('\n')}`;
                        }
                    }
                }
                if (mergedDesc) {
                    updates.push("description = ?");
                    upParams.push(mergedDesc);
                }
                if ((!tagStr || tagStr === '') && Array.isArray(meta.tags) && meta.tags.length > 0) {
                    updates.push("tags = ?");
                    upParams.push(meta.tags.slice(0, 10).join(', '));
                }
                if (updates.length > 0) {
                    upParams.push(videoId);
                    db.run(`UPDATE videos SET ${updates.join(', ')} WHERE id = ?`, upParams, () => syncVideoFtsRow(videoId));
                }
            }

            const thumbExts = ['.jpg', '.jpeg', '.webp', '.png'];
            let thumbFile = null;
            for (const ext of thumbExts) {
                const tf = safeJoin(tempDir, `${videoId}${ext}`);
                if (fs.existsSync(tf) && fs.statSync(tf).size > 500) {
                    thumbFile = tf;
                    break;
                }
            }
            if (!thumbFile) {
                try {
                    const allTemp = fs.readdirSync(tempDir);
                    for (const f of allTemp) {
                        if (f.startsWith(videoId) && thumbExts.some(ext => f.endsWith(ext)) && !f.endsWith('.mp4') && !f.endsWith('.webm') && !f.endsWith('.mkv')) {
                            const tf = safeJoin(tempDir, f);
                            if (fs.statSync(tf).size > 500) {
                                thumbFile = tf;
                                break;
                            }
                        }
                    }
                } catch (e) {}
            }

            const destPoster = safeJoin(outputDir, 'thumb', 'poster', 'thumbnail.jpg');
            const destRoot = safeJoin(outputDir, 'thumbnail.jpg');
            initVideoDirs(outputDir);
            let savedThumbOk = false;

            if (thumbFile) {
                logYtDownload(`[THUMBNAIL] Found downloaded thumbnail file: ${path.basename(thumbFile)}`, videoId);
                if (thumbFile.endsWith('.jpg') || thumbFile.endsWith('.jpeg')) {
                    try {
                        fs.copyFileSync(thumbFile, destPoster);
                        fs.copyFileSync(thumbFile, destRoot);
                        db.run("UPDATE videos SET thumbnail = 'thumbnail.jpg' WHERE id = ?", [videoId]);
                        savedThumbOk = true;
                        try { fs.unlinkSync(thumbFile); } catch (e) {}
                    } catch (e) {}
                } else {
                    try {
                        await new Promise((res) => {
                            ffmpeg(thumbFile)
                                .outputOptions(['-q:v 2'])
                                .output(destPoster)
                                .on('end', () => {
                                    try { fs.copyFileSync(destPoster, destRoot); } catch (e) {}
                                    db.run("UPDATE videos SET thumbnail = 'thumbnail.jpg' WHERE id = ?", [videoId]);
                                    savedThumbOk = true;
                                    try { fs.unlinkSync(thumbFile); } catch (e) {}
                                    res();
                                })
                                .on('error', () => res())
                                .run();
                        });
                    } catch (e) {}
                }
            } else if (meta && meta.thumbnail && typeof meta.thumbnail === 'string' && meta.thumbnail.startsWith('http')) {
                logYtDownload(`[THUMBNAIL] Downloading remote thumbnail from info.json: ${meta.thumbnail}`, videoId);
                savedThumbOk = await saveRemoteThumbnailAsJpg(meta.thumbnail, destPoster, destRoot, videoId);
            }

            // 事前に探索等で公式サムネイルURLが渡されていれば優先保存
            if (!savedThumbOk && opts.officialThumbUrl && typeof opts.officialThumbUrl === 'string') {
                logYtDownload(`[THUMBNAIL OFFICIAL] Saving pre-fetched official thumbnail: ${opts.officialThumbUrl}`, videoId);
                savedThumbOk = await saveRemoteThumbnailAsJpg(opts.officialThumbUrl, destPoster, destRoot, videoId);
            }

            // ABEMA等のyt-dlpサムネイル非対応サイト向け: ページHTMLの og:image / JSON-LD または CDN公式URL から公式サムネイルを取得
            if (!savedThumbOk) {
                try {
                    const pageRes = await fetchWebResource(trimmedUrl, userReferer, 20000);
                    if (pageRes && pageRes.text) {
                        const pageMeta = extractMetaFromHtml(pageRes.text, pageRes.finalUrl || trimmedUrl);
                        if (pageMeta.thumbnail && pageMeta.thumbnail.startsWith('http')) {
                            logYtDownload(`[THUMBNAIL OFFICIAL] Fetched webpage official thumbnail: ${pageMeta.thumbnail}`, videoId);
                            savedThumbOk = await saveRemoteThumbnailAsJpg(pageMeta.thumbnail, destPoster, destRoot, videoId);
                        }
                        if (isDefaultDesc && (!meta || !meta.description) && pageMeta.description) {
                            db.run("UPDATE videos SET description = ? WHERE id = ? AND (description IS NULL OR description = '')", [pageMeta.description.trim(), videoId]);
                        }
                    }
                } catch (metaFetchErr) {
                    logYtDownload(`[THUMBNAIL WARN] Official page meta fetch failed: ${metaFetchErr.message}`, videoId);
                }
            }
            if (!savedThumbOk) {
                const epId = extractAbemaEpisodeId(trimmedUrl);
                if (epId) {
                    const cdnThumb = await findAbemaCdnThumbUrl(epId);
                    if (cdnThumb) {
                        logYtDownload(`[THUMBNAIL ABEMA CDN] Using deterministic official CDN thumb: ${cdnThumb}`, videoId);
                        savedThumbOk = await saveRemoteThumbnailAsJpg(cdnThumb, destPoster, destRoot, videoId);
                    }
                }
            }

            if (fs.existsSync(infoJsonPath)) {
                try { fs.unlinkSync(infoJsonPath); } catch (e) {}
            }

            // 取得された字幕ファイル (.vtt) を uploads/<videoId>/subtitles/ へ保存
            try {
                const subDir = safeJoin(outputDir, 'subtitles');
                const tmpFiles = fs.readdirSync(tempDir);
                for (const tf of tmpFiles) {
                    if (tf.startsWith(`${videoId}.`) && tf.endsWith('.vtt')) {
                        fs.mkdirSync(subDir, { recursive: true });
                        const langPart = tf.slice(videoId.length + 1, -4).replace(/[^a-zA-Z0-9_-]/g, '_') || 'sub';
                        const destVtt = safeJoin(subDir, `${langPart}.vtt`);
                        fs.renameSync(safeJoin(tempDir, tf), destVtt);
                        indexVttFileToDb(db, videoId, destVtt, ftsAvailable).catch(() => {});
                    }
                }
            } catch (e) {}

            // アップロード時に「AI自動生成」が選択されていれば、メタデータ＆字幕取得直後に概要欄下部へ自動追記保存
            if (opts.aiAutoAnalyze && pluginManager && typeof pluginManager.isAutoAnalyzeReady === 'function' && pluginManager.isAutoAnalyzeReady()) {
                pluginManager.analyzeAndSaveVideo(videoId, { save: true }).catch(err => {
                    logYtDownload(`[AI ANALYZE WARN] ${err && err.message}`, videoId);
                });
            }

            let actualFile = null;
            const validVideoExts = ['.mp4', '.mkv', '.webm', '.mov', '.ts', '.m4v', '.flv'];
            const candidates = [
                safeJoin(tempDir, `${videoId}.mp4`),
                safeJoin(tempDir, `${videoId}.mp4.mp4`),
                safeJoin(tempDir, `${videoId}.mkv`),
                safeJoin(tempDir, `${videoId}.webm`),
                safeJoin(tempDir, `${videoId}.mp4.webm`),
                safeJoin(tempDir, `${videoId}.mp4.mkv`)
            ];
            for (const c of candidates) {
                if (fs.existsSync(c) && fs.statSync(c).size > 1000) { actualFile = c; break; }
            }
            if (!actualFile) {
                try {
                    const all = fs.readdirSync(tempDir);
                    for (const f of all) {
                        const lowerF = f.toLowerCase();
                        if (
                            f.startsWith(videoId) &&
                            !lowerF.includes('.part') &&
                            !lowerF.endsWith('.ytdl') &&
                            validVideoExts.some(ext => lowerF.endsWith(ext))
                        ) {
                            const fp = safeJoin(tempDir, f);
                            if (fs.statSync(fp).size > 1000) { actualFile = fp; break; }
                        }
                    }
                } catch (e) {}
            }

            if (actualFile && fs.existsSync(actualFile) && (code === 0 ? fs.statSync(actualFile).size > 1000 : fs.statSync(actualFile).size > 10000)) {
                const actualSize = fs.statSync(actualFile).size;
                if (code !== 0) {
                    logYtDownload(`[SUCCESS WITH WARNING] Video downloaded cleanly despite non-fatal exit code ${code} (likely subtitle rate-limit). File: ${path.basename(actualFile)}, Size: ${actualSize} bytes. Starting enqueueTranscode...`, videoId);
                } else {
                    logYtDownload(`[SUCCESS] Download completed successfully (File: ${path.basename(actualFile)}, Size: ${actualSize} bytes). Starting enqueueTranscode...`, videoId);
                }
                startTranscodeAfterDownload(actualFile);
                resolveTask({ ok: true, videoId });
                return;
            }

            // 字幕ダウンロードの 429 / エラー等で動画本体が取得できなかった場合は字幕なしで1回自動リトライ (取得済み.vttは上で保存済み)
            if (!opts._skipSubs && /Unable to download video subtitles|subtitles.*HTTP Error 429/i.test(stderrBuffer)) {
                logYtDownload(`[AUTO-RETRY] Subtitle download failed/rate-limited; retrying video download without subtitles...`, videoId);
                try {
                    const retryRes = await startSingleWebDownloadTask({ ...opts, _skipSubs: true });
                    resolveTask(retryRes);
                    return;
                } catch (e) {}
            }

            // プレミアム会員限定・有料限定動画はエラーとして処理せず、仮レコードと一時ファイルを静かに除去してスキップ完了扱いとする
            if (isPremiumOnlyDownloadError(stderrBuffer)) {
                logYtDownload(`[SKIP PREMIUM] プレミアム/有料限定動画のためエラー扱いせずスキップしました: ${trimmedUrl}`, videoId);
                try {
                    const tmpFiles = fs.readdirSync(tempDir);
                    tmpFiles.forEach(fn => {
                        if (fn.startsWith(videoId)) {
                            try { fs.unlinkSync(safeJoin(tempDir, fn)); } catch (e) {}
                        }
                    });
                } catch (e) {}
                try {
                    await new Promise((res) => db.run("DELETE FROM playlist_videos WHERE video_id = ?", [videoId], () => res()));
                    await new Promise((res) => db.run("DELETE FROM videos WHERE id = ? AND status IN ('downloading', 'pending', 'processing')", [videoId], () => res()));
                    if (outputDir && fs.existsSync(outputDir)) {
                        fs.rmSync(outputDir, { recursive: true, force: true });
                    }
                } catch (e) {}
                resolveTask({ ok: true, skipped: true, reason: 'premium_only', videoId });
                return;
            }

            // HTTP 429 (Too Many Requests) はスニファーへ流さず指数バックオフ待機後に自動リトライしてエラーを回避する
            if (isRateLimit429Error(stderrBuffer)) {
                const attempt = Number(opts._rateLimitRetry || 0) + 1;
                const backoffScheduleSec = isAbema ? [30, 60, 110, 180] : [20, 45, 90, 150];
                if (attempt <= backoffScheduleSec.length) {
                    const waitSec = backoffScheduleSec[attempt - 1] + Math.floor(Math.random() * 8);
                    const waitMs = waitSec * 1000;
                    if (isAbema) {
                        abemaCooldownUntilMs = Math.max(abemaCooldownUntilMs, Date.now() + waitMs);
                    }
                    logYtDownload(`[429 BACKOFF] HTTP 429 detected; waiting ${waitSec}s before auto-retry (${attempt}/${backoffScheduleSec.length})...`, videoId);
                    updateDownloadProgress(videoId, {
                        phase: `レート制限(429)回避のため待機中`,
                        detail: `${waitSec}秒後に自動再試行 (${attempt}/${backoffScheduleSec.length})`
                    });
                    await new Promise(r => setTimeout(r, waitMs));
                    const parentBatch = opts._batchId ? batchJobRegistry.get(opts._batchId) : null;
                    if (parentBatch && parentBatch.cancelled) {
                        resolveTask({ ok: false, videoId, error: 'cancelled' });
                        return;
                    }
                    if (isAbema) lastAbemaDownloadStartAt = Date.now();
                    try {
                        const retryRes = await startSingleWebDownloadTask({ ...opts, _rateLimitRetry: attempt });
                        resolveTask(retryRes);
                        return;
                    } catch (e) {}
                }
            }

            // 汎用ウェブページスニファー + 埋込iframe再抽出によるフォールバック (YouTubeはHTML直リンク非対応のためスキップ)
            if (!isYouTube) {
            logYtDownload(`[SNIFFER] yt-dlp failed (code=${code}). Attempting universal m3u8/mpd/mp4/embed extraction from webpage: ${trimmedUrl}`, videoId);
            try {
                const sniffed = await extractStreamFromWebpage(trimmedUrl, 0, new Set(), userReferer);
                if (sniffed) {
                    const sniffUpdates = [];
                    const sniffParams = [];
                    if (isDefaultTitle && sniffed.title && sniffed.title.trim()) {
                        sniffUpdates.push("title = ?");
                        sniffParams.push(sniffed.title.trim());
                    }
                    if (isDefaultDesc && sniffed.description && sniffed.description.trim()) {
                        sniffUpdates.push("description = ?");
                        sniffParams.push(sniffed.description.trim());
                    }
                    if (sniffUpdates.length > 0) {
                        sniffParams.push(videoId);
                        db.run(`UPDATE videos SET ${sniffUpdates.join(', ')} WHERE id = ?`, sniffParams);
                    }
                    if (!savedThumbOk && sniffed.thumbnail && sniffed.thumbnail.startsWith('http')) {
                        savedThumbOk = await saveRemoteThumbnailAsJpg(sniffed.thumbnail, destPoster, destRoot, videoId);
                    }

                    const candList = Array.isArray(sniffed.candidates) ? sniffed.candidates.slice(0, 4) : [];
                    for (const cand of candList) {
                        try {
                            logYtDownload(`[SNIFFER TRY] ${cand.type} stream: ${cand.url} (referer: ${cand.referer || userReferer || trimmedUrl})`, videoId);
                            const fallbackOut = safeJoin(tempDir, `${videoId}.mp4`);
                            if (cand.type === 'hls' || cand.type === 'dash') {
                                const matchedCandCookie = prepareCookieFile(videoId, cand.url);
                                try {
                                    await runYtDlpToFile(cand.url, outputTemplate, {
                                        format: 'bestvideo+bestaudio/best/bv*+ba/b',
                                        referer: userReferer || cand.referer || trimmedUrl,
                                        cookiePath: matchedCandCookie ? matchedCandCookie.temp : null,
                                        videoId
                                    });
                                } catch (yErr) {
                                    await downloadDirectStreamToMp4(cand.url, fallbackOut, userReferer || cand.referer || trimmedUrl, videoId);
                                } finally {
                                    if (matchedCandCookie && matchedCandCookie.temp && fs.existsSync(matchedCandCookie.temp)) {
                                        try { fs.unlinkSync(matchedCandCookie.temp); } catch (e) {}
                                    }
                                }
                            } else {
                                await downloadDirectStreamToMp4(cand.url, fallbackOut, userReferer || cand.referer || trimmedUrl, videoId);
                            }
                            let resolvedFile = null;
                            const tryPaths = [fallbackOut, safeJoin(tempDir, `${videoId}.mkv`), safeJoin(tempDir, `${videoId}.webm`), safeJoin(tempDir, `${videoId}.ts`)];
                            for (const tp of tryPaths) {
                                if (fs.existsSync(tp) && fs.statSync(tp).size > 1000) { resolvedFile = tp; break; }
                            }
                            if (resolvedFile) {
                                logYtDownload(`[SNIFFER SUCCESS] Fallback stream download completed: ${path.basename(resolvedFile)}`, videoId);
                                startTranscodeAfterDownload(resolvedFile);
                                resolveTask({ ok: true, videoId });
                                return;
                            }
                        } catch (candErr) {
                            logYtDownload(`[SNIFFER CAND SKIP] Candidate failed (${cand.url}): ${candErr.message}`, videoId);
                        }
                    }

                    const embedList = Array.isArray(sniffed.embedUrls) ? sniffed.embedUrls.slice(0, 4) : [];
                    for (const eUrl of embedList) {
                        if (eUrl === trimmedUrl) continue;
                        const matchedEmbedCookie = prepareCookieFile(videoId, eUrl);
                        try {
                            logYtDownload(`[SNIFFER EMBED TRY] Trying discovered embed URL with yt-dlp: ${eUrl}`, videoId);
                            await runYtDlpToFile(eUrl, outputTemplate, {
                                format,
                                referer: userReferer || trimmedUrl,
                                cookiePath: matchedEmbedCookie ? matchedEmbedCookie.temp : null,
                                videoId
                            });
                            const embedExts = ['.mp4', '.mkv', '.webm', '.mov'];
                            for (const ext of embedExts) {
                                const ep = safeJoin(tempDir, `${videoId}${ext}`);
                                if (fs.existsSync(ep) && fs.statSync(ep).size > 1000) {
                                    logYtDownload(`[SNIFFER EMBED SUCCESS] Downloaded via embedded player: ${eUrl}`, videoId);
                                    startTranscodeAfterDownload(ep);
                                    resolveTask({ ok: true, videoId });
                                    return;
                                }
                            }
                        } catch (embErr) {
                            logYtDownload(`[SNIFFER EMBED SKIP] Embed URL failed (${eUrl}): ${embErr.message}`, videoId);
                        } finally {
                            if (matchedEmbedCookie && matchedEmbedCookie.temp && fs.existsSync(matchedEmbedCookie.temp)) {
                                try { fs.unlinkSync(matchedEmbedCookie.temp); } catch (e) {}
                            }
                        }
                    }
                }
                logYtDownload(`[SNIFFER] No playable m3u8/mpd/mp4 or embed stream succeeded in ${trimmedUrl}`, videoId);
            } catch (sniffErr) {
                logYtDownload(`[SNIFFER ERROR] Fallback failed: ${sniffErr.message}`, videoId);
            }
            }

            const lastStderr = stderrBuffer.trim() || `yt-dlp exited with code ${code} (signal: ${signal})`;

            // YouTube Botチェック / Cookie期限切れ時の自動リカバリ (ブラウザセッション更新 -> Cookie無しクライアントフォールバック)
            if (isYouTube && ytAuthManager) {
                const errCls = ytAuthManager.classifyYtDlpError(lastStderr);
                if (errCls.shouldTryAuthRecovery) {
                    if (cookieInfo && cookieInfo.original) {
                        ytAuthManager.markCookieBotRejected(cookieInfo.original, lastStderr);
                    }
                    if (!opts._authRetryStep) {
                        const refreshed = await ytAuthManager.refreshCookiesFromBrowserProfile().catch(() => null);
                        if (refreshed && refreshed.ok) {
                            logYtDownload(`[AUTH RECOVERY] Refreshed Google session cookies (${refreshed.cookieCount}); retrying download...`, videoId);
                            try {
                                const retryRes = await startSingleWebDownloadTask({ ...opts, _authRetryStep: 'browser_refresh', _skipCookie: false });
                                resolveTask(retryRes);
                                return;
                            } catch (e) {}
                        }
                        if (cookieInfo && cookieInfo.original) {
                            logYtDownload(`[AUTH RECOVERY] Retrying YouTube web/mweb/web_safari client with cookies + PO Token...`, videoId);
                            try {
                                const retryRes = await startSingleWebDownloadTask({ ...opts, _authRetryStep: 'auth_client_1', _skipCookie: false, _ytClientOverride: 'web,mweb,web_safari' });
                                resolveTask(retryRes);
                                return;
                            } catch (e) {}
                        }
                        logYtDownload(`[AUTH RECOVERY] Retrying cookie-free YouTube client (mweb,web_safari + PO Token)...`, videoId);
                        try {
                            const retryRes = await startSingleWebDownloadTask({ ...opts, _authRetryStep: 'client_1', _skipCookie: true, _ytClientOverride: 'mweb,web_safari' });
                            resolveTask(retryRes);
                            return;
                        } catch (e) {}
                    } else if (opts._authRetryStep === 'browser_refresh') {
                        logYtDownload(`[AUTH RECOVERY] Retrying YouTube web/mweb/web_safari client with refreshed cookies...`, videoId);
                        try {
                            const retryRes = await startSingleWebDownloadTask({ ...opts, _authRetryStep: 'auth_client_1', _skipCookie: false, _ytClientOverride: 'web,mweb,web_safari' });
                            resolveTask(retryRes);
                            return;
                        } catch (e) {}
                    } else if (opts._authRetryStep === 'auth_client_1') {
                        logYtDownload(`[AUTH RECOVERY] Authenticated retry failed; retrying cookie-free YouTube client (mweb,web_safari + PO Token)...`, videoId);
                        try {
                            const retryRes = await startSingleWebDownloadTask({ ...opts, _authRetryStep: 'client_1', _skipCookie: true, _ytClientOverride: 'mweb,web_safari' });
                            resolveTask(retryRes);
                            return;
                        } catch (e) {}
                    } else if (opts._authRetryStep === 'client_1') {
                        logYtDownload(`[AUTH RECOVERY] Retrying cookie-free YouTube client (android_vr)...`, videoId);
                        try {
                            const retryRes = await startSingleWebDownloadTask({ ...opts, _authRetryStep: 'client_2', _skipCookie: true, _ytClientOverride: 'android_vr' });
                            resolveTask(retryRes);
                            return;
                        } catch (e) {}
                    }
                }
            }

            // 壊れた/競合した .part-Frag* が原因の ENOENT は残骸を掃除して1回だけクリーン自動リトライ
            if (/No such file or directory:.*\.part-Frag/i.test(lastStderr) && !opts._partFragRetried) {
                logYtDownload(`[AUTO-RETRY] Detected corrupted/missing .part-Frag file; cleaning temp fragments and retrying once cleanly...`, videoId);
                try {
                    const tmpFiles = fs.readdirSync(tempDir);
                    tmpFiles.forEach(fn => {
                        if (fn.startsWith(videoId) && (fn.includes('.part') || fn.endsWith('.ytdl'))) {
                            try { fs.unlinkSync(safeJoin(tempDir, fn)); } catch (e) {}
                        }
                    });
                } catch (e) {}
                try {
                    const retryRes = await startSingleWebDownloadTask({ ...opts, _partFragRetried: true });
                    resolveTask(retryRes);
                    return;
                } catch (e) {}
            }

            const errReport =
                `Target URL: ${trimmedUrl}\n` +
                `Command: ${commandStr}\n` +
                `Exit Code: ${code}, Exit Signal: ${signal}\n` +
                `Cookie Used: ${cookieInfo ? cookieInfo.original : 'None'}\n` +
                `Output Template: ${outputTemplate}\n` +
                `Detected Output File: ${actualFile || 'None'} (Exists: ${actualFile ? fs.existsSync(actualFile) : false})\n` +
                `--------------------------------- STDERR ---------------------------------\n` +
                `${stderrBuffer.trim() || '(No STDERR output)'}\n` +
                `--------------------------------- STDOUT (末尾20行) ---------------------------------\n` +
                `${stdoutBuffer.trim().split('\n').slice(-20).join('\n') || '(No STDOUT output)'}`;

            const stderrLines = lastStderr.split('\n').map(l => l.trim()).filter(Boolean);
            const errorOnlyLines = stderrLines.filter(l => /^ERROR:/i.test(l));
            const conciseErr = (errorOnlyLines.length > 0 ? errorOnlyLines.slice(-2) : stderrLines.slice(-3)).join(' ');
            logYtDownload(`[FAILED] Download failed! Details: ${conciseErr}`, videoId);
            logYtError(`ダウンロード失敗 (Exit Code ${code})`, errReport, videoId);
            db.run("UPDATE videos SET status = 'error', description = ? WHERE id = ?", [`[DLエラー]: ${conciseErr.substring(0, 300)}`, videoId]);
            resolveTask({ ok: false, videoId, error: conciseErr || lastStderr });
        });
        })();
    });
}

function flattenYtDlpEntries(meta) {
    const out = [];
    const seen = new Set();
    const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node.entries)) {
            node.entries.forEach(walk);
            return;
        }
        const entryUrl = node.webpage_url || node.url || (node.id && node.ie_key === 'Youtube' ? `https://www.youtube.com/watch?v=${node.id}` : '');
        if (entryUrl && /^https?:\/\//i.test(entryUrl) && !seen.has(entryUrl)) {
            seen.add(entryUrl);
            out.push({
                url: entryUrl,
                title: (node.title || '').trim(),
                description: (node.description || '').trim()
            });
        }
    };
    walk(meta);
    return out;
}

function extractJsonArrayAt(text, keyName) {
    if (!text) return null;
    const token = `"${keyName}":[`;
    const idx = text.indexOf(token);
    if (idx === -1) return null;
    const startIdx = idx + token.length - 1;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let i = startIdx; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
            if (escaped) { escaped = false; continue; }
            if (ch === '\\') { escaped = true; continue; }
            if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '[') depth++;
        else if (ch === ']') {
            depth--;
            if (depth === 0) {
                try { return JSON.parse(text.slice(startIdx, i + 1)); } catch (e) { return null; }
            }
        }
    }
    return null;
}

async function probeAbemaEpisodePage(epId, referer = '') {
    const epUrl = `https://abema.tv/video/episode/${epId}`;
    try {
        const res = await fetchWebResource(epUrl, referer, 15000);
        const html = res && res.text ? res.text : '';
        const isValid = html && !html.includes('エラー | ABEMA') && (html.includes('"VideoObject"') || html.includes('property="og:image"'));
        if (isValid) {
            const meta = extractMetaFromHtml(html, epUrl);
            let epTitle = '';
            let epDesc = meta.description || '';
            const ldRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
            let lm;
            while ((lm = ldRegex.exec(html)) !== null) {
                try {
                    const parsed = JSON.parse(lm[1]);
                    const arr = Array.isArray(parsed) ? parsed : [parsed];
                    const vo = arr.find(x => x && (x['@type'] === 'VideoObject' || x.name));
                    if (vo) {
                        if (vo.name) epTitle = String(vo.name).trim();
                        if (vo.description) epDesc = String(vo.description).trim();
                        break;
                    }
                } catch (e) {}
            }
            if (!epTitle && meta.title) {
                epTitle = meta.title.replace(/\s*\|\s*ABEMA.*$/i, '').replace(/\s*\(アニメ\)\s*$/i, '').trim();
            }
            const thumb = meta.thumbnail || (await findAbemaCdnThumbUrl(epId));
            return { ok: true, epId, url: epUrl, title: epTitle, description: epDesc, thumbnail: thumb || '' };
        }
    } catch (e) {}

    // HTML取得がエラーページ等でブロックされた場合はABEMA CDN公式サムネイルの存在確認へフォールバック
    const cdnThumb = await findAbemaCdnThumbUrl(epId);
    if (cdnThumb) {
        return { ok: true, epId, url: epUrl, title: '', description: '', thumbnail: cdnThumb };
    }
    return { ok: false, epId, url: epUrl };
}

async function resolveAbemaSeriesAllSeasons(rawUrl, referer = '', maxItems = 200) {
    const u = new URL(rawUrl);
    const titleMatch = u.pathname.match(/\/video\/title\/([a-zA-Z0-9_-]+)/);
    const seriesId = titleMatch ? titleMatch[1] : '';
    if (!seriesId) throw new Error('ABEMAシリーズIDを抽出できませんでした');
    const targetSeasonFilter = u.searchParams.get('s') || '';

    const seriesUrl = `https://abema.tv/video/title/${seriesId}`;
    let html = '';
    try {
        const page = await fetchWebResource(seriesUrl, referer, 25000);
        html = page && page.text ? page.text : '';
    } catch (e) {
        html = '';
    }
    const isErrorHtml = !html || html.includes('エラー | ABEMA');

    const pageMeta = (!isErrorHtml && html) ? extractMetaFromHtml(html, seriesUrl) : { title: '', description: '', thumbnail: '' };
    let seriesTitle = '';
    if (!isErrorHtml && html) {
        const titleJsonMatch = html.match(/"id":"[^"]*","genreId"[^}]*?"title":"([^"]+)"/) || html.match(/"title":"([^"]+)","contentPattern":"CONTENT_PATTERN_SERIES"/) || html.match(/"label":\{[^}]*\},"title":"([^"]+)"/);
        if (titleJsonMatch && titleJsonMatch[1]) {
            seriesTitle = titleJsonMatch[1];
        } else if (pageMeta.title) {
            seriesTitle = pageMeta.title.replace(/\s*-\s*シーズン\d+.*$/i, '').replace(/\s*\(アニメ\).*$/i, '').replace(/\s*\|\s*ABEMA.*$/i, '').trim();
        }
    }
    if (!seriesTitle || /エラー\s*\|\s*ABEMA/i.test(seriesTitle)) seriesTitle = '';

    const rawSeasons = (!isErrorHtml && html) ? (extractJsonArrayAt(html, 'seasons') || []) : [];
    let seasonList = rawSeasons
        .filter(s => s && s.id)
        .map((s, idx) => {
            let thumbUrl = '';
            if (s.thumbComponent && s.thumbComponent.urlPrefix && s.thumbComponent.filename) {
                thumbUrl = `${s.thumbComponent.urlPrefix}/${s.thumbComponent.filename}${s.thumbComponent.query ? '?' + s.thumbComponent.query : ''}`;
                thumbUrl = upgradeAbemaThumbUrl(thumbUrl);
            }
            return {
                id: String(s.id),
                sequence: Number(s.sequence) || (idx + 1),
                name: String(s.name || `シーズン${idx + 1}`).trim(),
                thumbUrl
            };
        });

    // SSR HTMLが取得できない場合は CDN シーズンサムネイル等でシーズン1..Nを自動発見
    let seriesCoverThumb = pageMeta.thumbnail || '';
    if (!seriesCoverThumb) {
        seriesCoverThumb = await findAbemaCdnSeriesUrl(seriesId);
    }

    if (seasonList.length === 0) {
        const cdnChecks = await Promise.all(
            Array.from({ length: 12 }, (_, i) => i + 1).map(async (seq) => {
                const sid = `${seriesId}_s${seq}`;
                const sThumb = await findAbemaCdnSeasonUrl(sid);
                return { id: sid, sequence: seq, name: `シーズン${seq}`, thumbUrl: sThumb || seriesCoverThumb, hasThumb: !!sThumb };
            })
        );
        // s1はCDNサムネが無くても必ず試行し、以降は存在するものまで保持
        for (const item of cdnChecks) {
            if (item.sequence === 1 || item.hasThumb) {
                seasonList.push({ id: item.id, sequence: item.sequence, name: item.name, thumbUrl: item.thumbUrl });
            } else {
                break;
            }
        }
        if (seasonList.length === 0) {
            seasonList = [{ id: `${seriesId}_s1`, sequence: 1, name: 'シーズン1', thumbUrl: seriesCoverThumb }];
        }
    }

    if (targetSeasonFilter) {
        const matched = seasonList.filter(s => s.id === targetSeasonFilter);
        if (matched.length > 0) seasonList = matched;
    }

    const entries = [];
    const seasonsMeta = [];
    const epCache = new Map();
    const cachedProbe = async (epId) => {
        if (epCache.has(epId)) return epCache.get(epId);
        // ABEMA への過度な連続アクセスによる 429 を防ぐため軽く間隔を空ける
        await new Promise(r => setTimeout(r, 280));
        const r = await probeAbemaEpisodePage(epId, seriesUrl);
        epCache.set(epId, r);
        return r;
    };

    let cumulativeP = 1;
    let missAfterHit = 0;
    for (let sIdx = 0; sIdx < seasonList.length; sIdx++) {
        const s = seasonList[sIdx];
        if (maxItems > 0 && entries.length >= maxItems) break;
        const candidates = cumulativeP === 1 ? [1] : [1, cumulativeP, cumulativeP - 1, cumulativeP + 1];
        let startP = null;
        for (const c of candidates) {
            if (c < 1) continue;
            const probe = await cachedProbe(`${s.id}_p${c}`);
            if (probe.ok) { startP = c; break; }
        }
        if (startP === null) {
            console.log(`[ABEMA Probe] Season ${s.sequence} (${s.id}): no episode found at p1 or p${cumulativeP}`);
            if (rawSeasons.length === 0) {
                missAfterHit++;
                if (missAfterHit >= 1 && entries.length > 0) break;
            }
            continue;
        }
        missAfterHit = 0;

        // 指数探索 + 二分探索で最終話番号を高速特定
        let lo = startP;
        let step = 1;
        while (lo - startP < 300) {
            const probe = await cachedProbe(`${s.id}_p${lo + step}`);
            if (probe.ok) {
                lo += step;
                step *= 2;
            } else {
                break;
            }
        }
        let hi = lo + step;
        while (lo + 1 < hi) {
            const mid = Math.floor((lo + hi) / 2);
            const probe = await cachedProbe(`${s.id}_p${mid}`);
            if (probe.ok) lo = mid;
            else hi = mid;
        }

        const endP = maxItems > 0 ? Math.min(lo, startP + (maxItems - entries.length) - 1) : lo;
        console.log(`[ABEMA Probe] Season ${s.sequence} (${s.id} "${s.name}"): p${startP}..p${endP} (${endP - startP + 1}話)`);

        // HTMLで次のシーズンが載っていない場合の動的延長チェック
        if (rawSeasons.length === 0 && sIdx === seasonList.length - 1 && (maxItems <= 0 || entries.length + (endP - startP + 1) < maxItems)) {
            const nextSeq = s.sequence + 1;
            const nextSid = `${seriesId}_s${nextSeq}`;
            const nextThumb = await findAbemaCdnSeasonUrl(nextSid);
            seasonList.push({ id: nextSid, sequence: nextSeq, name: `シーズン${nextSeq}`, thumbUrl: nextThumb || seriesCoverThumb });
        }

        seasonsMeta.push({
            seasonNumber: s.sequence,
            title: s.name,
            thumbUrl: s.thumbUrl
        });

        const epIds = [];
        for (let p = startP; p <= endP; p++) epIds.push(`${s.id}_p${p}`);
        // ABEMA の 429 レート制限を誘発しないよう 2並列 + 間隔制御で丁寧にメタデータ取得
        const fetchedDetails = [];
        for (let i = 0; i < epIds.length; i += 2) {
            const chunk = epIds.slice(i, i + 2);
            const resArr = await Promise.all(chunk.map(eid => cachedProbe(eid)));
            fetchedDetails.push(...resArr);
            if (i + 2 < epIds.length) {
                await new Promise(r => setTimeout(r, 500));
            }
        }

        for (const det of fetchedDetails) {
            if (!det || !det.ok) continue;
            entries.push({
                url: det.url,
                title: det.title || '',
                description: det.description || '',
                thumbnail: det.thumbnail || s.thumbUrl || seriesCoverThumb || '',
                seasonNumber: s.sequence,
                seasonTitle: s.name,
                seasonThumbUrl: s.thumbUrl
            });
        }

        cumulativeP = lo + 1;
    }

    // シリーズタイトルがHTMLから取れなかった場合は第1話のyt-dlpメタからシリーズ名を取得
    if (!seriesTitle && entries.length > 0) {
        try {
            const epMeta = await runYtDlpSingleMetaJson(entries[0].url);
            if (epMeta) {
                const candidate = epMeta.series || epMeta.playlist_title || epMeta.playlist || '';
                if (candidate) seriesTitle = String(candidate).trim();
                else if (epMeta.title) seriesTitle = String(epMeta.title).replace(/\s*#\d+.*$/, '').trim();
            }
        } catch (e) {}
    }
    if (!seriesTitle) seriesTitle = `ABEMA ${seriesId}`;

    return {
        batchTitle: seriesTitle,
        coverThumb: seriesCoverThumb || (seasonsMeta[0] && seasonsMeta[0].thumbUrl) || '',
        seasonsMeta,
        entries
    };
}

async function resolveBatchDownloadEntries(rawUrl, referer = '', maxItems = 100) {
    // ABEMA シリーズタイトルページ (/video/title/<seriesId>) を優先して全シーズン自動探索
    if (/https?:\/\/(?:www\.)?abema\.tv\/video\/title\//i.test(rawUrl)) {
        return await resolveAbemaSeriesAllSeasons(rawUrl, referer, maxItems);
    }

    const cookieInfo = prepareCookieFile('batch_meta_' + Date.now(), rawUrl);
    let targetForYtdlp = rawUrl.trim();
    // YouTube チャンネルトップ (@handle, /channel/ID) は /videos タブを優先展開（Shorts/Streams 混在を防ぐ）
    if (/youtube\.com\/(@[^/?#]+|channel\/[^/?#]+|c\/[^/?#]+)\/?$/i.test(targetForYtdlp)) {
        targetForYtdlp = targetForYtdlp.replace(/\/$/, '') + '/videos';
    }
    try {
        const meta = await runYtDlpMetadataJson(targetForYtdlp, {
            referer,
            cookiePath: cookieInfo ? cookieInfo.temp : null,
            maxItems
        });
        const entries = flattenYtDlpEntries(meta).slice(0, maxItems > 0 ? maxItems : 200);
        const batchTitle = (meta.title || meta.playlist_title || meta.channel || meta.uploader || '自動プレイリスト').trim();
        return { batchTitle, coverThumb: '', seasonsMeta: [], entries };
    } finally {
        syncRotatedCookieBack(cookieInfo, true);
    }
}

async function handleBatchWebDownloadRequest(req, res) {
    const {
        url, quality, referer: customReferer, title, description, tags,
        visibility, allowed_users, category, rating, transcode_mode, show_on_home,
        playlist_title, target_playlist_id, season_number, max_items
    } = req.body;

    const rawUrl = String(url || '').trim();
    if (!rawUrl || !/^https?:\/\/\S+/i.test(rawUrl)) {
        return res.status(400).json({ error: '有効なプレイリストまたはチャンネルURL（https://...）を入力してください' });
    }
    const ssrfBatch = await validateSafeExternalUrl(rawUrl);
    if (!ssrfBatch.ok) return res.status(400).json({ error: ssrfBatch.error });

    const parsedMax = parseInt(max_items, 10);
    const maxItems = isNaN(parsedMax) ? 200 : Math.max(1, Math.min(300, parsedMax));
    const defaultSeasonNum = Math.max(1, parseInt(season_number, 10) || 1);
    const actualVis = ['public', 'unlisted', 'private', 'specific', 'friends', 'password'].includes(visibility) ? visibility : 'public';
    const plVis = actualVis === 'private' ? 'private' : 'public';
    let showOnHome = (actualVis === 'public' || actualVis === 'friends')
        ? 1
        : ((actualVis === 'private' || actualVis === 'specific' || actualVis === 'unlisted')
            ? 0
            : ((show_on_home === '1' || show_on_home === 1 || show_on_home === true) ? 1 : 0));
    const tagStr = Array.isArray(tags) ? tags.join(', ') : String(tags || '').trim();
    const allowedUsersStr = normalizeAllowedUsersInput(allowed_users);
    const requestedMode = (req.user && req.user.role === 'admin' && transcode_mode === 'ondemand')
        ? 'ondemand'
        : ((req.user && req.user.role === 'admin' && transcode_mode === 'pre')
            ? 'pre'
            : (sysSettings.ondemand_enabled === 1 ? 'ondemand' : 'pre'));

    // 二重送信防止ロック (同一URLの60秒以内の重複実行をブロック)
    const normBatchKey = rawUrl.replace(/\/+$/, '').toLowerCase();
    const existingLock = inFlightBatchUrls.get(normBatchKey);
    if (existingLock && (Date.now() - existingLock.ts) < 60000) {
        return res.status(409).json({
            error: 'このURLの一括ダウンロードは直前に開始されています。重複登録を防止しました。',
            playlistId: existingLock.playlistId,
            batchId: existingLock.batchId
        });
    }
    const batchId = 'batch_' + Date.now() + '_' + generateId(4);
    const initialPlId = target_playlist_id && String(target_playlist_id).trim() ? String(target_playlist_id).trim() : '';
    const initialTitle = (playlist_title && String(playlist_title).trim()) || (title && String(title).trim()) || 'URL解析中...';
    inFlightBatchUrls.set(normBatchKey, { ts: Date.now(), batchId, playlistId: initialPlId });

    // プロキシ60秒タイムアウト(504)による誤った「通信エラー」表示を防ぐため即座に202返却し、バックグラウンドで解析・投入
    batchJobRegistry.set(batchId, {
        batchId,
        playlistId: initialPlId,
        playlistTitle: initialTitle,
        sourceUrl: rawUrl,
        createdAt: Date.now(),
        status: 'resolving',
        cancelled: false,
        total: 0,
        completed: 0,
        failed: 0,
        skipped: 0,
        jobs: []
    });

    res.status(202).json({
        message: 'URLを解析しています。取得できた動画から自動でキューに追加されます。',
        batchId,
        playlistId: initialPlId,
        status: 'resolving'
    });

    const userId = req.user.id;
    const userRole = req.user.role;
    const batchAiAutoAnalyze = shouldRunUploadAiAnalyze(req);

    (async () => {
    try {
        const { batchTitle, coverThumb, seasonsMeta, entries } = await resolveBatchDownloadEntries(rawUrl, customReferer || '', maxItems);
        const reg = batchJobRegistry.get(batchId);
        if (!entries || entries.length === 0) {
            inFlightBatchUrls.delete(normBatchKey);
            if (reg) {
                reg.status = 'error';
                reg.errorMsg = '指定されたURLから動画一覧を取得できませんでした';
            }
            logYtError('一括解析エラー', `${rawUrl}: 動画一覧を取得できませんでした`);
            return;
        }

        // 既存プレイリストへ追加、または新規プレイリストを自動作成
        let playlistId = initialPlId;
        const finalPlaylistTitle = (playlist_title && String(playlist_title).trim()) || (title && String(title).trim()) || batchTitle || '自動プレイリスト';

        if (playlistId) {
            const existingPl = await new Promise(r => db.get("SELECT * FROM playlists WHERE id = ?", [playlistId], (e, row) => r(row)));
            if (!existingPl || (existingPl.user_id !== userId && userRole !== 'admin')) {
                playlistId = '';
            }
        }
        if (!playlistId) {
            // 同一 source_url の既存プレイリストがあれば再利用して重複作成を防止
            const sameSrcPl = await new Promise(r => db.get("SELECT id FROM playlists WHERE source_url = ? AND (user_id = ? OR ? = 'admin') ORDER BY created_at DESC LIMIT 1", [rawUrl, userId, userRole], (e, row) => r(row)));
            if (sameSrcPl && sameSrcPl.id) {
                playlistId = sameSrcPl.id;
            }
        }
        if (!playlistId) {
            playlistId = 'pl_' + Date.now();
            await new Promise((resolve, reject) => {
                db.run(
                    "INSERT INTO playlists (id, title, visibility, user_id, source_url) VALUES (?, ?, ?, ?, ?)",
                    [playlistId, finalPlaylistTitle, plVis, userId, rawUrl],
                    err => (err ? reject(err) : resolve())
                );
            });
        } else {
            db.run("UPDATE playlists SET source_url = ? WHERE id = ? AND (source_url IS NULL OR source_url = '')", [rawUrl, playlistId]);
        }
        inFlightBatchUrls.set(normBatchKey, { ts: Date.now(), batchId, playlistId });

        const plAssetDir = safeJoin(__dirname, 'uploads', 'playlists', playlistId);
        fs.mkdirSync(plAssetDir, { recursive: true });
        if (coverThumb) {
            saveRemoteThumbnailAsJpg(coverThumb, safeJoin(plAssetDir, 'cover.jpg'), null, null).then(ok => {
                if (ok) db.run("UPDATE playlists SET thumbnail = ? WHERE id = ?", [`/video/uploads/playlists/${playlistId}/cover.jpg`, playlistId]);
            }).catch(() => {});
        }

        // 検出された全シーズン（または指定単一シーズン）のメタデータ & シーズン公式画像を登録
        const usedSeasonMap = new Map();
        if (Array.isArray(seasonsMeta) && seasonsMeta.length > 0) {
            seasonsMeta.forEach(sm => usedSeasonMap.set(sm.seasonNumber, sm));
        }
        entries.forEach(e => {
            const sn = e.seasonNumber || defaultSeasonNum;
            if (!usedSeasonMap.has(sn)) {
                usedSeasonMap.set(sn, { seasonNumber: sn, title: e.seasonTitle || `シーズン${sn}`, thumbUrl: e.seasonThumbUrl || '' });
            }
        });

        for (const [sn, sMeta] of usedSeasonMap.entries()) {
            let localSeasonThumb = null;
            if (sMeta.thumbUrl) {
                const sThumbPath = safeJoin(plAssetDir, `season_${sn}.jpg`);
                const saved = await saveRemoteThumbnailAsJpg(sMeta.thumbUrl, sThumbPath, null, null).catch(() => false);
                if (saved) localSeasonThumb = `/video/uploads/playlists/${playlistId}/season_${sn}.jpg`;
            }
            await new Promise(resolve => {
                db.upsertPlaylistSeasonPreservingThumb(
                    playlistId,
                    sn,
                    sMeta.title || `シーズン${sn}`,
                    localSeasonThumb,
                    () => resolve()
                );
            });
        }

        const seasonMaxPos = new Map();
        for (const sn of usedSeasonMap.keys()) {
            const maxPosRow = await new Promise(r => db.get("SELECT COALESCE(MAX(position), 0) as mp FROM playlist_videos WHERE playlist_id = ? AND COALESCE(season_number, 1) = ?", [playlistId, sn], (e, row) => r(row)));
            seasonMaxPos.set(sn, maxPosRow ? Number(maxPosRow.mp || 0) : 0);
        }

        const jobs = [];
        let skippedDuplicates = 0;
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const entrySeason = entry.seasonNumber || defaultSeasonNum;

            // 既に同じ source_url がDBにあれば重複DLをスキップし、プレイリスト未登録なら紐づけのみ実施
            const existingVid = await new Promise(r => db.get(
                "SELECT id FROM videos WHERE source_url = ? AND status != 'error' LIMIT 1",
                [entry.url],
                (e, row) => r(row)
            ));
            if (existingVid && existingVid.id) {
                skippedDuplicates++;
                const alreadyLinked = await new Promise(r => db.get("SELECT 1 FROM playlist_videos WHERE playlist_id = ? AND video_id = ?", [playlistId, existingVid.id], (e, row) => r(Boolean(row))));
                if (!alreadyLinked) {
                    const curPos = (seasonMaxPos.get(entrySeason) || 0) + 1;
                    seasonMaxPos.set(entrySeason, curPos);
                    await new Promise(resolve => db.run("INSERT OR REPLACE INTO playlist_videos (playlist_id, video_id, position, season_number) VALUES (?, ?, ?, ?)", [playlistId, existingVid.id, curPos, entrySeason], () => resolve()));
                }
                continue;
            }

            const curPos = (seasonMaxPos.get(entrySeason) || 0) + 1;
            seasonMaxPos.set(entrySeason, curPos);

            const vid = generateId();
            const outDir = safeJoin(__dirname, 'uploads', vid);
            initVideoDirs(outDir);
            const initTitle = entry.title || `${finalPlaylistTitle} #${i + 1}`;

            await new Promise(resolve => {
                db.run(
                    "INSERT INTO videos (id, title, visibility, allowed_users, uploader_id, status, transcode_mode, description, password, show_on_home, scheduled_at, category, tags, rating, source_url, created_at) VALUES (?, ?, ?, ?, ?, 'downloading', ?, ?, '', ?, NULL, ?, ?, ?, ?, ?)",
                    [vid, initTitle, actualVis, allowedUsersStr, userId, requestedMode, entry.description || description || '', showOnHome, category || 'movie', tagStr, rating || 'G', entry.url, db.formatLocalDateTime()],
                    () => resolve()
                );
            });
            await new Promise(resolve => {
                db.run(
                    "INSERT OR REPLACE INTO playlist_videos (playlist_id, video_id, position, season_number) VALUES (?, ?, ?, ?)",
                    [playlistId, vid, curPos, entrySeason],
                    () => resolve()
                );
            });

            const specialNorm = normalizeSpecialVideoUrl(entry.url);
            const trimmedUrl = specialNorm ? specialNorm.url : entry.url;
            const isYouTube = /youtube\.com|youtu\.be|ymusicapp\.com/i.test(trimmedUrl);
            const isAbema = /abema\.tv/i.test(trimmedUrl);
            const platform = isYouTube ? 'YouTube' : (isAbema ? 'ABEMA' : 'WEB');

            jobs.push({
                videoId: vid,
                rawTrimmedUrl: entry.url,
                trimmedUrl,
                platform,
                specialNorm,
                quality,
                customReferer: customReferer || rawUrl,
                title: entry.title || '',
                description: entry.description || description || '',
                officialThumbUrl: entry.thumbnail || '',
                tagStr,
                requestedMode,
                defaultTitle: initTitle,
                outputDir: outDir,
                aiAutoAnalyze: batchAiAutoAnalyze
            });
        }

        if (jobs.length === 0) {
            const reg0 = batchJobRegistry.get(batchId);
            if (reg0) {
                reg0.playlistId = playlistId;
                reg0.playlistTitle = finalPlaylistTitle;
                reg0.status = 'completed';
                reg0.total = 0;
                reg0.skippedDuplicates = skippedDuplicates;
            }
            return;
        }

        batchJobRegistry.set(batchId, {
            batchId,
            playlistId,
            playlistTitle: finalPlaylistTitle,
            sourceUrl: rawUrl,
            createdAt: Date.now(),
            status: 'running',
            cancelled: false,
            total: jobs.length,
            completed: 0,
            failed: 0,
            skipped: 0,
            skippedDuplicates,
            jobs
        });

        // グローバルダウンロードキューへ投入 (同時数制限 & 変換待ち/空き容量バックプレッシャー制御)
        jobs.forEach(job => enqueueGlobalDownload(job, batchId));
    } catch (err) {
        inFlightBatchUrls.delete(normBatchKey);
        const regErr = batchJobRegistry.get(batchId);
        if (regErr) {
            regErr.status = 'error';
            regErr.errorMsg = err.message;
        }
        console.error('[Batch DL Setup Error]:', err.message);
        logYtError('一括解析エラー', `${rawUrl}: ${err.message}`);
    }
    })();
}

// シリーズ・プレイリスト新着話数の差分同期 API
router.post('/api/playlists/:id/sync', requireAuth, async (req, res) => {
    try {
        const pl = await new Promise(r => db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (e, row) => r(row)));
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.user_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '同期権限がありません' });
        }
        const syncUrl = String((req.body && req.body.source_url) || pl.source_url || '').trim();
        if (!syncUrl || !/^https?:\/\/\S+/i.test(syncUrl)) {
            return res.status(400).json({ error: 'このプレイリストには同期元URLが設定されていません。URLを入力してください。' });
        }
        if (req.body && req.body.source_url && syncUrl !== pl.source_url) {
            db.run("UPDATE playlists SET source_url = ? WHERE id = ?", [syncUrl, pl.id]);
        }
        req.body = {
            ...(req.body || {}),
            url: syncUrl,
            target_playlist_id: pl.id,
            playlist_title: pl.title,
            visibility: pl.visibility || 'public',
            max_items: Number((req.body && req.body.max_items) || 200)
        };
        return handleBatchWebDownloadRequest(req, res);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

router.post('/api/yt-download-batch', requireUploader, handleBatchWebDownloadRequest);

router.post('/api/yt-download', requireUploader, async (req, res) => {
    if (req.body && (req.body.download_mode === 'batch' || req.body.batch === true)) {
        return handleBatchWebDownloadRequest(req, res);
    }

    const { url, quality, referer: customReferer, title, visibility, allowed_users, description, password, show_on_home, scheduled_at, category, rating, tags, transcode_mode } = req.body;
    if (!url || typeof url !== 'string' || !url.trim() || !/^https?:\/\/\S+/i.test(url.trim())) {
        logYtError('リクエスト不正', `無効なURLが指定されました: ${String(url || '').slice(0, 120)}`);
        return res.status(400).json({ error: '有効な動画URL（https://...）を入力してください。ページのタイトルではなくURLを貼り付けてください。' });
    }
    const ssrfSingle = await validateSafeExternalUrl(url.trim());
    if (!ssrfSingle.ok) return res.status(400).json({ error: ssrfSingle.error });

    const rawTrimmedUrl = url.trim();
    const specialNorm = normalizeSpecialVideoUrl(rawTrimmedUrl);
    const trimmedUrl = specialNorm ? specialNorm.url : rawTrimmedUrl;

    const isYouTube = /youtube\.com|youtu\.be|ymusicapp\.com/i.test(trimmedUrl);
    const isTVer = /tver\.jp/i.test(trimmedUrl);
    const isAbema = /abema\.tv/i.test(trimmedUrl);
    const isNico = /nicovideo\.jp|nico\.ms/i.test(trimmedUrl);
    const isTwitter = /(^|\.)(x\.com|twitter\.com)$/i.test((() => { try { return new URL(trimmedUrl).hostname; } catch (e) { return ''; } })());
    const isDirectStreamUrl = /\.(m3u8|mpd|mp4|m4v|webm|mov|mkv|flv|ts)(\?|$|#)/i.test(trimmedUrl);

    let platform = 'WEB';
    if (isYouTube) platform = 'YouTube';
    else if (isTVer) platform = 'TVer';
    else if (isAbema) platform = 'ABEMA';
    else if (isNico) platform = 'ニコニコ動画';
    else if (isTwitter) platform = 'X(Twitter)';
    else if (specialNorm && specialNorm.note) platform = specialNorm.note;
    else if (isDirectStreamUrl) platform = 'HLS/Stream';

    const actualVis = ['public', 'unlisted', 'private', 'specific', 'friends', 'password'].includes(visibility) ? visibility : 'public';
    let showOnHome = (actualVis === 'public' || actualVis === 'friends')
        ? 1
        : ((actualVis === 'private' || actualVis === 'specific' || actualVis === 'unlisted')
            ? 0
            : ((show_on_home === '1' || show_on_home === 1 || show_on_home === true) ? 1 : 0));
    const schedAt = db.normalizeDateTimeValue(scheduled_at);
    const tagStr = Array.isArray(tags) ? tags.join(', ') : String(tags || '').trim();
    const allowedUsersStr = normalizeAllowedUsersInput(allowed_users);
    const hashedYtPass = password ? await hashVideoPassword(password) : '';
    const cleanRating = ['G', 'PG12', 'R15+', 'R18+'].includes(rating) ? rating : 'G';
    const requestedMode = (req.user && req.user.role === 'admin' && transcode_mode === 'ondemand')
        ? 'ondemand'
        : ((req.user && req.user.role === 'admin' && transcode_mode === 'pre')
            ? 'pre'
            : (sysSettings.ondemand_enabled === 1 ? 'ondemand' : 'pre'));

    const videoId = generateId();
    const outputDir = safeJoin(__dirname, 'uploads', videoId);
    initVideoDirs(outputDir);
    const defaultTitle = title && title.trim() ? title.trim() : `${platform}ダウンロード`;

    db.run(
        "INSERT INTO videos (id, title, visibility, allowed_users, uploader_id, status, transcode_mode, description, password, show_on_home, scheduled_at, category, tags, rating, source_url, created_at) VALUES (?, ?, ?, ?, ?, 'downloading', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [videoId, defaultTitle, actualVis, allowedUsersStr, req.user.id, requestedMode, description || '', hashedYtPass, showOnHome, schedAt, category || 'movie', tagStr, cleanRating, rawTrimmedUrl, db.formatLocalDateTime()]
    );

    res.json({ message: `${platform}からのダウンロードをキューに追加しました`, videoId, transcode_mode: requestedMode });

    enqueueGlobalDownload({
        videoId,
        rawTrimmedUrl,
        trimmedUrl,
        platform,
        specialNorm,
        quality,
        customReferer,
        title,
        description,
        tagStr,
        requestedMode,
        defaultTitle,
        outputDir,
        aiAutoAnalyze: shouldRunUploadAiAnalyze(req)
    });
});

function normalizeAllowedUsersInput(raw) {
    if (!raw) return '';
    if (Array.isArray(raw)) {
        return JSON.stringify(raw.map(x => String(x).trim()).filter(Boolean));
    }
    const str = String(raw).trim();
    if (!str) return '';
    if (str.startsWith('[')) {
        try {
            const arr = JSON.parse(str);
            if (Array.isArray(arr)) return JSON.stringify(arr.map(x => String(x).trim()).filter(Boolean));
        } catch (e) {}
    }
    return JSON.stringify(str.split(',').map(s => s.trim()).filter(Boolean));
}

function parseAllowedUsers(allowedUsersStr) {
    if (!allowedUsersStr) return [];
    const str = String(allowedUsersStr).trim();
    if (!str) return [];
    if (str.startsWith('[')) {
        try {
            const arr = JSON.parse(str);
            if (Array.isArray(arr)) return arr.map(x => String(x).trim().toLowerCase()).filter(Boolean);
        } catch (e) {}
    }
    return str.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function canUserAccessVideo(video, user, providedPass = '') {
    if (!video) return false;
    if (user && (Number(video.uploader_id) === Number(user.id) || user.role === 'admin')) return true;
    if (video.visibility === 'private') return false;
    if (video.visibility === 'friends') {
        if (!user || !user.id) return false;
        if (!friendsPresenceManager || !friendsPresenceManager.areUsersFriendsSync(video.uploader_id, user.id)) {
            return false;
        }
    }
    if (video.visibility === 'specific') {
        if (!user) return false;
        const allowed = parseAllowedUsers(video.allowed_users);
        const uidStr = String(user.id).toLowerCase();
        const unameStr = user.username ? String(user.username).toLowerCase() : '';
        if (!allowed.includes(uidStr) && !(unameStr && allowed.includes(unameStr))) {
            return false;
        }
    }
    if (video.password && String(video.password).trim() !== '') {
        if (!providedPass || providedPass !== video.password) return false;
    }
    return true;
}

// ユーザー検索 API (特定ユーザー限定共有の相手選択用)
router.get('/api/users/search', requireAuth, (req, res) => {
    const rawQ = req.query.q ? String(req.query.q).trim() : '';
    const q = rawQ ? `%${rawQ}%` : '%';
    db.all(
        "SELECT id, username, display_name, icon, role FROM users WHERE username LIKE ? OR display_name LIKE ? ORDER BY display_name ASC LIMIT 25",
        [q, q],
        (err, rows) => res.json(rows || [])
    );
});

// 検索サジェスト
router.get('/api/search/suggestions', (req, res) => {
    const search = req.query.q ? `%${req.query.q}%` : '';
    if (!search) return res.json([]);

    const privacyClause = req.user && req.user.role === 'admin'
        ? ''
        : req.user
            ? `AND (v.visibility = 'public' OR v.visibility = 'specific' OR v.visibility = 'friends' OR v.uploader_id = ${parseInt(req.user.id)})`
            : `AND v.visibility = 'public'`;

    const nowLocal = db.formatLocalDateTime();
    const query = `
        SELECT v.id, v.title, v.visibility, v.allowed_users, v.uploader_id, v.thumbnail, v.category 
        FROM videos v
        WHERE v.status = 'ready' AND v.title LIKE ?
          AND (v.scheduled_at IS NULL OR v.scheduled_at <= ?)
          ${privacyClause}
        ORDER BY v.views DESC LIMIT 20
    `;
    db.all(query, [search, nowLocal], (err, videos) => {
        const filtered = (videos || []).filter(v => {
            if (v.visibility === 'specific' || v.visibility === 'friends') return canUserAccessVideo(v, req.user, '');
            return true;
        }).slice(0, 10);
        res.json(filtered);
    });
});

// 統合検索 API (動画・チャンネル・プレイリスト・ライブ)
router.get('/api/search', async (req, res) => {
    const rawQ = req.query.q ? String(req.query.q).trim() : '';
    const q = rawQ ? `%${rawQ}%` : '%';
    const type = req.query.type || 'all'; // all, video, channel, playlist, live
    const sort = req.query.sort || 'relevance'; // relevance, newest, views, duration
    const category = req.query.category || 'all';
    const duration = req.query.duration || 'all'; // short (< 240s), medium (240s-1200s), long (> 1200s)
    const dateFilter = req.query.date || 'all'; // today, week, month, year

    const result = {
        query: rawQ,
        type,
        sort,
        videos: [],
        channels: [],
        playlists: [],
        lives: [],
        total: 0
    };

    try {
        const isAdmin = req.user && req.user.role === 'admin';
        const userId = req.user ? req.user.id : null;

        // 1. ライブ検索 (type === 'all' または 'live') — stream_key / password は絶対に除外
        if (type === 'all' || type === 'live') {
            await new Promise((resolve) => {
                let liveQ = `
                    SELECT ${SAFE_LIVE_COLUMNS}, u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                    FROM live_streams ls
                    LEFT JOIN users u ON ls.uploader_id = u.id
                    WHERE ls.is_live = 1
                      AND (ls.visibility IN ('public', 'password') OR ls.visibility IS NULL OR ? = 1 OR ls.uploader_id = ?)
                `;
                const params = [isAdmin ? 1 : 0, userId || -1];
                if (rawQ) {
                    liveQ += ` AND (ls.title LIKE ? OR ls.description LIKE ? OR u.display_name LIKE ? OR u.username LIKE ?)`;
                    params.push(q, q, q, q);
                }
                liveQ += ` ORDER BY ls.viewer_count DESC, ls.started_at DESC`;
                db.all(liveQ, params, (err, rows) => {
                    result.lives = (rows || []).map(r => ({ ...r, has_password: Boolean(r.has_password) }));
                    resolve();
                });
            });
        }

        // 2. チャンネル検索 (type === 'all' または 'channel') — 非公開/リンク限定/検索非表示チャンネルを除外
        if (type === 'all' || type === 'channel') {
            await new Promise((resolve) => {
                let chanQ = `
                    SELECT u.id, u.username, u.display_name, u.description, u.icon, u.background,
                           u.channel_visibility, u.channel_privacy_json,
                           (SELECT COUNT(*) FROM subscriptions s WHERE s.channel_id = u.id) as subscriber_count,
                           (SELECT COUNT(*) FROM videos v WHERE v.uploader_id = u.id AND v.status = 'ready' AND v.visibility = 'public') as video_count,
                           (SELECT COUNT(*) FROM live_streams ls WHERE ls.uploader_id = u.id AND ls.is_live = 1) as is_live
                    FROM users u
                `;
                const params = [];
                if (rawQ) {
                    chanQ += ` WHERE (u.username LIKE ? OR u.display_name LIKE ? OR u.description LIKE ?)`;
                    params.push(q, q, q);
                }
                chanQ += ` ORDER BY subscriber_count DESC, video_count DESC LIMIT 40`;
                db.all(chanQ, params, (err, rows) => {
                    if (err) {
                        // 旧DBスキーマフォールバック
                        let fbQ = `
                            SELECT u.id, u.username, u.display_name, u.description, u.icon, u.background,
                                   (SELECT COUNT(*) FROM subscriptions s WHERE s.channel_id = u.id) as subscriber_count,
                                   (SELECT COUNT(*) FROM videos v WHERE v.uploader_id = u.id AND v.status = 'ready' AND v.visibility = 'public') as video_count,
                                   (SELECT COUNT(*) FROM live_streams ls WHERE ls.uploader_id = u.id AND ls.is_live = 1) as is_live
                            FROM users u
                        `;
                        if (rawQ) fbQ += ` WHERE (u.username LIKE ? OR u.display_name LIKE ? OR u.description LIKE ?)`;
                        fbQ += ` ORDER BY subscriber_count DESC, video_count DESC LIMIT 20`;
                        return db.all(fbQ, params, (e2, r2) => { result.channels = r2 || []; resolve(); });
                    }
                    result.channels = (rows || []).filter(ch => {
                        const isSelf = userId && Number(ch.id) === Number(userId);
                        if (isAdmin || isSelf) return true;
                        const priv = resolveChannelPrivacy(ch);
                        return priv.visibility !== 'private' && priv.visibility !== 'unlisted' && priv.searchable;
                    }).map(ch => {
                        const priv = resolveChannelPrivacy(ch);
                        const isSelf = userId && Number(ch.id) === Number(userId);
                        const out = { ...ch };
                        delete out.channel_privacy_json;
                        if (!isAdmin && !isSelf) {
                            if (!priv.show_subscribers) out.subscriber_count = null;
                            if (!priv.show_about) out.description = '';
                            if (!priv.show_lives) out.is_live = 0;
                        }
                        return out;
                    }).slice(0, 20);
                    resolve();
                });
            });
        }

        // 3. プレイリスト検索 (type === 'all' または 'playlist')
        if (type === 'all' || type === 'playlist') {
            await new Promise((resolve) => {
                let plQ = `
                    SELECT p.*, u.display_name as uploader_name, u.icon as uploader_icon,
                           (SELECT COUNT(*) FROM playlist_videos pv WHERE pv.playlist_id = p.id) as video_count,
                           (SELECT v.thumbnail FROM videos v JOIN playlist_videos pv2 ON v.id = pv2.video_id WHERE pv2.playlist_id = p.id ORDER BY pv2.position ASC LIMIT 1) as first_thumbnail,
                           (SELECT v.id FROM videos v JOIN playlist_videos pv3 ON v.id = pv3.video_id WHERE pv3.playlist_id = p.id ORDER BY pv3.position ASC LIMIT 1) as first_video_id
                    FROM playlists p
                    LEFT JOIN users u ON p.user_id = u.id
                    WHERE (p.visibility = 'public' OR p.visibility IS NULL OR p.user_id = ?)
                `;
                const params = [userId ? Number(userId) : -1];
                if (rawQ) {
                    plQ += ` AND (p.title LIKE ? OR u.display_name LIKE ?)`;
                    params.push(q, q);
                }
                plQ += ` ORDER BY video_count DESC, p.created_at DESC LIMIT 30`;
                db.all(plQ, params, (err, rows) => {
                    result.playlists = rows || [];
                    resolve();
                });
            });
        }

        // 4. 動画検索 (type === 'all' または 'video')
        if (type === 'all' || type === 'video') {
            await new Promise((resolve) => {
                let vQuery = `
                    SELECT v.id, v.title, v.visibility, v.allowed_users, v.show_on_home, v.status, v.uploader_id, v.thumbnail, v.views,
                           v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.is_featured, v.description,
                           u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                    FROM videos v
                    LEFT JOIN users u ON v.uploader_id = u.id
                    WHERE v.status = 'ready'
                `;
                const vParams = [];

                // 公開制御
                if (isAdmin) {
                    // 全閲覧
                } else if (userId) {
                    vQuery += ` AND (v.visibility = 'public' OR v.visibility = 'specific' OR v.visibility = 'friends' OR v.uploader_id = ?)`;
                    vParams.push(userId);
                } else {
                    vQuery += ` AND v.visibility = 'public'`;
                }

                // 予約公開判定
                vQuery += ` AND (v.scheduled_at IS NULL OR v.scheduled_at <= ?)`;
                vParams.push(db.formatLocalDateTime());

                // キーワード
                if (rawQ) {
                    vQuery += ` AND (v.title LIKE ? OR v.tags LIKE ? OR v.description LIKE ? OR u.display_name LIKE ?)`;
                    vParams.push(q, q, q, q);
                }

                // カテゴリ
                if (category && category !== 'all') {
                    vQuery += ` AND v.category = ?`;
                    vParams.push(category);
                }

                // 長さフィルター
                if (duration === 'short') {
                    vQuery += ` AND v.duration > 0 AND v.duration < 240`;
                } else if (duration === 'medium') {
                    vQuery += ` AND v.duration >= 240 AND v.duration <= 1200`;
                } else if (duration === 'long') {
                    vQuery += ` AND v.duration > 1200`;
                }

                // 日付フィルター
                const dateFilterDays = { today: 1, week: 7, month: 30, year: 365 }[dateFilter];
                if (dateFilterDays) {
                    vQuery += ` AND v.created_at >= ?`;
                    vParams.push(db.formatLocalDateTime(new Date(Date.now() - dateFilterDays * 86400 * 1000)));
                }

                // ソート
                if (sort === 'newest') {
                    vQuery += ` ORDER BY v.created_at DESC, v.id DESC`;
                } else if (sort === 'views') {
                    vQuery += ` ORDER BY v.views DESC, v.created_at DESC`;
                } else if (sort === 'duration') {
                    vQuery += ` ORDER BY v.duration DESC`;
                } else {
                    // relevance: キーワード一致度優先
                    if (rawQ) {
                        vQuery += ` ORDER BY (CASE WHEN v.title LIKE ? THEN 1 ELSE 2 END) ASC, v.views DESC, v.created_at DESC`;
                        vParams.push(q);
                    } else {
                        vQuery += ` ORDER BY v.views DESC, v.created_at DESC`;
                    }
                }

                vQuery += ` LIMIT 60`;

                db.all(vQuery, vParams, (err, rows) => {
                    const effMax = getEffectiveMaxRating(req, req.query.maxRating);
                    result.videos = (rows || []).filter(v => {
                        if (!isAllowedByMaxRating(v.rating, effMax)) return false;
                        if (v.visibility === 'specific' || v.visibility === 'friends') return canUserAccessVideo(v, req.user, '');
                        return true;
                    });
                    resolve();
                });
            });
        }

        result.total = result.videos.length + result.channels.length + result.playlists.length + result.lives.length;
        res.json(result);
    } catch (e) {
        console.error('Search API error:', e);
        res.status(500).json({ error: 'Search failed', message: e.message });
    }
});

// ==========================================
// 高速化 API: ホーム一括ブートストラップ & FTS5 検索サジェスト & プレイリスト定期自動同期
// ==========================================
const RATING_RANK = { 'G': 1, 'PG12': 2, 'PG-12': 2, 'R15': 3, 'R15+': 3, 'R18': 4, 'R18+': 4 };
function isAllowedByMaxRating(videoRating, maxRating) {
    if (!maxRating || maxRating === 'all') return true;
    const maxR = RATING_RANK[String(maxRating).toUpperCase()] || 4;
    const vidR = RATING_RANK[String(videoRating || 'G').toUpperCase()] || 1;
    return vidR <= maxR;
}
function getEffectiveMaxRating(req, queryMaxRating) {
    const q = String(queryMaxRating || 'all');
    const prof = req && req.activeProfile;
    const pMax = prof ? (prof.is_kids ? 'G' : String(prof.max_rating || 'all')) : 'all';
    if (pMax === 'all') return q;
    if (q === 'all') return pMax;
    const pRank = RATING_RANK[pMax.toUpperCase()] || 4;
    const qRank = RATING_RANK[q.toUpperCase()] || 4;
    return pRank <= qRank ? pMax : q;
}

router.get('/api/home-bootstrap', async (req, res) => {
    try {
        const maxRating = getEffectiveMaxRating(req, req.query.maxRating);
        const isAdmin = req.user && req.user.role === 'admin';
        const now = new Date();

        const [allRows, playlists, liveStreams] = await Promise.all([
            new Promise(r => db.all(`
                SELECT v.id, v.title, v.visibility, v.allowed_users, v.show_on_home, v.status, v.uploader_id,
                       v.thumbnail, v.views, v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.is_featured,
                       u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                FROM videos v
                LEFT JOIN users u ON v.uploader_id = u.id
                WHERE v.status != 'error'
                ORDER BY v.created_at DESC, v.id DESC
                LIMIT 250
            `, [], (e, rows) => r(rows || []))),
            new Promise(r => db.all(`
                SELECT p.id, p.title, p.visibility, p.user_id, p.created_at, p.thumbnail, p.source_url, p.auto_sync_interval_hours,
                       u.display_name as uploader_name, u.icon as uploader_icon,
                       (SELECT COUNT(*) FROM playlist_videos pv JOIN videos v0 ON v0.id = pv.video_id WHERE pv.playlist_id = p.id) as video_count,
                       (SELECT COUNT(DISTINCT COALESCE(pv_s.season_number, 1)) FROM playlist_videos pv_s JOIN videos v_s ON v_s.id = pv_s.video_id WHERE pv_s.playlist_id = p.id) as season_count,
                       (SELECT v.thumbnail FROM videos v JOIN playlist_videos pv2 ON v.id = pv2.video_id WHERE pv2.playlist_id = p.id ORDER BY COALESCE(pv2.season_number, 1) ASC, pv2.position ASC LIMIT 1) as first_thumbnail,
                       (SELECT v.id FROM videos v JOIN playlist_videos pv3 ON v.id = pv3.video_id WHERE pv3.playlist_id = p.id ORDER BY COALESCE(pv3.season_number, 1) ASC, pv3.position ASC LIMIT 1) as first_video_id
                FROM playlists p
                LEFT JOIN users u ON p.user_id = u.id
                ${!req.user ? "WHERE p.visibility = 'public' OR p.visibility IS NULL" : (isAdmin ? '' : 'WHERE p.visibility = \'public\' OR p.visibility IS NULL OR p.user_id = ?')}
                ORDER BY p.created_at DESC
                LIMIT 40
            `, (!req.user || isAdmin) ? [] : [req.user.id], (e, rows) => r(rows || []))),
            new Promise(r => db.all(`
                SELECT ls.id, ls.title, ls.thumbnail, ls.is_live, ls.viewer_count, ls.scheduled_at, ls.visibility,
                       u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                FROM live_streams ls
                LEFT JOIN users u ON ls.uploader_id = u.id
                WHERE (ls.is_live = 1 OR (ls.scheduled_at IS NOT NULL AND ls.scheduled_at > ?))
                  AND (ls.visibility = 'public' OR ls.visibility IS NULL)
                ORDER BY ls.is_live DESC, ls.scheduled_at ASC
            `, [db.formatLocalDateTime()], (e, rows) => r(rows || [])))
        ]);

        const visibleVideos = allRows.filter(v => {
            if (!isAllowedByMaxRating(v.rating, maxRating)) return false;
            const isOwner = req.user && v.uploader_id === req.user.id;
            if (isAdmin || isOwner) return true;
            if (v.visibility === 'private') return false;
            if ((v.visibility === 'specific' || v.visibility === 'friends') && !canUserAccessVideo(v, req.user, '')) return false;
            if (v.scheduled_at && new Date(String(v.scheduled_at).replace(' ', 'T')) > now) return false;
            if (v.status !== 'ready') return false;
            if (v.visibility === 'public' || v.visibility === 'friends') return true;
            if (v.visibility !== 'specific' && v.show_on_home === 0) return false;
            return true;
        });

        const upcomingVideos = allRows.filter(v =>
            v.visibility === 'public' && v.scheduled_at && new Date(String(v.scheduled_at).replace(' ', 'T')) > now && isAllowedByMaxRating(v.rating, maxRating)
        ).slice(0, 12);

        const featured = visibleVideos
            .filter(v => v.status === 'ready' && v.visibility === 'public')
            .sort((a, b) => (Number(b.is_featured || 0) - Number(a.is_featured || 0)) || (Number(b.views || 0) - Number(a.views || 0)))
            .slice(0, 6);

        let watchlist = [];
        let history = [];
        let recommended = [];
        const progressMap = new Map();
        const likedIds = new Set();
        const dislikedIds = new Set();

        if (req.user) {
            const activePid = req.activeProfile ? req.activeProfile.id : 0;
            const [wlRows, histRows, allProgRows, likeRows] = await Promise.all([
                new Promise(r => db.all(`
                    SELECT v.id, v.title, v.thumbnail, v.duration, v.views, v.category, v.rating, v.created_at,
                           u.display_name as uploader_name, u.icon as uploader_icon
                    FROM profile_watchlist w
                    JOIN videos v ON w.video_id = v.id
                    LEFT JOIN users u ON v.uploader_id = u.id
                    WHERE w.user_id = ? AND w.profile_id = ? AND v.status = 'ready'
                    ORDER BY w.added_at DESC
                    LIMIT 20
                `, [req.user.id, activePid], (e, rows) => r(rows || []))),
                new Promise(r => db.all(`
                    SELECT vp.position, vp.updated_at as watched_at,
                           v.id, v.title, v.thumbnail, v.duration, v.views, v.category, v.tags, v.rating,
                           u.display_name as uploader_name, u.username as uploader_username,
                           pv.playlist_id, p.title as playlist_title, COALESCE(pv.season_number, 1) as season_number,
                           (SELECT COUNT(*) FROM playlist_videos pv2 JOIN videos v2 ON v2.id = pv2.video_id WHERE pv2.playlist_id = pv.playlist_id AND COALESCE(pv2.season_number, 1) = COALESCE(pv.season_number, 1)) as season_total_episodes,
                           (SELECT COUNT(*) FROM playlist_videos pv3 JOIN profile_video_progress vp3 ON vp3.video_id = pv3.video_id AND vp3.user_id = vp.user_id AND vp3.profile_id = vp.profile_id JOIN videos v3 ON v3.id = pv3.video_id WHERE pv3.playlist_id = pv.playlist_id AND COALESCE(pv3.season_number, 1) = COALESCE(pv.season_number, 1) AND (v3.duration > 0 AND vp3.position >= (v3.duration - 25))) as season_watched_episodes
                    FROM profile_video_progress vp
                    JOIN videos v ON vp.video_id = v.id
                    LEFT JOIN users u ON v.uploader_id = u.id
                    LEFT JOIN playlist_videos pv ON pv.video_id = v.id
                    LEFT JOIN playlists p ON p.id = pv.playlist_id
                    WHERE vp.user_id = ? AND vp.profile_id = ? AND vp.position > 3
                    ORDER BY vp.updated_at DESC
                    LIMIT 40
                `, [req.user.id, activePid], (e, rows) => r(rows || []))),
                new Promise(r => db.all(
                    "SELECT video_id, position FROM profile_video_progress WHERE user_id = ? AND profile_id = ? AND position > 2",
                    [req.user.id, activePid],
                    (e, rows) => r(rows || [])
                )),
                new Promise(r => db.all(
                    "SELECT video_id, type FROM video_likes WHERE user_id = ?",
                    [req.user.id],
                    (e, rows) => r(rows || [])
                ))
            ]);
            for (const pr of allProgRows) {
                progressMap.set(String(pr.video_id), Number(pr.position) || 0);
            }
            for (const lk of likeRows) {
                if (lk.type === 'like') likedIds.add(String(lk.video_id));
                else if (lk.type === 'dislike') dislikedIds.add(String(lk.video_id));
            }
            watchlist = wlRows.filter(v => isAllowedByMaxRating(v.rating, maxRating));

            const seenV = new Set(), seenPl = new Set();
            const prefCats = new Map(), prefTags = new Map(), prefUploaders = new Map();
            for (const r of histRows) {
                if (seenV.has(r.id)) continue;
                seenV.add(r.id);
                const weight = likedIds.has(String(r.id)) ? 2.2 : 1.0;
                if (r.category) prefCats.set(r.category, (prefCats.get(r.category) || 0) + 2 * weight);
                if (r.uploader_name) prefUploaders.set(r.uploader_name, (prefUploaders.get(r.uploader_name) || 0) + 1.5 * weight);
                String(r.tags || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean).forEach(t => prefTags.set(t, (prefTags.get(t) || 0) + 1.5 * weight));
                const isComp = r.duration > 0 && r.position >= (r.duration - 15);
                if (!isAllowedByMaxRating(r.rating, maxRating)) continue;
                if (r.playlist_id) {
                    if (seenPl.has(r.playlist_id)) continue;
                    seenPl.add(r.playlist_id);
                    history.push({ ...r, is_completed: isComp });
                } else if (!isComp) {
                    history.push({ ...r, is_completed: false });
                }
            }

            // パーソナライズおすすめスコアリング（履歴・高評価・タグ・カテゴリ・新着度・適度な新鮮さ）
            const nowMs = Date.now();
            const scored = visibleVideos
                .filter(v => v.status === 'ready' && !dislikedIds.has(String(v.id)))
                .map(v => {
                    const pos = progressMap.get(String(v.id)) || 0;
                    const dur = Number(v.duration || 0);
                    const isCompleted = dur > 0 && pos >= Math.max(dur - 20, dur * 0.9);
                    let score = (prefCats.get(v.category) || 0) * 3.0;
                    score += (prefUploaders.get(v.uploader_name) || 0) * 1.8;
                    String(v.tags || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean).forEach(t => {
                        score += (prefTags.get(t) || 0) * 4.5;
                    });
                    if (v.is_featured) score += 4.0;
                    score += Math.min(6, Math.log10((Number(v.views) || 0) + 1) * 2.2);
                    const createdMs = v.created_at ? new Date(String(v.created_at).replace(' ', 'T')).getTime() : 0;
                    if (createdMs && !isNaN(createdMs)) {
                        const ageDays = Math.max(0, (nowMs - createdMs) / 86400000);
                        score += Math.max(0, 4.5 - ageDays * 0.12);
                    }
                    // 未視聴を優遇し、完走済みは下げる（音楽・BGMは再視聴可なので下げ幅を抑える）
                    if (isCompleted) score -= (v.category === 'music' ? 2.5 : 10);
                    else if (pos > 10) score += 2.0; // 視聴途中
                    // 毎回完全に固定にならないよう微小な鮮度ジッターを加味
                    score += Math.random() * 2.8;
                    return { v, score, isCompleted };
                })
                .sort((a, b) => b.score - a.score);

            // 多様性を確保しつつ上位18件を抽出（未視聴優先）
            const unwatchedPool = scored.filter(x => !x.isCompleted);
            const pool = unwatchedPool.length >= 6 ? unwatchedPool : scored;
            recommended = pool.slice(0, 18).map(x => x.v);
        } else {
            const nowMs = Date.now();
            recommended = visibleVideos
                .filter(v => v.status === 'ready')
                .map(v => {
                    let score = (v.is_featured ? 6 : 0) + Math.min(8, Math.log10((Number(v.views) || 0) + 1) * 2.6);
                    const createdMs = v.created_at ? new Date(String(v.created_at).replace(' ', 'T')).getTime() : 0;
                    if (createdMs && !isNaN(createdMs)) {
                        const ageDays = Math.max(0, (nowMs - createdMs) / 86400000);
                        score += Math.max(0, 5 - ageDays * 0.15);
                    }
                    score += Math.random() * 3.0;
                    return { v, score };
                })
                .sort((a, b) => b.score - a.score)
                .slice(0, 18)
                .map(x => x.v);
        }

        // 全動画に視聴進捗 (progress_sec / progress_ratio / is_watched) を付与
        const attachProgress = (list) => (list || []).map(item => {
            const pos = progressMap.get(String(item.id)) || 0;
            const dur = Number(item.duration || 0);
            const ratio = (dur > 0 && pos > 0) ? Math.min(1, Math.max(0, pos / dur)) : 0;
            const isWatched = dur > 0 && pos >= Math.max(dur - 20, dur * 0.9);
            return { ...item, progress_sec: pos, progress_ratio: ratio, is_watched: isWatched };
        });

        // ヒーローカルーセル用: パーソナライズおすすめ上位6件（カテゴリ多様性を保ちつつ未視聴を優先）
        const heroCandidates = recommended.length > 0 ? recommended : featured;
        const heroPicked = [];
        const heroSeen = new Set();
        const catCount = new Map();
        for (const cand of heroCandidates) {
            if (heroPicked.length >= 6) break;
            if (heroSeen.has(cand.id)) continue;
            const cat = cand.category || 'movie';
            if ((catCount.get(cat) || 0) >= 3 && heroCandidates.length > 8) continue;
            heroSeen.add(cand.id);
            catCount.set(cat, (catCount.get(cat) || 0) + 1);
            heroPicked.push(cand);
        }
        for (const cand of [...heroCandidates, ...featured, ...visibleVideos]) {
            if (heroPicked.length >= 6) break;
            if (!heroSeen.has(cand.id) && cand.status === 'ready') {
                heroSeen.add(cand.id);
                heroPicked.push(cand);
            }
        }

        res.setHeader('Cache-Control', 'private, no-store');
        res.json({
            active_profile: req.activeProfile || null,
            effective_max_rating: maxRating,
            hero: attachProgress(heroPicked),
            featured: attachProgress(featured),
            videos: attachProgress(visibleVideos.slice(0, 120)),
            playlists,
            liveStreams: liveStreams.filter(l => l.is_live === 1),
            upcomingLives: liveStreams.filter(l => l.is_live !== 1),
            upcomingVideos,
            watchlist: attachProgress(watchlist),
            history: history.slice(0, 15),
            recommended: attachProgress(recommended)
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// FTS5 高速全文検索サジェスト API
router.get('/api/search/suggest', (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q || q.length < 1) return res.json([]);
    const maxRating = getEffectiveMaxRating(req, req.query.maxRating);

    const finish = (rows) => {
        const filtered = (rows || []).filter(r => isAllowedByMaxRating(r.rating, maxRating)).slice(0, 8);
        res.json(filtered);
    };

    if (db.isMySQL && db.fulltextNgramAvailable && q.length >= 2) {
        const ftQ = q.replace(/[+\-><()~*"@]+/g, ' ').trim();
        if (ftQ) {
            return db.all(`
                SELECT id, title, thumbnail, category, rating, views
                FROM videos
                WHERE MATCH(title, tags, description) AGAINST(? IN BOOLEAN MODE)
                  AND status = 'ready' AND visibility = 'public'
                ORDER BY views DESC
                LIMIT 12
            `, [ftQ], (err, rows) => {
                if (!err && rows && rows.length > 0) return finish(rows);
                const like = `%${q}%`;
                db.all("SELECT id, title, thumbnail, category, rating, views FROM videos WHERE status = 'ready' AND visibility = 'public' AND (title LIKE ? OR tags LIKE ?) ORDER BY views DESC LIMIT 12", [like, like], (e2, r2) => finish(r2));
            });
        }
    }
    if (!db.isMySQL && fts5Available) {
        const ftsQ = q.replace(/["'*^()\-:]/g, ' ').trim().split(/\s+/).filter(Boolean).map(w => `"${w}"*`).join(' ');
        if (ftsQ) {
            return db.all(`
                SELECT v.id, v.title, v.thumbnail, v.category, v.rating, v.views
                FROM videos_fts f
                JOIN videos v ON v.id = f.video_id
                WHERE videos_fts MATCH ? AND v.status = 'ready' AND v.visibility = 'public'
                ORDER BY v.views DESC
                LIMIT 12
            `, [ftsQ], (err, rows) => {
                if (!err && rows && rows.length > 0) return finish(rows);
                const like = `%${q}%`;
                db.all("SELECT id, title, thumbnail, category, rating, views FROM videos WHERE status = 'ready' AND visibility = 'public' AND (title LIKE ? OR tags LIKE ?) ORDER BY views DESC LIMIT 12", [like, like], (e2, r2) => finish(r2));
            });
        }
    }
    const like = `%${q}%`;
    db.all("SELECT id, title, thumbnail, category, rating, views FROM videos WHERE status = 'ready' AND visibility = 'public' AND (title LIKE ? OR tags LIKE ?) ORDER BY views DESC LIMIT 12", [like, like], (e, rows) => finish(rows));
});

// プレイリスト定期自動同期設定 API & 毎時スケジューラ
router.put('/api/playlists/:id/auto-sync', requireAuth, async (req, res) => {
    db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], async (err, pl) => {
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.user_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
        const hours = Math.max(0, Math.min(720, parseInt(req.body.interval_hours, 10) || 0));
        const srcUrl = req.body.source_url !== undefined ? String(req.body.source_url || '').trim() : (pl.source_url || '');
        if (srcUrl) {
            const ssrf = await validateSafeExternalUrl(srcUrl);
            if (!ssrf.ok) return res.status(400).json({ error: ssrf.error || '同期元URLが許可されていません' });
        }
        db.run("UPDATE playlists SET auto_sync_interval_hours = ?, source_url = ? WHERE id = ?", [hours, srcUrl, pl.id], () => {
            recordAuditLog(req, 'playlist_auto_sync_updated', pl.id, `hours=${hours}`);
            res.json({ message: hours > 0 ? `自動同期を ${hours}時間ごと に設定しました` : '自動同期をOFFにしました', interval_hours: hours, source_url: srcUrl });
        });
    });
});

setInterval(async () => {
    try {
        const candidates = await new Promise(r => db.all(`
            SELECT * FROM playlists
            WHERE COALESCE(auto_sync_interval_hours, 0) > 0
              AND source_url IS NOT NULL AND source_url != ''
        `, [], (e, rows) => r(rows || [])));
        const nowMs = Date.now();
        const due = candidates.filter(pl => {
            if (!pl.last_synced_at) return true;
            const lastMs = new Date(String(pl.last_synced_at).replace(' ', 'T')).getTime();
            if (isNaN(lastMs)) return true;
            return (nowMs - lastMs) >= Number(pl.auto_sync_interval_hours || 0) * 3600 * 1000;
        });
        for (const pl of due) {
            db.run("UPDATE playlists SET last_synced_at = ? WHERE id = ?", [db.formatLocalDateTime(), pl.id]);
            try {
                const owner = await new Promise(r => db.get("SELECT * FROM users WHERE id = ?", [pl.user_id], (e, u) => r(u)));
                if (!owner) continue;
                const fakeReq = {
                    user: owner,
                    ip: 'scheduler',
                    headers: {},
                    body: { url: pl.source_url, target_playlist_id: pl.id, playlist_title: pl.title, visibility: pl.visibility || 'public', max_items: 200 }
                };
                const fakeRes = {
                    status: () => fakeRes,
                    json: (data) => {
                        if (data && data.totalCount > 0) {
                            console.log(`[Auto-Sync] ${pl.title}: queued ${data.totalCount} new episode(s)`);
                            sendWebhookNotification('batch_done', `新着エピソード自動検知: ${pl.title}`, `${data.totalCount}本の新着話をダウンロードキューに追加しました`, 0x0ea5e9);
                        }
                    }
                };
                await handleBatchWebDownloadRequest(fakeReq, fakeRes);
            } catch (syncErr) {
                console.warn(`[Auto-Sync Warn] ${pl.id}:`, syncErr.message);
            }
        }
    } catch (e) {}
}, 30 * 60 * 1000);

// 動画一覧 API (ホーム画面 & 検索用 - FTS5 + レーティングフィルタ対応)
router.get('/api/videos', (req, res) => {
    const rawQ = req.query.q ? String(req.query.q).trim() : '';
    const isSearchQuery = rawQ !== '';
    const search = isSearchQuery ? `%${rawQ}%` : '';
    const category = req.query.category;
    const searchSql = isSearchQuery ? ' AND (v.title LIKE ? OR v.tags LIKE ? OR v.description LIKE ?)' : '';

    let query;
    let params;

    if (req.user && req.user.role === 'admin') {
        // 管理者: 全動画を閲覧可能
        query = `
            SELECT v.id, v.title, v.visibility, v.show_on_home, v.status, v.uploader_id, v.thumbnail, v.views,
                   v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.is_featured, v.description,
                   u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
            FROM videos v
            LEFT JOIN users u ON v.uploader_id = u.id
            WHERE v.status != 'error'${searchSql}
        `;
        params = isSearchQuery ? [search, search, search] : [];
    } else if (req.user) {
        // ログイン済みユーザー: 自分の動画 + 他人の公開動画 + 自分宛ての特定ユーザー共有動画
        if (isSearchQuery) {
            query = `
                SELECT v.id, v.title, v.visibility, v.allowed_users, v.show_on_home, v.status, v.uploader_id, v.thumbnail, v.views,
                       v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.is_featured, v.description,
                       u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                FROM videos v
                LEFT JOIN users u ON v.uploader_id = u.id
                WHERE v.status != 'error'
                  AND (v.title LIKE ? OR v.tags LIKE ? OR v.description LIKE ?)
                  AND (
                    v.uploader_id = ?
                    OR (
                      (v.visibility = 'public' OR v.visibility = 'specific' OR v.visibility = 'friends')
                      AND (v.scheduled_at IS NULL OR v.scheduled_at <= ?)
                    )
                  )
            `;
            params = [search, search, search, req.user.id, db.formatLocalDateTime()];
        } else {
            query = `
                SELECT v.id, v.title, v.visibility, v.allowed_users, v.show_on_home, v.status, v.uploader_id, v.thumbnail, v.views,
                       v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.is_featured, v.description,
                       u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                FROM videos v
                LEFT JOIN users u ON v.uploader_id = u.id
                WHERE v.status != 'error'
                  AND (
                    v.uploader_id = ?
                    OR (
                      (
                        v.visibility = 'public'
                        OR (v.visibility = 'password' AND v.show_on_home = 1)
                        OR v.visibility = 'specific'
                        OR v.visibility = 'friends'
                      )
                      AND (v.scheduled_at IS NULL OR v.scheduled_at <= ?)
                    )
                  )
            `;
            params = [req.user.id, db.formatLocalDateTime()];
        }
    } else {
        // 未ログインユーザー: 公開かつreadyかつ予約日超過のみ
        if (isSearchQuery) {
            query = `
                SELECT v.id, v.title, v.visibility, v.show_on_home, v.status, v.uploader_id, v.thumbnail, v.views,
                       v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.is_featured, v.description,
                       u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                FROM videos v
                LEFT JOIN users u ON v.uploader_id = u.id
                WHERE v.status = 'ready'
                  AND v.visibility = 'public'
                  AND (v.scheduled_at IS NULL OR v.scheduled_at <= ?)${searchSql}
            `;
            params = [db.formatLocalDateTime(), search, search, search];
        } else {
            // ホーム画面表示時は公開動画を表示 (パスワード保護は show_on_home=1 のみ)
            query = `
                SELECT v.id, v.title, v.visibility, v.show_on_home, v.status, v.uploader_id, v.thumbnail, v.views,
                       v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.is_featured, v.description,
                       u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                FROM videos v
                LEFT JOIN users u ON v.uploader_id = u.id
                WHERE v.status = 'ready'
                  AND (v.visibility = 'public' OR (v.visibility = 'password' AND v.show_on_home = 1))
                  AND (v.scheduled_at IS NULL OR v.scheduled_at <= ?)
            `;
            params = [db.formatLocalDateTime()];
        }
    }

    if (category && category !== 'all') {
        query += ` AND v.category = ?`;
        params.push(category);
    }
    query += ` ORDER BY v.created_at DESC, v.id DESC`;

    db.all(query, params, (err, videos) => {
        if (err || !videos) return res.status(500).json([]);

        const now = new Date();
        const filtered = videos.filter(v => {
            const isOwner = req.user && (v.uploader_id === req.user.id);
            const isAdmin = req.user && req.user.role === 'admin';
            if (isOwner || isAdmin) return true;

            // 他人の動画チェック:
            // 1. 非公開は絶対に除外
            if (v.visibility === 'private') return false;
            // 2. 特定ユーザー共有・フレンド限定は許可チェック
            if ((v.visibility === 'specific' || v.visibility === 'friends') && !canUserAccessVideo(v, req.user, '')) return false;
            // 3. 予約日時は現在以前であること
            if (v.scheduled_at && new Date(v.scheduled_at) > now) return false;
            // 4. ready であること
            if (v.status !== 'ready') return false;
            // 5. ホーム画面（検索なし）では公開(public)・特定共有(specific)・フレンド限定(friends)以外は show_on_home=1 のみ表示
            if (!isSearchQuery && v.visibility !== 'public' && v.visibility !== 'specific' && v.visibility !== 'friends' && v.show_on_home === 0) return false;

            return true;
        });
        const totalCount = filtered.length;
        res.setHeader('X-Total-Count', String(totalCount));
        const limitVal = parseInt(req.query.limit, 10);
        const offsetVal = Math.max(0, parseInt(req.query.offset, 10) || 0);
        if (!isNaN(limitVal) && limitVal > 0) {
            return res.json(filtered.slice(offsetVal, offsetVal + Math.min(500, limitVal)));
        }
        res.json(filtered);
    });
});

// ヒーローバナー用 フィーチャー動画 (Public かつ Ready のみ)
router.get('/api/featured', (req, res) => {
    const query = `
        SELECT v.*, u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
        FROM videos v
        LEFT JOIN users u ON v.uploader_id = u.id
        WHERE v.status = 'ready'
          AND v.visibility = 'public'
          AND (v.scheduled_at IS NULL OR v.scheduled_at <= ?)
        ORDER BY v.is_featured DESC, v.views DESC, v.created_at DESC
        LIMIT 6
    `;
    db.all(query, [db.formatLocalDateTime()], (err, rows) => res.json(rows || []));
});

async function verifyShareLinkAccess(videoId, shareToken, { increment = false } = {}) {
    const tok = String(shareToken || '').trim();
    if (!tok) return { valid: false };
    const sRow = await new Promise(r => db.get("SELECT * FROM share_links WHERE token = ? AND video_id = ?", [tok, videoId], (e, row) => r(row || null)));
    if (!sRow) return { valid: false };
    const expired = sRow.expires_at && new Date(sRow.expires_at).getTime() < Date.now();
    const maxed = sRow.max_views > 0 && sRow.views_used >= sRow.max_views;
    if (expired) return { valid: false, reason: 'expired', status: 410, error: 'この共有リンクは有効期限切れです' };
    if (maxed) return { valid: false, reason: 'maxed', status: 410, error: 'この共有リンクは視聴回数上限に達しました' };
    if (increment) {
        db.run("UPDATE share_links SET views_used = views_used + 1 WHERE token = ?", [tok]);
    }
    return { valid: true, row: sRow };
}

async function checkVideoReadAccess(req, videoOrId) {
    let video = videoOrId;
    if (typeof videoOrId === 'string') {
        if (!isSafeId(videoOrId)) return { ok: false, status: 400, error: 'Invalid video id' };
        video = await new Promise(r => db.get("SELECT id, visibility, allowed_users, uploader_id, password, status, scheduled_at, rating FROM videos WHERE id = ?", [videoOrId], (e, row) => r(row || null)));
    }
    if (!video) return { ok: false, status: 404, error: '動画が見つかりません' };
    const isOwnerOrAdmin = Boolean(req.user && (Number(video.uploader_id) === Number(req.user.id) || req.user.role === 'admin'));
    if (isOwnerOrAdmin) return { ok: true, isOwnerOrAdmin: true, video };

    const shareToken = String((req.query && req.query.share) || (req.body && req.body.share) || '').trim();
    if (shareToken) {
        const shareRes = await verifyShareLinkAccess(video.id, shareToken, { increment: false });
        if (shareRes.valid) return { ok: true, validShareLink: true, video };
        if (shareRes.status === 410) return { ok: false, status: 410, error: shareRes.error, video };
    }
    if (hasValidStreamCookieForVideo(req, video.id)) return { ok: true, validStreamCookie: true, video };

    if (video.visibility === 'private') return { ok: false, status: 403, error: 'この動画は非公開です', video };
    if (video.visibility === 'friends' && !canUserAccessVideo(video, req.user, '')) {
        return { ok: false, status: 403, error: 'この動画はフレンド限定公開です', video };
    }
    if (video.visibility === 'specific' && !canUserAccessVideo(video, req.user, '')) {
        return { ok: false, status: 403, error: 'アクセス権限がありません', video };
    }
    if (video.scheduled_at && new Date(String(video.scheduled_at).trim().replace(' ', 'T')).getTime() > Date.now()) {
        return { ok: false, status: 403, error: '公開前です', video };
    }
    if (video.password && String(video.password).trim() !== '') {
        const userPass = String(req.headers['x-password'] || (req.body && req.body.pwd) || (req.query && req.query.pwd) || '');
        const passKey = `${req.ip || 'ip'}_${video.id}`;
        const pRec = videoPassRateLimitMap.get(passKey);
        if (pRec && Date.now() < pRec.resetAt && pRec.count >= 15) {
            return { ok: false, status: 429, error: 'パスワード試行回数が上限に達しました', video };
        }
        const passOk = userPass ? await verifyVideoPassword(userPass, video.password) : false;
        if (!passOk) {
            if (userPass) {
                const cur = pRec && Date.now() < pRec.resetAt ? pRec : { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
                cur.count++;
                videoPassRateLimitMap.set(passKey, cur);
            }
            return { ok: false, status: 403, error: 'パスワード認証が必要です', video };
        }
    }
    return { ok: true, video };
}

// 高精度ハイブリッドおすすめ動画 API (視聴ページ右サイドバー用)
router.get('/api/videos/:id/recommendations', async (req, res) => {
    try {
        const videoId = String(req.params.id || '').trim();
        const activePlaylistId = String(req.query.list || '').trim();
        const limit = Math.max(6, Math.min(40, parseInt(req.query.limit, 10) || 24));
        const profileId = req.activeProfile ? Number(req.activeProfile.id) : 0;

        const currentVideo = await new Promise((resolve) => {
            db.get(`
                SELECT v.id, v.title, v.visibility, v.allowed_users, v.password, v.status, v.uploader_id, v.thumbnail,
                       v.views, v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.description,
                       u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                FROM videos v
                LEFT JOIN users u ON v.uploader_id = u.id
                WHERE v.id = ?
            `, [videoId], (err, row) => resolve(err ? null : row));
        });
        if (!currentVideo) return res.status(404).json({ items: [], chips: [] });

        const isAdmin = Boolean(req.user && req.user.role === 'admin');
        const access = await checkVideoReadAccess(req, currentVideo);
        if (!access.ok) {
            return res.status(access.status === 429 ? 429 : 403).json({ items: [], chips: [] });
        }

        // プロフィール視聴制限 (署名済みサーバー側 activeProfile を使用)
        const maxRating = req.activeProfile ? String(req.activeProfile.max_rating || 'all') : 'all';
        const isKidsProfile = Boolean(req.activeProfile && req.activeProfile.is_kids);
        const ratingRank = { 'G': 0, 'PG': 1, 'PG-12': 1, 'PG12': 1, 'R15+': 2, 'R-15': 2, 'R18+': 3, 'R-18': 3 };
        const maxRank = isKidsProfile ? 0 : (maxRating === 'all' ? 99 : (ratingRank[maxRating] ?? 99));

        const rawCandidates = await new Promise((resolve) => {
            db.all(`
                SELECT v.id, v.title, v.visibility, v.allowed_users, v.status, v.uploader_id, v.thumbnail,
                       v.views, v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.description,
                       u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
                FROM videos v
                LEFT JOIN users u ON v.uploader_id = u.id
                WHERE v.id != ? AND v.status IN ('ready', 'processing')
                ORDER BY v.created_at DESC
                LIMIT 1500
            `, [videoId], (err, rows) => resolve(err || !rows ? [] : rows));
        });

        const now = new Date();
        const accessibleCandidates = rawCandidates.filter(v => {
            const rRank = ratingRank[String(v.rating || 'G').toUpperCase()] ?? 0;
            if (rRank > maxRank) return false;
            const isOwner = Boolean(req.user && v.uploader_id === req.user.id);
            if (isAdmin || isOwner) return true;
            if (v.status !== 'ready') return false;
            if (v.visibility === 'private') return false;
            if ((v.visibility === 'specific' || v.visibility === 'friends') && !canUserAccessVideo(v, req.user, '')) return false;
            if (v.scheduled_at && new Date(v.scheduled_at) > now) return false;
            return true;
        });

        const result = await computeVideoRecommendations({
            db,
            currentVideo,
            candidates: accessibleCandidates,
            user: req.user || null,
            profileId,
            activePlaylistId,
            limit
        });
        res.json(result);
    } catch (e) {
        console.warn('[Recommendations Error]:', e.message);
        res.status(500).json({ items: [], chips: [], error: 'おすすめの取得に失敗しました' });
    }
});

// 単一動画詳細取得 (厳格な権限チェック)
router.get('/api/videos/:id', (req, res) => {
    const videoId = req.params.id;

    db.get("SELECT videos.*, users.display_name as uploader_name, users.username as uploader_username, users.icon as uploader_icon FROM videos LEFT JOIN users ON videos.uploader_id = users.id WHERE videos.id = ?", [videoId], async (err, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });

                const isOwnerOrAdmin = req.user && (video.uploader_id === req.user.id || req.user.role === 'admin');

        // 0. 期限付き・回数制限付きゲスト共有リンク (?share=TOKEN) チェック
        let validShareLink = null;
        const shareToken = String(req.query.share || '').trim();
        if (shareToken) {
            const sRow = await new Promise(r => db.get("SELECT * FROM share_links WHERE token = ? AND video_id = ?", [shareToken, videoId], (e, row) => r(row)));
            if (sRow) {
                const expired = sRow.expires_at && new Date(sRow.expires_at).getTime() < Date.now();
                const maxed = sRow.max_views > 0 && sRow.views_used >= sRow.max_views;
                if (!expired && !maxed) {
                    validShareLink = sRow;
                    db.run("UPDATE share_links SET views_used = views_used + 1 WHERE token = ?", [shareToken]);
                } else {
                    return res.status(410).json({ error: expired ? 'この共有リンクは有効期限切れです' : 'この共有リンクは視聴回数上限に達しました' });
                }
            }
        }

        // 1. 非公開 (private) & フレンド限定 (friends) & 特定ユーザー限定 (specific) 動画へのアクセス制御
        if (!validShareLink && video.visibility === 'private' && !isOwnerOrAdmin) {
            return res.status(403).json({ error: 'この動画は非公開です。視聴権限がありません。' });
        }
        if (!validShareLink && video.visibility === 'friends' && !isOwnerOrAdmin) {
            if (!canUserAccessVideo(video, req.user, '')) {
                return res.status(403).json({
                    error: 'この動画は投稿者のフレンド限定公開です。フレンド登録されているユーザーのみ視聴できます。',
                    requireAuthForSpecific: !req.user,
                    visibility: 'friends'
                });
            }
        }
        if (!validShareLink && video.visibility === 'specific' && !isOwnerOrAdmin) {
            const allowed = parseAllowedUsers(video.allowed_users);
            const uidStr = req.user ? String(req.user.id).toLowerCase() : '';
            const unameStr = (req.user && req.user.username) ? String(req.user.username).toLowerCase() : '';
            const isAllowed = req.user && (allowed.includes(uidStr) || (unameStr && allowed.includes(unameStr)));
            if (!isAllowed) {
                return res.status(403).json({
                    error: 'この動画は特定ユーザー限定公開です。許可されたユーザーのみ視聴できます。',
                    requireAuthForSpecific: !req.user,
                    visibility: 'specific'
                });
            }
        }

        // 1.5 アクティブプロフィールの年齢制限・キッズモードによる視聴制限
        const profMaxRating = getEffectiveMaxRating(req, 'all');
        if (!validShareLink && profMaxRating !== 'all' && !isAllowedByMaxRating(video.rating, profMaxRating)) {
            return res.status(403).json({
                error: `現在のプロフィール「${req.activeProfile ? req.activeProfile.name : ''}」の視聴制限 (${profMaxRating}) により、この作品 (${video.rating || '年齢制限'}) は再生できません。プロフィールを切り替えてください。`,
                blockedByProfile: true
            });
        }

        // 2. 予約公開のチェック
        const nowDate = new Date();
        const isScheduled = video.scheduled_at && new Date(String(video.scheduled_at).replace(' ', 'T')) > nowDate;
        if (isScheduled && !isOwnerOrAdmin) {
            return res.json({
                id: video.id,
                title: video.title,
                thumbnail: video.thumbnail,
                category: video.category,
                rating: video.rating,
                uploader_id: video.uploader_id,
                uploader_name: video.uploader_name,
                uploader_icon: video.uploader_icon,
                scheduled_at: video.scheduled_at,
                server_now_ms: nowDate.getTime(),
                is_scheduled: true,
                requireScheduled: true,
                message: `この動画は ${video.scheduled_at} に公開予定です。`
            });
        }

        // 3. パスワード保護のチェック (bcryptハッシュ & 旧平文両対応 + ブルートフォース制限)
        const userPass = req.headers['x-password'] || req.query.pwd;
        if (!validShareLink && video.password && video.password.trim() !== '' && !isOwnerOrAdmin) {
            const passKey = `${req.ip || 'ip'}_${videoId}`;
            const pRec = videoPassRateLimitMap.get(passKey);
            if (pRec && Date.now() < pRec.resetAt && pRec.count >= 15) {
                return res.status(429).json({ error: 'パスワード試行回数が上限に達しました。しばらく待ってからお試しください。', requirePassword: true });
            }
            const passOk = userPass ? await verifyVideoPassword(userPass, video.password) : false;
            if (!passOk) {
                if (userPass) {
                    const cur = pRec && Date.now() < pRec.resetAt ? pRec : { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
                    cur.count++;
                    videoPassRateLimitMap.set(passKey, cur);
                }
                return res.json({
                    id: video.id,
                    title: video.title,
                    thumbnail: video.thumbnail,
                    category: video.category,
                    rating: video.rating,
                    uploader_id: video.uploader_id,
                    uploader_name: video.uploader_name,
                    uploader_icon: video.uploader_icon,
                    requirePassword: true
                });
            }
        }
        // パスワードハッシュ/平文をレスポンスへ露出させない
        video.has_password = Boolean(video.password && video.password.trim() !== '');
        delete video.password;
        res.set('Cache-Control', 'no-store, private');
        const isPollOnly = String(req.query.poll || '') === '1' || req.headers['x-sc-metadata-only'] === '1';
        const clientMode = (req.headers['x-sc-client'] === 'native_app' || (req.body && req.body.clientMode === 'native_app')) ? 'native_app' : 'web';
        const deviceId = String(req.headers['x-sc-device-id'] || (req.body && req.body.deviceId) || '').trim().slice(0, 64);
        const stSession = isPollOnly ? null : createStreamSession(req, res, video.id, req.user ? req.user.id : 0, { clientMode, deviceId });
        if (stSession) {
            video.stream_token = stSession.stream_token;
            video.stream_sid = stSession.stream_sid;
            video.stream_nonce = stSession.stream_nonce;
        }

        // 4. 変換中 (pending / processing) の一般視聴者向け制御
        const isProcessing = (video.status === 'pending' || video.status === 'processing');
        if (isProcessing && !isOwnerOrAdmin) {
            return res.json({
                id: video.id,
                title: video.title,
                thumbnail: video.thumbnail,
                category: video.category,
                rating: video.rating,
                uploader_name: video.uploader_name,
                is_processing: true,
                requireProcessing: true,
                message: 'この動画は現在高画質変換中です。完了までしばらくお待ちください。'
            });
        }

        // 権限チェック通過後にビューカウント & 最終視聴日時更新
        db.run("UPDATE videos SET last_viewed_at = ? WHERE id = ?", [db.formatLocalDateTime(), videoId]);
        const identifier = req.user ? `user_${req.user.id}` : `ip_${req.ip || req.socket.remoteAddress}`;
        const nowTs = Date.now();
        if (!viewCache[videoId]) viewCache[videoId] = {};
        if (!viewCache[videoId][identifier] || (nowTs - viewCache[videoId][identifier]) > VIEW_COOLDOWN) {
            viewCache[videoId][identifier] = nowTs;
            db.run("UPDATE videos SET views = views + 1 WHERE id = ?", [videoId]);
            const today = getTodayString();
            db.incrementDailyView(today, videoId);
        }

        db.all("SELECT type, COUNT(*) as count FROM video_likes WHERE video_id = ? GROUP BY type", [video.id], (err, likesData) => {
            video.likes = 0; video.dislikes = 0;
            if (likesData) likesData.forEach(r => { if (r.type === 'like') video.likes = r.count; if (r.type === 'dislike') video.dislikes = r.count; });

            db.get("SELECT COUNT(*) as subs FROM subscriptions WHERE channel_id = ?", [video.uploader_id], (err, subData) => {
                video.subscribers = subData ? subData.subs : 0;

                // 変換ステータス詳細を付加 (投稿者/管理者の途中プレビューや進捗表示用)
                db.all("SELECT quality, status, progress FROM encoding_status WHERE video_id = ?", [video.id], async (err, encStatuses) => {
                    video.encodings = encStatuses || [];
                    const anyEncodingActive = encStatuses && encStatuses.some(e => e.status === 'processing' || e.status === 'pending');
                    video.is_processing = isProcessing || anyEncodingActive;
                    video.can_preview = isOwnerOrAdmin && (isProcessing || anyEncodingActive);
                    video.processed_seconds = getProcessedSeconds(video.id);
                    const origLocalPath = safeJoin(__dirname, 'uploads', video.id, 'original.mp4');
                    const origExistsLocal = fs.existsSync(origLocalPath);
                    const hasDirectOrig = Boolean(video.storage_location === 'remote' || origExistsLocal);
                    const origSizeBytes = origExistsLocal ? (() => { try { return fs.statSync(origLocalPath).size; } catch { return 0; } })() : 0;
                    const hasPreReadyVideo = Array.isArray(encStatuses) && encStatuses.some(e => e.quality !== 'audio' && e.status === 'ready');
                    const cachedAudioPath = safeJoin(__dirname, 'uploads', video.id, 'audio.m4a');
                    const hasCachedAudio = Boolean(fs.existsSync(cachedAudioPath) && fs.statSync(cachedAudioPath).size > 2000);
                    const directVideoCodec = hasDirectOrig ? await getDirectVideoCodec(video.id).catch(() => '') : '';
                    const directAudioMeta = (hasDirectOrig && audioEngine) ? await audioEngine.probeVideoAudio(video.id).catch(() => null) : null;
                    video.has_direct_source = hasDirectOrig;
                    video.direct_size_bytes = origSizeBytes;
                    video.direct_video_codec = directVideoCodec;
                    video.direct_audio_codec = directAudioMeta ? String(directAudioMeta.codec || '').toLowerCase() : '';
                    // 通常動画はモバイル回線・低速環境・バックグラウンド再生向けに HLS を基本とし、
                    // 3GB 超かつ 4K(2160p) 以下の大容量動画（14GB ライブ等）のみ最初からダイレクト再生を優先する
                    // (8K AV1 等はスマホ/タブレットのハードウェアデコーダ上限超過になるため自動ダイレクト対象外)
                    const HUGE_DIRECT_THRESHOLD_BYTES = 3 * 1024 * 1024 * 1024;
                    const origHeightNum = Number(video.orig_height) || 0;
                    video.prefer_direct_play = Boolean(hasDirectOrig && origSizeBytes >= HUGE_DIRECT_THRESHOLD_BYTES && (origHeightNum <= 0 || origHeightNum <= 2160));
                    if (stSession) {
                        const tokQ = `?st=${encodeURIComponent(stSession.stream_token)}`;
                        video.audio_hls_url = `/video/stream/${encodeURIComponent(video.id)}/audio_hls/standard/audio.m3u8${tokQ}`;
                        if (hasDirectOrig) {
                            video.direct_play_url = `/video/stream/${encodeURIComponent(video.id)}/direct.mp4${tokQ}`;
                            video.direct_compat_url = `/video/stream/${encodeURIComponent(video.id)}/direct.mp4${tokQ}&compat=1`;
                            if (hasCachedAudio) {
                                video.direct_audio_url = `/video/stream/${encodeURIComponent(video.id)}/audio.m4a${tokQ}`;
                            }
                        }
                    }

                    // YouTube方式 Zero-RTT インラインマニフェスト先行配信 (StreamGuard 6層保護を100%維持しつつ2往復のRTTを削減)
                    try {
                        const liveSession = stSession ? getStreamSessionBySid(stSession.stream_sid) : null;
                        const isRemoteStorage = video.storage_location === 'remote';
                        const isOndemandVideo = video.transcode_mode === 'ondemand';
                        if (liveSession && !isProcessing && !anyEncodingActive) {
                            const qualityCatalog = ALL_QUALITIES.length > 0 ? ALL_QUALITIES : QUALITIES;
                            const validRows = (encStatuses || []).filter(r => r.status === 'ready' || r.status === 'ondemand');
                            const origW = video.orig_width || 0;
                            const origH = video.orig_height || 0;
                            const isVertical = origH > origW && origW > 0;
                            const origBaseRes = (origW && origH) ? (isVertical ? origW : origH) : 1080;
                            if (validRows.length === 0 && isOndemandVideo && (isRemoteStorage || fs.existsSync(safeJoin(__dirname, 'uploads', video.id, 'original.mp4')))) {
                                const cands = qualityCatalog.filter(q => q.height <= origBaseRes + 20);
                                (cands.length > 0 ? cands : [qualityCatalog[qualityCatalog.length - 1]]).forEach(q => validRows.push({ quality: q.name, status: 'ondemand' }));
                            }
                            const orderedRows = [];
                            qualityCatalog.forEach(q => {
                                const f = validRows.find(r => r.quality === q.name);
                                if (f) orderedRows.push(f);
                            });
                            if (orderedRows.length > 0) {
                                const reqUa = String(req.headers['user-agent'] || '');
                                const lowHint = String(req.query.lowbw || '') === '1' || String(req.headers['save-data'] || '').toLowerCase() === 'on';
                                const isMob = /iPhone|iPad|iPod|Android|Mobile/i.test(reqUa);
                                const targetFastH = lowHint ? 360 : (isMob ? 480 : 720);
                                let fastRow = orderedRows[orderedRows.length - 1];
                                let bestDiff = Infinity;
                                for (const r of orderedRows) {
                                    const qObj = qualityCatalog.find(x => x.name === r.quality);
                                    const h = qObj ? Number(qObj.height) || 0 : 0;
                                    if (h > 0 && h <= targetFastH && (targetFastH - h) < bestDiff) {
                                        bestDiff = targetFastH - h;
                                        fastRow = r;
                                    }
                                }
                                const m3u8Lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
                                const qUrlMap = {};
                                for (const r of orderedRows) {
                                    const q = qualityCatalog.find(x => x.name === r.quality);
                                    if (!q) continue;
                                    const qQuery = mintQualityQuery(liveSession, r.quality);
                                    const relPath = `video/${r.quality}/${r.quality}.m3u8${qQuery}`;
                                    qUrlMap[r.quality] = relPath;
                                    const resH = q.height;
                                    let resW = (isVertical && origW > 0 && origH > 0) ? Math.round(q.height * origW / origH) : Math.round(q.height * 16 / 9);
                                    if (resW % 2 !== 0) resW++;
                                    const bw = Math.max(150000, (parseInt(q.bitrate, 10) || 800) * 1000);
                                    m3u8Lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bw},AVERAGE-BANDWIDTH=${Math.round(bw * 0.85)},RESOLUTION=${resW}x${resH},NAME="${q.name}"`);
                                    m3u8Lines.push(relPath);
                                }
                                let startM3u8 = null;
                                if (fastRow && qUrlMap[fastRow.quality]) {
                                    const makeSegQ = (segFile) => buildSegmentQuery(liveSession, fastRow.quality, segFile);
                                    if (fastRow.status === 'ondemand' && video.duration > 0) {
                                        startM3u8 = buildVirtualOndemandM3u8(video.duration, fastRow.quality, makeSegQ);
                                    } else {
                                        const gen = getOrGenerateQualityM3u8(video.id, fastRow.quality, makeSegQ, false);
                                        if (gen && gen.content) startM3u8 = gen.content;
                                    }
                                }
                                video.fast_hls_bootstrap = {
                                    sid: stSession.stream_sid,
                                    masterM3u8: m3u8Lines.join('\n') + '\n',
                                    startQuality: fastRow ? fastRow.quality : null,
                                    startPlaylistPath: fastRow ? (qUrlMap[fastRow.quality] || null) : null,
                                    startM3u8
                                };
                            }
                        }
                    } catch (bootErr) {}

                    const finishResponse = () => {
                        if (req.user) {
                            db.get("SELECT type FROM video_likes WHERE video_id = ? AND user_id = ?", [video.id, req.user.id], (err, myLike) => {
                                video.myLike = myLike ? myLike.type : null;
                                db.get("SELECT * FROM subscriptions WHERE subscriber_id = ? AND channel_id = ?", [req.user.id, video.uploader_id], (err, mySub) => {
                                    video.isSubscribed = !!mySub;
                                    const activePid = req.activeProfile ? req.activeProfile.id : 0;
                                    db.get("SELECT video_id FROM profile_watchlist WHERE user_id = ? AND profile_id = ? AND video_id = ?", [req.user.id, activePid, video.id], (err, myWatch) => {
                                        video.inWatchlist = !!myWatch;
                                        res.json(video);
                                    });
                                });
                            });
                        } else {
                            res.json(video);
                        }
                    };

                    if (isOwnerOrAdmin && video.allowed_users) {
                        const allowedTokens = parseAllowedUsers(video.allowed_users);
                        if (allowedTokens.length > 0) {
                            db.all("SELECT id, username, display_name, icon FROM users", [], (uErr, allUsers) => {
                                video.allowed_users_list = (allUsers || []).filter(u =>
                                    allowedTokens.includes(String(u.id).toLowerCase()) ||
                                    allowedTokens.includes(String(u.username || '').toLowerCase())
                                );
                                finishResponse();
                            });
                            return;
                        }
                    }
                    finishResponse();
                });
            });
        });
    });
});

function loadChannelUserRow(idOrUsername, cb) {
    db.get(
        "SELECT id, username, display_name, description, icon, background, channel_visibility, channel_privacy_json FROM users WHERE id = ? OR username = ?",
        [idOrUsername, idOrUsername],
        (err, user) => {
            if (!err) return cb(null, user);
            db.get(
                "SELECT id, username, display_name, description, icon, background FROM users WHERE id = ? OR username = ?",
                [idOrUsername, idOrUsername],
                cb
            );
        }
    );
}

router.get('/api/channels/:id', (req, res) => {
    loadChannelUserRow(req.params.id, (err, user) => {
        if (!user) return res.status(404).json({ error: '見つかりません' });
        const isOwner = Boolean(req.user && Number(req.user.id) === Number(user.id));
        const isAdmin = Boolean(req.user && req.user.role === 'admin');
        const canBypass = isOwner || isAdmin;
        const privacy = resolveChannelPrivacy(user);

        if (privacy.visibility === 'private' && !canBypass) {
            return res.status(403).json({
                error: 'このチャンネルは非公開です',
                isPrivateChannel: true,
                id: user.id,
                username: user.username,
                display_name: user.display_name || user.username,
                channel_visibility: 'private'
            });
        }

        // チャンネル統計 (動画本数, 総再生数)
        db.get(`
            SELECT 
                COUNT(*) as video_count,
                COALESCE(SUM(views), 0) as total_views
            FROM videos 
            WHERE uploader_id = ? AND status = 'ready' AND visibility = 'public'
        `, [user.id], (err, stats) => {
            user.video_count = (canBypass || privacy.show_videos) ? (stats?.video_count || 0) : 0;
            user.total_views = (canBypass || privacy.show_videos) ? (stats?.total_views || 0) : 0;
            user.channel_visibility = privacy.visibility;
            user.channel_privacy = privacy;
            user.is_owner = canBypass;
            delete user.channel_privacy_json;

            if (!canBypass && !privacy.show_about) {
                user.description = '';
            }

            // ライブ配信状況
            db.get("SELECT id, title, is_live, viewer_count, started_at FROM live_streams WHERE uploader_id = ? AND is_live = 1 LIMIT 1", [user.id], (err, liveRow) => {
                const allowLives = canBypass || privacy.show_lives;
                user.is_live = allowLives ? !!liveRow : false;
                user.live_stream = allowLives ? (liveRow || null) : null;

                // 登録者数
                db.get("SELECT COUNT(*) as subs FROM subscriptions WHERE channel_id = ?", [user.id], (err, subData) => {
                    const allowSubs = canBypass || privacy.show_subscribers;
                    user.hide_subscribers = !allowSubs;
                    user.subscribers = allowSubs ? (subData ? subData.subs : 0) : null;
                    if (req.user) {
                        db.get("SELECT * FROM subscriptions WHERE subscriber_id = ? AND channel_id = ?", [req.user.id, user.id], (err, mySub) => {
                            user.isSubscribed = !!mySub;
                            res.json(user);
                        });
                    } else {
                        user.isSubscribed = false;
                        res.json(user);
                    }
                });
            });
        });
    });
});

// チャンネルのプレイリスト一覧
router.get('/api/channels/:id/playlists', (req, res) => {
    loadChannelUserRow(req.params.id, (err, user) => {
        if (!user) return res.status(404).json([]);
        const isOwner = Boolean(req.user && Number(req.user.id) === Number(user.id));
        const isAdmin = Boolean(req.user && req.user.role === 'admin');
        const privacy = resolveChannelPrivacy(user);
        if (!isOwner && !isAdmin && (privacy.visibility === 'private' || !privacy.show_playlists)) {
            return res.status(privacy.visibility === 'private' ? 403 : 200).json([]);
        }
        const visClause = (isOwner || isAdmin) ? "" : "AND (p.visibility = 'public' OR p.visibility IS NULL)";
        db.all(`
            SELECT p.*, u.display_name as uploader_name,
                   (SELECT COUNT(*) FROM playlist_videos pv WHERE pv.playlist_id = p.id) as video_count,
                   (SELECT v.thumbnail FROM videos v JOIN playlist_videos pv2 ON v.id = pv2.video_id WHERE pv2.playlist_id = p.id ORDER BY pv2.position ASC LIMIT 1) as first_thumbnail,
                   (SELECT v.id FROM videos v JOIN playlist_videos pv3 ON v.id = pv3.video_id WHERE pv3.playlist_id = p.id ORDER BY pv3.position ASC LIMIT 1) as first_video_id
            FROM playlists p
            LEFT JOIN users u ON p.user_id = u.id
            WHERE p.user_id = ? ${visClause}
            ORDER BY p.created_at DESC
        `, [user.id], (err, playlists) => {
            res.json(playlists || []);
        });
    });
});

// チャンネルのライブ配信・アーカイブ (stream_key / password を絶対に露出しない)
router.get('/api/channels/:id/lives', (req, res) => {
    loadChannelUserRow(req.params.id, (err, user) => {
        if (!user) return res.status(404).json([]);
        const isOwner = Boolean(req.user && Number(req.user.id) === Number(user.id));
        const isAdmin = Boolean(req.user && req.user.role === 'admin');
        const privacy = resolveChannelPrivacy(user);
        if (!isOwner && !isAdmin && (privacy.visibility === 'private' || !privacy.show_lives)) {
            return res.status(privacy.visibility === 'private' ? 403 : 200).json([]);
        }
        const visSql = (isOwner || isAdmin) ? '' : "AND (ls.visibility IN ('public', 'password') OR ls.visibility IS NULL)";
        db.all(`SELECT ${SAFE_LIVE_COLUMNS} FROM live_streams ls WHERE ls.uploader_id = ? ${visSql} ORDER BY ls.is_live DESC, ls.created_at DESC`, [user.id], (err2, streams) => {
            res.json((streams || []).map(s => ({ ...s, has_password: Boolean(s.has_password) })));
        });
    });
});

router.get('/api/channels/:id/videos', (req, res) => {
    loadChannelUserRow(req.params.id, (err, user) => {
        if (!user) return res.status(404).json([]);
        const isAdmin = Boolean(req.user && req.user.role === 'admin');
        const isOwner = Boolean(req.user && Number(req.user.id) === Number(user.id));
        const privacy = resolveChannelPrivacy(user);
        if (!isOwner && !isAdmin && (privacy.visibility === 'private' || !privacy.show_videos)) {
            return res.status(privacy.visibility === 'private' ? 403 : 200).json([]);
        }
        const now = new Date();

        db.all("SELECT id, title, visibility, allowed_users, views, thumbnail, uploader_id, scheduled_at, category, duration, status FROM videos WHERE uploader_id = ? AND status != 'error' ORDER BY created_at DESC, id DESC", [user.id], (err, rows) => {
            const filtered = (rows || []).filter(v => {
                if (isAdmin || isOwner) return true;
                if (v.visibility === 'private') return false;
                if ((v.visibility === 'specific' || v.visibility === 'friends') && !canUserAccessVideo(v, req.user, '')) return false;
                if (v.scheduled_at && new Date(v.scheduled_at) > now) return false;
                if (v.status !== 'ready') return false;
                return true;
            });
            res.json(filtered);
        });
    });
});

// ワンタイムストリームチケット再発行 API (音楽モード復帰・シーク再取得・プレビュー用)
router.post('/api/videos/:id/stream-ticket', async (req, res) => {
    const videoId = String(req.params.id || '').trim();
    const access = await checkVideoReadAccess(req, videoId);
    if (!access.ok) {
        return res.status(access.status || 403).json({ error: access.error || 'アクセス権限がありません' });
    }
    const video = access.video;
    const profMaxRating = getEffectiveMaxRating(req, 'all');
    if (!access.isOwnerOrAdmin && !access.validShareLink && profMaxRating !== 'all' && !isAllowedByMaxRating(video.rating, profMaxRating)) {
        return res.status(403).json({ error: 'プロフィールの視聴制限により再生できません' });
    }
    const clientMode = (req.headers['x-sc-client'] === 'native_app' || (req.body && req.body.clientMode === 'native_app')) ? 'native_app' : 'web';
    const deviceId = String(req.headers['x-sc-device-id'] || (req.body && req.body.deviceId) || '').trim().slice(0, 64);
    const stSession = createStreamSession(req, res, video.id, req.user ? req.user.id : 0, { clientMode, deviceId });
    res.set('Cache-Control', 'no-store, private');
    return res.json(stSession);
});

// 視聴離脱・動画切替時のストリームセッション即時破棄 API (sendBeacon 対応)
router.post('/api/stream/revoke', (req, res) => {
    const sid = (req.body && (req.body.sid || req.body.st)) || req.query.sid || req.query.st || '';
    if (sid) revokeStreamSession(req, sid);
    return res.status(204).end();
});

function handleVideoRateRequest(req, res) {
    const type = String((req.body && req.body.type) || '').trim();
    if (type !== 'like' && type !== 'dislike') {
        return res.status(400).json({ error: '無効な評価タイプです' });
    }
    const vid = req.params.id;
    const uid = req.user.id;
    const respondCounts = (action, myLike) => {
        db.all("SELECT type, COUNT(*) as cnt FROM video_likes WHERE video_id = ? GROUP BY type", [vid], (e2, rows) => {
            let likes = 0, dislikes = 0;
            (rows || []).forEach(r => {
                if (r.type === 'like') likes = Number(r.cnt) || 0;
                else if (r.type === 'dislike') dislikes = Number(r.cnt) || 0;
            });
            res.json({ action, likes, dislikes, myLike });
        });
    };
    db.get("SELECT type FROM video_likes WHERE video_id = ? AND user_id = ?", [vid, uid], (err, row) => {
        if (err) return res.status(500).json({ error: '評価の更新に失敗しました' });
        if (row && row.type === type) {
            db.run("DELETE FROM video_likes WHERE video_id = ? AND user_id = ?", [vid, uid], () => respondCounts('removed', null));
        } else if (row) {
            db.run("UPDATE video_likes SET type = ? WHERE video_id = ? AND user_id = ?", [type, vid, uid], () => respondCounts('updated', type));
        } else {
            db.run("INSERT INTO video_likes (video_id, user_id, type) VALUES (?, ?, ?)", [vid, uid, type], () => respondCounts('added', type));
        }
    });
}
router.post('/api/videos/:id/rate', requireAuth, handleVideoRateRequest);
router.post('/api/videos/:id/like', requireAuth, handleVideoRateRequest);

router.post('/api/channels/:id/subscribe', requireAuth, (req, res) => {
    if (req.params.id == req.user.id) return res.status(400).json({ error: '自分自身は登録できません' });
    db.get("SELECT * FROM subscriptions WHERE subscriber_id = ? AND channel_id = ?", [req.user.id, req.params.id], (err, sub) => {
        if (sub) db.run("DELETE FROM subscriptions WHERE subscriber_id = ? AND channel_id = ?", [req.user.id, req.params.id], () => res.json({ subscribed: false }));
        else db.run("INSERT INTO subscriptions (subscriber_id, channel_id) VALUES (?, ?)", [req.user.id, req.params.id], () => res.json({ subscribed: true }));
    });
});

router.get('/api/videos/:id/progress', requireAuth, async (req, res) => {
    const pid = req.activeProfile ? req.activeProfile.id : 0;
    try {
        const result = await progressGuard.readProgress({
            req,
            userId: req.user.id,
            profileId: pid,
            videoId: req.params.id
        });
        res.json(result);
    } catch (e) {
        db.get("SELECT position FROM profile_video_progress WHERE user_id = ? AND profile_id = ? AND video_id = ?", [req.user.id, pid, req.params.id], (_err, row) => {
            res.json({ position: row ? row.position : 0, profileId: pid });
        });
    }
});

router.put('/api/videos/:id/progress', requireAuth, (req, res) => {
    const position = parseFloat(req.body.position);
    if (isNaN(position) || position < 0) return res.status(400).json({ error: 'Invalid position' });
    const pid = req.activeProfile ? req.activeProfile.id : 0;
    const isPartyGuest = Boolean(req.body && req.body.isPartyGuest);
    db.get("SELECT COALESCE(history_paused, 0) as history_paused FROM users WHERE id = ?", [req.user.id], async (uErr, uRow) => {
        if (uRow && uRow.history_paused) {
            return res.json({ message: 'paused', skipped: true, profileId: pid });
        }
        try {
            const saved = await progressGuard.saveProgress({
                req,
                userId: req.user.id,
                profileId: pid,
                videoId: req.params.id,
                position,
                isPartyGuest
            });
            res.json({ message: 'saved', profileId: pid, ...saved });
        } catch (e) {
            db.run("INSERT OR REPLACE INTO profile_video_progress (user_id, profile_id, video_id, position, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)", [req.user.id, pid, req.params.id, position], () => res.json({ message: 'saved', profileId: pid }));
        }
    });
});

router.delete(['/api/videos/:id/progress', '/api/app/videos/:id/progress'], requireAuth, (req, res) => {
    const pid = req.activeProfile ? req.activeProfile.id : 0;
    const vid = String(req.params.id || '').trim();
    if (!vid || !isSafeId(vid)) return res.status(400).json({ error: 'Invalid video id' });
    db.run(
        "DELETE FROM profile_video_progress WHERE user_id = ? AND profile_id = ? AND video_id = ?",
        [req.user.id, pid, vid],
        () => {
            db.run("DELETE FROM watch_progress WHERE user_id = ? AND video_id = ?", [req.user.id, vid], () => {
                res.json({ ok: true, videoId: vid, profileId: pid });
            });
        }
    );
});

router.put('/api/videos/:id', requireAuth, (req, res) => {
    db.get("SELECT * FROM videos WHERE id = ?", [req.params.id], async (err, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        if (video.uploader_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '更新権限がありません' });
        }

        const b = req.body || {};
        // 部分更新 (Partial Update) 対応: 送信された項目のみ更新し、HTML/CSSタグは安全除去する
        const newTitle = (b.title !== undefined) ? stripHtmlAndCss(b.title, 300).trim() : video.title;
        const newDesc = (b.description !== undefined) ? stripHtmlAndCss(b.description, 10000) : video.description;
        const newVis = (b.visibility !== undefined && ['public', 'unlisted', 'private', 'specific', 'friends', 'password'].includes(b.visibility)) ? b.visibility : video.visibility;
        const newAllowedUsers = (b.allowed_users !== undefined) ? normalizeAllowedUsersInput(b.allowed_users) : video.allowed_users;
        const newPassword = (b.password !== undefined) ? await hashVideoPassword(b.password) : video.password;
        let newShowOnHome = (b.show_on_home !== undefined)
            ? ((b.show_on_home === '1' || b.show_on_home === 1 || b.show_on_home === true) ? 1 : 0)
            : ((newVis === 'public' || newVis === 'friends') ? 1 : video.show_on_home);
        if (newVis === 'private' || newVis === 'specific' || newVis === 'unlisted') newShowOnHome = 0;
        
        let newSchedAt = video.scheduled_at;
        if (b.scheduled_at !== undefined) {
            newSchedAt = db.normalizeDateTimeValue(b.scheduled_at);
        }

        const newCategory = (b.category !== undefined) ? (String(b.category || 'movie').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'movie') : video.category;
        const newRating = (b.rating !== undefined && ['G', 'PG12', 'R15+', 'R18+'].includes(b.rating)) ? b.rating : video.rating;
        const newTags = (b.tags !== undefined) 
            ? stripHtmlAndCss(Array.isArray(b.tags) ? b.tags.join(', ') : String(b.tags || '').trim(), 500).trim()
            : video.tags;

        db.run(
            "UPDATE videos SET title = ?, description = ?, visibility = ?, allowed_users = ?, password = ?, show_on_home = ?, scheduled_at = ?, category = ?, tags = ?, rating = ? WHERE id = ?", 
            [newTitle, newDesc, newVis, newAllowedUsers, newPassword, newShowOnHome, newSchedAt, newCategory, newTags, newRating, req.params.id], 
            function(updateErr) {
                if (updateErr) return res.status(500).json({ error: updateErr.message });
                syncVideoFtsRow(req.params.id);
                res.json({ message: '更新しました' });
            }
        );
    });
});

// 📸 指定タイムスタンプの映像フレームから最高画質サムネイルを自動抽出
router.post('/api/videos/:id/thumbnail-from-frame', requireAuth, (req, res) => {
    const videoId = req.params.id;
    const seekTime = Math.max(0, parseFloat(req.body.time) || 0);

    db.get("SELECT * FROM videos WHERE id = ?", [videoId], (err, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        if (video.uploader_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '権限がありません' });
        }

        const candidateSources = [
            safeJoin(__dirname, 'uploads', videoId, 'original.mp4'),
            safeJoin(__dirname, 'uploads', 'temp', `${videoId}.mp4`),
            safeJoin(__dirname, 'uploads', videoId, 'source.mp4'),
            safeJoin(__dirname, 'uploads', videoId, 'video', '1080p', '1080p.m3u8'),
            safeJoin(__dirname, 'uploads', videoId, 'video', '720p', '720p.m3u8'),
            safeJoin(__dirname, 'uploads', videoId, 'playlist.m3u8')
        ];

        let source = null;
        for (const c of candidateSources) {
            if (fs.existsSync(c)) { source = c; break; }
        }
        if (!source) return res.status(400).json({ error: '抽出元となる動画ファイルが見つかりません' });

        const posterDir = safeJoin(__dirname, 'uploads', videoId, 'thumb', 'poster');
        fs.mkdirSync(posterDir, { recursive: true });
        const filename = `frame_${Date.now()}.jpg`;
        const posterPath = safeJoin(posterDir, filename);
        const rootThumb = safeJoin(__dirname, 'uploads', videoId, 'thumbnail.jpg');

        ffmpeg(source)
            .inputOptions([`-ss ${seekTime}`])
            .outputOptions(['-vframes 1', '-vf scale=-2:1080', '-q:v 2'])
            .output(posterPath)
            .on('end', () => {
                syncPosterThumbnailFiles(videoId, posterPath);
                db.run("UPDATE videos SET thumbnail = ? WHERE id = ?", [filename, videoId], () => {
                    res.json({ message: 'フレームから高画質サムネイルを保存しました', filename, time: seekTime });
                });
            })
            .on('error', (ferr) => {
                console.error('[Frame Thumb Error]:', ferr.message);
                res.status(500).json({ error: 'サムネイル抽出エラー: ' + ferr.message });
            })
            .run();
    });
});

// ✂️ 動画トリミング & 再エンコードキュー投入
router.post('/api/videos/:id/trim', requireAuth, (req, res) => {
    const videoId = req.params.id;
    const start = parseFloat(req.body.start) || 0;
    const end = parseFloat(req.body.end) || 0;
    if (end <= start) return res.status(400).json({ error: 'トリミング終了時間は開始時間より大きく指定してください' });

    db.get("SELECT * FROM videos WHERE id = ?", [videoId], (err, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        if (video.uploader_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '権限がありません' });
        }

        const candidateSources = [
            safeJoin(__dirname, 'uploads', videoId, 'original.mp4'),
            safeJoin(__dirname, 'uploads', 'temp', `${videoId}.mp4`),
            safeJoin(__dirname, 'uploads', videoId, 'source.mp4')
        ];
        let original = candidateSources.find(c => fs.existsSync(c));
        if (!original) {
            return res.status(400).json({ error: 'トリミングには元動画ファイルが必要です' });
        }

        const tempDir = safeJoin(__dirname, 'uploads', 'temp');
        if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
        const tempTrimmed = safeJoin(tempDir, `trim_${videoId}_${Date.now()}.mp4`);
        const duration = end - start;

        ffmpeg(original)
            .setStartTime(start)
            .setDuration(duration)
            .outputOptions(['-c', 'copy'])
            .output(tempTrimmed)
            .on('end', () => {
                try {
                    fs.copyFileSync(tempTrimmed, original);
                    fs.unlinkSync(tempTrimmed);
                } catch(e) {}
                const outputDir = safeJoin(__dirname, 'uploads', videoId);
                enqueueTranscode({ filePath: original, videoId, outputDir, keepOriginal: true });
                res.json({ message: 'トリミングを実行し、再エンコードキューに追加しました' });
            })
            .on('error', (err2) => {
                res.status(500).json({ error: 'トリミング処理に失敗しました: ' + err2.message });
            })
            .run();
    });
});

// 動画の再生時間 (Duration) 自動更新 API (投稿者・管理者のみ)
router.put('/api/videos/:id/duration', requireAuth, (req, res) => {
    const duration = parseFloat(req.body && req.body.duration);
    if (isNaN(duration) || duration <= 0 || duration > 86400 * 7) {
        return res.status(400).json({ error: 'Invalid duration' });
    }
    db.get("SELECT uploader_id FROM videos WHERE id = ?", [req.params.id], (err, v) => {
        if (!v) return res.status(404).json({ error: '動画が見つかりません' });
        if (Number(v.uploader_id) !== Number(req.user.id) && req.user.role !== 'admin') {
            return res.status(403).json({ error: '権限がありません' });
        }
        db.run("UPDATE videos SET duration = ? WHERE id = ? AND (duration IS NULL OR duration <= 0)", [duration, req.params.id], () => {
            res.json({ saved: true });
        });
    });
});

router.get('/api/videos/:id/thumbnails', requireAuth, (req, res) => {
    const vid = String(req.params.id || '');
    if (!isSafeId(vid)) return res.status(400).json({ error: 'Invalid video id' });
    db.get("SELECT uploader_id FROM videos WHERE id = ?", [vid], (vErr, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        if (video.uploader_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '権限がありません' });
        }
        const uploadsRoot = path.join(__dirname, 'uploads');
        let thumbDir = resolveInside(uploadsRoot, vid, 'thumb', 'seek');
        if (!thumbDir || !fs.existsSync(thumbDir)) thumbDir = resolveInside(uploadsRoot, vid);
        if (!thumbDir) return res.json([]);
        fs.readdir(thumbDir, (err, files) => {
            if (err || !files) return res.json([]);
            let thumbs = files.filter(f => f.startsWith('thumb_') && f.endsWith('.jpg'));
            thumbs.sort((a, b) => (parseInt(a.replace(/[^\d]/g, '')) || 0) - (parseInt(b.replace(/[^\d]/g, '')) || 0));
            if (thumbs.length > 10) {
                const step = thumbs.length / 10;
                const selected = [];
                for (let i = 0; i < 10; i++) selected.push(thumbs[Math.floor(i * step)]);
                thumbs = selected;
            }
            res.json(thumbs);
        });
    });
});

router.put('/api/videos/:id/thumbnail', requireAuth, (req, res) => {
    const videoId = String(req.params.id || '');
    if (!isSafeId(videoId)) return res.status(400).json({ error: 'Invalid video id' });
    const newFile = String((req.body && req.body.filename) || '').trim();
    if (!isSafeFilename(newFile) || !ALLOWED_IMAGE_EXTS.has(path.extname(newFile).toLowerCase())) {
        return res.status(400).json({ error: 'サムネイルファイル名が不正です' });
    }

    db.get("SELECT * FROM videos WHERE id = ?", [videoId], (err, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        if (video.uploader_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: 'サムネイルの変更権限がありません' });
        }

        if (!newFile) return res.status(400).json({ error: 'ファイル名が必要です' });

        // もし thumb_N.jpg からの選択の場合、高画質フレームを抽出して最高画質サムネイルを生成
        if (newFile.startsWith('thumb_') && newFile.endsWith('.jpg')) {
            const numMatch = newFile.match(/thumb_(\d+)\.jpg/);
            const num = numMatch ? parseInt(numMatch[1], 10) : 1;
            const seekSec = Math.max(0, (num - 1) * 10);

            const videoDir = safeJoin(__dirname, 'uploads', videoId);
            const candidateSources = [
                safeJoin(__dirname, 'uploads', 'temp', `${videoId}.mp4`),
                safeJoin(videoDir, 'source.mp4'),
                safeJoin(videoDir, 'video', '1080p', '1080p.m3u8'),
                safeJoin(videoDir, 'video', '720p', '720p.m3u8'),
                safeJoin(videoDir, 'video', '480p', '480p.m3u8'),
                safeJoin(videoDir, 'video', '360p', '360p.m3u8')
            ];

            let source = null;
            for (const c of candidateSources) {
                if (fs.existsSync(c)) { source = c; break; }
            }

            if (source) {
                const posterDir = safeJoin(videoDir, 'thumb', 'poster');
                fs.mkdirSync(posterDir, { recursive: true });
                const hqFilename = `hq_thumb_${Date.now()}.jpg`;
                const hqPath = safeJoin(posterDir, hqFilename);

                ffmpeg(source)
                    .inputOptions([`-ss ${seekSec}`])
                    .outputOptions(['-vframes 1', '-vf scale=-2:1080', '-q:v 2'])
                    .output(hqPath)
                    .on('end', () => {
                        syncPosterThumbnailFiles(videoId, hqPath);
                        db.run("UPDATE videos SET thumbnail = ? WHERE id = ?", [hqFilename, videoId], () => {
                            res.json({ message: '最高画質サムネイルを生成・保存しました', filename: hqFilename });
                        });
                    })
                    .on('error', (err) => {
                        console.warn('[HQ Thumb Generation Failed, fallback to thumb_N]:', err.message);
                        const fbSrc = [safeJoin(videoDir, 'thumb', 'seek', newFile), safeJoin(videoDir, 'thumb', 'poster', newFile), safeJoin(videoDir, newFile)].find(p => p && fs.existsSync(p));
                        if (fbSrc) syncPosterThumbnailFiles(videoId, fbSrc);
                        db.run("UPDATE videos SET thumbnail = ? WHERE id = ?", [newFile, videoId], () => {
                            res.json({ message: 'サムネイルを更新しました', filename: newFile });
                        });
                    })
                    .run();
                return;
            }
        }

        // 通常の更新
        const videoDir2 = safeJoin(__dirname, 'uploads', videoId);
        const selSrc = [
            safeJoin(videoDir2, 'thumb', 'poster', newFile),
            safeJoin(videoDir2, 'thumb', 'seek', newFile),
            safeJoin(videoDir2, newFile)
        ].find(p => p && fs.existsSync(p));
        if (selSrc) syncPosterThumbnailFiles(videoId, selSrc);
        db.run("UPDATE videos SET thumbnail = ? WHERE id = ?", [newFile, videoId], () => {
            res.json({ message: '更新しました', filename: newFile });
        });
    });
});

function syncPosterThumbnailFiles(vid, sourceFilePath, opts = {}) {
    try {
        if (!vid || !sourceFilePath || !fs.existsSync(sourceFilePath)) return;
        const uploadsRoot = path.join(__dirname, 'uploads');
        const videoDir = resolveInside(uploadsRoot, vid);
        const posterDir = resolveInside(uploadsRoot, vid, 'thumb', 'poster');
        if (!videoDir || !posterDir) return;
        fs.mkdirSync(posterDir, { recursive: true });
        const posterMain = path.join(posterDir, 'thumbnail.jpg');
        const rootMain = path.join(videoDir, 'thumbnail.jpg');
        const origBackup = path.join(posterDir, 'original_thumbnail.jpg');
        const smPath = path.join(posterDir, 'thumb_sm.webp');

        // カスタム変更で上書きする前に、元のサムネイルを original_thumbnail.jpg として初回のみ退避保存
        if (!opts.skipOriginalBackup && !fs.existsSync(origBackup)) {
            const existingOrig = [posterMain, rootMain].find(p =>
                p && fs.existsSync(p) && fs.statSync(p).size > 500 && path.resolve(p) !== path.resolve(sourceFilePath)
            );
            if (existingOrig) {
                try { fs.copyFileSync(existingOrig, origBackup); } catch (e) {}
            }
        }

        if (path.resolve(sourceFilePath) !== path.resolve(posterMain)) {
            try { fs.copyFileSync(sourceFilePath, posterMain); } catch (e) {}
        }
        if (path.resolve(sourceFilePath) !== path.resolve(rootMain)) {
            try { fs.copyFileSync(sourceFilePath, rootMain); } catch (e) {}
        }
        // 古いカード用 WebP キャッシュを削除し、新しいカスタムサムネイルから即時再生成する
        unlinkQuietly(smPath);
        try {
            ffmpeg(posterMain)
                .outputOptions(['-vf', 'scale=480:-2', '-c:v', 'libwebp', '-quality', '78'])
                .output(smPath)
                .on('error', () => {})
                .run();
        } catch (e) {}
    } catch (e) {}
}

function extractYouTubeIdForVideo(vid) {
    try {
        const logCandidates = [
            safeJoin(__dirname, 'logs', `yt_${vid}.log`),
            `/mnt/data/www/html/video/logs/yt_${vid}.log`
        ];
        for (const lp of logCandidates) {
            if (!lp || !fs.existsSync(lp)) continue;
            const head = fs.readFileSync(lp, 'utf8').slice(0, 8192);
            const m = head.match(/(?:youtube\.com\/(?:watch\?[^\s]*v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
            if (m && m[1]) return m[1];
        }
    } catch (e) {}
    return null;
}

async function fetchYouTubeThumbnailBuffer(ytId) {
    if (!ytId) return null;
    const urls = [
        `https://i.ytimg.com/vi/${ytId}/maxresdefault.jpg`,
        `https://i.ytimg.com/vi/${ytId}/sddefault.jpg`,
        `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`
    ];
    for (const u of urls) {
        try {
            const resp = await fetch(u, { signal: AbortSignal.timeout(8000) });
            if (!resp.ok) continue;
            const ab = await resp.arrayBuffer();
            const buf = Buffer.from(ab);
            // JPEG マジックバイト確認 & 120x90 のダミープレースホルダ(>3KB)を除外
            if (buf.length > 3500 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
                return buf;
            }
        } catch (e) {}
    }
    return null;
}

router.post('/api/videos/:id/thumbnail-reset', requireAuth, async (req, res) => {
    const vid = String(req.params.id || '');
    if (!isSafeId(vid)) return res.status(400).json({ error: 'Invalid video id' });

    const video = await new Promise(r => db.get("SELECT id, uploader_id, duration FROM videos WHERE id = ?", [vid], (e, row) => r(row)));
    if (!video) return res.status(404).json({ error: '動画が見つかりません' });
    if (video.uploader_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'サムネイルの変更権限がありません' });
    }

    const uploadsRoot = path.join(__dirname, 'uploads');
    const posterDir = resolveInside(uploadsRoot, vid, 'thumb', 'poster');
    const videoDir = resolveInside(uploadsRoot, vid);
    if (!posterDir || !videoDir) return res.status(400).json({ error: 'ディレクトリが不正です' });
    fs.mkdirSync(posterDir, { recursive: true });

    const origBackup = path.join(posterDir, 'original_thumbnail.jpg');
    let restoredSource = '';

    // 1. 退避済みの original_thumbnail.jpg があれば最優先で使用
    if (fs.existsSync(origBackup) && fs.statSync(origBackup).size > 500) {
        restoredSource = 'backup';
    }

    // 2. YouTube 由来動画なら YouTube オリジナル高画質サムネイルを再取得して復元
    if (!restoredSource) {
        const ytId = extractYouTubeIdForVideo(vid);
        if (ytId) {
            const buf = await fetchYouTubeThumbnailBuffer(ytId);
            if (buf) {
                fs.writeFileSync(origBackup, buf);
                restoredSource = 'youtube';
            }
        }
    }

    // 3. ローカル動画等の場合は元動画/HLSからデフォルトフレームを高画質再抽出
    if (!restoredSource) {
        const candidateSources = [
            safeJoin(videoDir, 'original.mp4'),
            safeJoin(videoDir, 'source.mp4'),
            safeJoin(__dirname, 'uploads', 'temp', `${vid}.mp4`),
            safeJoin(videoDir, 'video', '1080p', '1080p.m3u8'),
            safeJoin(videoDir, 'video', '720p', '720p.m3u8'),
            safeJoin(videoDir, 'video', '480p', '480p.m3u8'),
            safeJoin(videoDir, 'playlist.m3u8')
        ];
        const mediaSrc = candidateSources.find(c => c && fs.existsSync(c));
        if (mediaSrc) {
            const dur = Number(video.duration) || 0;
            const seekSec = dur > 10 ? Math.min(10, Math.round(dur * 0.1)) : 1;
            const okFrame = await new Promise((resolve) => {
                ffmpeg(mediaSrc)
                    .inputOptions([`-ss ${seekSec}`])
                    .outputOptions(['-vframes 1', '-vf scale=-2:1080', '-q:v 2'])
                    .output(origBackup)
                    .on('end', () => resolve(fs.existsSync(origBackup) && fs.statSync(origBackup).size > 500))
                    .on('error', () => resolve(false))
                    .run();
            });
            if (okFrame) restoredSource = 'video_frame';
        }
    }

    if (!restoredSource || !fs.existsSync(origBackup)) {
        return res.status(404).json({ error: '元のサムネイル画像が見つかりませんでした' });
    }

    // キャッシュ即時反映のため一意ファイル名でも保存し、thumbnail.jpg & thumb_sm.webp も同期
    const filename = `orig_${Date.now()}.jpg`;
    const destPath = path.join(posterDir, filename);
    fs.copyFileSync(origBackup, destPath);
    syncPosterThumbnailFiles(vid, destPath, { skipOriginalBackup: true });

    db.run("UPDATE videos SET thumbnail = ? WHERE id = ?", [filename, vid], () => {
        res.json({
            ok: true,
            filename,
            source: restoredSource,
            message: restoredSource === 'youtube'
                ? '元のYouTubeサムネイルに復元しました'
                : (restoredSource === 'video_frame' ? '動画のデフォルトフレームに復元しました' : '元のサムネイルに戻しました')
        });
    });
});

const thumbUpload = multer({ dest: 'uploads/temp/', limits: { fileSize: 15 * 1024 * 1024 }, fileFilter: safeImageFileFilter });
router.post('/api/videos/:id/custom-thumbnail', requireAuth, thumbUpload.single('thumbnail'), (req, res) => {
    const vid = String(req.params.id || '');
    if (!isSafeId(vid)) {
        unlinkQuietly(req.file && req.file.path);
        return res.status(400).json({ error: 'Invalid video id' });
    }
    db.get("SELECT uploader_id FROM videos WHERE id = ?", [vid], (err, video) => {
        if (!video) {
            unlinkQuietly(req.file && req.file.path);
            return res.status(404).json({ error: '動画が見つかりません' });
        }
        if (video.uploader_id !== req.user.id && req.user.role !== 'admin') {
            unlinkQuietly(req.file && req.file.path);
            return res.status(403).json({ error: 'サムネイルの変更権限がありません' });
        }
        if (!req.file) return res.status(400).json({ error: '画像ファイルが必要です' });
        if (!hasValidImageMagicBytes(req.file.path)) {
            unlinkQuietly(req.file.path);
            return res.status(400).json({ error: '有効な画像ファイルではありません (JPG/PNG/WebP/GIFのみ対応)' });
        }

        const filename = `custom_${Date.now()}.jpg`;
        const uploadsRoot = path.join(__dirname, 'uploads');
        const targetDir = resolveInside(uploadsRoot, vid, 'thumb', 'poster');
        if (!targetDir) {
            unlinkQuietly(req.file.path);
            return res.status(400).json({ error: '保存先ディレクトリが不正です' });
        }
        fs.mkdirSync(targetDir, { recursive: true });
        const destPath = path.join(targetDir, filename);
        try {
            fs.renameSync(req.file.path, destPath);
        } catch (moveErr) {
            fs.copyFileSync(req.file.path, destPath);
            unlinkQuietly(req.file.path);
        }
        syncPosterThumbnailFiles(vid, destPath);
        db.run("UPDATE videos SET thumbnail = ? WHERE id = ?", [filename, vid], () => res.json({ message: '最高画質カスタムサムネイルを保存しました', filename }));
    });
});

router.delete('/api/videos/:id', requireAuth, (req, res) => {
    const vid = req.params.id;
    db.get("SELECT uploader_id FROM videos WHERE id = ?", [vid], (err, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        if (video.uploader_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '削除権限がありません。アップロード者本人のみ削除できます。' });
        }
        killActiveProcessesForVideo(vid);
        activeDownloadWorkers.delete(vid);
        db.serialize(() => {
            db.run("DELETE FROM videos WHERE id = ?", [vid]);
            db.run("DELETE FROM playlist_videos WHERE video_id = ?", [vid]);
            db.run("DELETE FROM watchlist WHERE video_id = ?", [vid]);
            db.run("DELETE FROM video_progress WHERE video_id = ?", [vid]);
            db.run("DELETE FROM profile_watchlist WHERE video_id = ?", [vid]);
            db.run("DELETE FROM profile_video_progress WHERE video_id = ?", [vid]);
            db.run("DELETE FROM device_video_progress WHERE video_id = ?", [vid]);
            db.run("DELETE FROM comments WHERE video_id = ?", [vid]);
            db.run("DELETE FROM video_likes WHERE video_id = ?", [vid]);
            db.run("DELETE FROM daily_views WHERE video_id = ?", [vid]);
            db.run("DELETE FROM encoding_status WHERE video_id = ?", [vid], () => {
                try { fs.rmSync(safeJoin(__dirname, 'uploads', vid), { recursive: true, force: true }); } catch (e) {}
                try {
                    const tDir = safeJoin(__dirname, 'uploads', 'temp');
                    if (fs.existsSync(tDir)) {
                        for (const f of fs.readdirSync(tDir)) {
                            if (f.startsWith(vid)) { try { fs.unlinkSync(safeJoin(tDir, f)); } catch (e) {} }
                        }
                    }
                } catch (e) {}
                deleteRemoteVideoDir(vid).catch(() => {});
                invalidateStorageCache(vid);
                scheduleDownloadQueuePump(200);
                res.json({ message: '削除しました' });
            });
        });
    });
});

// ==========================================
// 字幕 (WebVTT / SRT自動変換) API
// ==========================================
const subtitleMulter = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

function convertSrtToVtt(srtText) {
    const clean = String(srtText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const converted = clean.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2 --> $3.$4');
    return converted.startsWith('WEBVTT') ? converted : `WEBVTT\n\n${converted}`;
}

function getSubtitleLabelFromFile(filename) {
    const base = path.basename(filename, '.vtt').toLowerCase();
    if (base.startsWith('ja') || base.includes('jp')) return '日本語';
    if (base.startsWith('en')) return 'English';
    if (base.startsWith('zh')) return '中文';
    if (base.startsWith('ko')) return '한국어';
    return path.basename(filename, '.vtt');
}

router.get('/api/videos/:id/subtitles', async (req, res) => {
    const vid = String(req.params.id || '');
    const access = await checkVideoReadAccess(req, vid);
    if (!access.ok) return res.status(access.status || 403).json([]);
    const subDir = resolveInside(path.join(__dirname, 'uploads'), vid, 'subtitles');
    if (!subDir || !fs.existsSync(subDir)) return res.json([]);
    try {
        const files = fs.readdirSync(subDir).filter(f => f.endsWith('.vtt')).sort();
        res.json(files.map(f => ({
            filename: f,
            lang: path.basename(f, '.vtt').split('.')[0] || 'ja',
            label: getSubtitleLabelFromFile(f),
            url: `/video/stream/${encodeURIComponent(vid)}/subtitles/${encodeURIComponent(f)}`
        })));
    } catch (e) {
        res.json([]);
    }
});

router.post('/api/videos/:id/subtitles', requireAuth, subtitleMulter.single('subtitle'), (req, res) => {
    const vid = req.params.id;
    db.get("SELECT uploader_id FROM videos WHERE id = ?", [vid], (err, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        if (video.uploader_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
        if (!req.file) return res.status(400).json({ error: '字幕ファイル (.vtt / .srt) を選択してください' });
        const langRaw = String((req.body && req.body.lang) || path.basename(req.file.originalname, path.extname(req.file.originalname)) || 'ja').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'ja';
        const subDir = safeJoin(__dirname, 'uploads', vid, 'subtitles');
        fs.mkdirSync(subDir, { recursive: true });
        let text = req.file.buffer.toString('utf8');
        if (req.file.originalname.toLowerCase().endsWith('.srt') || !text.trim().startsWith('WEBVTT')) {
            text = convertSrtToVtt(text);
        }
        const filename = `${langRaw}.vtt`;
        const savedPath = safeJoin(subDir, filename);
        fs.writeFileSync(savedPath, text, 'utf8');
        indexVttFileToDb(db, vid, savedPath, fts5Available).catch(() => {});
        res.json({ message: '字幕をアップロードしました', filename, url: `/video/stream/${encodeURIComponent(vid)}/subtitles/${encodeURIComponent(filename)}` });
    });
});

router.delete('/api/videos/:id/subtitles/:filename', requireAuth, (req, res) => {
    const vid = req.params.id;
    const fname = path.basename(String(req.params.filename || ''));
    db.get("SELECT uploader_id FROM videos WHERE id = ?", [vid], (err, video) => {
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        if (video.uploader_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
        const fp = safeJoin(__dirname, 'uploads', vid, 'subtitles', fname);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
        res.json({ message: '字幕を削除しました' });
    });
});

// ==========================================
// コメント API (返信スレッド・高評価・投稿者ハート・ピン留め・ソート対応)
// ==========================================
router.get('/api/videos/:id/comments', async (req, res) => {
    const access = await checkVideoReadAccess(req, String(req.params.id || ''));
    if (!access.ok) return res.status(access.status || 403).json([]);
    const sort = String(req.query.sort || 'top').toLowerCase() === 'new' ? 'new' : 'top';
    const uid = req.user ? Number(req.user.id) : 0;
    const orderSql = sort === 'new'
        ? 'COALESCE(c.is_pinned, 0) DESC, c.id DESC'
        : 'COALESCE(c.is_pinned, 0) DESC, COALESCE(c.likes_count, 0) DESC, COALESCE(c.is_hearted, 0) DESC, c.id DESC';
    const query = `
        SELECT c.*, COALESCE(c.parent_id, 0) as parent_id,
               COALESCE(c.is_pinned, 0) as is_pinned,
               COALESCE(c.is_hearted, 0) as is_hearted,
               COALESCE(c.likes_count, 0) as likes_count,
               u.icon as user_icon, u.role as user_role, u.display_name as user_display_name,
               CASE WHEN cl.user_id IS NOT NULL THEN 1 ELSE 0 END as my_liked
        FROM comments c
        LEFT JOIN users u ON c.user_id = u.id
        LEFT JOIN comment_likes cl ON cl.comment_id = c.id AND cl.user_id = ?
        WHERE c.video_id = ?
        ORDER BY ${orderSql}
    `;
    db.all(query, [uid, req.params.id], (err, rows) => {
        if (!err) return res.json(rows || []);
        console.warn('[Comments GET fallback]:', err.message);
        const fallbackSql = `
            SELECT c.*, 0 as parent_id, 0 as is_pinned, 0 as is_hearted, 0 as likes_count, 0 as my_liked,
                   u.icon as user_icon, u.role as user_role, u.display_name as user_display_name
            FROM comments c
            LEFT JOIN users u ON c.user_id = u.id
            WHERE c.video_id = ?
            ORDER BY c.id DESC
        `;
        db.all(fallbackSql, [req.params.id], (err2, rows2) => res.json(rows2 || []));
    });
});

router.post('/api/videos/:id/comments', requireAuth, async (req, res) => {
    const access = await checkVideoReadAccess(req, String(req.params.id || ''));
    if (!access.ok) return res.status(access.status || 403).json({ error: access.error || 'コメント権限がありません' });
    const content = stripHtmlAndCss((req.body && req.body.content) || '', 2000).trim();
    if (!content) return res.status(400).json({ error: 'コメントを入力してください' });
    if (pluginManager) {
        const mod = await pluginManager.moderateCommentIfEnabled(content);
        if (mod && mod.blocked) {
            return res.status(400).json({ error: mod.reason || '不適切な表現が検出されたため投稿できませんでした' });
        }
    }
    const requestedParentId = Math.max(0, parseInt((req.body && req.body.parent_id) || '0', 10) || 0);
    const replyToCommentId = Math.max(0, parseInt((req.body && req.body.reply_to_id) || '0', 10) || requestedParentId);
    const displayName = stripHtmlAndCss(req.user.display_name || req.user.username, 64).trim();

    // 返信への返信に対応: 返信先が既に子コメントの場合はルートスレッドIDへ自動統合しつつ、返信先ユーザーへ確実に通知
    let parentId = requestedParentId;
    let notifyTargetUserId = 0;
    if (requestedParentId > 0) {
        const pRow = await new Promise((resolve) => {
            db.get('SELECT id, user_id, parent_id, username FROM comments WHERE id = ? AND video_id = ?', [requestedParentId, req.params.id], (_e, r) => resolve(r || null));
        });
        if (pRow) {
            if (pRow.user_id) notifyTargetUserId = Number(pRow.user_id);
            if (pRow.parent_id && Number(pRow.parent_id) > 0) {
                parentId = Number(pRow.parent_id);
            }
        }
    }
    if (replyToCommentId > 0 && replyToCommentId !== requestedParentId) {
        const tRow = await new Promise((resolve) => {
            db.get('SELECT user_id FROM comments WHERE id = ? AND video_id = ?', [replyToCommentId, req.params.id], (_e, r) => resolve(r || null));
        });
        if (tRow && tRow.user_id) notifyTargetUserId = Number(tRow.user_id);
    }

    const onInserted = (newId) => {
        if (notifyTargetUserId > 0 && notifyTargetUserId !== Number(req.user.id)) {
            db.run(
                'INSERT INTO user_notifications (user_id, actor_id, type, video_id, title, body, url) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [notifyTargetUserId, req.user.id, 'reply', req.params.id, `${displayName} さんがあなたのコメントに返信しました`, content.slice(0, 140), `/video/watch.html?id=${encodeURIComponent(req.params.id)}`],
                () => {}
            );
        }
        res.json({ id: newId, parent_id: parentId, message: '投稿しました' });
    };
    db.run(
        "INSERT INTO comments (video_id, user_id, username, content, parent_id) VALUES (?, ?, ?, ?, ?)",
        [req.params.id, req.user.id, displayName, content, parentId],
        function(err) {
            if (!err) return onInserted(this.lastID);
            console.warn('[Comments POST retry without parent_id]:', err.message);
            db.run(
                "INSERT INTO comments (video_id, user_id, username, content) VALUES (?, ?, ?, ?)",
                [req.params.id, req.user.id, displayName, content],
                function(err2) {
                    if (err2) {
                        console.error('[Comments POST error]:', err2.message);
                        return res.status(500).json({ error: '保存に失敗しました' });
                    }
                    onInserted(this.lastID);
                }
            );
        }
    );
});

router.post('/api/comments/:id/like', requireAuth, (req, res) => {
    const cid = parseInt(req.params.id, 10) || 0;
    if (!cid) return res.status(400).json({ error: '無効なコメントIDです' });
    db.get('SELECT * FROM comment_likes WHERE comment_id = ? AND user_id = ?', [cid, req.user.id], (err, row) => {
        if (row) {
            db.run('DELETE FROM comment_likes WHERE comment_id = ? AND user_id = ?', [cid, req.user.id], () => {
                db.run('UPDATE comments SET likes_count = CASE WHEN COALESCE(likes_count, 0) > 0 THEN likes_count - 1 ELSE 0 END WHERE id = ?', [cid], () => {
                    res.json({ liked: false });
                });
            });
        } else {
            db.run('INSERT INTO comment_likes (comment_id, user_id) VALUES (?, ?)', [cid, req.user.id], () => {
                db.run('UPDATE comments SET likes_count = COALESCE(likes_count, 0) + 1 WHERE id = ?', [cid], () => {
                    res.json({ liked: true });
                });
            });
        }
    });
});

router.post('/api/comments/:id/heart', requireAuth, (req, res) => {
    const cid = parseInt(req.params.id, 10) || 0;
    db.get('SELECT c.*, v.uploader_id as video_uploader_id FROM comments c LEFT JOIN videos v ON c.video_id = v.id WHERE c.id = ?', [cid], (err, c) => {
        if (!c) return res.status(404).json({ error: 'コメントが見つかりません' });
        if (Number(c.video_uploader_id) !== Number(req.user.id) && req.user.role !== 'admin') {
            return res.status(403).json({ error: '投稿者のみハートを付けられます' });
        }
        const next = c.is_hearted ? 0 : 1;
        db.run('UPDATE comments SET is_hearted = ? WHERE id = ?', [next, cid], () => res.json({ is_hearted: Boolean(next) }));
    });
});

router.post('/api/comments/:id/pin', requireAuth, (req, res) => {
    const cid = parseInt(req.params.id, 10) || 0;
    db.get('SELECT c.*, v.uploader_id as video_uploader_id FROM comments c LEFT JOIN videos v ON c.video_id = v.id WHERE c.id = ?', [cid], (err, c) => {
        if (!c) return res.status(404).json({ error: 'コメントが見つかりません' });
        if (Number(c.video_uploader_id) !== Number(req.user.id) && req.user.role !== 'admin') {
            return res.status(403).json({ error: '投稿者のみピン留めできます' });
        }
        const next = c.is_pinned ? 0 : 1;
        db.run('UPDATE comments SET is_pinned = 0 WHERE video_id = ?', [c.video_id], () => {
            if (next) {
                db.run('UPDATE comments SET is_pinned = 1 WHERE id = ?', [cid], () => res.json({ is_pinned: true }));
            } else {
                res.json({ is_pinned: false });
            }
        });
    });
});

// コメント編集 (管理者 OR 動画投稿者 OR コメント投稿者本人)
router.put('/api/comments/:id', requireAuth, (req, res) => {
    const newContent = stripHtmlAndCss((req.body && req.body.content) || '', 2000).trim();
    if (!newContent) return res.status(400).json({ error: 'コメントを入力してください' });

    db.get(
        "SELECT c.*, v.uploader_id as video_uploader_id FROM comments c LEFT JOIN videos v ON c.video_id = v.id WHERE c.id = ?",
        [req.params.id],
        (err, comment) => {
            if (!comment) return res.status(404).json({ error: 'コメントが見つかりません' });
            const isAdmin = req.user.role === 'admin';
            const isVideoOwner = Number(comment.video_uploader_id) === Number(req.user.id);
            const isCommentAuthor = comment.user_id !== null && Number(comment.user_id) === Number(req.user.id);

            if (!isAdmin && !isVideoOwner && !isCommentAuthor) {
                return res.status(403).json({ error: '編集権限がありません' });
            }

            db.run("UPDATE comments SET content = ? WHERE id = ?", [newContent, req.params.id], () => {
                res.json({ message: 'コメントを更新しました' });
            });
        }
    );
});

// コメント削除 (管理者 OR 動画投稿者 OR コメント投稿者本人)
router.delete('/api/comments/:id', requireAuth, (req, res) => {
    db.get(
        "SELECT c.*, v.uploader_id as video_uploader_id FROM comments c LEFT JOIN videos v ON c.video_id = v.id WHERE c.id = ?",
        [req.params.id],
        (err, comment) => {
            if (!comment) return res.status(404).json({ error: 'コメントが見つかりません' });
            const isAdmin = req.user.role === 'admin';
            const isVideoOwner = Number(comment.video_uploader_id) === Number(req.user.id);
            const isCommentAuthor = comment.user_id !== null && Number(comment.user_id) === Number(req.user.id);

            if (!isAdmin && !isVideoOwner && !isCommentAuthor) {
                return res.status(403).json({ error: '削除権限がありません' });
            }

            db.run("DELETE FROM comments WHERE id = ? OR parent_id = ?", [req.params.id, req.params.id], () => {
                res.json({ message: 'コメントを削除しました' });
            });
        }
    );
});

// ==========================================
// カテゴリマスター API (管理機能対応)
// ==========================================
router.get('/api/categories', (req, res) => {
    db.all("SELECT * FROM categories ORDER BY sort_order ASC, id ASC", [], (err, rows) => res.json(rows || []));
});

router.post('/api/admin/categories', requireAdmin, (req, res) => {
    const { name, slug, sort_order } = req.body;
    if (!name || !slug) return res.status(400).json({ error: '名前とスラッグを入力してください' });
    db.run(
        "INSERT INTO categories (name, slug, sort_order) VALUES (?, ?, ?)",
        [name.trim(), slug.trim().toLowerCase(), parseInt(sort_order, 10) || 0],
        function(err) {
            if (err) return res.status(400).json({ error: '同じスラッグが既に存在します' });
            res.json({ id: this.lastID, message: 'カテゴリを追加しました' });
        }
    );
});

router.delete('/api/admin/categories/:id', requireAdmin, (req, res) => {
    db.run("DELETE FROM categories WHERE id = ?", [req.params.id], () => {
        res.json({ message: 'カテゴリを削除しました' });
    });
});

// ==========================================
// プレイリスト・シリーズ API (シーズン対応・一括追加・エピソード自動再生・公開非公開管理)
// ==========================================
router.get('/api/playlists', (req, res) => {
    let query = `
        SELECT p.*, u.display_name as uploader_name, u.icon as uploader_icon,
               (SELECT COUNT(*) FROM playlist_videos pv JOIN videos v0 ON v0.id = pv.video_id WHERE pv.playlist_id = p.id) as video_count,
               (SELECT COUNT(DISTINCT COALESCE(pv_s.season_number, 1)) FROM playlist_videos pv_s JOIN videos v_s ON v_s.id = pv_s.video_id WHERE pv_s.playlist_id = p.id) as season_count,
               (SELECT v.thumbnail FROM videos v JOIN playlist_videos pv2 ON v.id = pv2.video_id WHERE pv2.playlist_id = p.id ORDER BY COALESCE(pv2.season_number, 1) ASC, pv2.position ASC LIMIT 1) as first_thumbnail,
               (SELECT v.id FROM videos v JOIN playlist_videos pv3 ON v.id = pv3.video_id WHERE pv3.playlist_id = p.id ORDER BY COALESCE(pv3.season_number, 1) ASC, pv3.position ASC LIMIT 1) as first_video_id
        FROM playlists p
        LEFT JOIN users u ON p.user_id = u.id
    `;
    const params = [];
    if (!req.user) {
        query += " WHERE p.visibility = 'public' OR p.visibility IS NULL ";
    } else if (req.user.role !== 'admin') {
        query += " WHERE (p.visibility = 'public' OR p.visibility IS NULL OR p.user_id = ?) ";
        params.push(req.user.id);
    }
    query += " ORDER BY p.created_at DESC ";
    db.all(query, params, (err, lists) => res.json(lists || []));
});

// ログインユーザー自身のプレイリスト一覧 (動画追加モーダル用: video_id による含有チェック対応)
router.get('/api/user/playlists', requireAuth, (req, res) => {
    const checkVideoId = req.query.video_id;
    const query = `
        SELECT p.*,
               (SELECT COUNT(*) FROM playlist_videos pv WHERE pv.playlist_id = p.id) as video_count,
               (SELECT COUNT(DISTINCT COALESCE(pv_s.season_number, 1)) FROM playlist_videos pv_s WHERE pv_s.playlist_id = p.id) as season_count,
               (SELECT v.thumbnail FROM videos v JOIN playlist_videos pv2 ON v.id = pv2.video_id WHERE pv2.playlist_id = p.id ORDER BY COALESCE(pv2.season_number, 1) ASC, pv2.position ASC LIMIT 1) as first_thumbnail,
               (SELECT v.id FROM videos v JOIN playlist_videos pv4 ON v.id = pv4.video_id WHERE pv4.playlist_id = p.id ORDER BY COALESCE(pv4.season_number, 1) ASC, pv4.position ASC LIMIT 1) as first_video_id,
               ${checkVideoId ? `(SELECT COUNT(*) FROM playlist_videos pv3 WHERE pv3.playlist_id = p.id AND pv3.video_id = ?) as has_video` : '0 as has_video'}
        FROM playlists p
        WHERE p.user_id = ?
        ORDER BY p.created_at DESC
    `;
    const params = checkVideoId ? [checkVideoId, req.user.id] : [req.user.id];
    db.all(query, params, (err, rows) => {
        if (err) return res.status(500).json([]);
        res.json((rows || []).map(r => ({ ...r, has_video: Boolean(r.has_video) })));
    });
});

router.post('/api/playlists', requireAuth, (req, res) => {
    const { title, visibility, description } = req.body;
    const id = 'pl_' + Date.now();
    const vis = (visibility === 'private') ? 'private' : 'public';
    const cleanTitle = stripHtmlAndCss(title || '無題のプレイリスト', 200).trim() || '無題のプレイリスト';
    const cleanDesc = stripHtmlAndCss(description || '', 5000).trim();
    db.run(
        "INSERT INTO playlists (id, title, visibility, user_id, description) VALUES (?, ?, ?, ?, ?)",
        [id, cleanTitle, vis, req.user.id, cleanDesc],
        err => {
            if (err) return res.status(500).json({ error: err.message });
            db.run("INSERT OR IGNORE INTO playlist_seasons (playlist_id, season_number, title) VALUES (?, 1, 'シーズン1')", [id]);
            res.json({ id, message: 'プレイリストを作成しました', visibility: vis });
        }
    );
});

router.put('/api/playlists/:id', requireAuth, (req, res) => {
    db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (err, pl) => {
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.user_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '編集権限がありません' });
        }
        const title = (req.body.title !== undefined) ? stripHtmlAndCss(req.body.title, 200).trim() : pl.title;
        const visibility = (req.body.visibility !== undefined && ['public', 'unlisted', 'private'].includes(req.body.visibility)) ? req.body.visibility : pl.visibility;
        const description = (req.body.description !== undefined) ? stripHtmlAndCss(req.body.description, 5000).trim() : (pl.description || '');
        let thumbnail = pl.thumbnail;
        if (req.body.thumbnail !== undefined) {
            const rawT = String(req.body.thumbnail || '').trim();
            if (!rawT) thumbnail = null;
            else if (isSafeFilename(rawT) && ALLOWED_IMAGE_EXTS.has(path.extname(rawT).toLowerCase())) thumbnail = rawT;
            else if (/^\/video\/(uploads|stream)\/[a-zA-Z0-9._\/-]+$/.test(rawT) && !rawT.includes('..')) thumbnail = rawT;
        }
        db.run(
            "UPDATE playlists SET title = ?, visibility = ?, description = ?, thumbnail = ? WHERE id = ?",
            [title, visibility, description, thumbnail, req.params.id],
            (updateErr) => {
                if (updateErr) return res.status(500).json({ error: updateErr.message });
                res.json({ message: 'プレイリスト設定を更新しました', title, visibility, description });
            }
        );
    });
});

router.get('/api/playlists/:id', (req, res) => {
    db.get("SELECT p.*, u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username FROM playlists p LEFT JOIN users u ON p.user_id = u.id WHERE p.id = ?", [req.params.id], (err, pl) => {
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.visibility === 'private' && (!req.user || (pl.user_id !== req.user.id && req.user.role !== 'admin'))) {
            return res.status(403).json({ error: '非公開のプレイリストです' });
        }
        const uidForProgress = req.user ? req.user.id : -1;
        const pidForProgress = req.activeProfile ? req.activeProfile.id : 0;
        db.all(`
            SELECT pv.video_id, pv.position, pv.added_at, COALESCE(pv.season_number, 1) as season_number,
                   v.title, v.thumbnail, v.duration, v.description, v.views, v.created_at,
                   v.visibility, v.allowed_users, v.uploader_id, v.scheduled_at, v.status, v.rating,
                   u.display_name as uploader_name, u.icon as uploader_icon,
                   COALESCE(vp.position, 0) as watch_position, vp.updated_at as watched_at
            FROM playlist_videos pv 
            JOIN videos v ON pv.video_id = v.id
            LEFT JOIN users u ON v.uploader_id = u.id
            LEFT JOIN profile_video_progress vp ON vp.video_id = pv.video_id AND vp.user_id = ? AND vp.profile_id = ?
            WHERE pv.playlist_id = ? 
            ORDER BY COALESCE(pv.season_number, 1) ASC, pv.position ASC, pv.added_at ASC
        `, [uidForProgress, pidForProgress, req.params.id], (err2, videos) => {
            const isAdmin = Boolean(req.user && req.user.role === 'admin');
            const nowMs = Date.now();
            const effMaxRating = getEffectiveMaxRating(req, 'all');
            const vidList = (videos || []).filter(v => {
                const isOwner = Boolean(req.user && Number(v.uploader_id) === Number(req.user.id));
                if (isAdmin || isOwner) return true;
                if (v.visibility === 'private') return false;
                if ((v.visibility === 'specific' || v.visibility === 'friends') && !canUserAccessVideo(v, req.user, '')) return false;
                if (v.scheduled_at && new Date(String(v.scheduled_at).trim().replace(' ', 'T')).getTime() > nowMs) return false;
                if (effMaxRating !== 'all' && !isAllowedByMaxRating(v.rating, effMaxRating)) return false;
                return true;
            });
            db.all("SELECT * FROM playlist_seasons WHERE playlist_id = ? ORDER BY season_number ASC", [req.params.id], (sErr, seasonRows) => {
                const seasonMap = new Map();
                (seasonRows || []).forEach(sr => {
                    const sNum = Number(sr.season_number) || 1;
                    seasonMap.set(sNum, {
                        season_number: sNum,
                        title: sr.title || `シーズン${sNum}`,
                        thumbnail: sr.thumbnail || null,
                        description: sr.description || '',
                        video_count: 0,
                        first_video_id: null,
                        first_thumbnail: null
                    });
                });
                vidList.forEach(v => {
                    const sNum = Number(v.season_number) || 1;
                    if (!seasonMap.has(sNum)) {
                        seasonMap.set(sNum, {
                            season_number: sNum,
                            title: `シーズン${sNum}`,
                            thumbnail: null,
                            description: '',
                            video_count: 0,
                            first_video_id: null,
                            first_thumbnail: null
                        });
                    }
                    const entry = seasonMap.get(sNum);
                    entry.video_count += 1;
                    if (!entry.first_video_id) {
                        entry.first_video_id = v.video_id;
                        entry.first_thumbnail = v.thumbnail;
                    }
                });
                if (seasonMap.size === 0) {
                    seasonMap.set(1, {
                        season_number: 1,
                        title: 'シーズン1',
                        thumbnail: null,
                        description: '',
                        video_count: 0,
                        first_video_id: null,
                        first_thumbnail: null
                    });
                }
                pl.videos = vidList;
                pl.video_count = vidList.length;
                pl.seasons = Array.from(seasonMap.values()).sort((a, b) => a.season_number - b.season_number);
                res.json(pl);
            });
        });
    });
});

// プレイリストに動画を追加 (単体・シーズン指定対応)
router.post('/api/playlists/:id/videos', requireAuth, (req, res) => {
    const { video_id, season_number } = req.body;
    if (!video_id) return res.status(400).json({ error: 'video_id is required' });
    const sNum = Math.max(1, parseInt(season_number, 10) || 1);

    db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (err, pl) => {
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.user_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '追加権限がありません' });
        }

        db.run("INSERT OR IGNORE INTO playlist_seasons (playlist_id, season_number, title) VALUES (?, ?, ?)", [req.params.id, sNum, `シーズン${sNum}`]);
        db.get("SELECT COALESCE(MAX(position), 0) as maxPos FROM playlist_videos WHERE playlist_id = ? AND COALESCE(season_number, 1) = ?", [req.params.id, sNum], (err2, row) => {
            const nextPos = (row?.maxPos || 0) + 1;
            db.run(
                "INSERT OR REPLACE INTO playlist_videos (playlist_id, video_id, position, season_number) VALUES (?, ?, ?, ?)",
                [req.params.id, video_id, nextPos, sNum],
                () => res.json({ message: '動画をプレイリストに追加しました', season_number: sNum })
            );
        });
    });
});

// プレイリストへ複数動画を一括追加 (管理画面・シリーズ整理用)
router.post('/api/playlists/:id/videos/batch', requireAuth, async (req, res) => {
    const videoIds = Array.isArray(req.body && req.body.video_ids) ? req.body.video_ids.map(v => String(v || '').trim()).filter(Boolean) : [];
    const sNum = Math.max(1, parseInt(req.body && req.body.season_number, 10) || 1);
    if (videoIds.length === 0) return res.status(400).json({ error: '追加する動画を選択してください' });

    const pl = await new Promise(r => db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (e, row) => r(row)));
    if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
    if (pl.user_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: '追加権限がありません' });
    }

    await new Promise(r => db.run("INSERT OR IGNORE INTO playlist_seasons (playlist_id, season_number, title) VALUES (?, ?, ?)", [req.params.id, sNum, `シーズン${sNum}`], () => r()));
    const maxRow = await new Promise(r => db.get("SELECT COALESCE(MAX(position), 0) as maxPos FROM playlist_videos WHERE playlist_id = ? AND COALESCE(season_number, 1) = ?", [req.params.id, sNum], (e, row) => r(row)));
    let pos = maxRow?.maxPos || 0;

    for (const vid of videoIds) {
        pos += 1;
        await new Promise(r => db.run(
            "INSERT OR REPLACE INTO playlist_videos (playlist_id, video_id, position, season_number) VALUES (?, ?, ?, ?)",
            [req.params.id, vid, pos, sNum],
            () => r()
        ));
    }
    res.json({ message: `${videoIds.length}本の動画をシーズン${sNum}に追加しました`, count: videoIds.length, season_number: sNum });
});

// プレイリスト内の動画のシーズン変更・並び順移動
router.put('/api/playlists/:id/videos/:videoId', requireAuth, async (req, res) => {
    const pl = await new Promise(r => db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (e, row) => r(row)));
    if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
    if (pl.user_id !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: '編集権限がありません' });
    }

    const cur = await new Promise(r => db.get("SELECT *, COALESCE(season_number, 1) as sn FROM playlist_videos WHERE playlist_id = ? AND video_id = ?", [req.params.id, req.params.videoId], (e, row) => r(row)));
    if (!cur) return res.status(404).json({ error: '該当エピソードが見つかりません' });

    if (req.body.season_number !== undefined) {
        const nextSeason = Math.max(1, parseInt(req.body.season_number, 10) || 1);
        await new Promise(r => db.run("INSERT OR IGNORE INTO playlist_seasons (playlist_id, season_number, title) VALUES (?, ?, ?)", [req.params.id, nextSeason, `シーズン${nextSeason}`], () => r()));
        const maxRow = await new Promise(r => db.get("SELECT COALESCE(MAX(position), 0) as mp FROM playlist_videos WHERE playlist_id = ? AND COALESCE(season_number, 1) = ?", [req.params.id, nextSeason], (e, row) => r(row)));
        const nextPos = req.body.position !== undefined ? (parseInt(req.body.position, 10) || 1) : ((maxRow?.mp || 0) + 1);
        db.run("UPDATE playlist_videos SET season_number = ?, position = ? WHERE playlist_id = ? AND video_id = ?", [nextSeason, nextPos, req.params.id, req.params.videoId], () => {
            res.json({ message: 'エピソードのシーズンを更新しました', season_number: nextSeason, position: nextPos });
        });
        return;
    }

    if (req.body.direction === 'up' || req.body.direction === 'down') {
        const sNum = cur.sn;
        const list = await new Promise(r => db.all("SELECT video_id, position FROM playlist_videos WHERE playlist_id = ? AND COALESCE(season_number, 1) = ? ORDER BY position ASC, added_at ASC", [req.params.id, sNum], (e, rows) => r(rows || [])));
        const idx = list.findIndex(x => x.video_id === req.params.videoId);
        const swapIdx = req.body.direction === 'up' ? idx - 1 : idx + 1;
        if (idx !== -1 && swapIdx >= 0 && swapIdx < list.length) {
            const tmp = list[idx];
            list[idx] = list[swapIdx];
            list[swapIdx] = tmp;
            for (let i = 0; i < list.length; i++) {
                await new Promise(r => db.run("UPDATE playlist_videos SET position = ? WHERE playlist_id = ? AND video_id = ?", [i + 1, req.params.id, list[i].video_id], () => r()));
            }
        }
        return res.json({ message: '並び順を更新しました' });
    }

    res.json({ message: '変更なし' });
});

// シーズン設定作成・更新 (タイトル / サムネイル / 説明)
router.put('/api/playlists/:id/seasons/:seasonNumber', requireAuth, (req, res) => {
    const sNum = Math.max(1, parseInt(req.params.seasonNumber, 10) || 1);
    db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (err, pl) => {
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.user_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '編集権限がありません' });
        }
        const title = String(req.body.title || `シーズン${sNum}`).trim().slice(0, 200);
        let thumbnail = null;
        if (req.body.thumbnail !== undefined && req.body.thumbnail) {
            const rawT = String(req.body.thumbnail).trim();
            if (isSafeFilename(rawT) && ALLOWED_IMAGE_EXTS.has(path.extname(rawT).toLowerCase())) thumbnail = rawT;
            else if (/^\/video\/(uploads|stream)\/[a-zA-Z0-9._\/-]+$/.test(rawT) && !rawT.includes('..')) thumbnail = rawT;
        }
        const description = req.body.description !== undefined ? String(req.body.description).trim().slice(0, 3000) : '';
        db.run(
            "INSERT OR REPLACE INTO playlist_seasons (playlist_id, season_number, title, thumbnail, description) VALUES (?, ?, ?, ?, ?)",
            [req.params.id, sNum, title, thumbnail, description],
            (uErr) => {
                if (uErr) return res.status(500).json({ error: uErr.message });
                res.json({ message: `シーズン${sNum}の設定を保存しました`, season_number: sNum, title, thumbnail });
            }
        );
    });
});

// プレイリストから動画を削除
router.delete('/api/playlists/:id/videos/:videoId', requireAuth, (req, res) => {
    db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (err, pl) => {
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.user_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '削除権限がありません' });
        }

        db.run("DELETE FROM playlist_videos WHERE playlist_id = ? AND video_id = ?", [req.params.id, req.params.videoId], () => {
            res.json({ message: '動画をプレイリストから削除しました' });
        });
    });
});

// プレイリスト削除
router.delete('/api/playlists/:id', requireAuth, (req, res) => {
    db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (err, pl) => {
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.user_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: '削除権限がありません' });
        }

        db.run("DELETE FROM playlists WHERE id = ?", [req.params.id], () => {
            db.run("DELETE FROM playlist_videos WHERE playlist_id = ?", [req.params.id], () => {
                db.run("DELETE FROM playlist_seasons WHERE playlist_id = ?", [req.params.id], () => {
                    res.json({ message: 'プレイリストを削除しました' });
                });
            });
        });
    });
});

// プレイリスト・シーズン専用画像配信 (未作成時は第1話サムネ→デフォルト画像へフォールバックし404を防止)
router.get('/uploads/playlists/:plId/:file', async (req, res) => {
    const plId = String(req.params.plId || '');
    const file = String(req.params.file || '');
    if (!isSafeId(plId) || !isSafeFilename(file) || !ALLOWED_IMAGE_EXTS.has(path.extname(file).toLowerCase())) {
        return res.status(400).send('Bad request');
    }
    const fp = resolveInside(path.join(__dirname, 'uploads', 'playlists'), plId, file);
    if (fp && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.sendFile(fp, { dotfiles: 'deny' });
    }
    try {
        const firstEp = await new Promise(r => db.get(`
            SELECT pv.video_id, v.thumbnail
            FROM playlist_videos pv
            JOIN videos v ON v.id = pv.video_id
            WHERE pv.playlist_id = ?
            ORDER BY COALESCE(pv.season_number, 1) ASC, pv.position ASC
            LIMIT 1
        `, [plId], (e, row) => r(row || null)));
        if (firstEp && firstEp.video_id && isSafeId(firstEp.video_id)) {
            const uploadsRoot = path.join(__dirname, 'uploads');
            const thumbName = firstEp.thumbnail ? path.basename(String(firstEp.thumbnail)) : 'thumbnail.jpg';
            const cands = [
                resolveInside(uploadsRoot, firstEp.video_id, 'thumb', 'poster', thumbName),
                resolveInside(uploadsRoot, firstEp.video_id, 'thumb', 'poster', 'thumb_sm.webp'),
                resolveInside(uploadsRoot, firstEp.video_id, 'thumb', 'poster', 'thumbnail.jpg'),
                resolveInside(uploadsRoot, firstEp.video_id, 'thumbnail.jpg')
            ];
            const found = cands.find(p => p && fs.existsSync(p) && fs.statSync(p).isFile() && fs.statSync(p).size > 200);
            if (found) {
                res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
                res.setHeader('Cache-Control', 'public, max-age=3600');
                return res.sendFile(found, { dotfiles: 'deny' });
            }
        }
    } catch (e) {}
    const defThumb = safeJoin(__dirname, 'public', 'default_thumb.jpg');
    if (fs.existsSync(defThumb)) {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.type('image/jpeg');
        return res.sendFile(defThumb);
    }
    res.status(404).send('Not found');
});

// 既存ABEMA動画の公式サムネイル一括再取得・修復ヘルパー
async function repairExistingAbemaThumbnails() {
    const repairLog = (msg) => {
        console.log(msg);
        try {
            fs.appendFileSync(safeJoin(__dirname, 'logs', 'abema_repair.log'), `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
        } catch (e) {}
    };
    const dirs = getLogDirs().filter(d => fs.existsSync(d));
    repairLog(`[Start] dirs=${JSON.stringify(dirs)}`);
    if (dirs.length === 0) return { repaired: 0, scanned: 0 };
    const rows = await new Promise(r => db.all("SELECT id FROM videos", [], (e, rows) => r(rows || [])));
    const targets = [];
    for (const row of rows) {
        const outDir = safeJoin(__dirname, 'uploads', row.id);
        const markerFile = safeJoin(outDir, 'thumb', 'poster', '.abema_official');
        if (fs.existsSync(markerFile)) continue;
        let foundUrl = null;
        for (const d of dirs) {
            const logFile = safeJoin(d, `yt_${row.id}.log`);
            if (!fs.existsSync(logFile)) continue;
            try {
                const logText = fs.readFileSync(logFile, 'utf8');
                const m = logText.match(/URL:\s*(https:\/\/abema\.tv\/video\/episode\/[^\s\r\n]+)/i);
                if (m) { foundUrl = m[1]; break; }
            } catch (e) {}
        }
        if (foundUrl) targets.push({ id: row.id, url: foundUrl, outDir, markerFile });
    }
    repairLog(`[Targets] count=${targets.length} (db rows=${rows.length})`);

    let repaired = 0;
    const concurrency = 4;
    let cursor = 0;
    const worker = async () => {
        while (cursor < targets.length) {
            const t = targets[cursor++];
            try {
                let thumbUrl = '';
                try {
                    const pageRes = await fetchWebResource(t.url, '', 25000);
                    const pageMeta = pageRes && pageRes.text ? extractMetaFromHtml(pageRes.text, pageRes.finalUrl || t.url) : { thumbnail: '' };
                    if (pageMeta.thumbnail && pageMeta.thumbnail.startsWith('http')) {
                        thumbUrl = pageMeta.thumbnail;
                    }
                } catch (e) {}
                if (!thumbUrl) {
                    const epId = extractAbemaEpisodeId(t.url);
                    if (epId) thumbUrl = await findAbemaCdnThumbUrl(epId);
                }
                if (!thumbUrl) {
                    repairLog(`[Skip] ${t.id} url=${t.url} (no HTML og:image and no CDN thumb001/thumb002)`);
                    continue;
                }
                initVideoDirs(t.outDir);
                const destPoster = safeJoin(t.outDir, 'thumb', 'poster', 'thumbnail.jpg');
                const destRoot = safeJoin(t.outDir, 'thumbnail.jpg');
                const ok = await saveRemoteThumbnailAsJpg(thumbUrl, destPoster, destRoot, t.id);
                repairLog(`[Save] ${t.id} ok=${ok} thumb=${thumbUrl.slice(0, 90)}`);
                if (ok) {
                    repaired++;
                    try { fs.writeFileSync(t.markerFile, thumbUrl, 'utf8'); } catch (e) {}
                }
            } catch (e) {
                repairLog(`[Err] ${t.id} url=${t.url} err=${e.message}`);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
    repairLog(`[Done] repaired=${repaired}/${targets.length}`);
    return { repaired, scanned: targets.length };
}

setTimeout(() => {
    repairExistingAbemaThumbnails().then(r => {
        if (r.repaired > 0) console.log(`[ABEMA Thumb Repair] 公式サムネイル ${r.repaired}/${r.scanned} 件を補完しました`);
    }).catch(() => {});
}, 8000);

// 既存ABEMA動画の公式サムネイル一括再取得・修復 API
router.post('/api/admin/videos/repair-abema-thumbnails', requireAdmin, async (req, res) => {
    try {
        const { repaired, scanned } = await repairExistingAbemaThumbnails();
        res.json({ message: `ABEMA公式サムネイルを ${repaired}件 修復しました (対象 ${scanned}件)`, repaired, scanned });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 特定の動画が属するプレイリストを取得する便利API (非公開プレイリストは本人/管理者以外から隠蔽)
router.get('/api/videos/:id/playlists', (req, res) => {
    const isAdmin = Boolean(req.user && req.user.role === 'admin');
    const uid = req.user ? Number(req.user.id) : -1;
    const query = `
        SELECT p.id, p.title, COALESCE(pv.season_number, 1) as season_number
        FROM playlists p 
        JOIN playlist_videos pv ON p.id = pv.playlist_id 
        WHERE pv.video_id = ?
          AND (p.visibility = 'public' OR p.visibility IS NULL OR ? = 1 OR p.user_id = ?)
        LIMIT 1
    `;
    db.get(query, [req.params.id, isAdmin ? 1 : 0, uid], (err, row) => res.json(row || null));
});

// ==========================================
// ワイルドカードストリーミング解決 (VOD & OBS Live 完全対応)
// ==========================================
// 1. OBS ライブストリーム配信ルート

router.get(/^\/stream\/live\/([^\/]+)\/(.+)$/, (req, res) => {
    const idOrKey = String(req.params[0] || '');
    const file = String(req.params[1] || '').split('?')[0];

    if (!isSafeId(idOrKey) || !isSafeFilename(file) || (!file.endsWith('.m3u8') && !file.endsWith('.ts'))) {
        return res.status(400).send('Bad request');
    }

    db.get("SELECT id, uploader_id, stream_key, visibility, password FROM live_streams WHERE id = ? OR stream_key = ?", [idOrKey, idOrKey], (err, liveRow) => {
        if (!liveRow || !liveRow.stream_key || !isSafeId(liveRow.stream_key)) {
            return res.status(404).send('Live stream not found');
        }
        const isOwnerOrAdmin = Boolean(req.user && (Number(req.user.id) === Number(liveRow.uploader_id) || req.user.role === 'admin'));
        // URLへ生stream_keyを直接指定できるのは配信者本人・管理者のみ
        if (idOrKey === liveRow.stream_key && idOrKey !== liveRow.id && !isOwnerOrAdmin) {
            return res.status(403).send('Forbidden');
        }
        const hasPassword = Boolean(liveRow.password && String(liveRow.password).trim() !== '');
        if ((liveRow.visibility === 'private' || hasPassword) && !isOwnerOrAdmin) {
            if (!hasValidStreamCookieForVideo(req, 'live_' + liveRow.id)) {
                return res.status(403).send('Forbidden');
            }
        }

        const streamKey = liveRow.stream_key;
        const hlsRoot = path.join(__dirname, 'uploads', 'live_hls');
        const candidatePaths = [
            resolveInside(hlsRoot, 'live', streamKey, file),
            resolveInside(hlsRoot, streamKey, file)
        ].filter(Boolean);

        let filePath = null;
        for (const p of candidatePaths) {
            if (fs.existsSync(p) && fs.statSync(p).isFile()) { filePath = p; break; }
        }

        res.header('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.header('X-Accel-Buffering', 'no');
        res.header('Access-Control-Allow-Origin', req.headers.origin || '*');
        res.header('Access-Control-Allow-Credentials', 'true');

        if (filePath) {
            if (file.endsWith('.m3u8')) {
                res.type('application/vnd.apple.mpegurl');
                if (Math.random() < 0.15) logLive('HLS_PLAY', `m3u8 配信成功: /stream/live/${liveRow.id}/${file}`);
            } else if (file.endsWith('.ts')) {
                res.type('video/mp2t');
            }
            return res.sendFile(filePath, { dotfiles: 'deny' });
        }

        logLive('HLS_WAIT', `セグメント未生成待機: /stream/live/${liveRow.id}/${file} (FFmpeg生成待ち)`);

        // フォールバック: NodeMediaServer 内蔵 HTTP サーバー (ポート 8000) へリバースプロキシ
        const proxyReq = http.request({
            host: '127.0.0.1',
            port: 8000,
            path: `/live/${encodeURIComponent(streamKey)}/${encodeURIComponent(file)}`,
            method: 'GET'
        }, (proxyRes) => {
            if (proxyRes.statusCode === 200) {
                res.status(200);
                if (file.endsWith('.m3u8')) res.type('application/vnd.apple.mpegurl');
                else if (file.endsWith('.ts')) res.type('video/mp2t');
                proxyRes.pipe(res);
            } else {
                res.status(404).send('Live stream segment not ready');
            }
        });

        proxyReq.on('error', () => {
            res.status(404).send('Live stream segment not ready');
        });

        proxyReq.end();
    });
});

// ⚡ ディスク上のセグメントから現在変換完了している秒数を計算する
function getProcessedSeconds(videoId) {
    try {
        const vDir = safeJoin(__dirname, 'uploads', videoId, 'video');
        if (!fs.existsSync(vDir)) return 0;
        const dirs = fs.readdirSync(vDir);
        let maxSec = 0;
        for (const d of dirs) {
            const qDir = safeJoin(vDir, d);
            if (!fs.statSync(qDir).isDirectory()) continue;
            const m3u8Path = safeJoin(qDir, `${d}.m3u8`);
            if (fs.existsSync(m3u8Path)) {
                const text = fs.readFileSync(m3u8Path, 'utf8');
                let sec = 0;
                let m;
                const re = /#EXTINF:([0-9.]+)/g;
                while ((m = re.exec(text)) !== null) {
                    sec += parseFloat(m[1]) || 0;
                }
                if (sec > maxSec) maxSec = sec;
            } else {
                const files = fs.readdirSync(qDir);
                const tsCount = files.filter(f => f.endsWith('.ts')).length;
                const sec = tsCount * 4;
                if (sec > maxSec) maxSec = sec;
            }
        }
        return Math.round(maxSec * 10) / 10;
    } catch(e) {
        return 0;
    }
}

// ⚡ 変換中プレビュー対応: 画質ごとのプレイリスト取得 & セグメント動的M3U8補完
// isProcessing=true の場合、#EXT-X-ENDLIST を付けないライブ風応答にする
function getOrGenerateQualityM3u8(videoId, qualityName, queryOrBuilder = '', isProcessing = false) {
    const qDir = safeJoin(__dirname, 'uploads', videoId, 'video', qualityName);
    const m3u8Path = safeJoin(qDir, `${qualityName}.m3u8`);
    const makeQ = (f) => (typeof queryOrBuilder === 'function' ? queryOrBuilder(f) : String(queryOrBuilder || ''));

    // 1. ディスクに .m3u8 が存在する場合 (完成版または進行中)
    if (fs.existsSync(m3u8Path)) {
        try {
            let content = fs.readFileSync(m3u8Path, 'utf8');
            if (queryOrBuilder) {
                content = content.replace(/^([^#\s]+\.(?:ts|m3u8))(?:\?[^\s]*)?$/gm, (_, fn) => `${fn}${makeQ(fn)}`);
            }
            // 変換完了 (m3u8に#EXT-X-ENDLISTが含まれる)
            if (content.includes('#EXT-X-ENDLIST')) {
                return { content, processing: false };
            }
            // 変換中で m3u8 は存在するが ENDLIST がまだない場合
            // → EVENT型プレイリストとしてVHSが自動ポーリング & シームレス追従
            if (isProcessing) {
                // PLAYLIST-TYPE:EVENT を付与 (なければ追加)
                if (!content.includes('#EXT-X-PLAYLIST-TYPE')) {
                    content = content.replace(/(#EXT-X-VERSION:[^\n]+\n)/, '$1#EXT-X-PLAYLIST-TYPE:EVENT\n');
                    if (!content.includes('#EXT-X-PLAYLIST-TYPE')) {
                        content = '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n' + content.replace('#EXTM3U\n', '');
                    }
                }
                // ポーリング間隔を短縮するためTARGETDURATIONを小さく上書き (VHSはこの値/2秒ごとにポーリング)
                content = content.replace(/#EXT-X-TARGETDURATION:\d+/, '#EXT-X-TARGETDURATION:4');
                return { content, processing: true };
            }
            // isProcessing が不明の場合は ENDLIST を付けて安全にVOD返し
            content += '\n#EXT-X-ENDLIST\n';
            return { content, processing: false };
        } catch(e) {}
    }

    // 2. ディスクに .m3u8 が無くても .ts セグメントが存在する場合 (変換途中プレビュー)
    if (fs.existsSync(qDir)) {
        try {
            const files = fs.readdirSync(qDir);
            const tsFiles = files
                .filter(f => f.endsWith('.ts'))
                .sort((a, b) => {
                    const numA = parseInt(a.replace(/\D/g, '') || 0, 10);
                    const numB = parseInt(b.replace(/\D/g, '') || 0, 10);
                    return numA - numB;
                });

            if (tsFiles.length > 0) {
                let lines = [
                    '#EXTM3U',
                    '#EXT-X-VERSION:3',
                    '#EXT-X-INDEPENDENT-SEGMENTS',
                    '#EXT-X-TARGETDURATION:4',
                    '#EXT-X-MEDIA-SEQUENCE:0',
                    // EVENT型: 新セグメントを追記可能 & シーク可能。VHS/hls.jsが自動ポーリングで追従
                    isProcessing ? '#EXT-X-PLAYLIST-TYPE:EVENT' : '#EXT-X-PLAYLIST-TYPE:VOD'
                ];
                tsFiles.forEach(ts => {
                    lines.push('#EXTINF:4.000000,');
                    lines.push(ts + makeQ(ts));
                });
                // 変換完了時のみ ENDLIST を付ける
                if (!isProcessing) {
                    lines.push('#EXT-X-ENDLIST');
                }
                const content = lines.join('\n') + '\n';
                return { content, processing: isProcessing };
            }
        } catch(e) {}
    }

    return null;
}

// 2. 一般 VOD HLS ストリーミング解決 (オリジナル動的認証・マルチビットレート・拡張ROM対応)
router.get(/^\/stream\/([^\/]+)\/(.+)$/, async (req, res) => {
    const id = String(req.params[0] || '');
    const rawFile = String(req.params[1] || '');
    const file = rawFile.split('?')[0];

    if (!isSafeId(id) || !file || file.includes('\0') || file.includes('\\')) {
        return res.status(400).send('Bad Request');
    }
    const videoRoot = resolveInside(path.join(__dirname, 'uploads'), id);
    if (!videoRoot) return res.status(400).send('Bad Request');

    // 非公開・限定動画のサムネイル/スプライト/seek.vtt 保護チェック
    const canViewPublicAsset = async () => {
        const vRow = await new Promise(r => db.get("SELECT visibility, allowed_users, uploader_id, password FROM videos WHERE id = ?", [id], (e, row) => r(row || null)));
        if (!vRow) return { allowed: false, exists: false };
        if (vRow.visibility !== 'private' && vRow.visibility !== 'specific' && vRow.visibility !== 'friends') {
            return { allowed: true, exists: true };
        }
        const isOwnerOrAdmin = req.user && (Number(vRow.uploader_id) === Number(req.user.id) || req.user.role === 'admin');
        if (isOwnerOrAdmin) return { allowed: true, exists: true };
        if ((vRow.visibility === 'specific' || vRow.visibility === 'friends') && canUserAccessVideo(vRow, req.user, '')) return { allowed: true, exists: true };
        if (hasValidStreamCookieForVideo(req, id)) return { allowed: true, exists: true };
        return { allowed: false, exists: true };
    };

    // カード用軽量 WebP サムネイル (480px幅) オンデマンド生成 & キャッシュ配信
    if (file === 'thumb_sm.webp') {
        const perm = await canViewPublicAsset();
        if (!perm.allowed) {
            const defThumb = safeJoin(__dirname, 'public', 'default_thumb.jpg');
            if (fs.existsSync(defThumb)) { res.set('Cache-Control', 'no-store'); res.type('image/jpeg'); return res.sendFile(defThumb); }
            return res.status(403).send('Forbidden');
        }
        const hasVersionParam = Boolean(req.query && req.query.v);
        const smCacheHeader = hasVersionParam ? 'public, max-age=604800, immutable' : 'public, max-age=60, must-revalidate';
        const requestedThumb = (req.query && req.query.v && isSafeFilename(path.basename(String(req.query.v))))
            ? path.basename(String(req.query.v))
            : null;
        const posterCandList = [];
        if (requestedThumb && requestedThumb !== 'thumb_sm.webp') {
            posterCandList.push(
                resolveInside(videoRoot, 'thumb', 'poster', requestedThumb),
                resolveInside(videoRoot, requestedThumb),
                resolveInside(videoRoot, 'thumb', 'seek', requestedThumb)
            );
        }
        posterCandList.push(
            resolveInside(videoRoot, 'thumb', 'poster', 'thumbnail.jpg'),
            resolveInside(videoRoot, 'thumbnail.jpg')
        );
        const posterCand = posterCandList.find(p => p && fs.existsSync(p) && fs.statSync(p).size > 200);

        const smPath = resolveInside(videoRoot, 'thumb', 'poster', 'thumb_sm.webp');
        const smExists = Boolean(smPath && fs.existsSync(smPath) && fs.statSync(smPath).size > 200);
        const smStale = Boolean(smExists && posterCand && fs.statSync(posterCand).mtimeMs > fs.statSync(smPath).mtimeMs + 500);
        if (smExists && !smStale) {
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            res.header('Cache-Control', smCacheHeader);
            res.type('image/webp');
            return res.sendFile(smPath, { dotfiles: 'deny' });
        }

        if (posterCand && smPath) {
            try {
                fs.mkdirSync(path.dirname(smPath), { recursive: true });
                await new Promise((resolve) => {
                    ffmpeg(posterCand)
                        .outputOptions(['-vf', 'scale=480:-2', '-c:v', 'libwebp', '-quality', '78'])
                        .output(smPath)
                        .on('end', resolve)
                        .on('error', resolve)
                        .run();
                });
                if (fs.existsSync(smPath) && fs.statSync(smPath).size > 200) {
                    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
                    res.header('Cache-Control', smCacheHeader);
                    res.type('image/webp');
                    return res.sendFile(smPath, { dotfiles: 'deny' });
                }
            } catch (e) {}
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            res.header('Cache-Control', smCacheHeader);
            return res.sendFile(posterCand, { dotfiles: 'deny' });
        }
        if (await proxyRemoteFile(req, res, id, 'thumb/poster/thumbnail.jpg', 'image/jpeg')) return;
        const defThumb = safeJoin(__dirname, 'public', 'default_thumb.jpg');
        if (fs.existsSync(defThumb)) { res.type('image/jpeg'); return res.sendFile(defThumb); }
        return res.status(404).send('Thumbnail not found');
    }

    // サムネイル画像 & スプライト/WebVTT 配信 (ローカル未所持時は拡張ROMからも取得)
    if (file.endsWith('.jpg') || file.endsWith('.png') || file.endsWith('.webp')) {
        const perm = await canViewPublicAsset();
        if (!perm.allowed) {
            const defThumb = safeJoin(__dirname, 'public', 'default_thumb.jpg');
            if (fs.existsSync(defThumb)) { res.set('Cache-Control', 'no-store'); res.type('image/jpeg'); return res.sendFile(defThumb); }
            return res.status(403).send('Forbidden');
        }
        const basename = path.basename(file);
        if (!isSafeFilename(basename)) return res.status(400).send('Bad Request');
        let thumbPath = resolveInside(videoRoot, file);
        if (!thumbPath || !fs.existsSync(thumbPath)) {
            if (basename.startsWith('thumb_') || basename === 'sprite.jpg') thumbPath = resolveInside(videoRoot, 'thumb', 'seek', basename);
            else thumbPath = resolveInside(videoRoot, 'thumb', 'poster', basename);
            if (!thumbPath || !fs.existsSync(thumbPath)) thumbPath = resolveInside(videoRoot, basename);
        }
        if (thumbPath && fs.existsSync(thumbPath) && fs.statSync(thumbPath).isFile()) {
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            res.header('Cache-Control', 'public, max-age=86400');
            return res.sendFile(thumbPath, { dotfiles: 'deny' });
        }

        const remoteThumbRel = (basename.startsWith('thumb_') || basename === 'sprite.jpg') ? `thumb/seek/${basename}` : `thumb/poster/${basename}`;
        if (await proxyRemoteFile(req, res, id, remoteThumbRel, 'image/jpeg')) return;
        if (await proxyRemoteFile(req, res, id, basename, 'image/jpeg')) return;

        const defThumb = safeJoin(__dirname, 'public', 'default_thumb.jpg');
        if (fs.existsSync(defThumb)) {
            res.type('image/jpeg');
            return res.sendFile(defThumb);
        }
        return res.status(404).send('Thumbnail not found');
    }

    if (file.endsWith('.vtt')) {
        const vttCandidate = resolveInside(videoRoot, file);
        if (!vttCandidate) return res.status(400).send('Bad Request');
        const cleanRel = path.relative(videoRoot, vttCandidate).replace(/\\/g, '/');
        const isSeekVtt = path.basename(cleanRel) === 'seek.vtt';
        if (!isSeekVtt) {
            // 字幕ファイル (.vtt) も直リンク・URL抜出し防止の対象
            const subAuth = verifyAuxStreamRequest(req, id);
            if (!subAuth.ok) return res.status(403).send(`Forbidden: ${subAuth.reason}`);
            res.set('Cache-Control', 'no-store, private');
        } else {
            const perm = await canViewPublicAsset();
            if (!perm.allowed) return res.status(403).send('Forbidden');
        }
        let vttPath = vttCandidate;
        if (!fs.existsSync(vttPath) && isSeekVtt) {
            vttPath = resolveInside(videoRoot, 'thumb', 'seek', 'seek.vtt');
        }
        if (vttPath && fs.existsSync(vttPath) && fs.statSync(vttPath).isFile()) {
            // 1:40:00 (6000秒) 打ち切りバグで生成された旧 seek.vtt を自動検知してバックグラウンド再生成
            if (isSeekVtt && !spriteRegenInFlight.has(id)) {
                db.get("SELECT duration FROM videos WHERE id = ?", [id], (dErr, dRow) => {
                    const dur = Number(dRow && dRow.duration) || 0;
                    if (dur > 6120) {
                        try {
                            const txt = fs.readFileSync(vttPath, 'utf8');
                            const times = [...txt.matchAll(/(\d{2}):(\d{2}):(\d{2})\.\d+\s*-->/g)];
                            if (times.length >= 2) {
                                const prev = times[times.length - 2];
                                const prevStartSec = (+prev[1]) * 3600 + (+prev[2]) * 60 + (+prev[3]);
                                if (prevStartSec < dur - 180) {
                                    regenerateSeekSpriteForVideo(id);
                                }
                            }
                        } catch (e) {}
                    }
                });
            }
            res.type('text/vtt; charset=utf-8');
            return res.sendFile(vttPath, { dotfiles: 'deny' });
        }
        if (await proxyRemoteFile(req, res, id, cleanRel, 'text/vtt; charset=utf-8')) return;
        if (isSeekVtt) {
            res.type('text/vtt; charset=utf-8');
            return res.send('WEBVTT\n\n');
        }
        return res.status(404).send('VTT not found');
    }

    db.get("SELECT visibility, allowed_users, uploader_id, password, transcode_mode, storage_location, orig_width, orig_height, duration FROM videos WHERE id = ?", [id], async (err, video) => {
        if (!video) return res.status(404).send('Not found');

        const isRemoteStorage = video.storage_location === 'remote';
        res.set('Cache-Control', 'no-store, private');
        res.set('X-Content-Type-Options', 'nosniff');

        // 🎵 マルチ音声トラック切替用オンデマンド音声配信 (audio_track_0.m4a, audio_track_1.m4a ...)
        const multiAudioMatch = file.match(/^audio_track_(\d+)\.m4a$/);
        if (multiAudioMatch) {
            const auxAuth = verifyAuxStreamRequest(req, id);
            if (!auxAuth.ok) return res.status(403).send(`Forbidden: ${auxAuth.reason}`);
            const trackIdx = Math.min(15, Math.max(0, parseInt(multiAudioMatch[1], 10) || 0));
            const trackDir = safeJoin(__dirname, 'uploads', id, 'audio_tracks');
            const outTrackPath = safeJoin(trackDir, `track_${trackIdx}.m4a`);
            if (fs.existsSync(outTrackPath) && fs.statSync(outTrackPath).size > 2000) {
                res.type('audio/mp4');
                return res.sendFile(outTrackPath, { acceptRanges: true });
            }
            const origPath = safeJoin(__dirname, 'uploads', id, 'original.mp4');
            if (!fs.existsSync(origPath)) {
                return res.status(404).send('Original source unavailable for alternate audio track');
            }
            try { fs.mkdirSync(trackDir, { recursive: true }); } catch (e) {}
            const ok = await new Promise((resolve) => {
                const p = spawn('ffmpeg', [
                    '-y', '-v', 'error', '-i', origPath,
                    '-map', `0:a:${trackIdx}`, '-vn', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
                    outTrackPath
                ]);
                p.on('error', () => resolve(false));
                p.on('close', (c) => resolve(c === 0 && fs.existsSync(outTrackPath) && fs.statSync(outTrackPath).size > 1000));
            });
            if (!ok) return res.status(404).send('Audio track extraction failed');
            res.type('audio/mp4');
            return res.sendFile(outTrackPath, { acceptRanges: true });
        }

        // ⚡ 無変換ダイレクト再生 (original.mp4 直接 Range 配信 / 非対応音声向け -c:v copy + 既存 audio.m4a 無変換リマックス)
        if (file === 'direct.mp4') {
            const auxAuth = verifyAuxStreamRequest(req, id);
            if (!auxAuth.ok) return res.status(403).send(`Forbidden: ${auxAuth.reason}`);
            // Nginx のプロキシバッファリングを無効化し、iPad Safari 等の Range 要求へ即座に応答開始する
            res.setHeader('X-Accel-Buffering', 'no');

            // 同時視聴中の他クライアントが HLS 変換待ちの可能性があるため、direct.mp4 開始時に進行中オンデマンド変換を強制停止しない

            let origPath = safeJoin(__dirname, 'uploads', id, 'original.mp4');
            if (!fs.existsSync(origPath) && isRemoteStorage) {
                if (String(req.query.compat || '') !== '1') {
                    if (await proxyRemoteFile(req, res, id, 'original.mp4', 'video/mp4')) return;
                }
                origPath = await ensureOriginalMp4(id);
            }
            if (!origPath || !fs.existsSync(origPath)) {
                return res.status(404).send('Original source not available');
            }

            const wantCompat = String(req.query.compat || '') === '1';
            if (wantCompat) {
                const startSec = Math.max(0, Number(req.query.t || 0) || 0);
                const origSize = (() => { try { return fs.statSync(origPath).size; } catch { return 0; } })();
                const wantFastFrag = String(req.query.fast || '') === '1' || origSize >= 400 * 1024 * 1024;
                const audioMeta = audioEngine ? await audioEngine.probeVideoAudio(id).catch(() => null) : null;
                const audioIsBrowserNative = audioMeta && ['aac', 'mp3', 'opus'].includes(String(audioMeta.codec || '').toLowerCase()) && (Number(audioMeta.channels) || 2) <= 2;
                if (audioIsBrowserNative && startSec <= 0 && !wantFastFrag) {
                    res.type('video/mp4');
                    return res.sendFile(origPath, { acceptRanges: true });
                }
                // 既存の抽出済み audio.m4a またはブラウザネイティブ音声があれば映像・音声とも完全無変換 (-c:v copy -c:a copy)
                // empty_moov フラグメント MP4 はヘッダが約 1.2KB のため、15GB 動画でも 1〜2 秒で再生開始できる
                const cachedAudioPath = safeJoin(__dirname, 'uploads', id, 'audio.m4a');
                const hasCachedAudio = Boolean(fs.existsSync(cachedAudioPath) && fs.statSync(cachedAudioPath).size > 2000);
                res.setHeader('Content-Type', 'video/mp4');
                const ffArgs = ['-v', 'error'];
                if (audioIsBrowserNative) {
                    if (startSec > 0) ffArgs.push('-ss', String(startSec));
                    ffArgs.push(
                        '-i', origPath,
                        '-map', '0:v:0', '-map', '0:a:0?',
                        '-c:v', 'copy', '-c:a', 'copy',
                        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
                        '-f', 'mp4', 'pipe:1'
                    );
                } else if (hasCachedAudio) {
                    if (startSec > 0) ffArgs.push('-ss', String(startSec));
                    ffArgs.push('-i', origPath);
                    if (startSec > 0) ffArgs.push('-ss', String(startSec));
                    ffArgs.push(
                        '-i', cachedAudioPath,
                        '-map', '0:v:0', '-map', '1:a:0',
                        '-c:v', 'copy', '-c:a', 'copy',
                        '-shortest',
                        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
                        '-f', 'mp4', 'pipe:1'
                    );
                } else {
                    if (startSec > 0) ffArgs.push('-ss', String(startSec));
                    ffArgs.push(
                        '-i', origPath,
                        '-map', '0:v:0', '-map', '0:a:0?',
                        '-c:v', 'copy',
                        '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '256k',
                        '-threads', '2',
                        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
                        '-f', 'mp4', 'pipe:1'
                    );
                }
                const proc = spawn('ffmpeg', ffArgs);
                let killed = false;
                res.on('close', () => {
                    if (!res.writableEnded && !killed) {
                        killed = true;
                        try { proc.kill('SIGKILL'); } catch (e) {}
                    }
                });
                proc.on('error', () => { if (!res.headersSent) res.status(500).end(); });
                proc.stdout.pipe(res);
                return;
            }

            res.type('video/mp4');
            return res.sendFile(origPath, { acceptRanges: true });
        }

        // 🎵 音楽モード用 音声専用 HLS (fMP4 audio.m3u8 / init.mp4 / seg_N.m4s オンデマンド分割配信)
        const audioHlsMatch = file.match(/^audio_hls\/([a-z0-9_]+)\/(audio\.m3u8|init\.mp4|seg_(\d+)\.m4s)$/i);
        if (audioHlsMatch && audioEngine) {
            const auxAuth = verifyAuxStreamRequest(req, id);
            if (!auxAuth.ok) return res.status(403).send(`Forbidden: ${auxAuth.reason}`);
            res.setHeader('X-Accel-Buffering', 'no');
            const tierId = String(audioHlsMatch[1] || '').toLowerCase();
            const targetName = String(audioHlsMatch[2] || '').toLowerCase();
            const segIdx = audioHlsMatch[3] !== undefined ? parseInt(audioHlsMatch[3], 10) : -1;
            const durSec = Number(video.duration) || 0;
            const stTok = String(req.query.st || '').trim();
            const stQuery = stTok ? `?st=${encodeURIComponent(stTok)}` : '';
            try {
                if (targetName === 'audio.m3u8') {
                    const m3u8 = await audioEngine.getAudioHlsPlaylist(id, tierId, durSec, stQuery);
                    res.type('application/vnd.apple.mpegurl');
                    res.set('Cache-Control', 'no-cache, no-store, must-revalidate, private');
                    res.set('Pragma', 'no-cache');
                    return res.send(m3u8);
                }
                if (targetName === 'init.mp4') {
                    const initPath = await audioEngine.ensureAudioHlsInit(id, tierId, durSec);
                    res.type('video/mp4');
                    res.set('Cache-Control', 'private, max-age=3600');
                    return res.sendFile(initPath);
                }
                if (segIdx >= 0) {
                    const segPath = await audioEngine.ensureAudioHlsSegment(id, tierId, segIdx, durSec);
                    res.type('video/iso.segment');
                    res.set('Cache-Control', 'private, max-age=3600');
                    return res.sendFile(segPath);
                }
            } catch (hlsErr) {
                console.warn(`[AudioHLS Error] ${id}/${tierId}/${targetName}:`, hlsErr.message);
                return res.status(404).send('音声HLSセグメントの取得に失敗しました');
            }
        }

        // 🎵 マルチコーデック・ハイレゾ / Dolby Atmos / ロスレス / 低速回線 音声ティア配信
        const audioTierMatch = file.match(/^audio_tier\/([a-z0-9_]+)\.(mp4|flac|m4a|webm)$/i);
        if (audioTierMatch) {
            const auxAuth = verifyAuxStreamRequest(req, id);
            if (!auxAuth.ok) return res.status(403).send(`Forbidden: ${auxAuth.reason}`);
            const tierId = String(audioTierMatch[1] || '').toLowerCase();
            try {
                const { filePath, def } = await audioEngine.ensureAudioTierFile(id, tierId);
                res.type(def.mime);
                return res.sendFile(filePath, { acceptRanges: true });
            } catch (tierErr) {
                console.warn(`[AudioTier Error] ${id}/${tierId}:`, tierErr.message);
                return res.status(500).send('音声ストリームの生成に失敗しました');
            }
        }

        // 🎵 音楽モード用 純粋音声ファイル配信 (audio.m4a / audio.mp3)
        if (file === 'audio.m4a' || file === 'audio.mp3') {
            const auxAuth = verifyAuxStreamRequest(req, id);
            if (!auxAuth.ok) return res.status(403).send(`Forbidden: ${auxAuth.reason}`);
            res.setHeader('X-Accel-Buffering', 'no');

            const audioPath = safeJoin(__dirname, 'uploads', id, 'audio.m4a');
            if (fs.existsSync(audioPath)) {
                res.type('audio/mp4');
                return res.sendFile(audioPath, { acceptRanges: true });
            }
            if (isRemoteStorage && await proxyRemoteFile(req, res, id, 'audio.m4a', 'audio/mp4')) {
                return;
            }

            // まだ存在しない場合はオンデマンドで生成して配信
            return generateAudioFile(id, (genErr, createdPath) => {
                if (genErr || !fs.existsSync(createdPath)) {
                    return res.status(500).send('音声ファイルの生成に失敗しました: ' + (genErr ? genErr.message : ''));
                }
                res.type('audio/mp4');
                return res.sendFile(createdPath, { acceptRanges: true });
            });
        }

        // .m3u8 プレイリストの動的生成 & 使い捨てトークン検証・子トークン発行
        if (file.endsWith('.m3u8')) {
            if (file === 'master.m3u8') {
                const masterAuth = verifyMasterRequest(req, id);
                if (!masterAuth.ok) return res.status(403).send(`Forbidden: ${masterAuth.reason}`);
                const session = masterAuth.session;

                const origW = video.orig_width || 0;
                const origH = video.orig_height || 0;
                const isVertical = origH > origW && origW > 0;
                const origBaseRes = (origW && origH) ? (isVertical ? origW : origH) : 1080;
                const isOndemandVideo = video.transcode_mode === 'ondemand';

                const isOwnerOrAdmin = req.user && (video.uploader_id === req.user.id || req.user.role === 'admin');
                const statusQuery = (isOwnerOrAdmin || isOndemandVideo)
                    ? "SELECT quality, status FROM encoding_status WHERE video_id = ? AND status IN ('ready', 'processing', 'ondemand')"
                    : "SELECT quality, status FROM encoding_status WHERE video_id = ? AND status = 'ready'";

                db.all(statusQuery, [id], (err, rows) => {
                    const validRows = [];
                    if (rows && rows.length > 0) {
                        rows.forEach(r => {
                            if (r.status === 'ready') {
                                validRows.push(r);
                            } else if (r.status === 'ondemand') {
                                validRows.push(r);
                            } else if (r.status === 'processing') {
                                const checkResult = getOrGenerateQualityM3u8(id, r.quality, '', true);
                                if (checkResult !== null || isOndemandVideo) {
                                    validRows.push({ ...r, _isProcessing: true });
                                }
                            }
                        });
                    }

                    // オンデマンド動画でencoding_statusが空の場合も対象画質を自動補完 (ローカルまたは拡張ROM)
                    if (validRows.length === 0 && isOndemandVideo && (isRemoteStorage || fs.existsSync(safeJoin(__dirname, 'uploads', id, 'original.mp4')))) {
                        const candidates = ALL_QUALITIES.filter(q => q.height <= origBaseRes + 20);
                        const fallbackList = candidates.length > 0 ? candidates : [ALL_QUALITIES[ALL_QUALITIES.length - 1]];
                        fallbackList.forEach(q => validRows.push({ quality: q.name, status: 'ondemand' }));
                    }

                    if (validRows.length === 0) {
                        const singleM3u8 = safeJoin(__dirname, 'uploads', id, 'playlist.m3u8');
                        if (fs.existsSync(singleM3u8)) {
                            let content = fs.readFileSync(singleM3u8, 'utf8');
                            content = content.replace(/^([^#\s]+\.ts)(?:\?[^\s]*)?$/gm, (_, fn) => `${fn}${buildSegmentQuery(session, 'single', fn)}`);
                            res.type('application/vnd.apple.mpegurl');
                            return res.send(content);
                        }
                        return res.status(404).send('Not ready');
                    }

                    let m3u8Lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
                    const orderedRows = [];
                    const qualityCatalog = ALL_QUALITIES.length > 0 ? ALL_QUALITIES : QUALITIES;
                    qualityCatalog.forEach(q => {
                        const found = validRows.find(r => r.quality === q.name);
                        if (found) orderedRows.push(found);
                    });

                    // モバイル・低速回線・Save-Data環境 (特にネイティブHLS/iOS Safari) の初回再生を即座に開始するため
                    // 軽量画質(360p/480p等)を先頭に配置し、再生開始後にABRで高画質へ自動昇格できるようにする
                    const reqUa = String(req.headers['user-agent'] || '');
                    const saveDataOn = String(req.headers['save-data'] || '').toLowerCase() === 'on';
                    const lowBwHint = String(req.query.lowbw || '') === '1' || saveDataOn;
                    const isMobileClient = /iPhone|iPad|iPod|Android|Mobile/i.test(reqUa);
                    if ((lowBwHint || isMobileClient) && orderedRows.length > 1) {
                        const fastStartTargetH = lowBwHint ? 360 : 480;
                        let pickIdx = -1;
                        let bestDiff = Infinity;
                        for (let i = 0; i < orderedRows.length; i++) {
                            const qObj = qualityCatalog.find(x => x.name === orderedRows[i].quality);
                            const h = qObj ? Number(qObj.height) || 0 : 0;
                            if (h > 0 && h <= fastStartTargetH && (fastStartTargetH - h) < bestDiff) {
                                bestDiff = fastStartTargetH - h;
                                pickIdx = i;
                            }
                        }
                        if (pickIdx === -1) pickIdx = orderedRows.length - 1; // 最も軽量な画質
                        if (pickIdx > 0) {
                            const [fastRow] = orderedRows.splice(pickIdx, 1);
                            orderedRows.unshift(fastRow);
                        }
                    }

                    orderedRows.forEach(r => {
                        const q = qualityCatalog.find(x => x.name === r.quality);
                        if (q) {
                            const qQuery = mintQualityQuery(session, r.quality);
                            const relPath = `video/${r.quality}/${r.quality}.m3u8${qQuery}`;
                            let resW, resH;
                            if (isVertical && origW > 0 && origH > 0) {
                                resH = q.height;
                                resW = Math.round(q.height * origW / origH);
                                if (resW % 2 !== 0) resW++;
                            } else {
                                resH = q.height;
                                resW = Math.round(q.height * 16 / 9);
                            }
                            const bw = Math.max(150000, (parseInt(q.bitrate, 10) || 800) * 1000);
                            m3u8Lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bw},AVERAGE-BANDWIDTH=${Math.round(bw * 0.85)},RESOLUTION=${resW}x${resH},NAME="${q.name}"`);
                            m3u8Lines.push(relPath);
                        }
                    });

                    res.type('application/vnd.apple.mpegurl');
                    res.set('Cache-Control', 'no-cache, no-store, must-revalidate, private');
                    res.set('Pragma', 'no-cache');
                    return res.send(m3u8Lines.join('\n') + '\n');
                });
                return;
            }

            // 個別プレイリスト (例: video/1080p/1080p.m3u8 や 1080p.m3u8)
            const qMatch = file.match(/(?:video\/)?([^\/]+)\.m3u8$/);
            const qName = qMatch ? qMatch[1] : '';
            if (qName) {
                db.get("SELECT status FROM encoding_status WHERE video_id = ? AND quality = ?", [id, qName], async (encErr, encRow) => {
                    const isProcessingQuality = Boolean(encRow && encRow.status === 'processing');
                    const qAuth = verifyQualityRequest(req, id, qName, { isProcessing: isProcessingQuality });
                    if (!qAuth.ok) return res.status(403).send(`Forbidden: ${qAuth.reason}`);
                    const session = qAuth.session;
                    const makeSegQuery = (segFile) => buildSegmentQuery(session, qName, segFile);

                    // リアルタイム変換モード時は FFmpeg を起動せず、フル長仮想 VOD m3u8 のみ即時返却 (プローブによる無駄な変換を完全防止)
                    const origPath = safeJoin(__dirname, 'uploads', id, 'original.mp4');
                    const hasSourceForOndemand = fs.existsSync(origPath) || isRemoteStorage;
                    const isOndemandQuality = (video.transcode_mode === 'ondemand' || (encRow && encRow.status === 'ondemand'))
                        && !(encRow && encRow.status === 'ready')
                        && hasSourceForOndemand;

                    if (isOndemandQuality) {
                        const dur = video.duration > 0 ? video.duration : await getOrProbeVideoDuration(id, fs.existsSync(origPath) ? origPath : null);
                        if (dur > 0) {
                            // m3u8 応答と同時に先頭セグメント (seg0) の RT 変換を先行開始し、初回再生の待ち時間を短縮
                            const seg0Path = safeJoin(__dirname, 'uploads', id, 'video', qName, `${qName}0.ts`);
                            if (!fs.existsSync(seg0Path)) {
                                ensureOndemandWindow(id, qName, 0, null, { isPrewarm: true }).catch(() => {});
                            }
                            const virtualM3u8 = buildVirtualOndemandM3u8(dur, qName, makeSegQuery);
                            res.type('application/vnd.apple.mpegurl');
                            return res.send(virtualM3u8);
                        }
                    }

                    const result = getOrGenerateQualityM3u8(id, qName, makeSegQuery, isProcessingQuality);
                    if (result) {
                        res.type('application/vnd.apple.mpegurl');
                        res.set('Cache-Control', 'no-cache, no-store, must-revalidate, private');
                        res.set('Pragma', 'no-cache');
                        return res.send(result.content);
                    }

                    // ファイルシステムフォールバック (単一m3u8等)
                    let filePath = safeJoin(__dirname, 'uploads', id, file);
                    if (!fs.existsSync(filePath)) {
                        const basename = path.basename(file);
                        const match = basename.match(/^(\d+p)/);
                        if (match) filePath = safeJoin(__dirname, 'uploads', id, 'video', match[1], basename);
                    }

                    if (fs.existsSync(filePath)) {
                        let content = fs.readFileSync(filePath, 'utf8');
                        content = content.replace(/^([^#\s]+\.ts)(?:\?[^\s]*)?$/gm, (_, fn) => `${fn}${makeSegQuery(fn)}`);
                        if (!content.includes('#EXT-X-ENDLIST')) {
                            content += '\n#EXT-X-ENDLIST\n';
                        }
                        res.type('application/vnd.apple.mpegurl');
                        return res.send(content);
                    }

                    // 拡張ROM (Tailscale Funnel) から m3u8 取得 & セグメント個別署名付与
                    if (isRemoteStorage) {
                        const cfg = getRemoteConfig();
                        if (cfg.url && cfg.token) {
                            try {
                                const rPath = `video/${qName}/${qName}.m3u8`;
                                const rRes = await remoteFetchBuffer('GET', `${cfg.url}/files/${encodeURIComponent(id)}/${rPath}`, cfg.token, 8000);
                                if (rRes.statusCode === 200) {
                                    let content = rRes.body.toString('utf8');
                                    content = content.replace(/^([^#\s]+\.ts)(?:\?[^\s]*)?$/gm, (_, fn) => `${fn}${makeSegQuery(fn)}`);
                                    if (!content.includes('#EXT-X-ENDLIST')) content += '\n#EXT-X-ENDLIST\n';
                                    res.type('application/vnd.apple.mpegurl');
                                    return res.send(content);
                                }
                            } catch (e) {}
                        }
                    }

                    return res.status(404).send('Playlist not found');
                });
                return;
            }

            return res.status(404).send('Playlist not found');
        } // end if (file.endsWith('.m3u8'))

        // 画質シームレス切替用の事前ウォームエンドポイント (再生を止めずに次境界セグメントを先行生成)
        if (file === '__prewarm') {
            const auxAuth = verifyAuxStreamRequest(req, id);
            if (!auxAuth.ok) return res.status(403).json({ ready: false, error: auxAuth.reason });
            const qName = String(req.query.q || '').replace(/[^a-zA-Z0-9]/g, '');
            const segIdx = Math.max(0, parseInt(req.query.seg, 10) || 0);
            if (!qName) return res.status(400).json({ ready: false, error: 'quality required' });
            if (video.transcode_mode !== 'ondemand') {
                return res.json({ ready: true, mode: 'pre', q: qName, seg: segIdx });
            }
            const segPath = safeJoin(__dirname, 'uploads', id, 'video', qName, `${qName}${segIdx}.ts`);
            if (fs.existsSync(segPath) && fs.statSync(segPath).size > 500) {
                return res.json({ ready: true, cached: true, q: qName, seg: segIdx });
            }
            const windowStart = Math.floor(segIdx / ONDEMAND_WINDOW_SEGS) * ONDEMAND_WINDOW_SEGS;
            try {
                const createdPath = await ensureOndemandWindow(id, qName, windowStart, segIdx, { isPrewarm: true });
                return res.json({ ready: Boolean(createdPath && fs.existsSync(createdPath)), cached: false, q: qName, seg: segIdx, windowStart });
            } catch (e) {
                return res.json({ ready: false, error: e.message, q: qName, seg: segIdx });
            }
        }

        // .ts セグメント配信 (セグメント固有署名＋1回限り消費検証)
        let filePath = safeJoin(__dirname, 'uploads', id, file);
        const basename = path.basename(file);
        const segMatch = basename.match(/^([a-zA-Z0-9]+?)(\d+)\.ts$/);
        const segQuality = segMatch ? segMatch[1] : 'single';
        let segAuth = null;
        if (file.endsWith('.ts')) {
            segAuth = verifySegmentRequest(req, id, segQuality, basename);
            if (!segAuth.ok) return res.status(403).send(`Forbidden: ${segAuth.reason}`);
        } else {
            // その他の未認識ファイル直打ちは全て遮断 (original.mp4 等の直接取得を絶対禁止)
            return res.status(403).send('Forbidden: Direct file access denied');
        }
        if (!fs.existsSync(filePath)) {
            if (segMatch) filePath = safeJoin(__dirname, 'uploads', id, 'video', segMatch[1], basename);
            if (!fs.existsSync(filePath)) filePath = safeJoin(__dirname, 'uploads', id, basename);
        }

        const hasOrigForOndemand = Boolean(
            video.transcode_mode === 'ondemand' ||
            isRemoteStorage ||
            fs.existsSync(safeJoin(__dirname, 'uploads', id, 'original.mp4'))
        );
        if (segMatch && (video.transcode_mode === 'ondemand' || (!fs.existsSync(filePath) && hasOrigForOndemand))) {
            const qName = segMatch[1];
            const segIdx = parseInt(segMatch[2], 10);
            const segTime = Math.max(2, sysSettings.hls_segment_time || 4);
            const windowStart = Math.floor(segIdx / ONDEMAND_WINDOW_SEGS) * ONDEMAND_WINDOW_SEGS;

            if (fs.existsSync(filePath) && fs.statSync(filePath).size > 500) {
                // 現在ウィンドウ後半に差し掛かった時だけ次の1ウィンドウ(約16秒)を先読み変換
                if (video.transcode_mode === 'ondemand' && segIdx >= windowStart + ONDEMAND_WINDOW_SEGS - 2) {
                    const nextStart = windowStart + ONDEMAND_WINDOW_SEGS;
                    const nextFirstSeg = safeJoin(__dirname, 'uploads', id, 'video', qName, `${qName}${nextStart}.ts`);
                    if (!fs.existsSync(nextFirstSeg)) {
                        ensureOndemandWindow(id, qName, nextStart, null).catch(() => {});
                    }
                }
                res.type('video/mp2t');
                const ptsInfo = attachSegmentSourcePtsHeaders(res, id, qName, segIdx, filePath, true);
                recordHlsSegmentDelivery(req, video, segAuth, qName, segIdx, basename, filePath, ptsInfo);
                return res.sendFile(filePath);
            }

            // 動画総尺を超えた末尾セグメント要求か判定
            const pastDuration = Boolean(video.duration > 0 && segIdx * segTime >= video.duration);
            if (!pastDuration) {
                // 未生成セグメントなら今見られているそのウィンドウだけ即変換 (競合キャンセル時は自動リトライ)
                let createdPath = await ensureOndemandWindow(id, qName, windowStart, segIdx);
                if (!createdPath || !fs.existsSync(createdPath)) {
                    createdPath = await ensureOndemandWindow(id, qName, windowStart, segIdx);
                }
                if (createdPath && fs.existsSync(createdPath)) {
                    res.type('video/mp2t');
                    const ptsInfo = attachSegmentSourcePtsHeaders(res, id, qName, segIdx, createdPath, true);
                    recordHlsSegmentDelivery(req, video, segAuth, qName, segIdx, basename, createdPath, ptsInfo);
                    return res.sendFile(createdPath);
                }
                // 一時的な変換遅延・競合時は致命的 404 ではなくリトライ可能な 503 を返却しプレイヤーの自動復帰を促す
                res.setHeader('Retry-After', '1');
                return res.status(503).send('Segment generating, please retry');
            }
        }

        if (fs.existsSync(filePath)) {
            if (file.endsWith('.ts')) {
                res.type('video/mp2t');
                const segIdxNum = segMatch ? parseInt(segMatch[2], 10) : -1;
                const ptsInfo = segMatch
                    ? attachSegmentSourcePtsHeaders(res, id, segMatch[1], segIdxNum, filePath, video.transcode_mode === 'ondemand')
                    : null;
                recordHlsSegmentDelivery(req, video, segAuth, segQuality, segIdxNum, basename, filePath, ptsInfo);
            }
            return res.sendFile(filePath);
        }

        if (isRemoteStorage) {
            const rSegPath = segMatch ? `video/${segMatch[1]}/${basename}` : file;
            const segIdxNum = segMatch ? parseInt(segMatch[2], 10) : -1;
            recordHlsSegmentDelivery(req, video, segAuth, segQuality, segIdxNum, basename, null, null);
            if (await proxyRemoteFile(req, res, id, rSegPath, file.endsWith('.ts') ? 'video/mp2t' : 'application/octet-stream')) {
                return;
            }
        }

        res.status(404).send('File not found');
    });
});

// ==========================================
// リアルタイム ライブチャット & 同時接続者数 (WebSocket)
// ==========================================
const wss = new WebSocket.Server({ noServer: true, maxPayload: 64 * 1024 });
const liveIngestWss = new WebSocket.Server({ noServer: true, maxPayload: 8 * 1024 * 1024 });
const activeAppBroadcasts = new Map(); // userId -> { ws, ff, streamKey, liveId }
const liveRooms = new Map(); // streamId -> Set<ws>
const livePolls = new Map(); // streamId -> { id, question, options: [{id, text, votes}], voters: Map<userId, optId>, closed: false, createdAt }
const watchPartyRooms = new Map(); // roomId -> { roomId, hostWs, hostToken, hostName, videoId, playing, currentTime, anchorPosSec, anchorServerMs, durationSec, playbackRate, seq, updatedAt, members: Map<ws, ...> }
const MAX_WATCH_PARTY_ROOMS = 500;
const MAX_WATCH_PARTY_MEMBERS = 60;
let tvLinkManager = null;

// ==========================================
// サーバー主導 HLS セグメント配信タイムライン & 再生位置トラッキング
// 受信端末からの自己申告に依存せず、サーバー自身が配信した .ts セグメントの
// MPEG-TS PTS + m3u8 #EXTINF 累積時間から各端末の正確な再生位置を把握する
// ==========================================
const hlsTimelineCache = new Map(); // `${videoId}:${qName}` -> { byFile: Map, byIdx: Map, totalSec, cachedAt }
const streamDeliveryBySid = new Map(); // sid -> tracker
const streamSidByUserVideo = new Map(); // `${userId}:${videoId}` -> sid
const streamSidByDeviceVideo = new Map(); // `${deviceId}:${videoId}` -> sid
const streamSidByIpVideo = new Map(); // `${ip}:${videoId}` -> sid
const STREAM_TRACKER_IDLE_MS = 10 * 60 * 1000;
const MAX_HLS_TIMELINE_CACHE = 300;
const MAX_STREAM_TRACKERS = 4000;

function getHlsSegmentTimeline(videoId, qName) {
    const key = `${videoId}:${qName || 'single'}`;
    const cached = hlsTimelineCache.get(key);
    const now = Date.now();
    if (cached && (now - cached.cachedAt) < 10 * 60 * 1000) return cached;

    const candidates = [
        qName && qName !== 'single' ? safeJoin(__dirname, 'uploads', videoId, 'video', qName, `${qName}.m3u8`) : null,
        qName && qName !== 'single' ? safeJoin(__dirname, 'uploads', videoId, `${qName}.m3u8`) : null,
        safeJoin(__dirname, 'uploads', videoId, 'master.m3u8'),
        safeJoin(__dirname, 'uploads', videoId, 'playlist.m3u8')
    ].filter(Boolean);

    const byFile = new Map();
    const byIdx = new Map();
    let totalSec = 0;
    for (const p of candidates) {
        try {
            if (!fs.existsSync(p)) continue;
            const raw = fs.readFileSync(p, 'utf8');
            if (!raw.includes('#EXTINF:')) continue;
            const lines = raw.split(/\r?\n/);
            let pendingDur = null;
            let cursor = 0;
            let seqIdx = 0;
            for (const line of lines) {
                const t = line.trim();
                if (!t) continue;
                if (t.startsWith('#EXTINF:')) {
                    const m = t.match(/^#EXTINF:([\d.]+)/);
                    if (m) pendingDur = parseFloat(m[1]);
                } else if (!t.startsWith('#') && pendingDur !== null && Number.isFinite(pendingDur)) {
                    const cleanFile = path.basename(t.split('?')[0]);
                    const entry = { idx: seqIdx, startSec: cursor, durationSec: pendingDur, endSec: cursor + pendingDur };
                    byFile.set(cleanFile, entry);
                    const idxMatch = cleanFile.match(/(\d+)\.ts$/);
                    if (idxMatch) byIdx.set(parseInt(idxMatch[1], 10), entry);
                    else byIdx.set(seqIdx, entry);
                    cursor += pendingDur;
                    seqIdx++;
                    pendingDur = null;
                }
            }
            totalSec = cursor;
            if (byFile.size > 0) break;
        } catch (e) {}
    }

    if (hlsTimelineCache.size >= MAX_HLS_TIMELINE_CACHE) {
        const oldestKey = hlsTimelineCache.keys().next().value;
        if (oldestKey) hlsTimelineCache.delete(oldestKey);
    }
    const result = { byFile, byIdx, totalSec, cachedAt: now };
    hlsTimelineCache.set(key, result);
    return result;
}

function resolveSegmentMediaRange(videoId, qName, segFile, segIdx, ptsInfo) {
    const tl = getHlsSegmentTimeline(videoId, qName);
    const segTimeFallback = Math.max(2, Number(sysSettings.hls_segment_time) || 4);
    const tlEntry = tl.byFile.get(segFile) || (segIdx >= 0 ? tl.byIdx.get(segIdx) : null);
    const durationSec = (tlEntry && tlEntry.durationSec > 0) ? tlEntry.durationSec : segTimeFallback;
    // MPEG-TS の実 PTS (sourceStartSec) が取得できた場合はマイクロ秒精度で採用
    let startSec;
    if (ptsInfo && Number.isFinite(ptsInfo.sourceStartSec) && ptsInfo.sourceStartSec >= 0) {
        startSec = ptsInfo.sourceStartSec;
    } else if (tlEntry) {
        startSec = tlEntry.startSec;
    } else if (segIdx >= 0) {
        startSec = segIdx * segTimeFallback;
    } else {
        startSec = 0;
    }
    return { startSec, durationSec, endSec: startSec + durationSec };
}

function getServerEstimatedPlayhead(tracker, nowMs = Date.now(), playbackRate = 1, isPlaying = true) {
    if (!tracker) return null;
    const rate = (Number.isFinite(playbackRate) && playbackRate >= 0.25 && playbackRate <= 4) ? playbackRate : 1;
    const decodeOffsetMs = 120;
    let estSec = tracker.anchorStartSec;
    if (isPlaying) {
        const elapsedSec = Math.max(0, (nowMs - tracker.anchorDeliveredAtMs - decodeOffsetMs) / 1000) * rate;
        estSec = tracker.anchorStartSec + elapsedSec;
    }
    // サーバーが実際に配信した連続ウィンドウ内に厳格クランプ（先読みしすぎによる未来飛躍を防止）
    const minBound = Math.max(0, tracker.minWindowSec);
    const maxBound = Math.max(minBound, tracker.maxBufferedEndSec);
    if (estSec < minBound) estSec = minBound;
    if (estSec > maxBound) estSec = maxBound;
    const bufferedAheadSec = Math.max(0, tracker.maxBufferedEndSec - estSec);
    return {
        sid: tracker.sid,
        quality: tracker.quality,
        estimatedSec: Number(estSec.toFixed(3)),
        deliveredStartSec: Number(tracker.lastSegStartSec.toFixed(3)),
        deliveredEndSec: Number(tracker.maxBufferedEndSec.toFixed(3)),
        minWindowSec: Number(minBound.toFixed(3)),
        bufferedAheadSec: Number(bufferedAheadSec.toFixed(2)),
        lastSegIdx: tracker.lastSegIdx,
        ageMs: Math.max(0, nowMs - tracker.lastDeliveredAtMs),
        isSeekJump: Boolean(tracker.lastJumpAtMs && (nowMs - tracker.lastJumpAtMs) < 3000),
        trackedByServer: true
    };
}

function resolveMemberStreamTracker(room, member) {
    if (!room || !member || !room.videoId) return null;
    const vid = String(room.videoId);
    // 同一ルーム内の他メンバーが既に使用中の streamSid は絶対に横取りしない（同一アカウント多端末視聴時の衝突防止）
    const otherSids = new Set();
    let sameUserCount = 0;
    let sameIpCount = 0;
    for (const m of room.members.values()) {
        if (m === member) continue;
        if (m.streamSid) otherSids.add(m.streamSid);
        if (member.userId > 0 && m.userId === member.userId) sameUserCount++;
        if (member.ip && m.ip === member.ip) sameIpCount++;
    }
    const trySid = (sid, allowShared = false) => {
        if (!sid) return null;
        if (!allowShared && otherSids.has(sid)) return null;
        const tr = streamDeliveryBySid.get(sid);
        if (tr && tr.videoId === vid && (Date.now() - tr.lastDeliveredAtMs) < STREAM_TRACKER_IDLE_MS) {
            return tr;
        }
        return null;
    };
    if (member.streamSid) {
        const t = trySid(member.streamSid, true);
        if (t) return t;
    }
    if (member.deviceId) {
        const t = trySid(streamSidByDeviceVideo.get(`${member.deviceId}:${vid}`));
        if (t) { member.streamSid = t.sid; return t; }
    }
    // 同一アカウント／同一IPの別端末が同じ動画を同時再生していても横取りしないよう、
    // userId / IP の曖昧フォールバックは一切行わない（streamSid または deviceId 完全一致のみ）
    return null;
}

function recordHlsSegmentDelivery(req, video, segAuth, qName, segIdx, segFile, filePath, ptsInfo) {
    try {
        if (!segAuth || !segAuth.ok || !segAuth.session || !video || !video.id) return;
        const session = segAuth.session;
        const sid = session.sid;
        if (!sid) return;
        const videoId = String(video.id);
        const nowMs = Date.now();
        const range = resolveSegmentMediaRange(videoId, qName, segFile, segIdx, ptsInfo);

        let tr = streamDeliveryBySid.get(sid);
        let isSeekJump = false;
        if (!tr || tr.videoId !== videoId) {
            if (streamDeliveryBySid.size >= MAX_STREAM_TRACKERS) {
                const oldestSid = streamDeliveryBySid.keys().next().value;
                if (oldestSid) streamDeliveryBySid.delete(oldestSid);
            }
            tr = {
                sid,
                videoId,
                quality: qName,
                userId: Number(session.userId) || 0,
                deviceId: String(session.deviceId || ''),
                ip: String(session.ip || ''),
                durationSec: Number(video.duration) || 0,
                anchorStartSec: range.startSec,
                anchorDeliveredAtMs: nowMs,
                minWindowSec: range.startSec,
                maxBufferedEndSec: range.endSec,
                lastSegIdx: segIdx,
                lastSegStartSec: range.startSec,
                lastSegEndSec: range.endSec,
                lastSegDurationSec: range.durationSec,
                lastDeliveredAtMs: nowMs,
                lastJumpAtMs: 0,
                seqDeliveryCount: 1,
                recent: [{ segIdx, startSec: range.startSec, endSec: range.endSec, atMs: nowMs }]
            };
            streamDeliveryBySid.set(sid, tr);
        } else {
            const prevStart = tr.lastSegStartSec;
            const prevEnd = tr.maxBufferedEndSec;
            // 非連続なセグメント要求（後方シークまたは2.5セグメント以上の前方ジャンプ）をサーバー側で即座に検知
            const backwardJump = range.startSec < (tr.minWindowSec - 0.5) || (range.startSec < (prevStart - range.durationSec * 1.2) && range.startSec < (prevStart - 2.0));
            const forwardJump = range.startSec > (prevEnd + Math.max(range.durationSec * 2.5, 10.0));
            const sameSegReFetch = (segIdx >= 0 && segIdx === tr.lastSegIdx && (nowMs - tr.lastDeliveredAtMs) > 2500);
            if (backwardJump || forwardJump || sameSegReFetch) {
                isSeekJump = true;
                tr.anchorStartSec = range.startSec;
                tr.anchorDeliveredAtMs = nowMs;
                tr.minWindowSec = range.startSec;
                tr.maxBufferedEndSec = range.endSec;
                tr.lastJumpAtMs = nowMs;
                tr.seqDeliveryCount = 1;
            } else {
                // 連続再生の先読み配信: バッファ上限を拡張し、アンカー基準時刻はそのまま高精度維持
                if (range.startSec < tr.minWindowSec) tr.minWindowSec = range.startSec;
                if (range.endSec > tr.maxBufferedEndSec) tr.maxBufferedEndSec = range.endSec;
                tr.seqDeliveryCount = (tr.seqDeliveryCount || 0) + 1;
            }
            tr.quality = qName;
            if (Number(video.duration) > 0) tr.durationSec = Number(video.duration);
            tr.lastSegIdx = segIdx;
            tr.lastSegStartSec = range.startSec;
            tr.lastSegEndSec = range.endSec;
            tr.lastSegDurationSec = range.durationSec;
            tr.lastDeliveredAtMs = nowMs;
            tr.recent.push({ segIdx, startSec: range.startSec, endSec: range.endSec, atMs: nowMs });
            if (tr.recent.length > 12) tr.recent.shift();
        }

        if (tr.userId > 0) streamSidByUserVideo.set(`${tr.userId}:${videoId}`, sid);
        if (tr.deviceId) streamSidByDeviceVideo.set(`${tr.deviceId}:${videoId}`, sid);
        if (tr.ip) streamSidByIpVideo.set(`${tr.ip}:${videoId}`, sid);

        // ウォッチパーティーのホスト端末による非連続シーク配信をサーバー側で即座に把握し、自動補正に活かす
        if (isSeekJump && watchPartyRooms.size > 0) {
            for (const room of watchPartyRooms.values()) {
                if (!room || room.videoId !== videoId || !room.hostWs) continue;
                const hostMember = room.members.get(room.hostWs);
                if (!hostMember) continue;
                // 同一アカウント多端末での誤爆を防ぐため、ホスト照合は streamSid 完全一致（未紐付け時のみ deviceId 一致）に厳格限定
                const matchesHost = (hostMember.streamSid && hostMember.streamSid === sid)
                    || (!hostMember.streamSid && hostMember.deviceId && tr.deviceId && hostMember.deviceId === tr.deviceId);
                if (!matchesHost) continue;
                hostMember.streamSid = sid;
                room.lastHostSegmentJump = { startSec: range.startSec, endSec: range.endSec, segIdx, atMs: nowMs };
                if (tr.durationSec > 0) room.durationSec = tr.durationSec;
                // ホスト側クライアントから 650ms 以内に明示的な seek イベントが来ない場合でも、
                // サーバーが実際に配信したセグメントPTSで自動的にルーム基準時計を再アンカーする
                if (room.hostSegmentJumpTimer) clearTimeout(room.hostSegmentJumpTimer);
                const capturedSeq = room.seq || 0;
                const capturedJumpStart = range.startSec;
                const capturedJumpAt = nowMs;
                room.hostSegmentJumpTimer = setTimeout(() => {
                    room.hostSegmentJumpTimer = null;
                    if (!watchPartyRooms.has(room.roomId) || room.videoId !== videoId) return;
                    if ((room.seq || 0) !== capturedSeq) return; // 明示的 seek で既に更新済み
                    const nowCheck = Date.now();
                    const curMaster = getProjectedPartyTime(room, nowCheck);
                    const estJumpPos = room.playing
                        ? capturedJumpStart + Math.max(0, (nowCheck - capturedJumpAt - 120) / 1000) * (room.playbackRate || 1)
                        : capturedJumpStart;
                    if (Math.abs(estJumpPos - curMaster) >= 2.2) {
                        room.anchorPosSec = estJumpPos;
                        room.anchorServerMs = nowCheck;
                        room.currentTime = estJumpPos;
                        room.updatedAt = nowCheck;
                        room.seq = (room.seq || 0) + 1;
                        const hostStream = getServerEstimatedPlayhead(tr, nowCheck, room.playbackRate || 1, room.playing);
                        broadcastWatchParty(room.roomId, {
                            type: 'party_sync',
                            videoId: room.videoId,
                            listId: room.listId || '',
                            season: room.season || 1,
                            playing: room.playing,
                            currentTime: estJumpPos,
                            anchorPosSec: estJumpPos,
                            anchorServerMs: nowCheck,
                            playbackRate: room.playbackRate || 1,
                            seq: room.seq,
                            serverNowMs: nowCheck,
                            reason: 'server_segment_jump',
                            trackingSource: 'server_segment',
                            hostStream,
                            force: true,
                            from: room.hostName
                        }, room.hostWs);
                    }
                }, 650);
            }
        }
    } catch (e) {}
}

setInterval(() => {
    const now = Date.now();
    for (const [sid, tr] of streamDeliveryBySid.entries()) {
        if (!tr || (now - tr.lastDeliveredAtMs) > STREAM_TRACKER_IDLE_MS) {
            streamDeliveryBySid.delete(sid);
        }
    }
    for (const [k, sid] of streamSidByUserVideo.entries()) {
        if (!streamDeliveryBySid.has(sid)) streamSidByUserVideo.delete(k);
    }
    for (const [k, sid] of streamSidByDeviceVideo.entries()) {
        if (!streamDeliveryBySid.has(sid)) streamSidByDeviceVideo.delete(k);
    }
    for (const [k, sid] of streamSidByIpVideo.entries()) {
        if (!streamDeliveryBySid.has(sid)) streamSidByIpVideo.delete(k);
    }
}, 2 * 60 * 1000).unref();

function timingSafeTokenMatch(a, b) {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
    const ba = Buffer.from(a, 'utf8');
    const bb = Buffer.from(b, 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function broadcastToRoom(streamId, payload) {
    if (!liveRooms.has(streamId)) return;
    const msg = JSON.stringify(payload);
    for (const client of liveRooms.get(streamId)) {
        if (client.readyState === WebSocket.OPEN) {
            try { client.send(msg); } catch(e) {}
        }
    }
}

function broadcastWatchParty(roomId, payload, excludeWs = null) {
    const room = watchPartyRooms.get(roomId);
    if (!room) return;
    const msg = JSON.stringify(payload);
    for (const client of room.members.keys()) {
        if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
            try { client.send(msg); } catch (e) {}
        }
    }
}

const watchPartyRoomOwners = new Map(); // roomId -> { ownerUserId, ownerDeviceId, ownerName, videoId, createdAt, expiresAt }

function reserveWatchPartyRoomOwner({ roomId, ownerUserId, ownerDeviceId = '', ownerName = '', videoId = '' }) {
    const rid = String(roomId || '').trim();
    const uid = Number(ownerUserId) || 0;
    if (!rid || !uid) return;
    const now = Date.now();
    // 期限切れ予約を掃除
    for (const [k, v] of watchPartyRoomOwners.entries()) {
        if (!v || v.expiresAt < now) watchPartyRoomOwners.delete(k);
    }
    const existingResv = watchPartyRoomOwners.get(rid);
    if (!existingResv) {
        watchPartyRoomOwners.set(rid, {
            ownerUserId: uid,
            ownerDeviceId: String(ownerDeviceId || '').trim().slice(0, 80),
            ownerName: String(ownerName || 'ホスト').slice(0, 40),
            videoId: String(videoId || '').trim().slice(0, 64),
            createdAt: now,
            expiresAt: now + 10 * 60 * 1000
        });
    }
    const room = watchPartyRooms.get(rid);
    if (room && !room.ownerClaimed && !room.ownerUserId) {
        room.ownerUserId = uid;
        room.ownerDeviceId = String(ownerDeviceId || '').trim().slice(0, 80);
    }
}

function matchesReservedOwner(ownerInfo, userId, deviceId) {
    if (!ownerInfo || !ownerInfo.ownerUserId) return false;
    const uid = Number(userId) || 0;
    if (!uid || uid !== Number(ownerInfo.ownerUserId)) return false;
    const expectedDev = String(ownerInfo.ownerDeviceId || '').trim();
    const actualDev = String(deviceId || '').trim();
    if (expectedDev && actualDev) {
        return expectedDev === actualDev;
    }
    return true;
}

function emitWatchPartyMembers(roomId) {
    const room = watchPartyRooms.get(roomId);
    if (!room) return;
    const adminList = [];
    const publicList = [];
    let hostMemberId = null;
    for (const [mWs, m] of room.members.entries()) {
        if (mWs.readyState !== WebSocket.OPEN) continue;
        if (m.isHost) hostMemberId = m.id;
        // 他のメンバーの clientId や hostToken は一切ブロードキャストしない（ホスト乗っ取り防止）
        // 遅延詳細 (driftMs / appliedRate / rttMs) は管理者権限ユーザー限定で配信する
        adminList.push({
            id: m.id,
            name: m.name,
            isHost: m.isHost,
            audioMode: m.playbackMode === 'audio',
            driftMs: typeof m.driftMs === 'number' ? m.driftMs : null,
            appliedRate: typeof m.appliedRate === 'number' ? m.appliedRate : null,
            rttMs: typeof m.rttMs === 'number' ? Math.round(m.rttMs) : 0
        });
        publicList.push({
            id: m.id,
            name: m.name,
            isHost: m.isHost,
            audioMode: m.playbackMode === 'audio'
        });
    }
    const basePayload = {
        type: 'party_members',
        roomId,
        count: adminList.length,
        hostName: room.hostName,
        hostMemberId,
        hostReconnecting: Boolean(room.hostGraceTimer),
        hostBrowsing: Boolean(room.hostBrowsing),
        videoId: room.videoId || ''
    };
    const adminMsg = JSON.stringify({ ...basePayload, viewerIsAdmin: true, members: adminList });
    const publicMsg = JSON.stringify({ ...basePayload, viewerIsAdmin: false, members: publicList });
    for (const [mWs, m] of room.members.entries()) {
        if (mWs.readyState === WebSocket.OPEN) {
            try { mWs.send(m.isAdmin ? adminMsg : publicMsg); } catch (e) {}
        }
    }
}

// Watch Party のホスト単一性・接続整合を厳格に保つ不変条件ヘルパー (全員ゲスト / 二重ホストを構造的に防止)
function reconcileWatchPartyRoom(room, opts = {}) {
    if (!room) return;
    // 1. 切断済みゾンビソケットを排除
    for (const [mWs] of Array.from(room.members.entries())) {
        if (mWs.readyState !== WebSocket.OPEN) {
            room.members.delete(mWs);
            if (room.hostWs === mWs) room.hostWs = null;
        }
    }

    // 2. 全員一時切断時は即削除せず5分間ルーム状態＋ホスト権を保持（同時リロード耐性）
    if (room.members.size === 0) {
        room.hostWs = null;
        if (room.hostGraceTimer) { clearTimeout(room.hostGraceTimer); room.hostGraceTimer = null; }
        if (!room.emptyCleanupTimer) {
            room.emptyCleanupTimer = setTimeout(() => {
                const cur = watchPartyRooms.get(room.roomId);
                if (cur && cur.members.size === 0) {
                    if (cur.hostGraceTimer) clearTimeout(cur.hostGraceTimer);
                    if (cur.hostSegmentJumpTimer) clearTimeout(cur.hostSegmentJumpTimer);
                    watchPartyRooms.delete(room.roomId);
                }
            }, 5 * 60 * 1000);
        }
        return;
    }

    if (room.emptyCleanupTimer) {
        clearTimeout(room.emptyCleanupTimer);
        room.emptyCleanupTimer = null;
    }

    // 3. hostClientId に一致するオンラインメンバーを探索
    let hostEntry = null;
    if (room.hostClientId) {
        for (const [mWs, mInfo] of room.members.entries()) {
            if (mInfo.clientId === room.hostClientId) {
                hostEntry = [mWs, mInfo];
                break;
            }
        }
    }

    if (hostEntry) {
        if (room.hostGraceTimer) { clearTimeout(room.hostGraceTimer); room.hostGraceTimer = null; }
        const [hWs, hInfo] = hostEntry;
        room.hostWs = hWs;
        room.hostName = hInfo.name;
        for (const [, mInfo] of room.members.entries()) {
            mInfo.isHost = (mInfo === hInfo);
        }
    } else if (opts.forcePromote || !room.hostGraceTimer) {
        // ホスト不在かつ再接続猶予中でない場合、最古のオンラインメンバーへ確実に昇格
        if (room.hostGraceTimer) { clearTimeout(room.hostGraceTimer); room.hostGraceTimer = null; }
        const firstEntry = room.members.entries().next().value;
        if (firstEntry) {
            const [nextWs, nextInfo] = firstEntry;
            room.hostWs = nextWs;
            room.hostClientId = nextInfo.clientId;
            room.hostToken = crypto.randomBytes(18).toString('base64url');
            room.hostName = nextInfo.name;
            for (const [, mInfo] of room.members.entries()) {
                mInfo.isHost = (mInfo === nextInfo);
            }
            if (nextWs.readyState === WebSocket.OPEN) {
                nextWs.send(JSON.stringify({ type: 'party_promoted', roomId: room.roomId, hostToken: room.hostToken }));
            }
            broadcastWatchParty(room.roomId, {
                type: 'party_chat',
                name: 'システム',
                isHost: true,
                message: `${nextInfo.name} さんがホストを引き継ぎました`,
                ts: new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
            });
        }
    } else {
        // ホスト再接続猶予中: 既存ゲストは全員ゲストのまま待機
        room.hostWs = null;
        for (const [, mInfo] of room.members.entries()) {
            mInfo.isHost = false;
        }
    }

    emitWatchPartyMembers(room.roomId);
}

// WebSocket 死活監視 (25秒ごとに ping し無応答ゾンビ接続を自動終了)
setInterval(() => {
    wss.clients.forEach((client) => {
        if (client.isAlive === false) {
            try { client.terminate(); } catch (e) {}
            return;
        }
        client.isAlive = false;
        try { client.ping(); } catch (e) {}
    });
}, 25000).unref();

function getProjectedPartyTime(room, nowMs = Date.now()) {
    const rate = room.playbackRate || 1;
    const anchorPos = Number.isFinite(room.anchorPosSec) ? room.anchorPosSec : (Number(room.currentTime) || 0);
    const anchorMs = Number.isFinite(room.anchorServerMs) ? room.anchorServerMs : (room.updatedAt || nowMs);
    const elapsed = room.playing ? Math.max(0, (nowMs - anchorMs) / 1000) * rate : 0;
    let projected = Math.max(0, anchorPos + elapsed);
    if (Number.isFinite(room.durationSec) && room.durationSec > 0 && projected > room.durationSec) {
        projected = room.durationSec;
    }
    return projected;
}

function buildWatchPartySyncPayload(room, nowMs, opts = {}) {
    const hostMember = room.hostWs ? room.members.get(room.hostWs) : null;
    const hostUsesVideoHls = Boolean(hostMember && hostMember.playbackMode !== 'audio' && hostMember.playbackMode !== 'direct');
    const hostTracker = hostUsesVideoHls ? resolveMemberStreamTracker(room, hostMember) : null;
    const hostStream = hostTracker ? getServerEstimatedPlayhead(hostTracker, nowMs, room.playbackRate || 1, room.playing) : null;
    const projectedPos = getProjectedPartyTime(room, nowMs);
    return {
        type: opts.type || 'party_sync',
        videoId: room.videoId,
        listId: room.listId || '',
        season: room.season || 1,
        playing: Boolean(room.playing),
        currentTime: Number(projectedPos.toFixed(3)),
        anchorPosSec: Number((Number.isFinite(room.anchorPosSec) ? room.anchorPosSec : projectedPos).toFixed(3)),
        anchorServerMs: Number.isFinite(room.anchorServerMs) ? room.anchorServerMs : nowMs,
        playbackRate: room.playbackRate || 1,
        seq: room.seq || 1,
        serverNowMs: nowMs,
        reason: opts.reason || 'server_clock',
        trackingSource: opts.trackingSource || (hostStream ? 'server_segment_clock' : 'server_clock'),
        hostStream,
        force: Boolean(opts.force),
        rejected: Boolean(opts.rejected),
        from: opts.from || room.hostName || ''
    };
}

// サーバー主導マスタークロック定期配信 (4秒ごと・force:false でゲスト側がレート微調整だけで高精度追従)
setInterval(() => {
    const nowMs = Date.now();
    for (const room of watchPartyRooms.values()) {
        if (!room || room.members.size < 2 || room.hostBrowsing || !room.videoId) continue;
        const hostMember = room.hostWs ? room.members.get(room.hostWs) : null;
        // 音声モード / ダイレクト再生時は古い動画HLSセグメント配信位置へ時計を巻き戻さない
        const hostUsesVideoHls = Boolean(hostMember && hostMember.playbackMode !== 'audio' && hostMember.playbackMode !== 'direct');
        const hostTracker = hostUsesVideoHls ? resolveMemberStreamTracker(room, hostMember) : null;
        // 再生中にサーバー側の実セグメント配信ウィンドウと大きく乖離した場合のみ穏やかに再アンカー
        if (room.playing && hostTracker && (nowMs - hostTracker.lastDeliveredAtMs) < 20000) {
            const masterPos = getProjectedPartyTime(room, nowMs);
            const hostEst = getServerEstimatedPlayhead(hostTracker, nowMs, room.playbackRate || 1, true);
            if (hostEst && hostTracker.seqDeliveryCount >= 2) {
                // サーバー時計が、ホストへ実際に配信済みの映像ウィンドウ外へ飛び出している場合は配信範囲へ戻す
                if (masterPos > hostEst.deliveredEndSec + 1.5 || masterPos < hostEst.minWindowSec - 2.0) {
                    room.anchorPosSec = hostEst.estimatedSec;
                    room.anchorServerMs = nowMs;
                    room.currentTime = hostEst.estimatedSec;
                    room.updatedAt = nowMs;
                }
            }
        }
        const basePayload = buildWatchPartySyncPayload(room, nowMs, {
            reason: 'server_clock',
            force: false
        });
        for (const [mWs, mInfo] of room.members.entries()) {
            if (mWs === room.hostWs || mInfo.isHost || mWs.readyState !== WebSocket.OPEN) continue;
            const myTracker = (mInfo.playbackMode !== 'audio' && mInfo.playbackMode !== 'direct')
                ? resolveMemberStreamTracker(room, mInfo) : null;
            const myStream = myTracker ? getServerEstimatedPlayhead(myTracker, nowMs, room.playbackRate || 1, room.playing) : null;
            // ゲストが一時停止のまま止まっていたり大きくズレていたらホストの一時停止なしで強制キャッチアップを送出
            const guestStuckPaused = Boolean(room.playing && mInfo.reportedPlaying === false && !mInfo.reportedBuffering);
            const guestFarBehind = Boolean(room.playing && typeof mInfo.driftMs === 'number' && Math.abs(mInfo.driftMs) >= 3000 && !mInfo.reportedBuffering);
            const needForce = (guestStuckPaused || guestFarBehind) && (!mInfo.lastAutoCatchupAt || (nowMs - mInfo.lastAutoCatchupAt) >= 6000);
            if (needForce) mInfo.lastAutoCatchupAt = nowMs;
            const payload = needForce
                ? { ...basePayload, reason: guestStuckPaused ? 'auto_unstick' : 'auto_catchup', force: true }
                : basePayload;
            try {
                mWs.send(JSON.stringify(myStream ? { ...payload, myStream } : payload));
            } catch (e) {}
        }
    }
}, 3000).unref();

// 長時間稼働時のインメモリキャッシュ肥大化を防ぐ定期スイーパー (10分ごと)
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of userProfileCache.entries()) {
        if (!v || v.expiresAt < now) userProfileCache.delete(k);
    }
    if (userProfileCache.size > 2000) {
        const excess = userProfileCache.size - 1500;
        let i = 0;
        for (const k of userProfileCache.keys()) { userProfileCache.delete(k); if (++i >= excess) break; }
    }
    for (const [k, v] of storageBreakdownCache.entries()) {
        if (!v || (now - (v.ts || 0)) > 10 * 60 * 1000) storageBreakdownCache.delete(k);
    }
    if (storageBreakdownCache.size > 1000) {
        const excess = storageBreakdownCache.size - 700;
        let i = 0;
        for (const k of storageBreakdownCache.keys()) { storageBreakdownCache.delete(k); if (++i >= excess) break; }
    }
    for (const [k, ts] of liveChatSlowMap.entries()) {
        if (!ts || (now - ts) > 10 * 60 * 1000) liveChatSlowMap.delete(k);
    }
    for (const [k, v] of recentPreparedLiveIds.entries()) {
        if (!v || (now - (v.ts || 0)) > 15 * 60 * 1000) recentPreparedLiveIds.delete(k);
    }
    for (const [k, v] of watchPartyRoomOwners.entries()) {
        if (!v || v.expiresAt < now) watchPartyRoomOwners.delete(k);
    }
    for (const [k, v] of inFlightBatchUrls.entries()) {
        if (!v || (now - (v.ts || 0)) > 6 * 60 * 60 * 1000) inFlightBatchUrls.delete(k);
    }
    for (const [k, b] of batchJobRegistry.entries()) {
        if (!b) { batchJobRegistry.delete(k); continue; }
        const finished = b.status === 'done' || b.status === 'completed' || b.status === 'error' || b.status === 'cancelled';
        const ageMs = now - (b.updatedAt || b.createdAt || 0);
        if (finished && ageMs > 6 * 60 * 60 * 1000) batchJobRegistry.delete(k);
    }
    if (batchJobRegistry.size > 200) {
        const excess = batchJobRegistry.size - 150;
        let i = 0;
        for (const k of batchJobRegistry.keys()) {
            const b = batchJobRegistry.get(k);
            if (b && b.status !== 'running' && b.status !== 'active') {
                batchJobRegistry.delete(k);
                if (++i >= excess) break;
            }
        }
    }
}, 10 * 60 * 1000).unref();

router.post('/api/watch-party', (req, res) => {
    const videoId = String((req.body && req.body.videoId) || '').trim();
    if (!videoId || !isSafeId(videoId)) return res.status(400).json({ error: 'videoId が必要です' });
    if (watchPartyRooms.size >= MAX_WATCH_PARTY_ROOMS) {
        return res.status(503).json({ error: '現在ルーム数が上限に達しています' });
    }
    const roomId = 'wp_' + generateId(12);
    res.json({ roomId, url: `/video/watch.html?id=${encodeURIComponent(videoId)}&party=${encodeURIComponent(roomId)}` });
});

wss.on('connection', (ws, req) => {
    let currentStreamId = null;
    let currentPartyId = null;
    let currentPartyClientId = null;
    let intentionalPartyLeave = false;
    let currentUser = ws._cookieUser || null;
    let msgWindowStart = Date.now();
    let msgCountInWindow = 0;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    const resolveWsUser = async (tokenCandidate) => {
        if (currentUser) return currentUser;
        const rawTok = String(tokenCandidate || '').trim();
        if (rawTok && rawTok !== 'cookie-session' && rawTok !== 'cookie') {
            const verified = await verifyUserJwtAsync(rawTok);
            if (verified && verified.user) {
                currentUser = verified.user;
                return currentUser;
            }
        }
        return null;
    };

    ws.on('message', async (raw) => {
        try {
            const nowRate = Date.now();
            if ((nowRate - msgWindowStart) > 5000) {
                msgWindowStart = nowRate;
                msgCountInWindow = 0;
            }
            msgCountInWindow++;
            if (msgCountInWindow > 40) return;

            const data = JSON.parse(raw);
            if (tvLinkManager && await tvLinkManager.handleWsMessage({
                ws,
                data,
                clientIp: ws._clientIp || '',
                resolveWsUser
            })) {
                return;
            }
            if (friendsPresenceManager && ['presence_hello', 'presence_update', 'wp_invite_send', 'wp_invite_respond'].includes(data.type)) {
                await resolveWsUser(data.token);
                if (await friendsPresenceManager.handleWsMessage(ws, data, currentUser)) {
                    return;
                }
            }
            if (data.type === 'join') {
                const streamId = String(data.streamId || '').trim();
                if (!streamId || !isSafeId(streamId)) return;

                await resolveWsUser(data.token);
                const liveRow = await new Promise(r => db.get("SELECT id, uploader_id, visibility, password FROM live_streams WHERE id = ?", [streamId], (e, row) => r(row || null)));
                if (liveRow) {
                    const isOwnerOrAdmin = Boolean(currentUser && (Number(liveRow.uploader_id) === Number(currentUser.id) || currentUser.role === 'admin'));
                    const hasPassword = Boolean(liveRow.password && String(liveRow.password).trim() !== '');
                    if ((liveRow.visibility === 'private' || hasPassword) && !isOwnerOrAdmin) {
                        const cookieOk = hasValidStreamCookieForVideo(req, 'live_' + liveRow.id);
                        const pwdOk = hasPassword && data.password ? await verifyVideoPassword(String(data.password), liveRow.password) : false;
                        if (!cookieOk && !pwdOk) {
                            return ws.send(JSON.stringify({ type: 'error', message: 'このライブ配信への参加権限がありません' }));
                        }
                    }
                }

                currentStreamId = liveRow ? liveRow.id : streamId;
                if (!liveRooms.has(currentStreamId)) {
                    liveRooms.set(currentStreamId, new Set());
                }
                liveRooms.get(currentStreamId).add(ws);

                const count = liveRooms.get(currentStreamId).size;
                broadcastToRoom(currentStreamId, { type: 'viewer_count', count });
                db.run("UPDATE live_streams SET viewer_count = ? WHERE id = ?", [count, currentStreamId]);
                const curPoll = livePolls.get(currentStreamId);
                if (curPoll && !curPoll.closed) {
                    const myVote = currentUser ? (curPoll.voters.get(Number(currentUser.id)) ?? null) : null;
                    ws.send(JSON.stringify({
                        type: 'live_poll_update',
                        poll: { id: curPoll.id, question: curPoll.question, options: curPoll.options, totalVotes: curPoll.voters.size, closed: curPoll.closed, myVote }
                    }));
                }
            } else if (data.type === 'live_poll_create') {
                const streamId = currentStreamId || String(data.streamId || '').trim();
                const user = await resolveWsUser(data.token);
                if (!streamId || !user) return;
                const stMeta = await new Promise(r => db.get("SELECT id, uploader_id FROM live_streams WHERE id = ?", [streamId], (e, row) => r(row)));
                if (!stMeta || (Number(stMeta.uploader_id) !== Number(user.id) && user.role !== 'admin')) {
                    return ws.send(JSON.stringify({ type: 'error', message: '配信者のみアンケートを作成できます' }));
                }
                const question = String(data.question || '').trim().slice(0, 140);
                const rawOpts = Array.isArray(data.options) ? data.options.map(s => String(s || '').trim().slice(0, 60)).filter(Boolean).slice(0, 4) : [];
                if (!question || rawOpts.length < 2) return;
                const poll = {
                    id: 'poll_' + generateId(8),
                    question,
                    options: rawOpts.map((text, idx) => ({ id: idx, text, votes: 0 })),
                    voters: new Map(),
                    closed: false,
                    createdAt: Date.now()
                };
                livePolls.set(streamId, poll);
                broadcastToRoom(streamId, {
                    type: 'live_poll_update',
                    poll: { id: poll.id, question: poll.question, options: poll.options, totalVotes: 0, closed: false }
                });
            } else if (data.type === 'live_poll_vote') {
                const streamId = currentStreamId || String(data.streamId || '').trim();
                const user = await resolveWsUser(data.token);
                if (!streamId || !user) return ws.send(JSON.stringify({ type: 'error', message: '投票にはログインが必要です' }));
                const poll = livePolls.get(streamId);
                const optId = parseInt(data.optionId, 10);
                if (!poll || poll.closed || isNaN(optId) || !poll.options[optId]) return;
                const prevOpt = poll.voters.get(Number(user.id));
                if (prevOpt !== undefined && poll.options[prevOpt]) {
                    poll.options[prevOpt].votes = Math.max(0, poll.options[prevOpt].votes - 1);
                }
                poll.voters.set(Number(user.id), optId);
                poll.options[optId].votes++;
                broadcastToRoom(streamId, {
                    type: 'live_poll_update',
                    poll: { id: poll.id, question: poll.question, options: poll.options, totalVotes: poll.voters.size, closed: false }
                });
            } else if (data.type === 'live_poll_close') {
                const streamId = currentStreamId || String(data.streamId || '').trim();
                const user = await resolveWsUser(data.token);
                if (!streamId || !user) return;
                const stMeta = await new Promise(r => db.get("SELECT id, uploader_id FROM live_streams WHERE id = ?", [streamId], (e, row) => r(row)));
                if (!stMeta || (Number(stMeta.uploader_id) !== Number(user.id) && user.role !== 'admin')) return;
                const poll = livePolls.get(streamId);
                if (!poll) return;
                poll.closed = true;
                broadcastToRoom(streamId, {
                    type: 'live_poll_update',
                    poll: { id: poll.id, question: poll.question, options: poll.options, totalVotes: poll.voters.size, closed: true }
                });
            } else if (data.type === 'party_ping') {
                const nowMs = Date.now();
                const room = currentPartyId ? watchPartyRooms.get(currentPartyId) : null;
                const me = room ? room.members.get(ws) : null;
                if (me) {
                    const reportedRtt = Number(data.lastRttMs);
                    if (Number.isFinite(reportedRtt) && reportedRtt >= 0 && reportedRtt < 5000) {
                        me.rttMs = reportedRtt;
                    }
                    me.lastPingAt = nowMs;
                }
                const pongPayload = {
                    type: 'party_pong',
                    clientTs: Number(data.clientTs) || nowMs,
                    serverNowMs: nowMs
                };
                if (room) {
                    const est = getProjectedPartyTime(room, nowMs);
                    pongPayload.videoId = room.videoId || '';
                    pongPayload.playing = Boolean(room.playing);
                    pongPayload.currentTime = Number(est.toFixed(3));
                    pongPayload.anchorPosSec = Number((Number.isFinite(room.anchorPosSec) ? room.anchorPosSec : est).toFixed(3));
                    pongPayload.anchorServerMs = Number.isFinite(room.anchorServerMs) ? room.anchorServerMs : nowMs;
                    pongPayload.playbackRate = room.playbackRate || 1;
                    pongPayload.seq = room.seq || 1;
                }
                ws.send(JSON.stringify(pongPayload));
            } else if (data.type === 'party_drift_report') {
                const room = currentPartyId ? watchPartyRooms.get(currentPartyId) : null;
                const me = room ? room.members.get(ws) : null;
                if (me && !me.isHost) {
                    const dMs = Number(data.driftMs);
                    const rate = Number(data.appliedRate);
                    const rtt = Number(data.rttMs);
                    if (Number.isFinite(dMs) && Math.abs(dMs) < 120000) me.driftMs = Math.round(dMs);
                    if (Number.isFinite(rate) && rate >= 0.25 && rate <= 4) me.appliedRate = Number(rate.toFixed(3));
                    if (Number.isFinite(rtt) && rtt >= 0 && rtt < 5000) me.rttMs = Math.round(rtt);
                    if (typeof data.playing === 'boolean') me.reportedPlaying = data.playing;
                    if (typeof data.buffering === 'boolean') me.reportedBuffering = data.buffering;
                    const nowMs = Date.now();
                    // ゲストが再生中ルームで停止したまま・または 1.8 秒以上ズレていたら即座にキャッチアップ同期を個別プッシュ（オーナー一時停止不要）
                    const stuckPaused = Boolean(room.playing && me.reportedPlaying === false && !me.reportedBuffering);
                    const farDrift = Boolean(room.playing && Number.isFinite(dMs) && Math.abs(dMs) >= 3000 && !me.reportedBuffering);
                    if ((stuckPaused || farDrift) && (!me.lastAutoCatchupAt || (nowMs - me.lastAutoCatchupAt) >= 6000)) {
                        me.lastAutoCatchupAt = nowMs;
                        try {
                            ws.send(JSON.stringify(buildWatchPartySyncPayload(room, nowMs, {
                                reason: stuckPaused ? 'auto_unstick' : 'auto_catchup',
                                force: true
                            })));
                        } catch (e) {}
                    }
                    if (!room.lastDriftBroadcastAt || (nowMs - room.lastDriftBroadcastAt) >= 2200) {
                        room.lastDriftBroadcastAt = nowMs;
                        emitWatchPartyMembers(room.roomId);
                    }
                }
            } else if (data.type === 'party_mode') {
                const room = currentPartyId ? watchPartyRooms.get(currentPartyId) : null;
                const me = room ? room.members.get(ws) : null;
                if (me) {
                    const nextMode = ['audio', 'direct', 'video'].includes(String(data.playbackMode || ''))
                        ? String(data.playbackMode) : 'video';
                    const changed = me.playbackMode !== nextMode;
                    me.playbackMode = nextMode;
                    if (nextMode === 'audio' || nextMode === 'direct') {
                        me.streamSid = '';
                    }
                    if (changed) emitWatchPartyMembers(room.roomId);
                }
            } else if (data.type === 'party_stream_bind') {
                const room = currentPartyId ? watchPartyRooms.get(currentPartyId) : null;
                const me = room ? room.members.get(ws) : null;
                if (me) {
                    const sid = String(data.streamSid || '').trim().slice(0, 64);
                    const devId = String(data.deviceId || '').trim().slice(0, 64);
                    if (sid) me.streamSid = sid;
                    if (devId) me.deviceId = devId;
                    if (currentUser && currentUser.id) me.userId = Number(currentUser.id) || 0;
                }
            } else if (data.type === 'party_join') {
                const roomId = String(data.roomId || '').trim().slice(0, 40);
                if (!roomId || !isSafeId(roomId)) return;
                await resolveWsUser(data.token);
                const displayName = String(data.displayName || (currentUser && (currentUser.display_name || currentUser.username)) || ('ゲスト' + Math.floor(100 + Math.random() * 900))).slice(0, 32);
                const clientId = String(data.clientId || ('c_' + generateId(10))).trim().slice(0, 48);
                const incomingHostToken = String(data.hostToken || '').trim().slice(0, 64);
                const incomingStreamSid = String(data.streamSid || '').trim().slice(0, 64);
                const incomingDeviceId = String(data.deviceId || '').trim().slice(0, 64);
                const isBrowsing = Boolean(data.browsing);
                const memberId = 'm_' + generateId(8);
                currentPartyId = roomId;
                currentPartyClientId = clientId;
                intentionalPartyLeave = false;

                let room = watchPartyRooms.get(roomId);
                let isHost = false;
                let hostSwitchedVideo = false;
                const nowMs = Date.now();
                const initPos = Math.max(0, Number(data.currentTime || 0) || 0);
                const myUserId = currentUser && currentUser.id ? (Number(currentUser.id) || 0) : 0;
                const rawResv = watchPartyRoomOwners.get(roomId);
                const resv = (rawResv && rawResv.expiresAt > nowMs) ? rawResv : null;
                if (!room) {
                    if (watchPartyRooms.size >= MAX_WATCH_PARTY_ROOMS) return;
                    const joinerIsReservedCreator = !resv || matchesReservedOwner(resv, myUserId, incomingDeviceId);
                    isHost = joinerIsReservedCreator;
                    room = {
                        roomId,
                        hostWs: joinerIsReservedCreator ? ws : null,
                        hostClientId: joinerIsReservedCreator ? clientId : null,
                        hostToken: crypto.randomBytes(18).toString('base64url'),
                        hostName: joinerIsReservedCreator ? displayName : (resv.ownerName || 'ホスト'),
                        hostBrowsing: joinerIsReservedCreator ? isBrowsing : false,
                        ownerUserId: resv ? resv.ownerUserId : myUserId,
                        ownerDeviceId: resv ? resv.ownerDeviceId : incomingDeviceId,
                        ownerClaimed: joinerIsReservedCreator,
                        videoId: String(data.videoId || (resv && resv.videoId) || ''),
                        listId: String(data.listId || ''),
                        season: Number(data.season) || 1,
                        playing: joinerIsReservedCreator ? (isBrowsing ? false : Boolean(data.playing)) : false,
                        currentTime: initPos,
                        anchorPosSec: initPos,
                        anchorServerMs: nowMs,
                        durationSec: 0,
                        playbackRate: Number(data.playbackRate) > 0 ? Math.min(4, Math.max(0.25, Number(data.playbackRate))) : 1,
                        seq: 1,
                        updatedAt: nowMs,
                        lastDriftBroadcastAt: 0,
                        hostGraceTimer: null,
                        emptyCleanupTimer: null,
                        hostSegmentJumpTimer: null,
                        lastHostSegmentJump: null,
                        members: new Map()
                    };
                    if (!joinerIsReservedCreator) {
                        // 招待された相手が作成者より先に接続した場合、作成者の到着を25秒待機してから未到着時のみ昇格
                        room.hostGraceTimer = setTimeout(() => {
                            const cur = watchPartyRooms.get(roomId);
                            if (cur && !cur.ownerClaimed && (!cur.hostWs || cur.hostWs.readyState !== WebSocket.OPEN)) {
                                cur.hostGraceTimer = null;
                                cur.ownerClaimed = true;
                                reconcileWatchPartyRoom(cur, { forcePromote: true });
                            }
                        }, 25000);
                    }
                    watchPartyRooms.set(roomId, room);
                    if (room.videoId && isSafeId(room.videoId)) {
                        db.get("SELECT duration FROM videos WHERE id = ?", [room.videoId], (_e, vRow) => {
                            if (vRow && Number(vRow.duration) > 0 && room.videoId === String(data.videoId || (resv && resv.videoId) || '')) {
                                room.durationSec = Number(vRow.duration);
                            }
                        });
                    }
                } else {
                    if (room.members.size >= MAX_WATCH_PARTY_MEMBERS) {
                        return ws.send(JSON.stringify({ type: 'error', message: 'ルームの参加人数上限に達しました' }));
                    }
                    if (room.emptyCleanupTimer) {
                        clearTimeout(room.emptyCleanupTimer);
                        room.emptyCleanupTimer = null;
                    }
                    // ホスト復帰（hostToken一致）または 作成者予約による初回オーナー権取得
                    const isVerifiedHostReturn = Boolean(room.hostToken && incomingHostToken && timingSafeTokenMatch(incomingHostToken, room.hostToken));
                    const isReservedCreatorArriving = Boolean(!room.ownerClaimed && room.ownerUserId && matchesReservedOwner(room, myUserId, incomingDeviceId));
                    if (isVerifiedHostReturn || isReservedCreatorArriving) {
                        if (isVerifiedHostReturn) {
                            for (const [oldWs, oldInfo] of Array.from(room.members.entries())) {
                                if (oldWs !== ws && (oldWs === room.hostWs || oldInfo.clientId === room.hostClientId)) {
                                    oldWs._replacedByReconnect = true;
                                    room.members.delete(oldWs);
                                    if (room.hostWs === oldWs) room.hostWs = null;
                                    try { oldWs.close(); } catch (e) {}
                                }
                            }
                        } else if (room.hostWs && room.hostWs !== ws) {
                            // 暫定ホストがいればゲストへ降格し、作成者へ初回オーナー権を付与
                            const prevHostInfo = room.members.get(room.hostWs);
                            if (prevHostInfo) prevHostInfo.isHost = false;
                            if (room.hostWs.readyState === WebSocket.OPEN) {
                                try { room.hostWs.send(JSON.stringify({ type: 'party_demoted', roomId, hostName: displayName })); } catch {}
                            }
                        }
                        isHost = true;
                        room.ownerClaimed = true;
                        room.hostClientId = clientId;
                        if (room.hostGraceTimer) {
                            clearTimeout(room.hostGraceTimer);
                            room.hostGraceTimer = null;
                        }
                        room.hostWs = ws;
                        room.hostName = displayName;
                        room.hostBrowsing = isBrowsing;
                        const incomingVid = String(data.videoId || '').trim();
                        if (isReservedCreatorArriving && !isBrowsing) {
                            if (incomingVid) room.videoId = incomingVid;
                            room.playing = Boolean(data.playing);
                            room.currentTime = initPos;
                            room.anchorPosSec = initPos;
                            room.anchorServerMs = nowMs;
                            room.updatedAt = nowMs;
                            room.seq = (room.seq || 0) + 1;
                            hostSwitchedVideo = true;
                        } else if (!isBrowsing && incomingVid && incomingVid !== room.videoId) {
                            room.videoId = incomingVid;
                            room.listId = String(data.listId || '');
                            room.season = Number(data.season) || 1;
                            room.currentTime = initPos;
                            room.anchorPosSec = initPos;
                            room.anchorServerMs = nowMs;
                            room.durationSec = 0;
                            room.playing = true;
                            room.updatedAt = nowMs;
                            room.seq = (room.seq || 0) + 1;
                            hostSwitchedVideo = true;
                            if (isSafeId(incomingVid)) {
                                db.get("SELECT duration FROM videos WHERE id = ?", [incomingVid], (_e, vRow) => {
                                    if (vRow && Number(vRow.duration) > 0 && room.videoId === incomingVid) {
                                        room.durationSec = Number(vRow.duration);
                                    }
                                });
                            }
                        }
                    } else {
                        // ゲスト側の重複ゾンビ接続のみ同一 clientId でクリーン差し替え (ただしホストソケットは絶対に切断しない)
                        for (const [oldWs, oldInfo] of Array.from(room.members.entries())) {
                            if (oldWs !== ws && oldWs !== room.hostWs && !oldInfo.isHost && oldInfo.clientId === clientId) {
                                oldWs._replacedByReconnect = true;
                                room.members.delete(oldWs);
                                try { oldWs.close(); } catch (e) {}
                            }
                        }
                        if (!room.hostGraceTimer && (!room.hostWs || room.hostWs.readyState !== WebSocket.OPEN)) {
                            isHost = true;
                            room.ownerClaimed = true;
                            room.hostClientId = clientId;
                            room.hostToken = crypto.randomBytes(18).toString('base64url');
                            room.hostWs = ws;
                            room.hostName = displayName;
                            room.hostBrowsing = isBrowsing;
                        }
                    }
                }
                const incomingPlaybackMode = ['audio', 'direct', 'video'].includes(String(data.playbackMode || ''))
                    ? String(data.playbackMode) : 'video';
                const memberRecord = {
                    id: memberId,
                    clientId,
                    name: displayName,
                    isHost,
                    isAdmin: Boolean(currentUser && currentUser.role === 'admin'),
                    browsing: isBrowsing,
                    playbackMode: incomingPlaybackMode,
                    streamSid: incomingPlaybackMode === 'video' ? incomingStreamSid : '',
                    deviceId: incomingDeviceId,
                    userId: currentUser && currentUser.id ? (Number(currentUser.id) || 0) : 0,
                    ip: String(ws._clientIp || '').replace(/^::ffff:/i, ''),
                    rttMs: 0,
                    lastPingAt: nowMs
                };
                room.members.set(ws, memberRecord);
                const estTime = getProjectedPartyTime(room, nowMs);
                let hostMemberId = isHost ? memberId : null;
                if (!hostMemberId) {
                    for (const [, m] of room.members.entries()) {
                        if (m.isHost) { hostMemberId = m.id; break; }
                    }
                }
                const hostMember = room.hostWs ? room.members.get(room.hostWs) : null;
                const hostTracker = hostMember ? resolveMemberStreamTracker(room, hostMember) : null;
                const hostStream = hostTracker ? getServerEstimatedPlayhead(hostTracker, nowMs, room.playbackRate || 1, room.playing) : null;
                ws.send(JSON.stringify({
                    type: 'party_welcome',
                    roomId,
                    memberId,
                    isHost,
                    hostToken: isHost ? room.hostToken : undefined,
                    hostName: room.hostName,
                    hostMemberId,
                    hostReconnecting: Boolean(room.hostGraceTimer),
                    hostBrowsing: Boolean(room.hostBrowsing),
                    videoId: room.videoId,
                    listId: room.listId || '',
                    season: room.season || 1,
                    playing: room.playing,
                    currentTime: Number(estTime.toFixed(3)),
                    anchorPosSec: Number((Number.isFinite(room.anchorPosSec) ? room.anchorPosSec : estTime).toFixed(3)),
                    anchorServerMs: Number.isFinite(room.anchorServerMs) ? room.anchorServerMs : nowMs,
                    playbackRate: room.playbackRate || 1,
                    seq: room.seq || 1,
                    serverNowMs: nowMs,
                    trackingSource: hostStream ? 'server_segment_clock' : 'server_clock',
                    hostStream
                }));
                // 再生中のルームへ後から参加したゲスト向け: 初回バッファ完了直後にオーナーが一時停止しなくても自動同期させる追撃キャッチアップ
                if (!isHost && room.playing && !room.hostBrowsing) {
                    setTimeout(() => {
                        const curRoom = watchPartyRooms.get(roomId);
                        if (!curRoom || !curRoom.playing || curRoom.hostBrowsing || ws.readyState !== WebSocket.OPEN) return;
                        const m = curRoom.members.get(ws);
                        if (!m || m.isHost) return;
                        const alreadyLocked = Boolean(m.reportedPlaying === true && typeof m.driftMs === 'number' && Math.abs(m.driftMs) < 600);
                        if (!alreadyLocked) {
                            const tNow = Date.now();
                            m.lastAutoCatchupAt = tNow;
                            try {
                                ws.send(JSON.stringify(buildWatchPartySyncPayload(curRoom, tNow, {
                                    reason: 'post_join_catchup',
                                    force: true
                                })));
                            } catch (e) {}
                        }
                    }, 1800);
                }
                if (hostSwitchedVideo) {
                    broadcastWatchParty(roomId, buildWatchPartySyncPayload(room, nowMs, {
                        reason: 'video_change',
                        force: true,
                        from: displayName
                    }), ws);
                    broadcastWatchParty(roomId, {
                        type: 'party_chat',
                        name: 'システム',
                        isHost: true,
                        message: `${displayName} さんが新しい動画へ移動しました`,
                        ts: new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
                    });
                }
                reconcileWatchPartyRoom(room);
            } else if (data.type === 'party_leave') {
                intentionalPartyLeave = true;
                const room = currentPartyId ? watchPartyRooms.get(currentPartyId) : null;
                if (room) {
                    const wasHost = (room.hostWs === ws) || (currentPartyClientId && room.hostClientId === currentPartyClientId);
                    room.members.delete(ws);
                    if (wasHost) {
                        room.hostWs = null;
                        room.hostClientId = null;
                        if (room.hostGraceTimer) { clearTimeout(room.hostGraceTimer); room.hostGraceTimer = null; }
                        if (room.hostSegmentJumpTimer) { clearTimeout(room.hostSegmentJumpTimer); room.hostSegmentJumpTimer = null; }
                    }
                    reconcileWatchPartyRoom(room, { forcePromote: wasHost });
                }
                currentPartyId = null;
            } else if (data.type === 'party_request_sync') {
                const room = currentPartyId ? watchPartyRooms.get(currentPartyId) : null;
                if (!room) return;
                const nowMs = Date.now();
                ws.send(JSON.stringify(buildWatchPartySyncPayload(room, nowMs, {
                    reason: 'resync',
                    force: true
                })));
            } else if (data.type === 'party_sync') {
                const room = currentPartyId ? watchPartyRooms.get(currentPartyId) : null;
                if (!room) return;
                const me = room.members.get(ws);
                const nowMs = Date.now();
                // ホストのみ同期状態を発信可能（非ホストからの操作は拒否し正しい位置へ強制差し戻し）
                if (!me || !me.isHost || room.hostWs !== ws) {
                    ws.send(JSON.stringify(buildWatchPartySyncPayload(room, nowMs, {
                        reason: 'rejected',
                        force: true,
                        rejected: true
                    })));
                    return;
                }
                const reason = String(data.reason || 'event');
                if (data.playbackMode && ['audio', 'direct', 'video'].includes(String(data.playbackMode))) {
                    const prevMode = me.playbackMode || 'video';
                    me.playbackMode = String(data.playbackMode);
                    if (me.playbackMode === 'audio' || me.playbackMode === 'direct') {
                        me.streamSid = '';
                    }
                    if (prevMode !== me.playbackMode) emitWatchPartyMembers(room.roomId);
                }
                const prevVideoId = room.videoId;
                const nextVideoId = data.videoId ? String(data.videoId) : room.videoId;
                const videoChanged = Boolean(nextVideoId && nextVideoId !== prevVideoId);
                if (nextVideoId) room.videoId = nextVideoId;
                if (data.listId !== undefined) room.listId = String(data.listId || '');
                if (data.season !== undefined) room.season = Number(data.season) || 1;
                if (videoChanged && isSafeId(nextVideoId)) {
                    room.durationSec = 0;
                    db.get("SELECT duration FROM videos WHERE id = ?", [nextVideoId], (_e, vRow) => {
                        if (vRow && Number(vRow.duration) > 0 && room.videoId === nextVideoId) {
                            room.durationSec = Number(vRow.duration);
                        }
                    });
                }

                const nextRate = (typeof data.playbackRate === 'number' && data.playbackRate >= 0.25 && data.playbackRate <= 4)
                    ? data.playbackRate : (room.playbackRate || 1);
                const nextPlaying = (typeof data.playing === 'boolean') ? data.playing : room.playing;
                const stateChanged = videoChanged || (nextPlaying !== room.playing) || (Math.abs(nextRate - (room.playbackRate || 1)) > 0.01);

                // ホスト側からの片道ネットワーク遅延 (RTT/2) を補正した高精度位置を計算
                const halfRttSec = (nextPlaying && reason !== 'pause' && me.rttMs > 0 && me.rttMs < 2000)
                    ? (me.rttMs / 2000) * nextRate
                    : 0;
                const rawReported = (typeof data.currentTime === 'number' && isFinite(data.currentTime))
                    ? Math.max(0, data.currentTime + halfRttSec)
                    : getProjectedPartyTime(room, nowMs);

                const hostUsesVideoHls = me.playbackMode !== 'audio' && me.playbackMode !== 'direct';
                const hostTracker = hostUsesVideoHls ? resolveMemberStreamTracker(room, me) : null;
                const hostStream = hostTracker ? getServerEstimatedPlayhead(hostTracker, nowMs, nextRate, nextPlaying) : null;
                const curMasterPos = getProjectedPartyTime(room, nowMs);

                // 定期ハートビートはサーバー主導時計を最新ホスト位置へ高精度追従させ、0.65秒超のズレがあれば即時補正
                if (reason === 'heartbeat' && !stateChanged && !data.force) {
                    const diffFromMaster = Math.abs(rawReported - curMasterPos);
                    if (diffFromMaster <= 1.2) {
                        return;
                    }
                    let calibratedPos = rawReported;
                    let trackingSource = 'server_clock';
                    if (hostStream && hostStream.ageMs < 25000) {
                        if (rawReported >= hostStream.minWindowSec - 3.0 && rawReported <= hostStream.deliveredEndSec + 3.0) {
                            calibratedPos = rawReported;
                            trackingSource = 'server_segment_clock';
                        } else {
                            calibratedPos = hostStream.estimatedSec;
                            trackingSource = 'server_segment';
                        }
                    }
                    room.anchorPosSec = calibratedPos;
                    room.anchorServerMs = nowMs;
                    room.currentTime = calibratedPos;
                    room.updatedAt = nowMs;
                    // force:false で穏やかに配信（ゲスト側レート微調整で滑らか追従）
                    broadcastWatchParty(currentPartyId, buildWatchPartySyncPayload(room, nowMs, {
                        reason: 'server_clock',
                        trackingSource,
                        force: false,
                        from: me.name
                    }), ws);
                    return;
                }

                // 明示的な操作 (play / pause / seek / rate / video_change): サーバー時計を即再アンカー & seq インクリメント
                let trackingSource = 'server_clock';
                let finalPos = rawReported;
                if (hostStream && hostStream.ageMs < 20000) {
                    trackingSource = 'server_segment_clock';
                    // シーク直後にサーバーが実セグメントPTSを受信済みなら整合性を記録
                    if (room.lastHostSegmentJump && (nowMs - room.lastHostSegmentJump.atMs) < 2000 && Math.abs(rawReported - room.lastHostSegmentJump.startSec) < 2.0) {
                        trackingSource = 'server_segment_verified';
                    }
                }
                if (room.hostSegmentJumpTimer) {
                    clearTimeout(room.hostSegmentJumpTimer);
                    room.hostSegmentJumpTimer = null;
                }
                room.playing = nextPlaying;
                room.playbackRate = nextRate;
                room.anchorPosSec = finalPos;
                room.anchorServerMs = nowMs;
                room.currentTime = finalPos;
                room.updatedAt = nowMs;
                room.seq = (room.seq || 0) + 1;

                broadcastWatchParty(currentPartyId, buildWatchPartySyncPayload(room, nowMs, {
                    reason,
                    trackingSource,
                    force: Boolean(data.force) || reason === 'seek' || reason === 'seeked' || videoChanged,
                    from: me.name
                }), ws);
            } else if (data.type === 'party_transfer_host') {
                const room = currentPartyId ? watchPartyRooms.get(currentPartyId) : null;
                if (!room || room.hostWs !== ws) return;
                const targetId = String(data.targetMemberId || '');
                for (const [mWs, mInfo] of room.members.entries()) {
                    if (mInfo.id === targetId && mWs !== ws && mWs.readyState === WebSocket.OPEN) {
                        const prevInfo = room.members.get(ws);
                        if (prevInfo) prevInfo.isHost = false;
                        mInfo.isHost = true;
                        room.ownerClaimed = true;
                        room.ownerUserId = 0;
                        room.ownerDeviceId = '';
                        room.hostWs = mWs;
                        room.hostClientId = mInfo.clientId;
                        room.hostToken = crypto.randomBytes(18).toString('base64url');
                        room.hostName = mInfo.name;
                        if (room.hostGraceTimer) { clearTimeout(room.hostGraceTimer); room.hostGraceTimer = null; }
                        ws.send(JSON.stringify({ type: 'party_demoted', roomId: currentPartyId, hostName: mInfo.name }));
                        mWs.send(JSON.stringify({ type: 'party_promoted', roomId: currentPartyId, hostToken: room.hostToken }));
                        broadcastWatchParty(currentPartyId, {
                            type: 'party_chat',
                            name: 'システム',
                            isHost: true,
                            message: `${mInfo.name} さんにホスト権限が引き継がれました`,
                            ts: new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
                        });
                        reconcileWatchPartyRoom(room);
                        break;
                    }
                }
            } else if (data.type === 'party_chat') {
                const room = currentPartyId ? watchPartyRooms.get(currentPartyId) : null;
                if (!room) return;
                const me = room.members.get(ws);
                const msgText = String(data.message || '').trim().slice(0, 400);
                if (!me || !msgText) return;
                broadcastWatchParty(currentPartyId, {
                    type: 'party_chat',
                    name: me.name,
                    isHost: me.isHost,
                    message: msgText,
                    ts: new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
                });
            } else if (data.type === 'chat') {
                const streamId = currentStreamId || data.streamId;
                const text = String(data.message || '').trim().slice(0, 500);
                if (!streamId || !text) return;

                const user = await resolveWsUser(data.token);
                if (!user) {
                    return ws.send(JSON.stringify({ type: 'error', message: 'サインインが必要です' }));
                }

                // ライブチャットモデレーション検査 (タイムアウトBAN・NGワード・スローモード)
                const stMeta = await new Promise(r => db.get("SELECT id, uploader_id, slow_mode_sec, ng_words FROM live_streams WHERE id = ?", [streamId], (e, row) => r(row)));
                const targetSid = stMeta ? stMeta.id : streamId;
                const isMod = Boolean(stMeta && (Number(stMeta.uploader_id) === Number(user.id) || user.role === 'admin'));
                if (!isMod) {
                    const banRow = await new Promise(r => db.get("SELECT banned_until FROM live_chat_bans WHERE stream_id = ? AND user_id = ?", [targetSid, user.id], (e, row) => r(row)));
                    if (banRow && new Date(banRow.banned_until).getTime() > Date.now()) {
                        return ws.send(JSON.stringify({ type: 'error', message: '現在タイムアウト中のためチャットできません' }));
                    }
                    if (stMeta && stMeta.ng_words) {
                        const ngList = String(stMeta.ng_words).split(/[\n,、]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
                        if (ngList.some(w => text.toLowerCase().includes(w))) {
                            return ws.send(JSON.stringify({ type: 'error', message: '禁止ワードが含まれているため送信できませんでした' }));
                        }
                    }
                    if (stMeta && stMeta.slow_mode_sec > 0) {
                        const nowMs = Date.now();
                        if (ws._lastChatAt && (nowMs - ws._lastChatAt) < stMeta.slow_mode_sec * 1000) {
                            const waitSec = Math.ceil((stMeta.slow_mode_sec * 1000 - (nowMs - ws._lastChatAt)) / 1000);
                            return ws.send(JSON.stringify({ type: 'error', message: `スローモード中です（あと${waitSec}秒お待ちください）` }));
                        }
                        ws._lastChatAt = nowMs;
                    }
                }

                db.run(
                    "INSERT INTO live_chat (stream_id, user_id, username, display_name, message) VALUES (?, ?, ?, ?, ?)",
                    [targetSid, user.id, user.username, user.display_name || user.username, text],
                    function() {
                        const chatObj = {
                            id: this.lastID,
                            stream_id: targetSid,
                            user_id: user.id,
                            username: user.username,
                            display_name: user.display_name || user.username,
                            message: text,
                            created_at: new Date().toISOString()
                        };
                        broadcastToRoom(streamId, { type: 'chat', chat: chatObj });
                    }
                );
            }
        } catch(e) {}
    });

    ws.on('close', () => {
        if (tvLinkManager) tvLinkManager.handleWsClose(ws);
        if (friendsPresenceManager) friendsPresenceManager.handleWsClose(ws);
        if (currentPartyId && watchPartyRooms.has(currentPartyId) && !intentionalPartyLeave && !ws._replacedByReconnect) {
            const room = watchPartyRooms.get(currentPartyId);
            const wasHost = room.hostWs === ws;
            room.members.delete(ws);
            if (wasHost) {
                room.hostWs = null;
                // ホストのリロード・ページ遷移時は20秒間ホスト権を予約待機 (全員ゲスト/即奪取を防止)
                if (room.members.size > 0 && !room.hostGraceTimer) {
                    room.hostGraceTimer = setTimeout(() => {
                        room.hostGraceTimer = null;
                        const cur = watchPartyRooms.get(currentPartyId);
                        if (cur) {
                            cur.hostBrowsing = false;
                            reconcileWatchPartyRoom(cur, { forcePromote: true });
                        }
                    }, 20000);
                }
            }
            reconcileWatchPartyRoom(room);
        }
        if (currentStreamId && liveRooms.has(currentStreamId)) {
            const room = liveRooms.get(currentStreamId);
            room.delete(ws);
            const count = room.size;
            if (count === 0) {
                liveRooms.delete(currentStreamId);
            } else {
                broadcastToRoom(currentStreamId, { type: 'viewer_count', count });
            }
            db.run("UPDATE live_streams SET viewer_count = ? WHERE id = ? OR stream_key = ?", [count, currentStreamId, currentStreamId]);
        }
    });
});

const wsConnCountByIp = new Map();
const MAX_WS_PER_IP = 20;
const MAX_WS_TOTAL = 500;

// WebSocket HTTP Upgrade ハンドラ (IP BAN・接続数上限・Origin検証・HttpOnly Cookie認証)
server.on('upgrade', async (request, socket, head) => {
    const url = request.url || '';
    if (!url.startsWith('/video/ws') && !url.startsWith('/ws')) {
        socket.destroy();
        return;
    }
    const rawRem = String((request.socket && request.socket.remoteAddress) || '').replace(/^::ffff:/i, '');
    const xff = (rawRem === '127.0.0.1' || rawRem === '::1') ? String(request.headers['x-forwarded-for'] || '') : '';
    const clientIp = (xff ? xff.split(',').pop().trim() : rawRem).replace(/^::ffff:/i, '') || 'unknown';

    if (securityShield && securityShield.isIpBanned(clientIp)) {
        securityShield.recordWsRejected(clientIp, 'ip_banned');
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
    }
    const curIpCnt = wsConnCountByIp.get(clientIp) || 0;
    if (curIpCnt >= MAX_WS_PER_IP || wss.clients.size >= MAX_WS_TOTAL) {
        if (securityShield) securityShield.recordWsRejected(clientIp, 'ws_conn_limit');
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
        socket.destroy();
        return;
    }
    const origin = request.headers.origin;
    const host = request.headers.host || '';
    if (origin && !isOriginAllowedForHost(origin, host)) {
        if (securityShield) securityShield.recordWsRejected(clientIp, 'bad_origin');
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
    }
    let cookieUser = null;
    try {
        const authHdr = String(request.headers.authorization || '').trim();
        if (authHdr.startsWith('Bearer ')) {
            const rawTok = authHdr.slice(7).trim();
            if (rawTok && rawTok !== 'cookie-session') {
                const verified = await verifyUserJwtAsync(rawTok);
                if (verified && verified.user) cookieUser = verified.user;
            }
        }
        if (!cookieUser) {
            const cookies = parseCookies(request);
            if (cookies.sc_auth) {
                const verified = await verifyUserJwtAsync(cookies.sc_auth);
                if (verified && verified.user) cookieUser = verified.user;
            }
        }
    } catch (e) {}
    // アプリ/ブラウザ/OBS外部リレー直接ライブ配信 WebSocket インジェスト (/video/ws/live-ingest -> 単一FFmpegで直接HLS+MP4生成)
    if (url.startsWith('/video/ws/live-ingest') || url.startsWith('/ws/live-ingest')) {
        let ingestUser = cookieUser;
        let keyStreamRow = null;
        try {
            const u = new URL(url, 'http://localhost');
            if (!ingestUser) {
                const qTok = String(u.searchParams.get('token') || '').trim();
                if (qTok && qTok !== 'cookie-session') {
                    const verified = await verifyUserJwtAsync(qTok);
                    if (verified && verified.user) ingestUser = verified.user;
                }
            }
            // ストリームキー認証 (?key=...) にも対応 (Tailscale不要のHTTPS/WSS 443外部配信用)
            if (!ingestUser) {
                const qKey = String(u.searchParams.get('key') || '').trim();
                if (/^[a-zA-Z0-9_-]{8,80}$/.test(qKey)) {
                    keyStreamRow = await new Promise((resolve) => {
                        db.get(
                            "SELECT u.id, u.username, u.display_name, u.role, u.stream_key as user_stream_key, l.id as live_id, l.title, l.visibility, l.save_archive, l.stream_key as live_stream_key FROM users u LEFT JOIN live_streams l ON l.uploader_id = u.id WHERE u.stream_key = ? OR l.stream_key = ? LIMIT 1",
                            [qKey, qKey],
                            (_e, row) => resolve(row || null)
                        );
                    });
                    if (keyStreamRow) {
                        ingestUser = {
                            id: keyStreamRow.id,
                            username: keyStreamRow.username,
                            display_name: keyStreamRow.display_name,
                            role: keyStreamRow.role || 'uploader',
                            stream_key: keyStreamRow.live_stream_key || keyStreamRow.user_stream_key || qKey
                        };
                    }
                }
            }
        } catch (e) {}
        const role = ingestUser ? String(ingestUser.role || 'viewer').toLowerCase() : '';
        if (!ingestUser || (!keyStreamRow && role !== 'admin' && role !== 'uploader')) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
        }
        liveIngestWss.handleUpgrade(request, socket, head, (ws) => {
            ws._ingestUser = ingestUser;
            ws._clientIp = clientIp;
            wsConnCountByIp.set(clientIp, (wsConnCountByIp.get(clientIp) || 0) + 1);
            ws.on('close', () => {
                const nextCnt = (wsConnCountByIp.get(clientIp) || 1) - 1;
                if (nextCnt <= 0) wsConnCountByIp.delete(clientIp);
                else wsConnCountByIp.set(clientIp, nextCnt);
            });
            liveIngestWss.emit('connection', ws, request);
        });
        return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
        ws._cookieUser = cookieUser;
        ws._clientIp = clientIp;
        wsConnCountByIp.set(clientIp, (wsConnCountByIp.get(clientIp) || 0) + 1);
        ws.on('close', () => {
        if (tvLinkManager) tvLinkManager.handleWsClose(ws);
        if (friendsPresenceManager) friendsPresenceManager.handleWsClose(ws);
            const nextCnt = (wsConnCountByIp.get(clientIp) || 1) - 1;
            if (nextCnt <= 0) wsConnCountByIp.delete(clientIp);
            else wsConnCountByIp.set(clientIp, nextCnt);
        });
        wss.emit('connection', ws, request);
    });
});

// アプリ/ブラウザ/WSS 直接配信 (カメラ / 画面録画 / FLV / TS) -> 単一FFmpegで直接HLS+MP4生成 (RTMP不要・低遅延・即時終了)
liveIngestWss.on('connection', (ws, req) => {
    const user = ws._ingestUser;
    if (!user) { try { ws.close(1008, 'Unauthorized'); } catch {} return; }

    let fmt = 'webm';
    let hasAudio = true;
    let videoBitrateK = 2500;
    try {
        const u = new URL(req.url || '', 'http://localhost');
        const qFmt = String(u.searchParams.get('format') || 'webm').toLowerCase();
        if (qFmt === 'flv' || qFmt === 'webm' || qFmt === 'mpegts' || qFmt === 'ts') {
            fmt = qFmt === 'ts' ? 'mpegts' : qFmt;
        }
        if (u.searchParams.get('hasAudio') === '0' || u.searchParams.get('hasAudio') === 'false') hasAudio = false;
        const qBr = parseInt(u.searchParams.get('bitrate') || '2500', 10);
        if (Number.isFinite(qBr)) videoBitrateK = Math.max(500, Math.min(6000, qBr));
    } catch {}

    let ff = null;
    let streamKey = '';
    let liveId = '';
    let watchUrl = '';
    let hlsUrl = '';
    let bytesSent = 0;
    let startedAt = 0;
    let statsTimer = null;
    let closed = false;
    let starting = false;
    const pendingChunks = [];

    const sendJson = (obj) => {
        if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(obj)); } catch {}
        }
    };

    const cleanup = () => {
        if (closed) return;
        closed = true;
        if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
        pendingChunks.length = 0;
        const cur = activeAppBroadcasts.get(user.id);
        if (cur && cur.ws === ws) activeAppBroadcasts.delete(user.id);
        if (ff) {
            const proc = ff;
            ff = null;
            // stdin.end() によりFFmpegがHLS最終セグメントとMP4 moofを正常フラッシュして終了 -> closeハンドラで即時 is_live=0 & アーカイブ化
            try { if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end(); } catch {}
            setTimeout(() => { try { if (proc.exitCode === null) proc.kill('SIGINT'); } catch {} }, 1800);
            setTimeout(() => { try { if (proc.exitCode === null) proc.kill('SIGKILL'); } catch {} }, 4200);
        }
    };

    const ensureStreamAndSpawn = (meta = {}) => {
        if (ff || starting || closed) return;
        starting = true;
        if (meta.format === 'flv' || meta.format === 'webm' || meta.format === 'mpegts') fmt = meta.format;
        if (typeof meta.hasAudio === 'boolean') hasAudio = meta.hasAudio;
        if (Number.isFinite(Number(meta.bitrate))) {
            videoBitrateK = Math.max(500, Math.min(6000, Math.round(Number(meta.bitrate))));
        }

        // 同一ユーザーの既存アプリ配信があれば即座に停止
        const prev = activeAppBroadcasts.get(user.id);
        if (prev && prev.ws !== ws) {
            try { prev.ws.close(1000, 'Replaced by new broadcast'); } catch {}
            try { if (prev.ff && prev.ff.stdin && !prev.ff.stdin.destroyed) prev.ff.stdin.end(); } catch {}
            try { if (prev.ff) prev.ff.kill('SIGTERM'); } catch {}
            activeAppBroadcasts.delete(user.id);
        }

        const startWithRow = async (row) => {
            if (closed || !row || !row.stream_key) {
                sendJson({ type: 'error', error: 'ストリームキーを取得できませんでした' });
                cleanup();
                return;
            }
            streamKey = row.stream_key;
            const rotatedId = await rotateLiveBroadcastSession(streamKey);
            if (closed) return;
            liveId = rotatedId || row.id;
            const host = req.headers.host || 'localhost';
            const proto = req.headers['x-forwarded-proto'] || 'https';
            watchUrl = `${proto}://${host}/video/watch.html?id=${encodeURIComponent(liveId)}&live=1`;
            hlsUrl = `${proto}://${host}/video/stream/live/${encodeURIComponent(liveId)}/index.m3u8`;

            try {
                ff = startDirectLivePipeline({
                    streamKey,
                    liveId,
                    user,
                    title: row.title || meta.title,
                    visibility: row.visibility || meta.visibility || 'public',
                    saveArchive: typeof meta.saveArchive === 'boolean' ? (meta.saveArchive ? 1 : 0) : row.save_archive,
                    format: fmt,
                    hasAudio,
                    videoBitrateK,
                    sourceLabel: 'APP_INGEST'
                });
            } catch (e) {
                sendJson({ type: 'error', error: 'FFmpeg 起動失敗: ' + e.message });
                cleanup();
                return;
            }
            startedAt = Date.now();
            activeAppBroadcasts.set(user.id, { ws, ff, streamKey, liveId });

            let stderrTail = '';
            ff.stderr.on('data', (d) => {
                stderrTail = (stderrTail + d.toString('utf8')).slice(-800);
            });
            ff.stdin.on('error', () => {});
            ff.on('close', (code) => {
                logLive('APP_INGEST', `[アプリ直接配信終了] user=${user.username}, code=${code}, bytes=${bytesSent}`);
                if (!closed && code !== 0 && code !== null) {
                    sendJson({ type: 'error', error: `配信エンコーダが終了しました (code=${code}): ${stderrTail.slice(-220)}` });
                }
                cleanup();
                try { if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'Stream ended'); } catch {}
            });

            sendJson({ type: 'ready', liveId, watchUrl, hlsPlayUrl: hlsUrl, format: fmt });
            while (pendingChunks.length > 0 && ff && ff.stdin && !ff.stdin.destroyed) {
                const c = pendingChunks.shift();
                try { ff.stdin.write(c); bytesSent += c.length; } catch {}
            }
            statsTimer = setInterval(() => {
                sendJson({
                    type: 'stats',
                    liveId,
                    watchUrl,
                    hlsPlayUrl: hlsUrl,
                    bytesSent,
                    uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
                });
            }, 2000);
        };

        db.get("SELECT * FROM live_streams WHERE uploader_id = ?", [user.id], (err, row) => {
            if (err) { sendJson({ type: 'error', error: 'DBエラー' }); cleanup(); return; }
            if (row && row.stream_key) {
                db.run("UPDATE users SET stream_key = ? WHERE id = ?", [row.stream_key, user.id], () => startWithRow(row));
            } else {
                const newId = row ? row.id : ('live_' + generateId(8));
                const newKey = user.stream_key || generateStreamKey();
                db.run("UPDATE users SET stream_key = ? WHERE id = ?", [newKey, user.id], () => {
                    if (row) {
                        db.run("UPDATE live_streams SET stream_key = ? WHERE id = ?", [newKey, row.id], () => startWithRow({ ...row, stream_key: newKey }));
                    } else {
                        const t = stripHtmlAndCss(String(meta.title || ''), 120).trim() || `${user.display_name || user.username} のライブ配信`;
                        db.run(
                            "INSERT INTO live_streams (id, title, description, uploader_id, stream_key, visibility) VALUES (?, ?, '', ?, ?, 'public')",
                            [newId, t, user.id, newKey],
                            () => startWithRow({ id: newId, stream_key: newKey, title: t })
                        );
                    }
                });
            }
        });
    };

    ws.on('message', (data, isBinary) => {
        if (closed) return;
        if (!isBinary) {
            try {
                const msg = JSON.parse(data.toString('utf8'));
                if (msg && msg.type === 'start') {
                    ensureStreamAndSpawn(msg);
                } else if (msg && msg.type === 'stop') {
                    cleanup();
                    try { ws.close(1000, 'Stopped by broadcaster'); } catch {}
                }
            } catch {}
            return;
        }
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (!ff) {
            if (!starting) ensureStreamAndSpawn({});
            if (pendingChunks.length < 30) pendingChunks.push(buf);
            return;
        }
        if (ff.stdin && !ff.stdin.destroyed) {
            // バックプレッシャー超過時(4MB超)は古いフレームをスキップしメモリ膨張防止
            if (ff.stdin.writableLength < 4 * 1024 * 1024) {
                try {
                    ff.stdin.write(buf);
                    bytesSent += buf.length;
                } catch {}
            }
        }
    });

    ws.on('close', cleanup);
    ws.on('error', cleanup);
});

function getWatchPartyRoomParticipants(roomId = '', fallbackUserId = 0) {
    let room = roomId ? watchPartyRooms.get(String(roomId).trim()) : null;
    if (!room && fallbackUserId > 0) {
        for (const r of watchPartyRooms.values()) {
            if (!r || !r.members) continue;
            for (const m of r.members.values()) {
                if (Number(m.userId) === Number(fallbackUserId)) {
                    room = r;
                    break;
                }
            }
            if (room) break;
        }
    }
    if (!room) return null;
    const deviceIds = new Set();
    const userIds = new Set();
    let hostDeviceId = '';
    let hostUserId = 0;
    for (const m of room.members.values()) {
        if (m.deviceId) deviceIds.add(String(m.deviceId));
        if (Number(m.userId) > 0) userIds.add(Number(m.userId));
        if (m.isHost) {
            if (m.deviceId) hostDeviceId = String(m.deviceId);
            if (Number(m.userId) > 0) hostUserId = Number(m.userId);
        }
    }
    return { roomId: room.roomId, deviceIds, userIds, hostDeviceId, hostUserId };
}

// フレンド・オンライン端末プレゼンス・Watch Party 即時開始/招待承認マネージャ初期化
friendsPresenceManager = createFriendsPresenceManager({
    db,
    requireAuth,
    isSafeId,
    onReserveWatchPartyRoom: reserveWatchPartyRoomOwner,
    getWatchPartyRoomParticipants
});
friendsPresenceManager.initSchema();
friendsPresenceManager.mountRoutes(router);

// Android リモコン画面向け オンライン TV 端末一覧 API (/api/app/tv/devices の 404 解消)
router.get('/api/app/tv/devices', requireAuth, (req, res) => {
    const own = friendsPresenceManager ? friendsPresenceManager.getOnlineDevicesForUser(req.user.id) : [];
    const tvList = own
        .filter(d => d.platform === 'android_tv' || d.platform === 'windows')
        .map(d => ({
            deviceId: d.deviceId,
            name: d.deviceName,
            platform: d.platform,
            online: true,
            activity: d.activity || null
        }));
    res.json({ devices: tvList });
});

// Web・Windows・Android 統合詳細エラー収集システム初期化
const clientErrorCollector = createClientErrorCollector({ db, rootDir: __dirname, requireAdmin });
clientErrorCollector.initSchema();
clientErrorCollector.mountRoutes(router);

// 拡張機能モジュールルーター & 自動バックアップスケジューラ初期化
const backupManager = createBackupManager({
    db,
    rootDir: __dirname,
    getRemoteConfig,
    uploadFileToRemote,
    sendWebhookNotification
});
backupManager.startScheduler();

mountFeatureRoutes(router, {
    db,
    rootDir: __dirname,
    requireAuth,
    requireAdmin,
    recordAuditLog,
    backupManager,
    lruCache: remoteLruCache,
    getLocalFreeDiskGb,
    getRemoteConfig,
    activeTranscodeWorkers,
    activeDownloadWorkers,
    transcodeQueue,
    globalDownloadQueue,
    saveRemoteThumbnailAsJpg,
    broadcastToRoom,
    getFtsAvailable: () => fts5Available,
    downloadFileFromRemote,
    isRemoteWhisperAvailable: () => Boolean(
        sysSettings.remote_storage_enabled === 1 &&
        sysSettings.remote_compute_enabled === 1 &&
        sysSettings.remote_compute_whisper === 1 &&
        remoteComputeHealth.ok &&
        remoteComputeHealth.capabilities.includes('compute-whisper')
    ),
    invalidateUserProfileCache,
    getEffectiveMaxRating,
    isAllowedByMaxRating,
    checkVideoReadAccess,
    signProfileCookieValue,
    isSafeId,
    resolveInside
});

tvLinkManager = createTvLinkManager({
    db,
    requireAuth,
    signUserJwt,
    verifyUserJwtAsync,
    checkVideoReadAccess,
    recordAuditLog,
    getPublicBaseUrl,
    isSafeId
});
tvLinkManager.mountRoutes(router);

ytAuthManager = createYtAuthManager({
    rootDir: __dirname,
    getYtDlpSpawnEnv,
    ensureWritableCookieDir,
    normalizeCookieContent,
    encryptSecret,
    decryptSecret,
    logYtDownload
});
ytAuthManager.mountRoutes(router, { requireAdmin });

let authProviderHooks = null;
let pluginManager = null;
authProviderHooks = mountAuthProviderRoutes(router, {
    db,
    requireAuth,
    checkAuthRateLimit,
    signUserJwt,
    setAuthCookie,
    clearAuthCookie,
    setForcePwChangeCookie,
    generateStreamKey,
    recordAuditLog,
    getSysSettings: () => sysSettings,
    isOriginAllowedForHost
});

pluginManager = createPluginManager({
    db,
    rootDir: __dirname,
    encryptSecret,
    decryptSecret,
    safeJoin,
    stripHtmlAndCss,
    requireAdmin,
    requireAuth,
    requireUploaderOrAdmin: requireUploader,
    sanitizeClientIp,
    downloadFileFromRemote,
    onSubtitleSaved: (vid, vttPath) => {
        try { indexVttFileToDb(db, vid, vttPath, fts5Available).catch(() => {}); } catch (e) {}
    },
    onVideoUpdated: (vid) => {
        try { syncVideoFtsRow(vid); } catch (e) {}
    }
});
pluginManager.loadFromDb();
pluginManager.mountRoutes(router);

const moduleManager = createModuleManager({
    rootDir: __dirname,
    db,
    pluginManager,
    requireAdmin,
    generateStreamKey
});
moduleManager.mountRoutes(router);
setTimeout(() => { moduleManager.applyInitAdminIfNeeded().catch(() => {}); }, 800);

const progressGuard = createProgressGuard({ db });
const audioEngine = createAudioEngine({
    rootDir: __dirname,
    resolveInside,
    ensureOriginalMp4
});
audioEngine.probeEncoders().catch(() => {});

mountAppRoutes(router, {
    db,
    rootDir: __dirname,
    requireAuth,
    progressGuard,
    audioEngine,
    checkVideoReadAccess,
    canUserAccessVideo,
    getEffectiveMaxRating,
    isAllowedByMaxRating,
    createStreamSession,
    verifyAuxStreamRequest,
    proxyRemoteFile,
    ensureOriginalMp4,
    ffmpeg,
    getSubtitleLabelFromFile,
    computeVideoRecommendations,
    getPublicBaseUrl,
    resolveInside,
    isSafeId
});

// Graceful Shutdown (SIGTERM / SIGINT 時に WAL チェックポイント & 子プロセス停止)
let isShuttingDown = false;
function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[Graceful Shutdown] Received ${signal}. Stopping workers and closing ${db.isMySQL ? 'MySQL' : 'SQLite'} connection...`);
    try {
        killActiveWhisperProcs();
        killActiveIntroProcs();
        if (ytAuthManager) ytAuthManager.shutdown();
        for (const vid of Array.from(activeVideoProcesses.keys())) {
            killActiveProcessesForVideo(vid);
        }
        wss.clients.forEach(c => { try { c.close(); } catch (e) {} });
    } catch (e) {}
    server.close(() => {
        db.gracefulClose(() => {
            console.log('[Graceful Shutdown] Clean exit complete.');
            process.exit(0);
        });
    });
    setTimeout(() => process.exit(0), 6000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(PORT, () => {
    console.log(`StreamCast Platform Server running on port ${PORT}`);
    if (ytAuthManager) ytAuthManager.startBackgroundServices();
    setTimeout(() => { refreshRemoteComputeHealth(true).catch(() => {}); }, 2000);
    // 永続化された未完了 Whisper 文字起こしジョブを自動復元・再開
    try {
        initWhisperJobsPersistence({
            rootDir: __dirname,
            db,
            getFtsAvailable: () => fts5Available,
            downloadFileFromRemote
        });
    } catch (e) {}
    // 既存の未インデックス字幕(.vtt)のみ順次バックグラウンドでセリフ検索DBへ登録
    setTimeout(async () => {
        try {
            const upRoot = path.join(__dirname, 'uploads');
            if (!fs.existsSync(upRoot)) return;
            const dirs = fs.readdirSync(upRoot);
            for (const vid of dirs) {
                const subDir = path.join(upRoot, vid, 'subtitles');
                if (!fs.existsSync(subDir)) continue;
                const vtts = fs.readdirSync(subDir).filter(f => f.toLowerCase().endsWith('.vtt'));
                if (vtts.length === 0) continue;
                const row = await new Promise(r => db.get("SELECT COUNT(*) as c FROM subtitle_cues WHERE video_id = ?", [vid], (_e, rr) => r(rr)));
                if (!row || row.c === 0) {
                    await indexAllSubtitlesForVideo(db, vid, __dirname, fts5Available).catch(() => {});
                }
            }
        } catch (e) {}
    }, 3000);
});
