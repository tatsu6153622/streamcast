/**
 * StreamCast ストリームURL不正取得・直リンク防止モジュール (StreamGuard)
 *
 * 多層防御:
 *  1. サーバー側セッション管理 + HttpOnly / SameSite=Strict クッキーバインド (URL単体での外部ツール再生を遮断)
 *  2. クライアント IP + User-Agent ハッシュ一致検証
 *  3. ページ単位のワンタイムカスタムヘッダー (X-SC-Nonce) 検証 (URLに含まれないためURLコピーだけでは通過不可)
 *  4. ブラウザ直接遷移ブロック (Sec-Fetch-Mode: navigate / Sec-Fetch-Dest: document / cross-site 拒否)
 *  5. 使い捨て (One-Time-Use) 消費:
 *     - master.m3u8 (?st=...) は初回取得で即無効化
 *     - 各画質 *.m3u8 (?qt=...) は画質ごとに個別トークン発行し、VODは初回取得で即無効化
 *     - 各セグメント *.ts (?sg=...) はセグメント固有HMAC署名＋取得後に即無効化（他セグメントへの流用も不可）
 *  6. ページ離脱・動画切替時の即時セッション破棄 (sendBeacon / revoke API)
 */
const crypto = require('crypto');

const COOKIE_NAME = 'sc_stream_auth';
const MAX_COOKIE_PAIRS = 5;
const MAX_SESSIONS = 10000;
const IDLE_TTL_MS = 20 * 60 * 1000;        // 無通信20分で失効
const ABSOLUTE_TTL_MS = 4 * 60 * 60 * 1000; // 最大4時間
const SAFARI_INIT_GRACE_MS = 3500;          // iOS Safari AVPlayer の初回二重プローブ猶予
const RANGE_GRACE_MS = 5000;                // Range分割取得の同一セグメント継続猶予

const streamSessions = new Map(); // sid -> sessionObj

function b64url(buf) {
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randToken(bytes = 16) {
    return b64url(crypto.randomBytes(bytes));
}

function timingSafeStrEqual(a, b) {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
    const ba = Buffer.from(a, 'utf8');
    const bb = Buffer.from(b, 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function normalizeClientIp(req) {
    if (!req) return '';
    // Express (trust proxy: 'loopback') が解決した信頼できる接続元IPを使用 (XFF先頭の偽装を防止)
    const ip = String(req.ip || (req.socket && req.socket.remoteAddress) || '').trim();
    return ip.replace(/^::ffff:/i, '');
}

function hashUserAgent(req) {
    const ua = String((req && req.headers && req.headers['user-agent']) || '');
    return crypto.createHash('sha256').update(ua).digest('hex').slice(0, 16);
}

function parseCookiesRaw(req) {
    const out = {};
    const hdr = req && req.headers ? req.headers.cookie : '';
    if (!hdr) return out;
    for (const part of String(hdr).split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) {
            try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }
        }
    }
    return out;
}

function parseStreamCookieMap(req) {
    const hdr = req && req.headers ? req.headers.cookie : '';
    const map = new Map();
    if (!hdr) return map;
    for (const part of String(hdr).split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        if (k !== COOKIE_NAME) continue;
        let raw = part.slice(idx + 1).trim();
        try { raw = decodeURIComponent(raw); } catch (e) {}
        for (const pair of raw.split(',')) {
            const cIdx = pair.indexOf(':');
            if (cIdx <= 0) continue;
            const sid = pair.slice(0, cIdx).trim();
            const secret = pair.slice(cIdx + 1).trim();
            if (sid && secret) map.set(sid, secret);
        }
    }
    return map;
}

function isRequestHttps(req) {
    if (!req) return false;
    if (req.secure) return true;
    const proto = String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase();
    return proto === 'https';
}

function isBlockedBrowserContext(req) {
    const headers = (req && req.headers) || {};
    const fetchMode = String(headers['sec-fetch-mode'] || '').toLowerCase();
    const fetchDest = String(headers['sec-fetch-dest'] || '').toLowerCase();
    const fetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();

    // ブラウザのアドレスバー直打ち・新規タブ直接開きの遮断
    if (fetchMode === 'navigate' || fetchDest === 'document' || fetchDest === 'iframe') {
        return '直接アクセスは禁止されています';
    }
    // 外部サイトからの直リンク遮断
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return '外部サイトからのストリーム参照は禁止されています';
    }
    const referer = String(headers.referer || headers.referrer || '').trim();
    const host = String(headers.host || '').trim().toLowerCase();
    if (referer && host) {
        try {
            const refHost = new URL(referer).host.toLowerCase();
            if (refHost && refHost !== host) {
                return '不正な参照元からのアクセスです';
            }
        } catch (e) {
            return '不正な参照元からのアクセスです';
        }
    }
    return null;
}

function pruneExpiredSessions() {
    const now = Date.now();
    for (const [sid, s] of streamSessions.entries()) {
        if (!s || s.revoked || now > s.expiresAt || (now - s.lastActivityAt) > IDLE_TTL_MS) {
            streamSessions.delete(sid);
        }
    }
}
setInterval(pruneExpiredSessions, 2 * 60 * 1000).unref();

/**
 * 新規ストリームセッションを作成し、HttpOnly クッキーを付与してワンタイムチケットを返す
 */
function createStreamSession(req, res, videoId, userId = 0, opts = {}) {
    if (streamSessions.size >= MAX_SESSIONS) pruneExpiredSessions();
    if (streamSessions.size >= MAX_SESSIONS) {
        const oldestKey = streamSessions.keys().next().value;
        if (oldestKey) streamSessions.delete(oldestKey);
    }

    const clientMode = opts && opts.clientMode === 'native_app' ? 'native_app' : 'web';
    const deviceId = opts && opts.deviceId ? String(opts.deviceId).trim().slice(0, 64) : '';

    const now = Date.now();
    const sid = randToken(12);
    const cookieSecret = randToken(18);
    const clientNonce = randToken(14);
    const masterToken = randToken(16);
    const segSecret = randToken(20);

    const session = {
        sid,
        videoId: String(videoId),
        userId: Number(userId) || 0,
        clientMode,
        deviceId,
        ip: normalizeClientIp(req),
        uaHash: hashUserAgent(req),
        cookieSecret,
        clientNonce,
        segSecret,
        requireNonceHeader: clientMode === 'native_app',
        masterToken,
        masterUses: 0,
        masterFirstUsedAt: 0,
        qualityTickets: new Map(), // qName -> { token, uses, firstUsedAt }
        segmentUses: new Map(),    // `${qName}/${segFile}` -> { uses, firstUsedAt }
        revoked: false,
        createdAt: now,
        lastActivityAt: now,
        expiresAt: now + ABSOLUTE_TTL_MS
    };
    streamSessions.set(sid, session);

    if (clientMode !== 'native_app') {
        // 複数タブ同時視聴を壊さないよう直近 MAX_COOKIE_PAIRS 件のセッション鍵を保持
        const existingMap = parseStreamCookieMap(req);
        const kept = [];
        for (const [kSid, kSec] of existingMap.entries()) {
            const alive = streamSessions.get(kSid);
            if (alive && !alive.revoked && now < alive.expiresAt) {
                kept.push(`${kSid}:${kSec}`);
            }
        }
        kept.push(`${sid}:${cookieSecret}`);
        const finalPairs = kept.slice(-MAX_COOKIE_PAIRS).join(',');

        if (res && typeof res.append === 'function') {
            const isHttps = isRequestHttps(req);
            // 旧スコープ (/video/stream) の残存クッキーをクリアして /video へ統一 (複数タブ同時維持のため)
            const clearLegacy = [`${COOKIE_NAME}=`, 'Path=/video/stream', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
            if (isHttps) clearLegacy.push('Secure');
            res.append('Set-Cookie', clearLegacy.join('; '));

            const cookieParts = [
                `${COOKIE_NAME}=${encodeURIComponent(finalPairs)}`,
                'Path=/video',
                'HttpOnly',
                'SameSite=Strict',
                `Max-Age=${Math.floor(ABSOLUTE_TTL_MS / 1000)}`
            ];
            if (isHttps) cookieParts.push('Secure');
            res.append('Set-Cookie', cookieParts.join('; '));
        }
    }

    const out = {
        stream_token: `${sid}.${masterToken}`,
        stream_sid: sid,
        stream_nonce: clientNonce,
        expires_at: session.expiresAt
    };
    if (clientMode === 'native_app') {
        out.stream_key = cookieSecret;
    }
    return out;
}

function splitCompositeToken(raw) {
    const s = String(raw || '').trim();
    const dot = s.indexOf('.');
    if (dot <= 0 || dot >= s.length - 1) return null;
    return { sid: s.slice(0, dot), token: s.slice(dot + 1) };
}

function verifyCommonSession(req, sid, videoId) {
    const ctxErr = isBlockedBrowserContext(req);
    if (ctxErr) return { ok: false, reason: ctxErr, code: 'BAD_CONTEXT' };

    const session = streamSessions.get(sid);
    const now = Date.now();
    if (!session || session.revoked) {
        return { ok: false, reason: 'このストリームURLは無効化されました', code: 'SESSION_REVOKED' };
    }
    if (session.videoId !== String(videoId)) {
        return { ok: false, reason: '対象動画が一致しません', code: 'VIDEO_MISMATCH' };
    }
    if (now > session.expiresAt || (now - session.lastActivityAt) > IDLE_TTL_MS) {
        streamSessions.delete(sid);
        return { ok: false, reason: 'ストリームURLの有効期限が切れました', code: 'SESSION_EXPIRED' };
    }

    // 1. セッション鍵照合: Webは HttpOnly クッキー、Android/TV ネイティブアプリは X-SC-Stream-Key ヘッダ
    const cookieMap = parseStreamCookieMap(req);
    const cookieSec = cookieMap.get(sid);
    const headerKey = String((req.headers && req.headers['x-sc-stream-key']) || '').trim();
    const cookieOk = Boolean(cookieSec && timingSafeStrEqual(cookieSec, session.cookieSecret));
    const appHeaderOk = Boolean(session.clientMode === 'native_app' && headerKey && timingSafeStrEqual(headerKey, session.cookieSecret));
    if (!cookieOk && !appHeaderOk) {
        return { ok: false, reason: '正規の視聴セッション以外からのアクセスです', code: 'COOKIE_MISMATCH' };
    }
    if (session.clientMode === 'native_app' && session.deviceId) {
        const reqDev = String((req.headers && req.headers['x-sc-device-id']) || '').trim();
        if (reqDev && reqDev !== session.deviceId) {
            return { ok: false, reason: 'デバイスIDが一致しません', code: 'DEVICE_MISMATCH' };
        }
    }

    // 2. IP + User-Agent 照合 (ブラウザは厳格一致、ネイティブアプリは回線切替やExoPlayer内部UA差を許容し秘密鍵+Nonceで防御)
    if (session.clientMode !== 'native_app') {
        const reqIp = normalizeClientIp(req);
        if (session.ip && reqIp && session.ip !== reqIp) {
            return { ok: false, reason: '接続元IPが一致しません', code: 'IP_MISMATCH' };
        }
        const reqUaHash = hashUserAgent(req);
        if (session.uaHash !== reqUaHash) {
            return { ok: false, reason: 'クライアント環境が一致しません', code: 'UA_MISMATCH' };
        }
    }

    // 3. カスタムヘッダー X-SC-Nonce 検証 (URLに含まれないページ固有秘密)
    const reqNonce = String((req.headers && req.headers['x-sc-nonce']) || '').trim();
    if (reqNonce) {
        if (!timingSafeStrEqual(reqNonce, session.clientNonce)) {
            return { ok: false, reason: 'セッションノンスが不正です', code: 'NONCE_MISMATCH' };
        }
        session.requireNonceHeader = true;
    } else if (session.requireNonceHeader) {
        return { ok: false, reason: '正規プレイヤー以外からのアクセスです', code: 'NONCE_REQUIRED' };
    }

    session.lastActivityAt = now;
    return { ok: true, session };
}

/**
 * master.m3u8 検証＆使い捨て消費
 */
function verifyMasterRequest(req, videoId) {
    const parsed = splitCompositeToken(req.query && req.query.st);
    if (!parsed) return { ok: false, reason: '有効なストリームトークンが必要です', code: 'TOKEN_MISSING' };

    const base = verifyCommonSession(req, parsed.sid, videoId);
    if (!base.ok) return base;
    const { session } = base;

    if (!timingSafeStrEqual(parsed.token, session.masterToken)) {
        return { ok: false, reason: 'マスターURLのトークンが不正です', code: 'MASTER_TOKEN_INVALID' };
    }

    const now = Date.now();
    if (req.method === 'HEAD') {
        if (session.masterUses > 0) {
            return { ok: false, reason: 'このURLはすでに使用済みのため無効です', code: 'MASTER_CONSUMED' };
        }
        return { ok: true, session };
    }

    if (session.requireNonceHeader) {
        // hls.js: 厳格に1回限り消費 (2回目以降は即 403)
        if (session.masterUses >= 1) {
            return { ok: false, reason: 'このURLは取得済みのため無効化されました', code: 'MASTER_CONSUMED' };
        }
    } else {
        // Safari ネイティブ HLS 等: 初回プローブの二重取得(3.5秒以内・最大2回)のみ許容し以降は即無効化
        if (session.masterUses >= 2 || (session.masterUses >= 1 && (now - session.masterFirstUsedAt) > SAFARI_INIT_GRACE_MS)) {
            return { ok: false, reason: 'このURLは取得済みのため無効化されました', code: 'MASTER_CONSUMED' };
        }
    }

    if (session.masterUses === 0) session.masterFirstUsedAt = now;
    session.masterUses++;
    return { ok: true, session };
}

/**
 * master.m3u8 内で各画質プレイリスト用の個別ワンタイムトークン (?qt=...) を発行
 */
function mintQualityQuery(session, qName) {
    const token = randToken(16);
    session.qualityTickets.set(String(qName), { token, uses: 0, firstUsedAt: 0 });
    return `?qt=${encodeURIComponent(`${session.sid}.${token}`)}`;
}

/**
 * 画質プレイリスト (1080p.m3u8 等) 検証＆使い捨て消費 (変換中ライブ更新時はポーリング許容)
 */
function verifyQualityRequest(req, videoId, qName, { isProcessing = false } = {}) {
    const parsed = splitCompositeToken(req.query && req.query.qt);
    if (!parsed) {
        // 単一 playlist.m3u8 等で master と同一トークンが来るケースは不許可（厳格に qt を要求）
        return { ok: false, reason: '有効なプレイリストトークンが必要です', code: 'QT_MISSING' };
    }

    const base = verifyCommonSession(req, parsed.sid, videoId);
    if (!base.ok) return base;
    const { session } = base;

    const qRec = session.qualityTickets.get(String(qName));
    if (!qRec || !timingSafeStrEqual(parsed.token, qRec.token)) {
        return { ok: false, reason: 'プレイリストトークンが不正です', code: 'QT_INVALID' };
    }

    const now = Date.now();
    if (!isProcessing) {
        if (session.requireNonceHeader) {
            if (qRec.uses >= 1) {
                return { ok: false, reason: 'このプレイリストURLは取得済みのため無効化されました', code: 'QT_CONSUMED' };
            }
        } else {
            if (qRec.uses >= 2 || (qRec.uses >= 1 && (now - qRec.firstUsedAt) > SAFARI_INIT_GRACE_MS)) {
                return { ok: false, reason: 'このプレイリストURLは取得済みのため無効化されました', code: 'QT_CONSUMED' };
            }
        }
    }

    if (qRec.uses === 0) qRec.firstUsedAt = now;
    qRec.uses++;
    return { ok: true, session };
}

function computeSegmentSig(session, qName, segFile) {
    return b64url(
        crypto.createHmac('sha256', session.segSecret)
            .update(`${session.sid}|${session.videoId}|${qName}|${segFile}`)
            .digest()
            .subarray(0, 14)
    );
}

/**
 * 各 .ts セグメント固有の署名クエリ (?sg=...) を生成
 */
function buildSegmentQuery(session, qName, segFile) {
    const sig = computeSegmentSig(session, qName, pathBasenameClean(segFile));
    return `?sg=${encodeURIComponent(`${session.sid}.${sig}`)}`;
}

function pathBasenameClean(p) {
    const s = String(p || '').replace(/\\/g, '/');
    const idx = s.lastIndexOf('/');
    return idx >= 0 ? s.slice(idx + 1) : s;
}

/**
 * .ts セグメント検証＆使い捨て消費 (他セグメントへの改変・再利用を即遮断)
 */
function verifySegmentRequest(req, videoId, qName, segFile) {
    const parsed = splitCompositeToken(req.query && req.query.sg);
    if (!parsed) return { ok: false, reason: '有効なセグメント署名が必要です', code: 'SG_MISSING' };

    const base = verifyCommonSession(req, parsed.sid, videoId);
    if (!base.ok) return base;
    const { session } = base;

    const cleanFile = pathBasenameClean(segFile);
    const expected = computeSegmentSig(session, qName, cleanFile);
    if (!timingSafeStrEqual(parsed.token, expected)) {
        return { ok: false, reason: 'セグメント署名が不正です', code: 'SG_INVALID' };
    }

    const segKey = `${qName}/${cleanFile}`;
    const rec = session.segmentUses.get(segKey);
    const now = Date.now();
    const isRangeReq = Boolean(req.headers && req.headers.range);

    if (rec) {
        // 同一検証済みセッション(Cookie/Key+IP+UA+Nonce+HMAC一致)のリトライ・アプリ内シーク再取得を許容
        // (native_app の ExoPlayer は VOD m3u8 をメモリキャッシュするため、-10秒戻し/チャプター移動/画質切替時に同一セグメントを再取得する)
        const elapsed = now - rec.firstUsedAt;
        const allowedRetry = !isRangeReq && elapsed <= 8000 && rec.uses < 2;
        const allowedRange = isRangeReq && elapsed <= RANGE_GRACE_MS && rec.uses < 6;
        const allowedAppSeek = session.clientMode === 'native_app' && rec.uses < 8;
        if (!allowedRetry && !allowedRange && !allowedAppSeek) {
            return { ok: false, reason: 'このセグメントURLは取得済みのため無効化されました', code: 'SG_CONSUMED' };
        }
        rec.uses++;
    } else {
        session.segmentUses.set(segKey, { uses: 1, firstUsedAt: now });
    }
    return { ok: true, session };
}

/**
 * 付随リソース (audio.m4a / __prewarm / 字幕.vtt) 用のセッション検証
 *  - audio.m4a はシーク等で複数 Range リクエストが発生するためセッション単位で保護 (ワンタイム破棄はしないが HttpOnly Cookie + IP + UA + ページ離脱時即時無効化で守る)
 */
function verifyAuxStreamRequest(req, videoId, { requireNonceIfLocked = false } = {}) {
    const rawSt = (req.query && (req.query.st || req.query.sid)) || '';
    const parsed = splitCompositeToken(rawSt);
    const sid = parsed ? parsed.sid : String(rawSt).trim();
    if (!sid) return { ok: false, reason: '有効なストリームセッションが必要です', code: 'SID_MISSING' };

    const ctxErr = isBlockedBrowserContext(req);
    if (ctxErr) return { ok: false, reason: ctxErr, code: 'BAD_CONTEXT' };

    const session = streamSessions.get(sid);
    const now = Date.now();
    if (!session || session.revoked || session.videoId !== String(videoId)) {
        return { ok: false, reason: '無効なストリームセッションです', code: 'SESSION_INVALID' };
    }
    if (now > session.expiresAt || (now - session.lastActivityAt) > IDLE_TTL_MS) {
        streamSessions.delete(sid);
        return { ok: false, reason: 'ストリームセッションの有効期限が切れました', code: 'SESSION_EXPIRED' };
    }
    if (parsed && !timingSafeStrEqual(parsed.token, session.masterToken)) {
        return { ok: false, reason: 'セッショントークンが不正です', code: 'TOKEN_INVALID' };
    }

    const cookieMap = parseStreamCookieMap(req);
    const cookieSec = cookieMap.get(sid);
    const headerKey = String((req.headers && req.headers['x-sc-stream-key']) || '').trim();
    const cookieOk = Boolean(cookieSec && timingSafeStrEqual(cookieSec, session.cookieSecret));
    const appHeaderOk = Boolean(session.clientMode === 'native_app' && headerKey && timingSafeStrEqual(headerKey, session.cookieSecret));
    if (!cookieOk && !appHeaderOk) {
        return { ok: false, reason: '正規の視聴セッション以外からのアクセスです', code: 'COOKIE_MISMATCH' };
    }
    if (session.clientMode !== 'native_app') {
        const reqIp = normalizeClientIp(req);
        if (session.ip && reqIp && session.ip !== reqIp) {
            return { ok: false, reason: '接続元IPが一致しません', code: 'IP_MISMATCH' };
        }
        if (session.uaHash !== hashUserAgent(req)) {
            return { ok: false, reason: 'クライアント環境が一致しません', code: 'UA_MISMATCH' };
        }
    }
    const reqNonce = String((req.headers && req.headers['x-sc-nonce']) || '').trim();
    if (reqNonce && !timingSafeStrEqual(reqNonce, session.clientNonce)) {
        return { ok: false, reason: 'セッションノンスが不正です', code: 'NONCE_MISMATCH' };
    }
    if (requireNonceIfLocked && session.requireNonceHeader && !reqNonce) {
        return { ok: false, reason: '正規プレイヤー以外からのアクセスです', code: 'NONCE_REQUIRED' };
    }

    session.lastActivityAt = now;
    return { ok: true, session };
}

/**
 * ページ離脱・動画切替時の即時セッション無効化
 */
function revokeStreamSession(req, rawSidOrToken) {
    const raw = String(rawSidOrToken || '').trim();
    if (!raw) return false;
    const parsed = splitCompositeToken(raw);
    const sid = parsed ? parsed.sid : raw;
    const session = streamSessions.get(sid);
    if (!session) return false;

    const cookieMap = parseStreamCookieMap(req);
    const cookieSec = cookieMap.get(sid);
    const headerKey = String((req.headers && req.headers['x-sc-stream-key']) || '').trim();
    const cookieMatches = Boolean(cookieSec && timingSafeStrEqual(cookieSec, session.cookieSecret));
    const appKeyMatches = Boolean(session.clientMode === 'native_app' && headerKey && timingSafeStrEqual(headerKey, session.cookieSecret));
    const ipMatches = !session.ip || session.ip === normalizeClientIp(req);
    if (!cookieMatches && !appKeyMatches && !ipMatches) return false;

    session.revoked = true;
    streamSessions.delete(sid);
    return true;
}

/**
 * 非公開動画のサムネイル / seek.vtt 等で有効なストリームクッキー保有を検証
 */
function hasValidStreamCookieForVideo(req, videoId) {
    const now = Date.now();
    const ip = normalizeClientIp(req);
    const uaHash = hashUserAgent(req);
    const targetVid = String(videoId || '');

    // ネイティブアプリからの X-SC-Stream-Key 認証も許容
    const headerKey = String((req && req.headers && req.headers['x-sc-stream-key']) || '').trim();
    if (headerKey) {
        for (const s of streamSessions.values()) {
            if (!s || s.revoked || s.clientMode !== 'native_app' || s.videoId !== targetVid) continue;
            if (now > s.expiresAt || (now - s.lastActivityAt) > IDLE_TTL_MS) continue;
            if (timingSafeStrEqual(headerKey, s.cookieSecret)) return true;
        }
    }

    const cookieMap = parseStreamCookieMap(req);
    if (cookieMap.size === 0) return false;
    for (const [sid, cookieSec] of cookieMap.entries()) {
        const s = streamSessions.get(sid);
        if (!s || s.revoked || s.videoId !== targetVid) continue;
        if (now > s.expiresAt || (now - s.lastActivityAt) > IDLE_TTL_MS) continue;
        if (!timingSafeStrEqual(cookieSec, s.cookieSecret)) continue;
        if (s.ip && ip && s.ip !== ip) continue;
        if (s.uaHash && uaHash && s.uaHash !== uaHash) continue;
        return true;
    }
    return false;
}

function getStreamSessionBySid(sid) {
    if (!sid) return null;
    const s = streamSessions.get(String(sid));
    if (!s || s.revoked || Date.now() > s.expiresAt) return null;
    return s;
}

function getStreamGuardStats() {
    pruneExpiredSessions();
    return {
        activeSessions: streamSessions.size,
        maxSessions: MAX_SESSIONS
    };
}

module.exports = {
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
};
