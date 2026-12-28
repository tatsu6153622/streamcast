// StreamCast スマホ ↔ Android TV 連携・リモート操作・キャストキュー・TV QRログイン基盤
const crypto = require('crypto');

const ALLOWED_DEVICE_TYPES = new Set(['android_tv', 'android_mobile', 'windows_tv', 'web_tv', 'web_mobile', 'web_desktop']);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 誤認しやすい 0, O, 1, I を除外

function generateReadableCode(len = 8) {
    let raw = '';
    const bytes = crypto.randomBytes(len);
    for (let i = 0; i < len; i++) {
        raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    return len === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

function normalizeUserCode(input) {
    return String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function formatUserCodeDisplay(clean) {
    const c = normalizeUserCode(clean);
    return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

function generatePairingPin() {
    return String(crypto.randomInt(100000, 999999));
}

function createTvLinkManager({
    db,
    requireAuth,
    signUserJwt,
    verifyUserJwtAsync,
    checkVideoReadAccess,
    recordAuditLog,
    getPublicBaseUrl,
    isSafeId
}) {
    // オンラインデバイス管理: deviceId -> { deviceId, userId, name, deviceType, platform, appVersion, capabilities, ws, pairingPin, pairingPinExp, pairedControllers: Set<string>, subscribers: Set<ws>, state: {...}, queue: [...], lastSeenAt, pendingCmds: [...] }
    const devices = new Map();
    const wsToDeviceId = new Map();
    const wsSubscriptions = new Map(); // ws -> Set<targetDeviceId>
    const pairingPinIndex = new Map(); // pin -> deviceId
    const remoteGrantTokens = new Map(); // token -> { targetDeviceId, controllerUserId, controllerId, expiresAt }

    const MAX_DEVICES = 2000;
    const PAIRING_TTL_MS = 60 * 60 * 1000; // 60分有効 (オンライン中はハートビートで自動延長)
    const PENDING_CMD_TTL_MS = 2 * 60 * 1000;
    const TV_AUTH_TTL_MS = 10 * 60 * 1000;
    const OFFLINE_MEM_TTL_MS = 2 * 60 * 1000; // 切断から2分でメモリから掃除

    let lastDbDevicePruneMs = 0;

    function pruneStaleState() {
        const now = Date.now();
        for (const [pin, did] of pairingPinIndex.entries()) {
            const dev = devices.get(did);
            if (!dev || !dev.pairingPinExp || now > dev.pairingPinExp) {
                pairingPinIndex.delete(pin);
                if (dev) {
                    dev.pairingPin = null;
                    dev.pairingPinExp = 0;
                }
            }
        }
        for (const [tok, g] of remoteGrantTokens.entries()) {
            if (!g || now > g.expiresAt) remoteGrantTokens.delete(tok);
        }
        for (const [did, dev] of devices.entries()) {
            if (Array.isArray(dev.pendingCmds) && dev.pendingCmds.length > 0) {
                dev.pendingCmds = dev.pendingCmds.filter(c => (now - c.ts) <= PENDING_CMD_TTL_MS);
            }
            // WS切断から2分以上経過したオフラインキャッシュは掃除
            if ((!dev.ws || dev.ws.readyState !== 1) && (now - (dev.lastSeenAt || 0)) > OFFLINE_MEM_TTL_MS) {
                if (dev.pairingPin) pairingPinIndex.delete(dev.pairingPin);
                devices.delete(did);
            }
        }
        if (db) {
            db.run('DELETE FROM tv_auth_codes WHERE expires_at <= ?', [now - 60000], () => {});
            // 1時間に1回、古い未使用デバイス履歴をDBから自動クリーンアップ
            if (now - lastDbDevicePruneMs > 60 * 60 * 1000) {
                lastDbDevicePruneMs = now;
                const cutWeb = new Date(now - 24 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
                const cutAll = new Date(now - 14 * 24 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
                db.run("DELETE FROM user_devices WHERE device_type LIKE 'web_%' AND last_seen_at < ?", [cutWeb], () => {});
                db.run('DELETE FROM user_devices WHERE last_seen_at < ?', [cutAll], () => {});
            }
        }
    }
    setInterval(pruneStaleState, 60 * 1000).unref();

    function sanitizeDeviceSummary(dev, { includePairingPin = false } = {}) {
        if (!dev) return null;
        const online = Boolean(dev.ws && dev.ws.readyState === 1);
        const now = Date.now();
        return {
            deviceId: dev.deviceId,
            userId: Number(dev.userId) || 0,
            name: dev.name || 'StreamCast Device',
            deviceType: dev.deviceType || 'android_tv',
            platform: dev.platform || 'android',
            appVersion: dev.appVersion || '',
            capabilities: Array.isArray(dev.capabilities) ? dev.capabilities : ['play', 'pause', 'seek', 'dpad'],
            online,
            lastSeenAt: dev.lastSeenAt || now,
            pairingPin: includePairingPin && dev.pairingPin && dev.pairingPinExp > now ? dev.pairingPin : undefined,
            pairingPinExpiresAt: includePairingPin && dev.pairingPinExp > now ? dev.pairingPinExp : undefined,
            state: dev.state || null,
            queueCount: Array.isArray(dev.queue) ? dev.queue.length : 0,
            queue: Array.isArray(dev.queue) ? dev.queue : []
        };
    }

    function issuePairingPinForDevice(dev, { forceNew = false } = {}) {
        const now = Date.now();
        if (!forceNew && dev.pairingPin && dev.pairingPinExp > now + 60000 && pairingPinIndex.get(dev.pairingPin) === dev.deviceId) {
            dev.pairingPinExp = now + PAIRING_TTL_MS;
            return { pin: dev.pairingPin, expiresAt: dev.pairingPinExp };
        }
        if (dev.pairingPin) pairingPinIndex.delete(dev.pairingPin);
        let pin = generatePairingPin();
        for (let i = 0; i < 8 && pairingPinIndex.has(pin); i++) {
            pin = generatePairingPin();
        }
        dev.pairingPin = pin;
        dev.pairingPinExp = now + PAIRING_TTL_MS;
        pairingPinIndex.set(pin, dev.deviceId);
        return { pin, expiresAt: dev.pairingPinExp };
    }

    function upsertDeviceRecord({ deviceId, userId, name, deviceType, platform, appVersion, capabilities, ip }) {
        const cleanId = String(deviceId || '').trim().slice(0, 64);
        if (!cleanId || !isSafeId(cleanId)) return null;
        const cleanType = ALLOWED_DEVICE_TYPES.has(deviceType) ? deviceType : 'android_tv';
        const cleanName = String(name || (cleanType.includes('tv') ? 'Android TV' : 'Android スマホ')).trim().slice(0, 120) || 'StreamCast Device';
        const cleanPlatform = String(platform || 'android').trim().slice(0, 32);
        const cleanVer = String(appVersion || '').trim().slice(0, 32);
        const capsArr = Array.isArray(capabilities)
            ? capabilities.map(x => String(x).trim().slice(0, 32)).filter(Boolean).slice(0, 24)
            : ['play', 'pause', 'seek', 'dpad', 'text_input', 'subtitles', 'quality', 'volume', 'queue'];

        let dev = devices.get(cleanId);
        if (!dev) {
            if (devices.size >= MAX_DEVICES) pruneStaleState();
            dev = {
                deviceId: cleanId,
                userId: Number(userId) || 0,
                name: cleanName,
                deviceType: cleanType,
                platform: cleanPlatform,
                appVersion: cleanVer,
                capabilities: capsArr,
                ws: null,
                pairingPin: null,
                pairingPinExp: 0,
                subscribers: new Set(),
                state: null,
                queue: [],
                pendingCmds: [],
                lastSeenAt: Date.now()
            };
            devices.set(cleanId, dev);
        } else {
            if (userId) dev.userId = Number(userId);
            if (name) dev.name = cleanName;
            if (deviceType && ALLOWED_DEVICE_TYPES.has(deviceType)) dev.deviceType = cleanType;
            if (platform) dev.platform = cleanPlatform;
            if (appVersion) dev.appVersion = cleanVer;
            if (Array.isArray(capabilities)) dev.capabilities = capsArr;
            dev.lastSeenAt = Date.now();
        }

        if (db && dev.userId > 0) {
            const nowDt = db.formatLocalDateTime ? db.formatLocalDateTime() : new Date().toISOString().slice(0, 19).replace('T', ' ');
            const capsJson = JSON.stringify(dev.capabilities);
            const upsertSql = db.isMySQL
                ? `INSERT INTO user_devices (id, user_id, name, device_type, platform, app_version, capabilities, last_ip, last_seen_at, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON DUPLICATE KEY UPDATE user_id=VALUES(user_id), name=VALUES(name), device_type=VALUES(device_type), platform=VALUES(platform), app_version=VALUES(app_version), capabilities=VALUES(capabilities), last_ip=VALUES(last_ip), last_seen_at=VALUES(last_seen_at)`
                : `INSERT OR REPLACE INTO user_devices (id, user_id, name, device_type, platform, app_version, capabilities, last_ip, last_seen_at, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT created_at FROM user_devices WHERE id = ?), ?))`;
            const params = db.isMySQL
                ? [cleanId, dev.userId, cleanName, cleanType, cleanPlatform, cleanVer, capsJson, String(ip || '').slice(0, 80), nowDt, nowDt]
                : [cleanId, dev.userId, cleanName, cleanType, cleanPlatform, cleanVer, capsJson, String(ip || '').slice(0, 80), nowDt, cleanId, nowDt];
            db.run(upsertSql, params, () => {});
        }
        return dev;
    }

    function notifyDeviceSubscribers(dev, payload) {
        if (!dev || !dev.subscribers || dev.subscribers.size === 0) return;
        const msg = JSON.stringify(payload);
        for (const subWs of Array.from(dev.subscribers)) {
            if (subWs.readyState !== 1) {
                dev.subscribers.delete(subWs);
                continue;
            }
            try { subWs.send(msg); } catch (e) {}
        }
    }

    function notifySameAccountListeners(userId, excludeDeviceId = '') {
        if (!userId) return;
        // 同一ユーザーの他デバイス状態を購読者へ通知
        for (const dev of devices.values()) {
            if (Number(dev.userId) === Number(userId) && dev.deviceId !== excludeDeviceId && dev.ws && dev.ws.readyState === 1) {
                // 軽量通知のみ
            }
        }
    }

    function canControlDevice({ dev, user, remoteGrantToken = '' }) {
        if (!dev) return false;
        if (user && dev.userId > 0 && Number(dev.userId) === Number(user.id)) return true;
        if (user && user.role === 'admin' && dev.userId > 0 && Number(dev.userId) === Number(user.id)) return true;
        if (remoteGrantToken) {
            const g = remoteGrantTokens.get(String(remoteGrantToken).trim());
            if (g && g.targetDeviceId === dev.deviceId && Date.now() <= g.expiresAt) {
                return true;
            }
        }
        return false;
    }

    function dispatchCommandToDevice(dev, cmdObj) {
        if (!dev) return { delivered: false, queued: false };
        const envelope = {
            type: 'tv_command',
            cmdId: 'cmd_' + crypto.randomBytes(6).toString('hex'),
            targetDeviceId: dev.deviceId,
            ts: Date.now(),
            ...cmdObj
        };
        if (dev.ws && dev.ws.readyState === 1) {
            try {
                dev.ws.send(JSON.stringify(envelope));
                return { delivered: true, queued: false, cmdId: envelope.cmdId };
            } catch (e) {}
        }
        if (!Array.isArray(dev.pendingCmds)) dev.pendingCmds = [];
        dev.pendingCmds.push(envelope);
        if (dev.pendingCmds.length > 20) dev.pendingCmds.shift();
        return { delivered: false, queued: true, cmdId: envelope.cmdId };
    }

    async function enrichVideoCastPayload(videoId, user, extra = {}) {
        if (!videoId || !isSafeId(videoId)) throw new Error('無効な動画IDです');
        const row = await new Promise(r => db.get(
            `SELECT v.id, v.title, v.thumbnail, v.duration, v.status, v.visibility, v.allowed_users, v.uploader_id, v.password, v.rating,
                    u.display_name as uploader_name, u.icon as uploader_icon
             FROM videos v LEFT JOIN users u ON v.uploader_id = u.id WHERE v.id = ?`,
            [videoId],
            (e, rw) => r(rw || null)
        ));
        if (!row) throw new Error('動画が見つかりません');
        if (row.visibility === 'private' && (!user || (Number(row.uploader_id) !== Number(user.id) && user.role !== 'admin'))) {
            throw new Error('非公開動画を他アカウントのテレビへ送信する権限がありません');
        }
        return {
            videoId: row.id,
            title: row.title || '無題',
            thumbnail: row.thumbnail || 'thumbnail.jpg',
            duration: Number(row.duration) || 0,
            uploaderName: row.uploader_name || '',
            listId: extra.listId ? String(extra.listId).slice(0, 64) : '',
            season: Number(extra.season) || 1,
            startSec: Math.max(0, Number(extra.startSec) || 0),
            autoplay: extra.autoplay !== false,
            subtitleLang: extra.subtitleLang ? String(extra.subtitleLang).slice(0, 24) : '',
            quality: extra.quality ? String(extra.quality).slice(0, 24) : 'auto'
        };
    }

    // ==========================================
    // HTTP REST API ルート登録
    // ==========================================
    function mountRoutes(router) {
        // 1. デバイス登録 (Android TV / Android Mobile / Web)
        router.post('/api/app/devices/register', requireAuth, (req, res) => {
            const b = req.body || {};
            const deviceId = String(b.deviceId || ('dev_' + crypto.randomBytes(8).toString('hex'))).trim();
            const dev = upsertDeviceRecord({
                deviceId,
                userId: req.user.id,
                name: b.name,
                deviceType: b.deviceType || 'android_mobile',
                platform: b.platform || 'android',
                appVersion: b.appVersion || '',
                capabilities: b.capabilities,
                ip: req.ip
            });
            if (!dev) return res.status(400).json({ error: '有効なデバイスIDを指定してください' });
            let pinInfo = null;
            if (b.issuePairingPin || (dev.deviceType && dev.deviceType.includes('tv'))) {
                pinInfo = issuePairingPinForDevice(dev);
            }
            res.json({
                device: sanitizeDeviceSummary(dev, { includePairingPin: true }),
                pairingPin: pinInfo ? pinInfo.pin : dev.pairingPin,
                pairingPinExpiresAt: pinInfo ? pinInfo.expiresAt : dev.pairingPinExp
            });
        });

        // 2. 自分のオンラインデバイス一覧 (デフォルトは現在オンライン端末のみ返し、使っていない過去端末を候補に出さない)
        router.get('/api/app/devices', requireAuth, (req, res) => {
            res.setHeader('Cache-Control', 'no-store, private');
            const uid = Number(req.user.id);
            const includeOffline = String(req.query.includeOffline || '') === '1';
            const excludeDeviceId = String(req.query.excludeDeviceId || '').trim();
            const resultMap = new Map();

            for (const dev of devices.values()) {
                if (Number(dev.userId) !== uid) continue;
                if (excludeDeviceId && dev.deviceId === excludeDeviceId) continue;
                const isOnline = Boolean(dev.ws && dev.ws.readyState === 1);
                if (!isOnline && !includeOffline) continue;
                resultMap.set(dev.deviceId, sanitizeDeviceSummary(dev, { includePairingPin: true }));
            }

            const finalizeList = () => {
                const list = Array.from(resultMap.values()).sort((a, b) => {
                    if (a.online !== b.online) return a.online ? -1 : 1;
                    const aTv = (a.deviceType || '').includes('tv') ? 1 : 0;
                    const bTv = (b.deviceType || '').includes('tv') ? 1 : 0;
                    if (aTv !== bTv) return bTv - aTv;
                    return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
                });
                res.json({ devices: list });
            };

            if (!includeOffline) {
                return finalizeList();
            }

            const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
            db.all(
                'SELECT id, user_id, name, device_type, platform, app_version, capabilities, last_seen_at FROM user_devices WHERE user_id = ? AND last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT 10',
                [uid, cutoff],
                (err, rows) => {
                    if (!err && Array.isArray(rows)) {
                        for (const r of rows) {
                            if (resultMap.has(r.id) || (excludeDeviceId && r.id === excludeDeviceId)) continue;
                            let caps = [];
                            try { caps = JSON.parse(r.capabilities || '[]'); } catch (e) {}
                            resultMap.set(r.id, {
                                deviceId: r.id,
                                userId: Number(r.user_id),
                                name: r.name,
                                deviceType: r.device_type,
                                platform: r.platform,
                                appVersion: r.app_version,
                                capabilities: Array.isArray(caps) ? caps : [],
                                online: false,
                                lastSeenAt: r.last_seen_at ? new Date(String(r.last_seen_at).replace(' ', 'T')).getTime() : 0,
                                state: null,
                                queueCount: 0,
                                queue: []
                            });
                        }
                    }
                    finalizeList();
                }
            );
        });

        // 2.5. 個別デバイスの登録削除 / オフライン過去端末の一括クリーンアップ
        router.delete('/api/app/devices/:deviceId', requireAuth, (req, res) => {
            const uid = Number(req.user.id);
            const targetId = String(req.params.deviceId || '').trim();
            if (!targetId || !isSafeId(targetId)) return res.status(400).json({ error: '無効なデバイスIDです' });
            const dev = devices.get(targetId);
            if (dev && Number(dev.userId) === uid) {
                if (dev.pairingPin) pairingPinIndex.delete(dev.pairingPin);
                if (dev.ws) { try { dev.ws.close(); } catch (e) {} }
                devices.delete(targetId);
            }
            if (db) {
                db.run('DELETE FROM user_devices WHERE id = ? AND user_id = ?', [targetId, uid], () => {
                    res.json({ ok: true, deviceId: targetId });
                });
            } else {
                res.json({ ok: true, deviceId: targetId });
            }
        });

        router.post('/api/app/devices/cleanup', requireAuth, (req, res) => {
            const uid = Number(req.user.id);
            const onlineIds = [];
            for (const [did, dev] of devices.entries()) {
                if (Number(dev.userId) !== uid) continue;
                if (dev.ws && dev.ws.readyState === 1) {
                    onlineIds.push(did);
                } else {
                    if (dev.pairingPin) pairingPinIndex.delete(dev.pairingPin);
                    devices.delete(did);
                }
            }
            if (!db) return res.json({ ok: true, removed: 0 });
            if (onlineIds.length === 0) {
                db.run('DELETE FROM user_devices WHERE user_id = ?', [uid], function () {
                    res.json({ ok: true, removed: this && this.changes ? this.changes : 0 });
                });
            } else {
                const ph = onlineIds.map(() => '?').join(',');
                db.run(`DELETE FROM user_devices WHERE user_id = ? AND id NOT IN (${ph})`, [uid, ...onlineIds], function () {
                    res.json({ ok: true, removed: this && this.changes ? this.changes : 0 });
                });
            }
        });

        // 3. 特定デバイスの現在状態取得 (TVからの逆引き継ぎ handoff にも利用)
        router.get('/api/app/devices/:deviceId/state', (req, res) => {
            res.setHeader('Cache-Control', 'no-store, private');
            const dev = devices.get(String(req.params.deviceId || ''));
            if (!dev) return res.status(404).json({ error: 'デバイスがオンラインではありません' });
            const remoteGrant = req.headers['x-remote-token'] || req.query.remoteToken || '';
            if (!canControlDevice({ dev, user: req.user, remoteGrantToken: remoteGrant })) {
                return res.status(403).json({ error: 'このデバイスの状態を取得する権限がありません' });
            }
            res.json({ device: sanitizeDeviceSummary(dev, { includePairingPin: Boolean(req.user && Number(dev.userId) === Number(req.user.id)) }) });
        });

        // 4. 6桁ペアリングPINによるテレビ接続 (別端末・ゲストスマホからの操作許可トークン発行)
        router.post('/api/app/tv/pair', (req, res) => {
            const pin = String((req.body && (req.body.pin || req.body.code)) || '').replace(/\D/g, '');
            if (pin.length !== 6) return res.status(400).json({ error: '6桁のペアリングコードを入力してください' });
            const did = pairingPinIndex.get(pin);
            const dev = did ? devices.get(did) : null;
            if (!dev || !dev.pairingPinExp || Date.now() > dev.pairingPinExp) {
                if (did) pairingPinIndex.delete(pin);
                return res.status(404).json({ error: 'ペアリングコードが見つからないか有効期限切れです' });
            }
            const grantToken = 'rt_' + crypto.randomBytes(20).toString('base64url');
            remoteGrantTokens.set(grantToken, {
                targetDeviceId: dev.deviceId,
                controllerUserId: req.user ? req.user.id : 0,
                controllerId: String((req.body && req.body.controllerId) || '').slice(0, 64),
                expiresAt: Date.now() + 12 * 3600 * 1000 // 12時間有効
            });
            res.json({
                remoteToken: grantToken,
                device: sanitizeDeviceSummary(dev)
            });
        });

        // 5. スマホ → TV へキャスト再生 (再生中動画・続きの秒数・プレイリスト文脈をそのまま引き継ぐ)
        router.post('/api/app/tv/:deviceId/cast', async (req, res) => {
            const dev = devices.get(String(req.params.deviceId || ''));
            if (!dev) return res.status(404).json({ error: '対象のテレビが見つからないかオフラインです' });
            const b = req.body || {};
            const remoteGrant = req.headers['x-remote-token'] || b.remoteToken || '';
            if (!canControlDevice({ dev, user: req.user, remoteGrantToken: remoteGrant })) {
                return res.status(403).json({ error: 'このテレビを操作する権限がありません' });
            }

            try {
                const payload = await enrichVideoCastPayload(String(b.videoId || '').trim(), req.user, b);
                // 任意で同時に送られてきた次回キューも反映
                if (Array.isArray(b.queue)) {
                    const cleanQ = [];
                    for (const item of b.queue.slice(0, 50)) {
                        if (!item || !item.videoId || !isSafeId(String(item.videoId))) continue;
                        cleanQ.push({
                            videoId: String(item.videoId),
                            title: String(item.title || '').slice(0, 200),
                            thumbnail: String(item.thumbnail || 'thumbnail.jpg').slice(0, 128),
                            duration: Number(item.duration) || 0,
                            listId: String(item.listId || payload.listId || '').slice(0, 64),
                            season: Number(item.season) || payload.season || 1
                        });
                    }
                    dev.queue = cleanQ;
                }
                const dispatchRes = dispatchCommandToDevice(dev, {
                    action: 'cast_play',
                    fromName: (req.user && (req.user.display_name || req.user.username)) || 'スマホリモコン',
                    payload
                });
                notifyDeviceSubscribers(dev, { type: 'tv_queue_update', deviceId: dev.deviceId, queue: dev.queue });
                res.json({
                    ok: true,
                    ...dispatchRes,
                    video: payload,
                    device: sanitizeDeviceSummary(dev)
                });
            } catch (e) {
                res.status(400).json({ error: e.message });
            }
        });

        // 6. スマホ → TV キュー操作 (次に再生 / 末尾に追加 / 削除 / クリア)
        router.post('/api/app/tv/:deviceId/queue', async (req, res) => {
            const dev = devices.get(String(req.params.deviceId || ''));
            if (!dev) return res.status(404).json({ error: '対象のテレビが見つからないかオフラインです' });
            const b = req.body || {};
            const remoteGrant = req.headers['x-remote-token'] || b.remoteToken || '';
            if (!canControlDevice({ dev, user: req.user, remoteGrantToken: remoteGrant })) {
                return res.status(403).json({ error: 'このテレビを操作する権限がありません' });
            }

            const mode = String(b.mode || 'append'); // append | play_next | remove | clear
            if (!Array.isArray(dev.queue)) dev.queue = [];

            if (mode === 'clear') {
                dev.queue = [];
            } else if (mode === 'remove') {
                const targetId = String(b.videoId || '');
                dev.queue = dev.queue.filter(q => q.videoId !== targetId);
            } else {
                try {
                    const payload = await enrichVideoCastPayload(String(b.videoId || '').trim(), req.user, b);
                    dev.queue = dev.queue.filter(q => q.videoId !== payload.videoId);
                    if (mode === 'play_next') dev.queue.unshift(payload);
                    else dev.queue.push(payload);
                    if (dev.queue.length > 50) dev.queue.length = 50;
                } catch (e) {
                    return res.status(400).json({ error: e.message });
                }
            }

            dispatchCommandToDevice(dev, { action: 'queue_sync', queue: dev.queue });
            notifyDeviceSubscribers(dev, { type: 'tv_queue_update', deviceId: dev.deviceId, queue: dev.queue });
            res.json({ ok: true, queue: dev.queue });
        });

        // 7. スマホ → TV リモコン操作 (REST版・WebSocketの軽量コマンドと同等)
        router.post('/api/app/tv/:deviceId/command', (req, res) => {
            const dev = devices.get(String(req.params.deviceId || ''));
            if (!dev) return res.status(404).json({ error: '対象のテレビが見つからないかオフラインです' });
            const b = req.body || {};
            const remoteGrant = req.headers['x-remote-token'] || b.remoteToken || '';
            if (!canControlDevice({ dev, user: req.user, remoteGrantToken: remoteGrant })) {
                return res.status(403).json({ error: 'このテレビを操作する権限がありません' });
            }
            const action = String(b.action || '').trim().slice(0, 48);
            if (!action) return res.status(400).json({ error: 'action が必要です' });

            const dispatchRes = dispatchCommandToDevice(dev, {
                action,
                value: b.value !== undefined ? b.value : null,
                fromName: (req.user && (req.user.display_name || req.user.username)) || 'スマホリモコン'
            });
            res.json({ ok: true, ...dispatchRes });
        });

        // 8. Android TV QR / コードログイン (Step 1: TV側がコード発行・未ログイン可)
        router.post('/api/app/auth/tv-code', (req, res) => {
            const b = req.body || {};
            const deviceCode = crypto.randomBytes(24).toString('base64url');
            const userCode = generateReadableCode(8);
            const deviceId = String(b.deviceId || ('tv_' + crypto.randomBytes(8).toString('hex'))).trim().slice(0, 64);
            const deviceName = String(b.deviceName || 'Android TV').trim().slice(0, 120) || 'Android TV';
            const deviceType = ALLOWED_DEVICE_TYPES.has(b.deviceType) ? b.deviceType : 'android_tv';
            const expiresAt = Date.now() + TV_AUTH_TTL_MS;

            const baseUrl = typeof getPublicBaseUrl === 'function' ? getPublicBaseUrl(req) : '';
            const verificationUrl = `${baseUrl}/video/tv-activate.html?code=${encodeURIComponent(userCode)}`;

            db.run(
                `INSERT INTO tv_auth_codes (device_code, user_code, device_id, device_name, device_type, status, client_ip, expires_at)
                 VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
                [deviceCode, normalizeUserCode(userCode), deviceId, deviceName, deviceType, String(req.ip || '').slice(0, 80), expiresAt],
                (err) => {
                    if (err) return res.status(500).json({ error: 'TVログインコードの作成に失敗しました' });
                    res.json({
                        deviceCode,
                        userCode,
                        deviceId,
                        verificationUrl,
                        qrPayload: verificationUrl,
                        expiresInSec: Math.floor(TV_AUTH_TTL_MS / 1000),
                        pollIntervalSec: 3
                    });
                }
            );
        });

        // 9. Android TV QR / コードログイン (Step 2: TV側ポーリング)
        router.get('/api/app/auth/tv-code/poll', (req, res) => {
            res.setHeader('Cache-Control', 'no-store, private');
            const deviceCode = String(req.query.deviceCode || '').trim();
            if (!deviceCode) return res.status(400).json({ error: 'deviceCode が必要です' });

            db.get('SELECT * FROM tv_auth_codes WHERE device_code = ?', [deviceCode], async (err, row) => {
                if (err || !row) return res.status(404).json({ status: 'invalid', error: '無効なコードです' });
                if (Date.now() > Number(row.expires_at)) {
                    return res.json({ status: 'expired' });
                }
                if (row.status === 'pending') {
                    return res.json({ status: 'pending', expiresAt: Number(row.expires_at) });
                }
                if (row.status === 'consumed') {
                    return res.status(410).json({ status: 'consumed' });
                }
                if (row.status === 'approved' && row.approved_user_id) {
                    const user = await new Promise(r => db.get(
                        'SELECT id, username, display_name, role, icon, background, token_version FROM users WHERE id = ?',
                        [row.approved_user_id],
                        (e2, u) => r(u || null)
                    ));
                    if (!user) return res.status(404).json({ status: 'invalid' });

                    const jwtToken = signUserJwt(user);
                    db.run("UPDATE tv_auth_codes SET status = 'consumed', issued_token = '' WHERE device_code = ?", [deviceCode], () => {});

                    const profiles = await new Promise(r => db.all(
                        'SELECT id, name, avatar_color, is_kids, max_rating FROM user_profiles WHERE user_id = ? ORDER BY id ASC',
                        [user.id],
                        (e3, ps) => r(ps || [])
                    ));
                    const dev = upsertDeviceRecord({
                        deviceId: row.device_id || ('tv_' + crypto.randomBytes(6).toString('hex')),
                        userId: user.id,
                        name: row.device_name || 'Android TV',
                        deviceType: row.device_type || 'android_tv',
                        platform: 'android',
                        ip: req.ip
                    });
                    if (dev) issuePairingPinForDevice(dev);

                    return res.json({
                        status: 'approved',
                        token: jwtToken,
                        user: {
                            id: user.id,
                            username: user.username,
                            display_name: user.display_name,
                            role: user.role,
                            icon: user.icon,
                            background: user.background
                        },
                        profiles,
                        activeProfileId: Number(row.approved_profile_id) || (profiles[0] ? profiles[0].id : 0),
                        device: dev ? sanitizeDeviceSummary(dev, { includePairingPin: true }) : null
                    });
                }
                res.json({ status: row.status });
            });
        });

        // 10. スマホ側: コード情報確認
        router.get('/api/app/auth/tv-code/info', requireAuth, (req, res) => {
            res.setHeader('Cache-Control', 'no-store, private');
            const codeClean = normalizeUserCode(req.query.code || '');
            if (codeClean.length < 6) return res.status(400).json({ error: '認証コードを入力してください' });
            db.get('SELECT user_code, device_name, device_type, status, client_ip, expires_at FROM tv_auth_codes WHERE user_code = ?', [codeClean], (err, row) => {
                if (err || !row) return res.status(404).json({ error: 'コードが見つかりません' });
                if (Date.now() > Number(row.expires_at)) return res.status(410).json({ error: 'コードの有効期限が切れています。テレビ画面で再生成してください' });
                if (row.status !== 'pending') return res.status(409).json({ error: 'このコードはすでに使用済みです' });
                res.json({
                    userCode: formatUserCodeDisplay(row.user_code),
                    deviceName: row.device_name || 'Android TV',
                    deviceType: row.device_type || 'android_tv',
                    clientIp: row.client_ip || '',
                    expiresAt: Number(row.expires_at)
                });
            });
        });

        // 11. スマホ側: テレビログイン承認
        router.post('/api/app/auth/tv-code/approve', requireAuth, (req, res) => {
            const b = req.body || {};
            const codeClean = normalizeUserCode(b.code || b.userCode || '');
            const profileId = Math.max(0, parseInt(b.profileId || '0', 10) || 0);
            if (codeClean.length < 6) return res.status(400).json({ error: '認証コードを入力してください' });

            db.get('SELECT * FROM tv_auth_codes WHERE user_code = ?', [codeClean], (err, row) => {
                if (err || !row) return res.status(404).json({ error: 'コードが見つかりません' });
                if (Date.now() > Number(row.expires_at)) return res.status(410).json({ error: 'コードの有効期限が切れています' });
                if (row.status !== 'pending') return res.status(409).json({ error: 'このコードはすでに処理済みです' });

                db.run(
                    "UPDATE tv_auth_codes SET status = 'approved', approved_user_id = ?, approved_profile_id = ? WHERE device_code = ? AND status = 'pending'",
                    [req.user.id, profileId, row.device_code],
                    function (uErr) {
                        if (uErr || !this.changes) return res.status(409).json({ error: '承認に失敗しました。もう一度お試しください' });
                        if (typeof recordAuditLog === 'function') {
                            recordAuditLog(req, 'tv_qr_login_approved', row.device_name || row.device_id, `code=${formatUserCodeDisplay(codeClean)}`);
                        }
                        res.json({
                            ok: true,
                            message: `${row.device_name || 'Android TV'} のログインを承認しました！テレビ画面が自動で切り替わります。`,
                            deviceName: row.device_name || 'Android TV'
                        });
                    }
                );
            });
        });
    }

    // ==========================================
    // WebSocket メッセージハンドラ (ws接続単位)
    // ==========================================
    async function handleWsMessage({ ws, data, clientIp, resolveWsUser }) {
        const type = data && data.type;
        if (!type || !type.startsWith('tv_') && !type.startsWith('device_')) return false;

        const user = await resolveWsUser(data.token);

        if (type === 'device_register') {
            if (!user) {
                ws.send(JSON.stringify({ type: 'tv_error', error: 'デバイス登録には認証が必要です' }));
                return true;
            }
            const prevId = wsToDeviceId.get(ws);
            if (prevId && prevId !== data.deviceId) {
                const old = devices.get(prevId);
                if (old && old.ws === ws) old.ws = null;
            }
            const dev = upsertDeviceRecord({
                deviceId: data.deviceId,
                userId: user.id,
                name: data.name,
                deviceType: data.deviceType || 'android_tv',
                platform: data.platform || 'android',
                appVersion: data.appVersion || '',
                capabilities: data.capabilities,
                ip: clientIp
            });
            if (!dev) return true;
            dev.ws = ws;
            wsToDeviceId.set(ws, dev.deviceId);
            if (data.issuePairingPin !== false && (dev.deviceType.includes('tv') || !dev.pairingPin)) {
                issuePairingPinForDevice(dev, { forceNew: Boolean(data.forceNewPin) });
            }

            // 未配信の待機コマンドがあれば即時送信
            const pending = Array.isArray(dev.pendingCmds) ? dev.pendingCmds.splice(0, dev.pendingCmds.length) : [];
            ws.send(JSON.stringify({
                type: 'device_registered',
                device: sanitizeDeviceSummary(dev, { includePairingPin: true })
            }));
            for (const c of pending) {
                if ((Date.now() - c.ts) <= PENDING_CMD_TTL_MS) {
                    try { ws.send(JSON.stringify(c)); } catch (e) {}
                }
            }
            notifyDeviceSubscribers(dev, {
                type: 'tv_state_update',
                deviceId: dev.deviceId,
                device: sanitizeDeviceSummary(dev)
            });
            return true;
        }

        if (type === 'device_unregister') {
            const devId = wsToDeviceId.get(ws) || String(data.deviceId || '').trim();
            const dev = devices.get(devId);
            if (dev && (dev.ws === ws || (user && Number(dev.userId) === Number(user.id)))) {
                if (dev.pairingPin) pairingPinIndex.delete(dev.pairingPin);
                wsToDeviceId.delete(ws);
                dev.ws = null;
                notifyDeviceSubscribers(dev, {
                    type: 'tv_state_update',
                    deviceId: dev.deviceId,
                    device: sanitizeDeviceSummary(dev)
                });
                devices.delete(devId);
                if (db && (dev.deviceType || '').startsWith('web_')) {
                    db.run('DELETE FROM user_devices WHERE id = ?', [devId], () => {});
                }
            }
            return true;
        }

        if (type === 'device_ping') {
            const devId = wsToDeviceId.get(ws) || String(data.deviceId || '').trim();
            const dev = devices.get(devId);
            if (dev && dev.ws === ws) {
                dev.lastSeenAt = Date.now();
                if (dev.pairingPin && pairingPinIndex.get(dev.pairingPin) === dev.deviceId) {
                    dev.pairingPinExp = Date.now() + PAIRING_TTL_MS;
                } else if (dev.deviceType && dev.deviceType.includes('tv')) {
                    issuePairingPinForDevice(dev);
                }
                try {
                    ws.send(JSON.stringify({
                        type: 'device_pong',
                        deviceId: dev.deviceId,
                        pairingPin: dev.pairingPin || undefined,
                        pairingPinExpiresAt: dev.pairingPinExp || undefined
                    }));
                } catch (e) {}
            }
            return true;
        }

        if (type === 'device_state') {
            const devId = wsToDeviceId.get(ws) || String(data.deviceId || '').trim();
            const dev = devices.get(devId);
            if (!dev) return true;
            if (!user && dev.ws !== ws) return true;
            if (user && dev.userId > 0 && Number(dev.userId) !== Number(user.id)) return true;

            dev.lastSeenAt = Date.now();
            if (dev.ws === ws && dev.pairingPin && pairingPinIndex.get(dev.pairingPin) === dev.deviceId) {
                dev.pairingPinExp = Date.now() + PAIRING_TTL_MS;
            }
            const s = (data.state && typeof data.state === 'object') ? data.state : data;
            dev.state = {
                videoId: s.videoId ? String(s.videoId).slice(0, 64) : '',
                title: s.title ? String(s.title).slice(0, 200) : '',
                thumbnail: s.thumbnail ? String(s.thumbnail).slice(0, 128) : '',
                playing: Boolean(s.playing),
                currentTime: Math.max(0, Number(s.currentTime) || 0),
                duration: Math.max(0, Number(s.duration) || 0),
                playbackRate: Number(s.playbackRate) || 1,
                volume: s.volume !== undefined ? Math.max(0, Math.min(1, Number(s.volume))) : 1,
                muted: Boolean(s.muted),
                subtitleEnabled: Boolean(s.subtitleEnabled),
                subtitleLang: s.subtitleLang ? String(s.subtitleLang).slice(0, 24) : '',
                quality: s.quality ? String(s.quality).slice(0, 24) : 'auto',
                listId: s.listId ? String(s.listId).slice(0, 64) : '',
                season: Number(s.season) || 1,
                screen: s.screen ? String(s.screen).slice(0, 48) : 'home',
                updatedAt: Date.now()
            };
            if (Array.isArray(data.queue)) {
                dev.queue = data.queue.slice(0, 50);
            }
            notifyDeviceSubscribers(dev, {
                type: 'tv_state_update',
                deviceId: dev.deviceId,
                device: sanitizeDeviceSummary(dev)
            });
            return true;
        }

        if (type === 'tv_subscribe') {
            const targetId = String(data.targetDeviceId || '').trim();
            const dev = devices.get(targetId);
            if (!dev) {
                ws.send(JSON.stringify({ type: 'tv_error', error: '対象のテレビが見つかりません', targetDeviceId: targetId }));
                return true;
            }
            if (!canControlDevice({ dev, user, remoteGrantToken: data.remoteToken || '' })) {
                ws.send(JSON.stringify({ type: 'tv_error', error: 'テレビの閲覧・操作権限がありません' }));
                return true;
            }
            dev.subscribers.add(ws);
            if (!wsSubscriptions.has(ws)) wsSubscriptions.set(ws, new Set());
            wsSubscriptions.get(ws).add(targetId);
            ws.send(JSON.stringify({
                type: 'tv_state_update',
                deviceId: dev.deviceId,
                device: sanitizeDeviceSummary(dev)
            }));
            return true;
        }

        if (type === 'tv_unsubscribe') {
            const targetId = String(data.targetDeviceId || '').trim();
            const dev = devices.get(targetId);
            if (dev) dev.subscribers.delete(ws);
            const set = wsSubscriptions.get(ws);
            if (set) set.delete(targetId);
            return true;
        }

        if (type === 'tv_command') {
            const targetId = String(data.targetDeviceId || '').trim();
            const dev = devices.get(targetId);
            if (!dev) {
                ws.send(JSON.stringify({ type: 'tv_error', error: '対象のテレビはオフラインです', targetDeviceId: targetId }));
                return true;
            }
            if (!canControlDevice({ dev, user, remoteGrantToken: data.remoteToken || '' })) {
                ws.send(JSON.stringify({ type: 'tv_error', error: 'このテレビを操作する権限がありません' }));
                return true;
            }
            const action = String(data.action || '').trim().slice(0, 48);
            if (!action) return true;

            if (action === 'cast_play' && data.payload && data.payload.videoId) {
                try {
                    const enriched = await enrichVideoCastPayload(String(data.payload.videoId), user, data.payload);
                    const resSend = dispatchCommandToDevice(dev, {
                        action: 'cast_play',
                        fromName: (user && (user.display_name || user.username)) || 'リモコン',
                        payload: enriched
                    });
                    ws.send(JSON.stringify({ type: 'tv_command_ack', action, ...resSend }));
                } catch (e) {
                    ws.send(JSON.stringify({ type: 'tv_error', error: e.message }));
                }
                return true;
            }

            const resSend = dispatchCommandToDevice(dev, {
                action,
                value: data.value !== undefined ? data.value : null,
                fromName: (user && (user.display_name || user.username)) || 'リモコン'
            });
            ws.send(JSON.stringify({ type: 'tv_command_ack', action, ...resSend }));
            return true;
        }

        return false;
    }

    function handleWsClose(ws) {
        const devId = wsToDeviceId.get(ws);
        if (devId) {
            wsToDeviceId.delete(ws);
            const dev = devices.get(devId);
            if (dev && dev.ws === ws) {
                dev.ws = null;
                dev.lastSeenAt = Date.now();
                notifyDeviceSubscribers(dev, {
                    type: 'tv_state_update',
                    deviceId: dev.deviceId,
                    device: sanitizeDeviceSummary(dev)
                });
            }
        }
        const subs = wsSubscriptions.get(ws);
        if (subs) {
            for (const tid of subs) {
                const dev = devices.get(tid);
                if (dev) dev.subscribers.delete(ws);
            }
            wsSubscriptions.delete(ws);
        }
    }

    return {
        mountRoutes,
        handleWsMessage,
        handleWsClose,
        getStats: () => ({
            registeredCached: devices.size,
            onlineDevices: Array.from(devices.values()).filter(d => d.ws && d.ws.readyState === 1).length
        })
    };
}

module.exports = { createTvLinkManager };
