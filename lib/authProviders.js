/**
 * StreamCast Google OAuth 2.0 (Google Identity Services) + WebAuthn Passkey (FIDO2)
 * + Native Device Biometric (Android BiometricPrompt / Windows Hello) 認証モジュール
 *
 * 外部npm依存ゼロ (Node.js 標準 crypto + https のみで完全暗号検証):
 * - Google ID Token: 公式 JWKS (RS256) 署名検証 + iss / aud / exp / email_verified 検証
 * - WebAuthn Passkey: CBOR / COSE (ES256 / RS256) 公開鍵抽出 + challenge / origin / rpIdHash / signCount 検証
 * - Native Biometric: AndroidKeyStore / Windows Hello DPAPI ECDSA-P256 SPKI チャレンジ署名検証
 * - Native Browser OAuth Bridge: アプリからシステムブラウザで安全にGoogleログインし1回限りトークン受渡
 */
const crypto = require('crypto');
const https = require('https');
const bcrypt = require('bcrypt');

function b64urlToBuf(str) {
    let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4 !== 0) s += '=';
    return Buffer.from(s, 'base64');
}

function bufToB64url(buf) {
    return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function sha256(data) {
    return crypto.createHash('sha256').update(data).digest();
}

function timingSafeStrEq(a, b) {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
    const ba = Buffer.from(a, 'utf8');
    const bb = Buffer.from(b, 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

// ─── Minimal Spec-Compliant CBOR Decoder (for WebAuthn attestationObject & COSE keys) ───
function decodeCbor(buffer, offset = 0) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    function readLen(ai, pos) {
        if (ai < 24) return [ai, pos];
        if (ai === 24) return [buf.readUInt8(pos), pos + 1];
        if (ai === 25) return [buf.readUInt16BE(pos), pos + 2];
        if (ai === 26) return [buf.readUInt32BE(pos), pos + 4];
        if (ai === 27) return [Number(buf.readBigUInt64BE(pos)), pos + 8];
        throw new Error('Unsupported CBOR length encoding: ' + ai);
    }
    function parse(pos) {
        if (pos >= buf.length) throw new Error('Unexpected end of CBOR');
        const initial = buf[pos++];
        const major = initial >> 5;
        const ai = initial & 0x1f;
        if (major === 0) {
            const [val, next] = readLen(ai, pos);
            return [val, next];
        }
        if (major === 1) {
            const [val, next] = readLen(ai, pos);
            return [-1 - val, next];
        }
        if (major === 2) {
            const [len, next] = readLen(ai, pos);
            return [buf.subarray(next, next + len), next + len];
        }
        if (major === 3) {
            const [len, next] = readLen(ai, pos);
            return [buf.subarray(next, next + len).toString('utf8'), next + len];
        }
        if (major === 4) {
            const [len, next0] = readLen(ai, pos);
            let p = next0;
            const arr = [];
            for (let i = 0; i < len; i++) {
                const [v, np] = parse(p);
                arr.push(v);
                p = np;
            }
            return [arr, p];
        }
        if (major === 5) {
            const [len, next0] = readLen(ai, pos);
            let p = next0;
            const map = new Map();
            for (let i = 0; i < len; i++) {
                const [k, kp] = parse(p);
                const [v, vp] = parse(kp);
                map.set(k, v);
                p = vp;
            }
            return [map, p];
        }
        if (major === 6) {
            const [, next0] = readLen(ai, pos);
            return parse(next0);
        }
        if (major === 7) {
            if (ai === 20) return [false, pos];
            if (ai === 21) return [true, pos];
            if (ai === 22) return [null, pos];
            if (ai === 23) return [undefined, pos];
            if (ai === 25) return [0, pos + 2];
            if (ai === 26) return [buf.readFloatBE(pos), pos + 4];
            if (ai === 27) return [buf.readDoubleBE(pos), pos + 8];
            return [ai, pos];
        }
        throw new Error('Unsupported CBOR major type: ' + major);
    }
    const [value, nextOffset] = parse(offset);
    return { value, nextOffset };
}

function coseKeyToPem(coseMap) {
    if (!(coseMap instanceof Map)) throw new Error('Invalid COSE key map');
    const kty = coseMap.get(1);
    const alg = coseMap.get(3);
    if (kty === 2) {
        // EC2 (P-256 / ES256)
        const crv = coseMap.get(-1);
        const x = coseMap.get(-2);
        const y = coseMap.get(-3);
        const crvName = crv === 1 ? 'P-256' : crv === 2 ? 'P-384' : crv === 3 ? 'P-521' : null;
        if (!crvName || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) {
            throw new Error('Unsupported EC2 COSE key');
        }
        const keyObj = crypto.createPublicKey({
            key: { kty: 'EC', crv: crvName, x: bufToB64url(x), y: bufToB64url(y) },
            format: 'jwk'
        });
        return { pem: keyObj.export({ type: 'spki', format: 'pem' }).toString('utf8'), algorithm: Number(alg) || -7 };
    }
    if (kty === 3) {
        // RSA (RS256)
        const n = coseMap.get(-1);
        const e = coseMap.get(-2);
        if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw new Error('Invalid RSA COSE key');
        const keyObj = crypto.createPublicKey({
            key: { kty: 'RSA', n: bufToB64url(n), e: bufToB64url(e) },
            format: 'jwk'
        });
        return { pem: keyObj.export({ type: 'spki', format: 'pem' }).toString('utf8'), algorithm: Number(alg) || -257 };
    }
    throw new Error('Unsupported COSE key type: ' + kty);
}

function parseAuthenticatorData(authDataBuf) {
    const buf = Buffer.isBuffer(authDataBuf) ? authDataBuf : Buffer.from(authDataBuf);
    if (buf.length < 37) throw new Error('authenticatorData too short');
    const rpIdHash = buf.subarray(0, 32);
    const flags = buf[32];
    const signCount = buf.readUInt32BE(33);
    const up = Boolean(flags & 0x01);
    const uv = Boolean(flags & 0x04);
    const at = Boolean(flags & 0x40);
    let credentialId = null;
    let publicKeyPem = null;
    let algorithm = -7;

    if (at) {
        if (buf.length < 55) throw new Error('attestedCredentialData too short');
        const credIdLen = buf.readUInt16BE(53);
        const credStart = 55;
        const credEnd = credStart + credIdLen;
        if (buf.length < credEnd) throw new Error('credentialId truncated');
        credentialId = bufToB64url(buf.subarray(credStart, credEnd));
        const { value: coseMap } = decodeCbor(buf, credEnd);
        const parsed = coseKeyToPem(coseMap);
        publicKeyPem = parsed.pem;
        algorithm = parsed.algorithm;
    }

    return { rpIdHash, flags, up, uv, at, signCount, credentialId, publicKeyPem, algorithm };
}

// ─── Google JWKS Fetch & RS256 ID Token Verification ───
let googleJwksCache = { keys: [], fetchedAt: 0 };

function fetchGoogleJwks(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && googleJwksCache.keys.length > 0 && (now - googleJwksCache.fetchedAt) < 50 * 60 * 1000) {
        return Promise.resolve(googleJwksCache.keys);
    }
    return new Promise((resolve, reject) => {
        const req = https.get('https://www.googleapis.com/oauth2/v3/certs', { timeout: 8000 }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    const keys = Array.isArray(parsed.keys) ? parsed.keys : [];
                    if (!keys.length) return reject(new Error('Google JWKS empty'));
                    googleJwksCache = { keys, fetchedAt: Date.now() };
                    resolve(keys);
                } catch (e) {
                    reject(e);
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('Google JWKS timeout')); });
    });
}

async function verifyGoogleIdToken(idToken, expectedClientId) {
    const raw = String(idToken || '').trim();
    const parts = raw.split('.');
    if (parts.length !== 3) throw new Error('Google ID トークン形式が不正です');
    const [hdrB64, payB64, sigB64] = parts;
    const header = JSON.parse(b64urlToBuf(hdrB64).toString('utf8'));
    const payload = JSON.parse(b64urlToBuf(payB64).toString('utf8'));
    if (header.alg !== 'RS256' || !header.kid) throw new Error('未対応の署名アルゴリズムです');

    let keys = await fetchGoogleJwks(false);
    let jwk = keys.find((k) => k && k.kid === header.kid);
    if (!jwk) {
        keys = await fetchGoogleJwks(true);
        jwk = keys.find((k) => k && k.kid === header.kid);
    }
    if (!jwk) throw new Error('Google 公開鍵が見つかりませんでした');

    const pubKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const sigOk = crypto.verify(
        'RSA-SHA256',
        Buffer.from(`${hdrB64}.${payB64}`, 'utf8'),
        pubKey,
        b64urlToBuf(sigB64)
    );
    if (!sigOk) throw new Error('Google ID トークンの署名検証に失敗しました');

    const nowSec = Math.floor(Date.now() / 1000);
    const validIss = payload.iss === 'https://accounts.google.com' || payload.iss === 'accounts.google.com';
    if (!validIss) throw new Error('発行元 (iss) が不正です');
    if (!expectedClientId || payload.aud !== expectedClientId) throw new Error('クライアントID (aud) が一致しません');
    if (!payload.exp || Number(payload.exp) < nowSec - 30) throw new Error('Google ID トークンの有効期限が切れています');
    if (!payload.sub) throw new Error('Google アカウント識別子が取得できませんでした');
    if (payload.email_verified !== true) throw new Error('確認済みメールアドレスの Google アカウントが必要です');

    return {
        sub: String(payload.sub),
        email: String(payload.email || '').trim().toLowerCase(),
        name: String(payload.name || '').trim(),
        picture: String(payload.picture || '').trim()
    };
}

function mountAuthProviderRoutes(router, deps) {
    const {
        db,
        requireAuth,
        checkAuthRateLimit,
        signUserJwt,
        setAuthCookie,
        clearAuthCookie,
        setForcePwChangeCookie,
        generateStreamKey,
        recordAuditLog,
        getSysSettings,
        isOriginAllowedForHost
    } = deps;

    const webauthnChallenges = new Map(); // challenge -> { userId, kind, rpId, createdAt }
    const nativeBioChallenges = new Map(); // challenge -> { credentialId, userId, createdAt }
    const nativeAuthBridges = new Map(); // bridgeCode -> { pollSecret, createdAt, result }

    setInterval(() => {
        const now = Date.now();
        for (const [k, v] of webauthnChallenges.entries()) {
            if ((now - v.createdAt) > 5 * 60 * 1000) webauthnChallenges.delete(k);
        }
        for (const [k, v] of nativeBioChallenges.entries()) {
            if ((now - v.createdAt) > 3 * 60 * 1000) nativeBioChallenges.delete(k);
        }
        for (const [k, v] of nativeAuthBridges.entries()) {
            if ((now - v.createdAt) > 6 * 60 * 1000) nativeAuthBridges.delete(k);
        }
    }, 60 * 1000).unref();

    function getGoogleClientId() {
        const s = typeof getSysSettings === 'function' ? getSysSettings() : {};
        return String((s && s.google_oauth_client_id) || process.env.GOOGLE_CLIENT_ID || '').trim();
    }

    function isGoogleAutoRegisterAllowed() {
        const s = typeof getSysSettings === 'function' ? getSysSettings() : {};
        if (s && s.google_oauth_allow_register !== undefined) {
            return Number(s.google_oauth_allow_register) !== 0;
        }
        return true;
    }

    function resolveRpId(req) {
        const host = String((req.headers && req.headers.host) || '').trim().toLowerCase();
        return host.split(':')[0] || 'localhost';
    }

    function fulfillNativeBridge(bridgeCode, user, token) {
        const code = String(bridgeCode || '').trim();
        if (!code) return false;
        const entry = nativeAuthBridges.get(code);
        if (!entry) return false;
        entry.result = {
            accessToken: token,
            user: {
                userId: user.id,
                username: user.username,
                display_name: user.display_name || user.username,
                role: user.role,
                icon: user.icon || '',
                totp_enabled: Boolean(user.totp_enabled)
            }
        };
        return true;
    }

    function issueSessionResponse(req, res, user, authMethodLabel, nativeBridgeCode = '') {
        if (!user.stream_key) {
            const key = generateStreamKey();
            db.run("UPDATE users SET stream_key = ? WHERE id = ?", [key, user.id]);
            user.stream_key = key;
        }
        if (Number(user.must_change_password || 0) === 1 && typeof setForcePwChangeCookie === 'function') {
            if (typeof clearAuthCookie === 'function') clearAuthCookie(req, res);
            setForcePwChangeCookie(req, res, user);
            recordAuditLog({ ...req, user }, 'login_force_pw_change', user.username, `method=${authMethodLabel}`);
            return res.json({
                authenticated: false,
                mustChangePassword: true,
                username: user.username,
                display_name: user.display_name || user.username
            });
        }
        const amr = String(authMethodLabel || '').includes('google')
            ? 'google'
            : (String(authMethodLabel || '').includes('biometric') ? 'biometric' : 'passkey');
        const token = signUserJwt(user, amr);
        setAuthCookie(req, res, token);
        recordAuditLog({ ...req, user }, 'login_success', user.username, `method=${authMethodLabel}`);
        const bridgeCompleted = nativeBridgeCode ? fulfillNativeBridge(nativeBridgeCode, user, token) : false;
        const isNativeApp = String(req.headers['x-sc-client'] || '') === 'native_app';
        return res.json({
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
    }

    function dbGet(sql, params = []) {
        return new Promise((resolve, reject) => {
            db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || null));
        });
    }
    function dbAll(sql, params = []) {
        return new Promise((resolve, reject) => {
            db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
        });
    }
    function dbRun(sql, params = []) {
        return new Promise((resolve, reject) => {
            db.run(sql, params, function (err) {
                if (err) reject(err);
                else resolve({ lastID: this && this.lastID, changes: this && this.changes });
            });
        });
    }

    // ─── 1. Public Auth Providers Discovery ───
    router.get('/api/auth/providers', (_req, res) => {
        const clientId = getGoogleClientId();
        const s = typeof getSysSettings === 'function' ? (getSysSettings() || {}) : {};
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            googleEnabled: Boolean(clientId),
            googleClientId: clientId,
            allowGoogleRegister: isGoogleAutoRegisterAllowed(),
            passkeyEnabled: true,
            biometricEnabled: true,
            passwordRecovery: {
                adminForceEnabled: Number(s.pw_reset_admin_force_enabled ?? 1) !== 0,
                backupCodeEnabled: Number(s.pw_reset_backup_code_enabled ?? 1) !== 0,
                passkeyGoogleEnabled: Number(s.pw_reset_passkey_google_enabled ?? 1) !== 0
            }
        });
    });

    // ─── 2. Logged-in User's Linked Methods (Google + Passkeys / Biometrics) ───
    router.get('/api/auth/methods', requireAuth, async (req, res) => {
        try {
            const u = await dbGet("SELECT id, username, google_sub, google_email FROM users WHERE id = ?", [req.user.id]);
            const passkeys = await dbAll(
                "SELECT id, credential_id, kind, device_name, created_at, last_used_at FROM user_passkeys WHERE user_id = ? ORDER BY id DESC",
                [req.user.id]
            );
            res.json({
                google: {
                    enabled: Boolean(getGoogleClientId()),
                    clientId: getGoogleClientId(),
                    linked: Boolean(u && u.google_sub),
                    email: (u && u.google_email) || ''
                },
                passkeys
            });
        } catch (e) {
            res.status(500).json({ error: '認証情報の取得に失敗しました' });
        }
    });

    // ─── 3. Google Account Login / Auto-Register / Link / Unlink ───
    router.post('/api/auth/google', checkAuthRateLimit, async (req, res) => {
        try {
            const clientId = getGoogleClientId();
            if (!clientId) return res.status(400).json({ error: 'Google ログインは現在設定されていません（管理画面でクライアントIDを設定してください）' });
            const { idToken, nativeBridgeCode } = req.body || {};
            if (!idToken) return res.status(400).json({ error: 'Google 認証トークンが必要です' });

            const g = await verifyGoogleIdToken(idToken, clientId);
            let user = await dbGet("SELECT * FROM users WHERE google_sub = ?", [g.sub]);

            if (!user) {
                if (!isGoogleAutoRegisterAllowed()) {
                    return res.status(403).json({ error: 'この Google アカウントは連携されていません。既存アカウントでログイン後、設定画面から Google 連携を行ってください。' });
                }
                const s = typeof getSysSettings === 'function' ? getSysSettings() : {};
                const defaultRole = (s && s.default_register_role === 'viewer') ? 'viewer' : 'uploader';
                const emailPrefix = (g.email.split('@')[0] || 'user').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 20) || 'guser';
                let candidate = emailPrefix;
                const existing = await dbGet("SELECT id FROM users WHERE username = ?", [candidate]);
                if (existing) {
                    candidate = `${emailPrefix.slice(0, 14)}_${crypto.randomBytes(3).toString('hex')}`;
                }
                const randomPass = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
                const streamKey = generateStreamKey();
                const displayName = (g.name || candidate).slice(0, 40);
                await dbRun(
                    "INSERT INTO users (username, password, display_name, role, stream_key, google_sub, google_email) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [candidate, randomPass, displayName, defaultRole, streamKey, g.sub, g.email]
                );
                user = await dbGet("SELECT * FROM users WHERE google_sub = ?", [g.sub]);
                if (!user) return res.status(500).json({ error: 'Google アカウント作成に失敗しました' });
                recordAuditLog({ ...req, user }, 'register_google', user.username, `email=${g.email}`);
            } else if (g.email && user.google_email !== g.email) {
                await dbRun("UPDATE users SET google_email = ? WHERE id = ?", [g.email, user.id]);
            }

            return issueSessionResponse(req, res, user, 'google', nativeBridgeCode);
        } catch (e) {
            return res.status(401).json({ error: e.message || 'Google ログインに失敗しました' });
        }
    });

    router.post('/api/auth/google/link', requireAuth, async (req, res) => {
        try {
            const clientId = getGoogleClientId();
            if (!clientId) return res.status(400).json({ error: 'Google クライアントIDが未設定です' });
            const { idToken } = req.body || {};
            if (!idToken) return res.status(400).json({ error: 'Google 認証トークンが必要です' });
            const g = await verifyGoogleIdToken(idToken, clientId);

            const conflict = await dbGet("SELECT id, username FROM users WHERE google_sub = ? AND id != ?", [g.sub, req.user.id]);
            if (conflict) {
                return res.status(409).json({ error: 'この Google アカウントは既に別のユーザーに連携されています' });
            }
            await dbRun("UPDATE users SET google_sub = ?, google_email = ? WHERE id = ?", [g.sub, g.email, req.user.id]);
            recordAuditLog(req, 'google_linked', req.user.username, `email=${g.email}`);
            res.json({ ok: true, email: g.email, message: `Google アカウント (${g.email}) を連携しました` });
        } catch (e) {
            res.status(400).json({ error: e.message || 'Google アカウント連携に失敗しました' });
        }
    });

    router.post('/api/auth/google/unlink', requireAuth, async (req, res) => {
        try {
            await dbRun("UPDATE users SET google_sub = '', google_email = '' WHERE id = ?", [req.user.id]);
            recordAuditLog(req, 'google_unlinked', req.user.username, '');
            res.json({ ok: true, message: 'Google アカウント連携を解除しました' });
        } catch (e) {
            res.status(500).json({ error: '解除に失敗しました' });
        }
    });

    // ─── 4. WebAuthn / Passkey (FIDO2) Registration & Authentication ───
    router.post('/api/auth/passkey/register-options', requireAuth, async (req, res) => {
        try {
            const rpId = resolveRpId(req);
            const challenge = bufToB64url(crypto.randomBytes(32));
            webauthnChallenges.set(challenge, {
                userId: req.user.id,
                kind: 'register',
                rpId,
                createdAt: Date.now()
            });
            const existing = await dbAll("SELECT credential_id FROM user_passkeys WHERE user_id = ? AND kind = 'webauthn'", [req.user.id]);
            res.json({
                challenge,
                rp: { name: 'StreamCast', id: rpId },
                user: {
                    id: bufToB64url(Buffer.from(String(req.user.id), 'utf8')),
                    name: req.user.username,
                    displayName: req.user.display_name || req.user.username
                },
                pubKeyCredParams: [
                    { type: 'public-key', alg: -7 },
                    { type: 'public-key', alg: -257 }
                ],
                timeout: 60000,
                attestation: 'none',
                authenticatorSelection: {
                    residentKey: 'preferred',
                    userVerification: 'preferred'
                },
                excludeCredentials: existing.map((c) => ({ type: 'public-key', id: c.credential_id }))
            });
        } catch (e) {
            res.status(500).json({ error: 'パスキー登録準備に失敗しました' });
        }
    });

    router.post('/api/auth/passkey/register-verify', requireAuth, async (req, res) => {
        try {
            const { id, response, deviceName, transports } = req.body || {};
            if (!response || !response.clientDataJSON || !response.attestationObject) {
                return res.status(400).json({ error: 'パスキー応答データが不足しています' });
            }
            const clientDataBuf = b64urlToBuf(response.clientDataJSON);
            const clientData = JSON.parse(clientDataBuf.toString('utf8'));
            if (clientData.type !== 'webauthn.create') return res.status(400).json({ error: '認証種別が一致しません' });

            const chEntry = webauthnChallenges.get(clientData.challenge);
            webauthnChallenges.delete(clientData.challenge);
            if (!chEntry || chEntry.kind !== 'register' || Number(chEntry.userId) !== Number(req.user.id)) {
                return res.status(400).json({ error: 'チャレンジが期限切れまたは不正です' });
            }
            if (!isOriginAllowedForHost(clientData.origin, req.headers.host || '')) {
                return res.status(400).json({ error: 'オリジン検証に失敗しました' });
            }

            const attObjBuf = b64urlToBuf(response.attestationObject);
            const { value: attObj } = decodeCbor(attObjBuf);
            const authDataBuf = attObj instanceof Map ? attObj.get('authData') : null;
            if (!Buffer.isBuffer(authDataBuf)) return res.status(400).json({ error: 'attestationObject 解析失敗' });

            const parsed = parseAuthenticatorData(authDataBuf);
            if (!parsed.up || !parsed.at || !parsed.credentialId || !parsed.publicKeyPem) {
                return res.status(400).json({ error: 'パスキー公開鍵を抽出できませんでした' });
            }
            const expectedRpHash = sha256(chEntry.rpId);
            if (!crypto.timingSafeEqual(parsed.rpIdHash, expectedRpHash)) {
                return res.status(400).json({ error: 'RP ID ハッシュが一致しません' });
            }

            const credId = String(id || parsed.credentialId);
            const cleanName = String(deviceName || '生体認証デバイス').trim().slice(0, 64) || '生体認証デバイス';
            const cleanTransports = Array.isArray(transports) ? transports.slice(0, 6).join(',') : '';

            await dbRun(
                "INSERT INTO user_passkeys (user_id, credential_id, public_key, algorithm, counter, kind, device_name, transports) VALUES (?, ?, ?, ?, ?, 'webauthn', ?, ?)",
                [req.user.id, credId, parsed.publicKeyPem, parsed.algorithm, parsed.signCount, cleanName, cleanTransports]
            );
            recordAuditLog(req, 'passkey_registered', req.user.username, cleanName);
            res.json({ ok: true, message: `生体認証パスキー (${cleanName}) を登録しました` });
        } catch (e) {
            res.status(400).json({ error: e.message || 'パスキーの登録検証に失敗しました' });
        }
    });

    router.post('/api/auth/passkey/login-options', checkAuthRateLimit, async (req, res) => {
        try {
            const rpId = resolveRpId(req);
            const username = String((req.body && req.body.username) || '').trim();
            const challenge = bufToB64url(crypto.randomBytes(32));
            let allowCredentials = [];
            if (username) {
                const u = await dbGet("SELECT id FROM users WHERE username = ?", [username]);
                if (u) {
                    const creds = await dbAll("SELECT credential_id, transports FROM user_passkeys WHERE user_id = ? AND kind = 'webauthn'", [u.id]);
                    allowCredentials = creds.map((c) => ({
                        type: 'public-key',
                        id: c.credential_id,
                        ...(c.transports ? { transports: String(c.transports).split(',').filter(Boolean) } : {})
                    }));
                }
            }
            webauthnChallenges.set(challenge, {
                userId: null,
                kind: 'login',
                rpId,
                createdAt: Date.now()
            });
            res.json({
                challenge,
                rpId,
                timeout: 60000,
                userVerification: 'preferred',
                allowCredentials
            });
        } catch (e) {
            res.status(500).json({ error: '生体認証チャレンジの作成に失敗しました' });
        }
    });

    router.post('/api/auth/passkey/login-verify', checkAuthRateLimit, async (req, res) => {
        try {
            const { id, response, nativeBridgeCode } = req.body || {};
            if (!id || !response || !response.clientDataJSON || !response.authenticatorData || !response.signature) {
                return res.status(400).json({ error: 'パスキー署名データが不足しています' });
            }
            const clientDataBuf = b64urlToBuf(response.clientDataJSON);
            const clientData = JSON.parse(clientDataBuf.toString('utf8'));
            if (clientData.type !== 'webauthn.get') return res.status(400).json({ error: '認証種別が不正です' });

            const chEntry = webauthnChallenges.get(clientData.challenge);
            webauthnChallenges.delete(clientData.challenge);
            if (!chEntry || chEntry.kind !== 'login') {
                return res.status(401).json({ error: '認証チャレンジが期限切れです。もう一度お試しください。' });
            }
            if (!isOriginAllowedForHost(clientData.origin, req.headers.host || '')) {
                return res.status(401).json({ error: 'オリジン検証に失敗しました' });
            }

            const cred = await dbGet("SELECT * FROM user_passkeys WHERE credential_id = ? AND kind = 'webauthn'", [String(id)]);
            if (!cred) return res.status(401).json({ error: 'この端末の生体認証キーは未登録です' });

            const authDataBuf = b64urlToBuf(response.authenticatorData);
            const parsed = parseAuthenticatorData(authDataBuf);
            if (!parsed.up) return res.status(401).json({ error: 'ユーザー確認フラグが不足しています' });
            if (!crypto.timingSafeEqual(parsed.rpIdHash, sha256(chEntry.rpId))) {
                return res.status(401).json({ error: 'RP ID が一致しません' });
            }

            const signedData = Buffer.concat([authDataBuf, sha256(clientDataBuf)]);
            const sigBuf = b64urlToBuf(response.signature);
            const pubKeyObj = crypto.createPublicKey(cred.public_key);
            const verified = crypto.verify('sha256', signedData, pubKeyObj, sigBuf);
            if (!verified) return res.status(401).json({ error: '生体認証の署名検証に失敗しました' });

            if (cred.counter > 0 && parsed.signCount > 0 && parsed.signCount <= cred.counter) {
                return res.status(401).json({ error: '認証カウンタの異常が検出されました' });
            }

            const user = await dbGet("SELECT * FROM users WHERE id = ?", [cred.user_id]);
            if (!user) return res.status(401).json({ error: '対象アカウントが存在しません' });

            await dbRun(
                "UPDATE user_passkeys SET counter = ?, last_used_at = CURRENT_TIMESTAMP WHERE id = ?",
                [Math.max(Number(cred.counter) || 0, parsed.signCount), cred.id]
            );
            return issueSessionResponse(req, res, user, 'passkey', nativeBridgeCode);
        } catch (e) {
            return res.status(401).json({ error: e.message || '生体認証ログインに失敗しました' });
        }
    });

    router.delete('/api/auth/passkey/:id', requireAuth, async (req, res) => {
        try {
            const pkId = parseInt(req.params.id, 10);
            if (!pkId) return res.status(400).json({ error: 'ID が不正です' });
            await dbRun("DELETE FROM user_passkeys WHERE id = ? AND user_id = ?", [pkId, req.user.id]);
            recordAuditLog(req, 'passkey_deleted', req.user.username, `id=${pkId}`);
            res.json({ ok: true, message: '生体認証デバイスを削除しました' });
        } catch (e) {
            res.status(500).json({ error: '削除に失敗しました' });
        }
    });

    // ─── 5. Native Device Biometric (Android BiometricPrompt + Windows Hello) ───
    router.post('/api/auth/biometric/register', requireAuth, async (req, res) => {
        try {
            const { credentialId, publicKeySpkiB64, deviceName, kind } = req.body || {};
            const cid = String(credentialId || '').trim().slice(0, 128);
            const safeKind = (kind === 'windows_hello' || kind === 'android_bio') ? kind : 'android_bio';
            if (!cid || !publicKeySpkiB64) return res.status(400).json({ error: '生体認証キー情報が不足しています' });

            const spkiDer = Buffer.from(String(publicKeySpkiB64).trim(), 'base64');
            const pubKeyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
            const pem = pubKeyObj.export({ type: 'spki', format: 'pem' }).toString('utf8');
            const cleanName = String(deviceName || (safeKind === 'windows_hello' ? 'Windows Hello' : 'Android 生体認証')).trim().slice(0, 64);

            await dbRun("DELETE FROM user_passkeys WHERE credential_id = ?", [cid]);
            await dbRun(
                "INSERT INTO user_passkeys (user_id, credential_id, public_key, algorithm, counter, kind, device_name) VALUES (?, ?, ?, -7, 0, ?, ?)",
                [req.user.id, cid, pem, safeKind, cleanName]
            );
            recordAuditLog(req, 'biometric_registered', req.user.username, `${safeKind}:${cleanName}`);
            res.json({ ok: true, credentialId: cid, message: `${cleanName} を登録しました` });
        } catch (e) {
            res.status(400).json({ error: e.message || '生体認証キーの登録に失敗しました' });
        }
    });

    router.post('/api/auth/biometric/challenge', checkAuthRateLimit, async (req, res) => {
        try {
            const cid = String((req.body && req.body.credentialId) || '').trim();
            if (!cid) return res.status(400).json({ error: 'credentialId が必要です' });
            const cred = await dbGet("SELECT id, user_id, kind FROM user_passkeys WHERE credential_id = ? AND kind IN ('android_bio', 'windows_hello')", [cid]);
            if (!cred) return res.status(404).json({ error: 'この端末の生体認証がサーバー側で無効化されています。再登録してください。' });

            const challenge = bufToB64url(crypto.randomBytes(32));
            nativeBioChallenges.set(challenge, { credentialId: cid, userId: cred.user_id, createdAt: Date.now() });
            res.json({ challenge });
        } catch (e) {
            res.status(500).json({ error: 'チャレンジ発行エラー' });
        }
    });

    router.post('/api/auth/biometric/verify', checkAuthRateLimit, async (req, res) => {
        try {
            const { credentialId, challenge, signatureB64 } = req.body || {};
            const cid = String(credentialId || '').trim();
            const ch = String(challenge || '').trim();
            if (!cid || !ch || !signatureB64) return res.status(400).json({ error: '署名情報が不足しています' });

            const chEntry = nativeBioChallenges.get(ch);
            nativeBioChallenges.delete(ch);
            if (!chEntry || chEntry.credentialId !== cid) {
                return res.status(401).json({ error: 'チャレンジが期限切れです' });
            }

            const cred = await dbGet("SELECT * FROM user_passkeys WHERE credential_id = ? AND kind IN ('android_bio', 'windows_hello')", [cid]);
            if (!cred) return res.status(401).json({ error: '生体認証キーが見つかりません' });

            const pubKeyObj = crypto.createPublicKey(cred.public_key);
            const sigBuf = Buffer.from(String(signatureB64).trim(), 'base64');
            const verified = crypto.verify('sha256', Buffer.from(ch, 'utf8'), pubKeyObj, sigBuf);
            if (!verified) return res.status(401).json({ error: '生体認証の署名検証に失敗しました' });

            const user = await dbGet("SELECT * FROM users WHERE id = ?", [cred.user_id]);
            if (!user) return res.status(401).json({ error: '対象アカウントが存在しません' });

            await dbRun("UPDATE user_passkeys SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?", [cred.id]);
            return issueSessionResponse(req, res, user, cred.kind);
        } catch (e) {
            return res.status(401).json({ error: e.message || '生体認証ログインに失敗しました' });
        }
    });

    // ─── 6. Native Browser OAuth Bridge (Android / Windows -> System Browser Google Login) ───
    router.post('/api/auth/native-bridge/init', checkAuthRateLimit, (req, res) => {
        const bridgeCode = bufToB64url(crypto.randomBytes(20));
        const pollSecret = bufToB64url(crypto.randomBytes(20));
        nativeAuthBridges.set(bridgeCode, { pollSecret, createdAt: Date.now(), result: null });
        const proto = (req.secure || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https') ? 'https' : 'http';
        const host = String(req.headers.host || 'localhost:3000');
        const loginUrl = `${proto}://${host}/video/login.html?native_bridge=${encodeURIComponent(bridgeCode)}&provider=google`;
        res.json({ bridgeCode, pollSecret, loginUrl });
    });

    router.get('/api/auth/native-bridge/poll', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const code = String(req.query.code || '').trim();
        const secret = String(req.query.secret || '').trim();
        const entry = nativeAuthBridges.get(code);
        if (!entry || !timingSafeStrEq(entry.pollSecret, secret)) {
            return res.status(404).json({ status: 'expired' });
        }
        if (!entry.result) {
            return res.json({ status: 'pending' });
        }
        const out = entry.result;
        nativeAuthBridges.delete(code);
        return res.json({ status: 'ready', accessToken: out.accessToken, user: out.user });
    });

    // 既存 /api/login からの nativeBridgeCode 完了にも対応させるヘルパーを返却
    return { fulfillNativeBridge };
}

module.exports = {
    mountAuthProviderRoutes,
    decodeCbor,
    coseKeyToPem,
    parseAuthenticatorData,
    verifyGoogleIdToken
};
