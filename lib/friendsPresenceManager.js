'use strict';

const crypto = require('crypto');

function makeShortCode(len = 8) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
    return 'SC-' + out.slice(0, 4) + '-' + out.slice(4);
}

function makeId(prefix, len = 8) {
    return `${prefix}_${crypto.randomBytes(len).toString('base64url').slice(0, len + 2)}`;
}

function createFriendsPresenceManager({ db, requireAuth, isSafeId, onReserveWatchPartyRoom = null, getWatchPartyRoomParticipants = null }) {
    // userId(Number) -> Set<Number> of accepted friend userIds
    const friendPairsCache = new Map();
    // ws -> { ws, userId, username, displayName, icon, deviceId, deviceName, platform, activity, connectedAt, lastSeenAt }
    const wsPresence = new Map();
    // `${userId}:${deviceId}` -> { userId, username, displayName, icon, deviceId, deviceName, platform, activity, lastSeenAt }
    const restPresence = new Map();
    // inviteId -> { inviteId, roomId, videoId, videoTitle, fromUserId, fromName, fromIcon, targetUserId, createdAt, expiresAt }
    const pendingInvites = new Map();
    // `${userId}:${deviceId}` -> [{ autoJoinId, roomId, videoId, videoTitle, fromDeviceName, hostName, expiresAt }]
    const pendingAutoJoins = new Map();

    const REST_PRESENCE_TTL_MS = 45 * 1000;
    const INVITE_TTL_MS = 90 * 1000;
    const AUTO_JOIN_TTL_MS = 30 * 1000;

    function addFriendPairToCache(a, b) {
        const ua = Number(a), ub = Number(b);
        if (!ua || !ub || ua === ub) return;
        if (!friendPairsCache.has(ua)) friendPairsCache.set(ua, new Set());
        if (!friendPairsCache.has(ub)) friendPairsCache.set(ub, new Set());
        friendPairsCache.get(ua).add(ub);
        friendPairsCache.get(ub).add(ua);
    }

    function removeFriendPairFromCache(a, b) {
        const ua = Number(a), ub = Number(b);
        if (friendPairsCache.has(ua)) friendPairsCache.get(ua).delete(ub);
        if (friendPairsCache.has(ub)) friendPairsCache.get(ub).delete(ua);
    }

    function areUsersFriendsSync(uidA, uidB) {
        const a = Number(uidA), b = Number(uidB);
        if (!a || !b) return false;
        if (a === b) return true;
        const set = friendPairsCache.get(a);
        return Boolean(set && set.has(b));
    }

    function reloadFriendsCache() {
        db.all("SELECT requester_id, addressee_id FROM friendships WHERE status = 'accepted'", [], (err, rows) => {
            if (err || !Array.isArray(rows)) return;
            friendPairsCache.clear();
            for (const r of rows) addFriendPairToCache(r.requester_id, r.addressee_id);
        });
    }

    function initSchema() {
        if (db.isMySQL) {
            db.run("ALTER TABLE users ADD COLUMN friend_code VARCHAR(32) DEFAULT ''", () => {});
            db.run("ALTER TABLE users ADD COLUMN allow_friend_watch_party TINYINT DEFAULT 1", () => {});
            db.run("ALTER TABLE users ADD COLUMN show_online_status TINYINT DEFAULT 1", () => {});
            db.run("ALTER TABLE users ADD COLUMN allow_friend_requests TINYINT DEFAULT 1", () => {});
            db.run(`
                CREATE TABLE IF NOT EXISTS friendships (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    requester_id INT NOT NULL,
                    addressee_id INT NOT NULL,
                    status VARCHAR(24) NOT NULL DEFAULT 'pending',
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE KEY uq_friendships_pair (requester_id, addressee_id),
                    INDEX idx_friendships_req (requester_id, status),
                    INDEX idx_friendships_addr (addressee_id, status)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `, () => reloadFriendsCache());
            return;
        }
        db.run("ALTER TABLE users ADD COLUMN friend_code VARCHAR(32) DEFAULT ''", () => {});
        db.run("ALTER TABLE users ADD COLUMN allow_friend_watch_party INTEGER DEFAULT 1", () => {});
        db.run("ALTER TABLE users ADD COLUMN show_online_status INTEGER DEFAULT 1", () => {});
        db.run("ALTER TABLE users ADD COLUMN allow_friend_requests INTEGER DEFAULT 1", () => {});
        db.run(`
            CREATE TABLE IF NOT EXISTS friendships (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                requester_id INTEGER NOT NULL,
                addressee_id INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(requester_id, addressee_id)
            )
        `, () => {
            db.run("CREATE INDEX IF NOT EXISTS idx_friendships_req ON friendships(requester_id, status)", () => {});
            db.run("CREATE INDEX IF NOT EXISTS idx_friendships_addr ON friendships(addressee_id, status)", () => {});
            reloadFriendsCache();
        });
    }

    function ensureUserFriendCode(userId) {
        return new Promise((resolve) => {
            db.get("SELECT id, friend_code FROM users WHERE id = ?", [userId], (err, row) => {
                if (row && row.friend_code && String(row.friend_code).trim()) {
                    return resolve(String(row.friend_code).trim());
                }
                const code = makeShortCode(8);
                db.run("UPDATE users SET friend_code = ? WHERE id = ?", [code, userId], () => resolve(code));
            });
        });
    }

    function getUserPrivacyRow(userId) {
        return new Promise((resolve) => {
            db.get(
                "SELECT id, username, display_name, icon, friend_code, COALESCE(allow_friend_watch_party, 1) as allow_friend_watch_party, COALESCE(show_online_status, 1) as show_online_status, COALESCE(allow_friend_requests, 1) as allow_friend_requests FROM users WHERE id = ?",
                [userId],
                (_e, row) => resolve(row || null)
            );
        });
    }

    function cleanupExpired() {
        const now = Date.now();
        for (const [k, v] of restPresence.entries()) {
            if (now - v.lastSeenAt > REST_PRESENCE_TTL_MS) restPresence.delete(k);
        }
        for (const [id, inv] of pendingInvites.entries()) {
            if (now > inv.expiresAt) pendingInvites.delete(id);
        }
        for (const [k, list] of pendingAutoJoins.entries()) {
            const alive = list.filter(x => now <= x.expiresAt);
            if (alive.length > 0) pendingAutoJoins.set(k, alive);
            else pendingAutoJoins.delete(k);
        }
    }

    setInterval(cleanupExpired, 15000).unref();

    function getOnlineDevicesForUser(userId, excludeDeviceId = '') {
        cleanupExpired();
        const uid = Number(userId);
        const byDevice = new Map();
        const now = Date.now();

        for (const rec of restPresence.values()) {
            if (rec.userId !== uid) continue;
            if (now - rec.lastSeenAt > REST_PRESENCE_TTL_MS) continue;
            byDevice.set(rec.deviceId, {
                deviceId: rec.deviceId,
                deviceName: rec.deviceName,
                platform: rec.platform,
                activity: rec.activity || { type: 'idle', videoId: '', videoTitle: '' },
                lastSeenAt: rec.lastSeenAt,
                wsConnected: false
            });
        }
        for (const rec of wsPresence.values()) {
            if (rec.userId !== uid) continue;
            if (!rec.ws || rec.ws.readyState !== 1) continue;
            byDevice.set(rec.deviceId, {
                deviceId: rec.deviceId,
                deviceName: rec.deviceName,
                platform: rec.platform,
                activity: rec.activity || { type: 'idle', videoId: '', videoTitle: '' },
                lastSeenAt: rec.lastSeenAt,
                wsConnected: true
            });
        }

        const out = [];
        for (const d of byDevice.values()) {
            if (excludeDeviceId && d.deviceId === excludeDeviceId) continue;
            out.push(d);
        }
        out.sort((a, b) => (b.wsConnected - a.wsConnected) || (b.lastSeenAt - a.lastSeenAt));
        return out;
    }

    function sendToUserWs(userId, payloadObj, filterDeviceId = '') {
        const uid = Number(userId);
        const raw = JSON.stringify(payloadObj);
        let sentCount = 0;
        for (const rec of wsPresence.values()) {
            if (rec.userId !== uid) continue;
            if (filterDeviceId && rec.deviceId !== filterDeviceId) continue;
            if (rec.ws && rec.ws.readyState === 1) {
                try {
                    rec.ws.send(raw);
                    sentCount++;
                } catch {}
            }
        }
        return sentCount;
    }

    function getPendingInvitesForUser(userId) {
        cleanupExpired();
        const uid = Number(userId);
        const list = [];
        for (const inv of pendingInvites.values()) {
            if (inv.targetUserId === uid) list.push(inv);
        }
        return list;
    }

    function consumeAutoJoinsForDevice(userId, deviceId) {
        cleanupExpired();
        const key = `${Number(userId)}:${String(deviceId || '').trim()}`;
        const list = pendingAutoJoins.get(key) || [];
        if (list.length > 0) pendingAutoJoins.delete(key);
        return list;
    }

    function normalizePlatform(raw) {
        const s = String(raw || '').toLowerCase();
        if (s.includes('android_tv') || s === 'tv') return 'android_tv';
        if (s.includes('android')) return 'android';
        if (s.includes('win')) return 'windows';
        if (s.includes('ipad') || s.includes('ios')) return 'ipad';
        return 'web';
    }

    function defaultDeviceName(platform) {
        switch (platform) {
            case 'android_tv': return 'Android TV';
            case 'android': return 'Android アプリ';
            case 'windows': return 'Windows アプリ';
            case 'ipad': return 'iPad / iOS';
            default: return 'Web ブラウザ';
        }
    }

    function sanitizeActivity(act) {
        if (!act || typeof act !== 'object') return { type: 'idle', videoId: '', videoTitle: '' };
        const type = ['idle', 'watching', 'live', 'watchparty'].includes(act.type) ? act.type : 'idle';
        return {
            type,
            videoId: String(act.videoId || '').slice(0, 64),
            videoTitle: String(act.videoTitle || '').slice(0, 120)
        };
    }

    async function handleInviteCreation({ senderUser, body }) {
        const targetType = String(body.targetType || 'own_device');
        const videoId = String(body.videoId || '').trim();
        const videoTitle = String(body.videoTitle || '').trim().slice(0, 140);
        if (!videoId || (isSafeId && !isSafeId(videoId))) {
            return { ok: false, status: 400, error: '有効な動画 ID が必要です' };
        }
        let roomId = String(body.roomId || '').trim().slice(0, 40);
        if (!roomId || (isSafeId && !isSafeId(roomId))) {
            roomId = makeId('wp', 6);
        }
        const fromDeviceName = String(body.fromDeviceName || '').trim().slice(0, 60) || 'StreamCast';
        const hostName = String(senderUser.display_name || senderUser.username || 'ホスト').slice(0, 40);
        const creatorDeviceId = String(body.fromDeviceId || '').trim().slice(0, 80);

        // 招待送信より先にルームの作成者（初回オーナー権限）をサーバー側で予約する
        if (typeof onReserveWatchPartyRoom === 'function') {
            try {
                onReserveWatchPartyRoom({
                    roomId,
                    ownerUserId: Number(senderUser.id) || 0,
                    ownerDeviceId: creatorDeviceId,
                    ownerName: hostName,
                    videoId
                });
            } catch {}
        }

        // 1. 同一アカウントの自分のオンライン端末へ即時開始 (QR不要・承認不要)
        if (targetType === 'own_device') {
            const targetDeviceId = String(body.targetDeviceId || '').trim().slice(0, 80);
            const excludeDeviceId = String(body.fromDeviceId || '').trim().slice(0, 80);
            const ownDevices = getOnlineDevicesForUser(senderUser.id, excludeDeviceId);
            const targets = targetDeviceId === 'all'
                ? ownDevices
                : ownDevices.filter(d => d.deviceId === targetDeviceId);

            if (!targets.length) {
                return { ok: false, status: 404, error: '対象のオンライン端末が見つかりません（アプリやブラウザを開いた状態で再度お試しください）' };
            }

            const now = Date.now();
            const payload = {
                type: 'wp_auto_join',
                autoJoinId: makeId('wpaj', 6),
                roomId,
                videoId,
                videoTitle,
                fromDeviceName,
                hostName,
                serverNowMs: now
            };

            let deliveredWs = 0;
            for (const dev of targets) {
                const key = `${Number(senderUser.id)}:${dev.deviceId}`;
                const sent = sendToUserWs(senderUser.id, payload, dev.deviceId);
                deliveredWs += sent;
                if (sent === 0) {
                    const arr = pendingAutoJoins.get(key) || [];
                    arr.push({ ...payload, expiresAt: now + AUTO_JOIN_TTL_MS });
                    pendingAutoJoins.set(key, arr.slice(-5));
                }
            }
            return {
                ok: true,
                status: 200,
                roomId,
                videoId,
                videoTitle,
                targetType: 'own_device',
                targetCount: targets.length,
                deliveredWs,
                message: `${targets.map(t => t.deviceName).join('・')} でウォッチパーティを自動開始しました`
            };
        }

        // 2. フレンドへのウォッチパーティ招待 (双方の許可設定チェック + 相手の承認必須)
        if (targetType === 'friend') {
            const targetUserId = parseInt(body.targetUserId, 10);
            if (!targetUserId || targetUserId === Number(senderUser.id)) {
                return { ok: false, status: 400, error: '招待するフレンドを指定してください' };
            }
            if (!areUsersFriendsSync(senderUser.id, targetUserId)) {
                return { ok: false, status: 403, error: 'フレンド登録されているユーザーのみ招待できます' };
            }
            const [senderRow, targetRow] = await Promise.all([
                getUserPrivacyRow(senderUser.id),
                getUserPrivacyRow(targetUserId)
            ]);
            if (!senderRow || !targetRow) {
                return { ok: false, status: 404, error: 'ユーザーが見つかりません' };
            }
            if (Number(senderRow.allow_friend_watch_party) !== 1) {
                return { ok: false, status: 403, error: '自分の「フレンドとウォッチパーティ」設定がオフになっています' };
            }
            if (Number(targetRow.allow_friend_watch_party) !== 1) {
                return { ok: false, status: 403, error: `${targetRow.display_name || targetRow.username} さんはフレンドとのウォッチパーティをオフにしています` };
            }

            const now = Date.now();
            const inviteId = makeId('wpi', 8);
            const invite = {
                inviteId,
                roomId,
                videoId,
                videoTitle,
                fromUserId: Number(senderUser.id),
                fromName: hostName,
                fromIcon: senderRow.icon || '',
                targetUserId,
                createdAt: now,
                expiresAt: now + INVITE_TTL_MS
            };
            pendingInvites.set(inviteId, invite);
            const deliveredWs = sendToUserWs(targetUserId, { type: 'wp_invite_received', invite });
            return {
                ok: true,
                status: 200,
                inviteId,
                roomId,
                videoId,
                videoTitle,
                targetType: 'friend',
                deliveredWs,
                message: `${targetRow.display_name || targetRow.username} さんへウォッチパーティの招待を送信しました（相手の承認待ち）`
            };
        }

        return { ok: false, status: 400, error: '不正な招待種別です' };
    }

    async function handleInviteRespond({ responderUser, inviteId, accept }) {
        cleanupExpired();
        const inv = pendingInvites.get(String(inviteId || '').trim());
        if (!inv) {
            return { ok: false, status: 404, error: 'この招待は期限切れか既に応答済みです' };
        }
        if (Number(inv.targetUserId) !== Number(responderUser.id)) {
            return { ok: false, status: 403, error: 'この招待に応答する権限がありません' };
        }
        pendingInvites.delete(inv.inviteId);
        const responderName = String(responderUser.display_name || responderUser.username || 'フレンド').slice(0, 40);
        // 応答者の他端末に出ている招待ポップアップも即座に閉じる
        sendToUserWs(responderUser.id, { type: 'wp_invite_resolved', inviteId: inv.inviteId, accepted: Boolean(accept) });
        // 招待元へ結果をリアルタイム通知
        sendToUserWs(inv.fromUserId, {
            type: 'wp_invite_result',
            inviteId: inv.inviteId,
            accepted: Boolean(accept),
            responderUserId: Number(responderUser.id),
            responderName,
            roomId: inv.roomId,
            videoId: inv.videoId,
            videoTitle: inv.videoTitle
        });
        return {
            ok: true,
            status: 200,
            accepted: Boolean(accept),
            roomId: inv.roomId,
            videoId: inv.videoId,
            videoTitle: inv.videoTitle
        };
    }

    async function handleWsMessage(ws, data, currentUser) {
        if (!data || typeof data !== 'object') return false;
        const type = data.type;
        if (!['presence_hello', 'presence_update', 'wp_invite_send', 'wp_invite_respond'].includes(type)) {
            return false;
        }
        if (!currentUser || !currentUser.id) {
            try { ws.send(JSON.stringify({ type: 'presence_error', error: '認証が必要です' })); } catch {}
            return true;
        }
        const uid = Number(currentUser.id);

        if (type === 'presence_hello' || type === 'presence_update') {
            const platform = normalizePlatform(data.platform);
            const existing = wsPresence.get(ws);
            const deviceId = String(data.deviceId || (existing && existing.deviceId) || makeId('dev', 6)).trim().slice(0, 80);
            const deviceName = String(data.deviceName || (existing && existing.deviceName) || defaultDeviceName(platform)).trim().slice(0, 60);
            const activity = sanitizeActivity(data.activity);
            const now = Date.now();
            wsPresence.set(ws, {
                ws,
                userId: uid,
                username: currentUser.username || '',
                displayName: currentUser.display_name || currentUser.username || '',
                icon: currentUser.icon || '',
                deviceId,
                deviceName,
                platform,
                activity,
                connectedAt: existing ? existing.connectedAt : now,
                lastSeenAt: now
            });
            if (type === 'presence_hello') {
                const invites = getPendingInvitesForUser(uid);
                const autoJoins = consumeAutoJoinsForDevice(uid, deviceId);
                try {
                    ws.send(JSON.stringify({
                        type: 'presence_ack',
                        deviceId,
                        pendingInvites: invites,
                        pendingAutoJoins: autoJoins
                    }));
                } catch {}
            }
            return true;
        }

        if (type === 'wp_invite_send') {
            const r = await handleInviteCreation({ senderUser: currentUser, body: data });
            try { ws.send(JSON.stringify({ type: 'wp_invite_sent', ...r })); } catch {}
            return true;
        }

        if (type === 'wp_invite_respond') {
            const r = await handleInviteRespond({
                responderUser: currentUser,
                inviteId: data.inviteId,
                accept: Boolean(data.accept)
            });
            try { ws.send(JSON.stringify({ type: 'wp_invite_responded', ...r })); } catch {}
            return true;
        }

        return false;
    }

    function handleWsClose(ws) {
        wsPresence.delete(ws);
    }

    function mountRoutes(router) {
        // 1. フレンド一覧・申請・設定取得
        router.get('/api/friends', requireAuth, async (req, res) => {
            try {
                const uid = Number(req.user.id);
                const [myCode, myRow, rows] = await Promise.all([
                    ensureUserFriendCode(uid),
                    getUserPrivacyRow(uid),
                    new Promise((resolve) => {
                        db.all(`
                            SELECT f.id as friendship_id, f.requester_id, f.addressee_id, f.status, f.created_at, f.updated_at,
                                   u.id as other_id, u.username, u.display_name, u.icon, u.friend_code,
                                   COALESCE(u.allow_friend_watch_party, 1) as allow_friend_watch_party,
                                   COALESCE(u.show_online_status, 1) as show_online_status
                            FROM friendships f
                            JOIN users u ON u.id = (CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END)
                            WHERE f.requester_id = ? OR f.addressee_id = ?
                            ORDER BY f.updated_at DESC, f.id DESC
                        `, [uid, uid, uid], (e, list) => resolve(e || !list ? [] : list));
                    })
                ]);

                const friends = [];
                const incoming = [];
                const outgoing = [];

                for (const r of rows) {
                    const base = {
                        friendshipId: r.friendship_id,
                        userId: Number(r.other_id),
                        username: r.username,
                        displayName: r.display_name || r.username,
                        icon: r.icon || '',
                        iconUrl: r.icon ? `/video/uploads/users/${encodeURIComponent(r.icon)}` : '',
                        createdAt: r.created_at
                    };
                    if (r.status === 'accepted') {
                        const showOnline = Number(r.show_online_status) === 1;
                        const devices = showOnline ? getOnlineDevicesForUser(r.other_id) : [];
                        const isOnline = showOnline && devices.length > 0;
                        const watchingDev = devices.find(d => d.activity && d.activity.type !== 'idle');
                        friends.push({
                            ...base,
                            online: isOnline,
                            showOnlineStatus: showOnline,
                            allowFriendWatchParty: Number(r.allow_friend_watch_party) === 1,
                            deviceCount: devices.length,
                            activity: watchingDev ? watchingDev.activity : (devices[0] ? devices[0].activity : null)
                        });
                    } else if (r.status === 'pending') {
                        if (Number(r.addressee_id) === uid) incoming.push(base);
                        else outgoing.push(base);
                    }
                }
                friends.sort((a, b) => (Number(b.online) - Number(a.online)) || a.displayName.localeCompare(b.displayName, 'ja'));

                res.json({
                    myFriendCode: myCode,
                    settings: {
                        allow_friend_watch_party: myRow ? Number(myRow.allow_friend_watch_party) === 1 : true,
                        show_online_status: myRow ? Number(myRow.show_online_status) === 1 : true,
                        allow_friend_requests: myRow ? Number(myRow.allow_friend_requests) === 1 : true
                    },
                    friends,
                    incoming,
                    outgoing
                });
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });

        // 2. フレンド追加用のユーザー検索 (ユーザー名 / 表示名 / フレンドコード)
        router.get('/api/friends/search', requireAuth, async (req, res) => {
            const uid = Number(req.user.id);
            const rawQ = String(req.query.q || '').trim();
            if (!rawQ) return res.json([]);
            const like = `%${rawQ}%`;
            const normCode = rawQ.toUpperCase();

            const [users, rels] = await Promise.all([
                new Promise((resolve) => {
                    db.all(
                        "SELECT id, username, display_name, icon, friend_code, COALESCE(allow_friend_requests, 1) as allow_friend_requests FROM users WHERE id != ? AND (username LIKE ? OR display_name LIKE ? OR UPPER(friend_code) = ?) ORDER BY display_name ASC LIMIT 20",
                        [uid, like, like, normCode],
                        (e, list) => resolve(e || !list ? [] : list)
                    );
                }),
                new Promise((resolve) => {
                    db.all(
                        "SELECT id, requester_id, addressee_id, status FROM friendships WHERE requester_id = ? OR addressee_id = ?",
                        [uid, uid],
                        (e, list) => resolve(e || !list ? [] : list)
                    );
                })
            ]);

            const relMap = new Map();
            for (const r of rels) {
                const other = Number(r.requester_id) === uid ? Number(r.addressee_id) : Number(r.requester_id);
                const dir = Number(r.requester_id) === uid ? 'outgoing' : 'incoming';
                relMap.set(other, { friendshipId: r.id, status: r.status, direction: dir });
            }

            res.json(users.map(u => {
                const rel = relMap.get(Number(u.id)) || null;
                return {
                    userId: Number(u.id),
                    username: u.username,
                    displayName: u.display_name || u.username,
                    icon: u.icon || '',
                    iconUrl: u.icon ? `/video/uploads/users/${encodeURIComponent(u.icon)}` : '',
                    allowFriendRequests: Number(u.allow_friend_requests) === 1,
                    relation: rel ? (rel.status === 'accepted' ? 'friend' : rel.direction) : 'none',
                    friendshipId: rel ? rel.friendshipId : null
                };
            }));
        });

        // 3. フレンド申請送信 (targetUserId または username / friendCode)
        router.post('/api/friends/request', requireAuth, async (req, res) => {
            const uid = Number(req.user.id);
            const body = req.body || {};
            let target = null;
            if (body.targetUserId) {
                target = await getUserPrivacyRow(parseInt(body.targetUserId, 10));
            } else if (body.query) {
                const q = String(body.query).trim();
                target = await new Promise((resolve) => {
                    db.get(
                        "SELECT id, username, display_name, icon, friend_code, COALESCE(allow_friend_requests, 1) as allow_friend_requests FROM users WHERE LOWER(username) = LOWER(?) OR UPPER(friend_code) = UPPER(?) LIMIT 1",
                        [q, q],
                        (_e, row) => resolve(row || null)
                    );
                });
            }
            if (!target) return res.status(404).json({ error: 'ユーザーが見つかりませんでした（ユーザー名またはフレンドコードを確認してください）' });
            if (Number(target.id) === uid) return res.status(400).json({ error: '自分自身にはフレンド申請できません' });

            const existing = await new Promise((resolve) => {
                db.get(
                    "SELECT * FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?) LIMIT 1",
                    [uid, target.id, target.id, uid],
                    (_e, row) => resolve(row || null)
                );
            });

            if (existing) {
                if (existing.status === 'accepted') {
                    return res.json({ ok: true, status: 'accepted', message: 'すでにフレンドです' });
                }
                if (Number(existing.requester_id) === Number(target.id) && existing.status === 'pending') {
                    // 相手から既に申請が来ていれば自動承認
                    db.run("UPDATE friendships SET status = 'accepted', updated_at = CURRENT_TIMESTAMP WHERE id = ?", [existing.id], () => {
                        addFriendPairToCache(uid, target.id);
                        sendToUserWs(target.id, { type: 'friend_accepted', byUserId: uid, byName: req.user.display_name || req.user.username });
                        res.json({ ok: true, status: 'accepted', message: `${target.display_name || target.username} さんとフレンドになりました！` });
                    });
                    return;
                }
                return res.json({ ok: true, status: 'pending', message: 'すでにフレンド申請を送信済みです' });
            }

            if (Number(target.allow_friend_requests) !== 1) {
                return res.status(403).json({ error: 'このユーザーはフレンド申請の受付をオフにしています' });
            }

            db.run(
                "INSERT INTO friendships (requester_id, addressee_id, status) VALUES (?, ?, 'pending')",
                [uid, target.id],
                function(err) {
                    if (err) return res.status(500).json({ error: 'フレンド申請の保存に失敗しました' });
                    sendToUserWs(target.id, {
                        type: 'friend_request_received',
                        friendshipId: this.lastID,
                        fromUserId: uid,
                        fromName: req.user.display_name || req.user.username
                    });
                    res.json({ ok: true, status: 'pending', friendshipId: this.lastID, message: `${target.display_name || target.username} さんへフレンド申請を送りました` });
                }
            );
        });

        // 4. フレンド申請承認 / 拒否 / 解除
        router.post('/api/friends/:id/accept', requireAuth, (req, res) => {
            const uid = Number(req.user.id);
            const fid = parseInt(req.params.id, 10);
            db.get("SELECT * FROM friendships WHERE id = ? AND addressee_id = ? AND status = 'pending'", [fid, uid], (err, row) => {
                if (err || !row) return res.status(404).json({ error: '該当するフレンド申請が見つかりません' });
                db.run("UPDATE friendships SET status = 'accepted', updated_at = CURRENT_TIMESTAMP WHERE id = ?", [fid], () => {
                    addFriendPairToCache(row.requester_id, row.addressee_id);
                    sendToUserWs(row.requester_id, {
                        type: 'friend_accepted',
                        byUserId: uid,
                        byName: req.user.display_name || req.user.username
                    });
                    res.json({ ok: true, message: 'フレンド申請を承認しました' });
                });
            });
        });

        router.post('/api/friends/:id/decline', requireAuth, (req, res) => {
            const uid = Number(req.user.id);
            const fid = parseInt(req.params.id, 10);
            db.run("DELETE FROM friendships WHERE id = ? AND (addressee_id = ? OR requester_id = ?) AND status = 'pending'", [fid, uid, uid], function() {
                res.json({ ok: true, message: '申請をキャンセル・辞退しました' });
            });
        });

        router.delete('/api/friends/:userId', requireAuth, (req, res) => {
            const uid = Number(req.user.id);
            const otherId = parseInt(req.params.userId, 10);
            db.run(
                "DELETE FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)",
                [uid, otherId, otherId, uid],
                () => {
                    removeFriendPairFromCache(uid, otherId);
                    res.json({ ok: true, message: 'フレンドを解除しました' });
                }
            );
        });

        // 5. フレンド & Watch Party プライバシー設定
        router.put('/api/friends/settings', requireAuth, (req, res) => {
            const uid = Number(req.user.id);
            const b = req.body || {};
            const allowWp = (b.allow_friend_watch_party === false || b.allow_friend_watch_party === 0 || b.allow_friend_watch_party === '0') ? 0 : 1;
            const showOnline = (b.show_online_status === false || b.show_online_status === 0 || b.show_online_status === '0') ? 0 : 1;
            const allowReq = (b.allow_friend_requests === false || b.allow_friend_requests === 0 || b.allow_friend_requests === '0') ? 0 : 1;
            db.run(
                "UPDATE users SET allow_friend_watch_party = ?, show_online_status = ?, allow_friend_requests = ? WHERE id = ?",
                [allowWp, showOnline, allowReq, uid],
                (err) => {
                    if (err) return res.status(500).json({ error: '設定の保存に失敗しました' });
                    res.json({
                        ok: true,
                        settings: {
                            allow_friend_watch_party: allowWp === 1,
                            show_online_status: showOnline === 1,
                            allow_friend_requests: allowReq === 1
                        }
                    });
                }
            );
        });

        // 6. オンライン端末 & フレンド一覧 (Watch Party 即時開始 / 招待ピッカー用)
        router.get('/api/presence/devices', requireAuth, async (req, res) => {
            try {
                const uid = Number(req.user.id);
                const excludeDeviceId = String(req.query.excludeDeviceId || '').trim();
                const reqRoomId = String(req.query.roomId || '').trim();
                const partyInfo = (typeof getWatchPartyRoomParticipants === 'function')
                    ? getWatchPartyRoomParticipants(reqRoomId, uid)
                    : null;
                const activeRoomId = partyInfo ? partyInfo.roomId : reqRoomId;
                const pendingUserIds = new Set();
                if (activeRoomId) {
                    const nowMs = Date.now();
                    for (const inv of pendingInvites.values()) {
                        if (inv && inv.expiresAt > nowMs && inv.roomId === activeRoomId) {
                            pendingUserIds.add(Number(inv.targetUserId));
                        }
                    }
                }

                const [myRow, friendRows] = await Promise.all([
                    getUserPrivacyRow(uid),
                    new Promise((resolve) => {
                        db.all(`
                            SELECT u.id, u.username, u.display_name, u.icon,
                                   COALESCE(u.allow_friend_watch_party, 1) as allow_friend_watch_party,
                                   COALESCE(u.show_online_status, 1) as show_online_status
                            FROM friendships f
                            JOIN users u ON u.id = (CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END)
                            WHERE (f.requester_id = ? OR f.addressee_id = ?) AND f.status = 'accepted'
                        `, [uid, uid, uid], (e, list) => resolve(e || !list ? [] : list));
                    })
                ]);

                const ownDevices = getOnlineDevicesForUser(uid, excludeDeviceId).map((dev) => {
                    const inParty = Boolean(partyInfo && partyInfo.deviceIds && partyInfo.deviceIds.has(String(dev.deviceId)));
                    const isPartyHost = Boolean(inParty && partyInfo && partyInfo.hostDeviceId === String(dev.deviceId));
                    return {
                        ...dev,
                        inParty,
                        isPartyHost,
                        canInvite: !inParty
                    };
                });
                const onlineFriends = [];
                const offlineFriends = [];
                const myAllowWp = myRow ? Number(myRow.allow_friend_watch_party) === 1 : true;

                for (const fr of friendRows) {
                    const fUid = Number(fr.id);
                    const showOnline = Number(fr.show_online_status) === 1;
                    const devs = showOnline ? getOnlineDevicesForUser(fUid) : [];
                    const isOnline = showOnline && devs.length > 0;
                    const friendAllowWp = Number(fr.allow_friend_watch_party) === 1;
                    const inParty = Boolean(partyInfo && partyInfo.userIds && partyInfo.userIds.has(fUid));
                    const isPartyHost = Boolean(inParty && partyInfo && Number(partyInfo.hostUserId) === fUid);
                    const invitePending = !inParty && pendingUserIds.has(fUid);
                    const item = {
                        userId: fUid,
                        username: fr.username,
                        displayName: fr.display_name || fr.username,
                        icon: fr.icon || '',
                        iconUrl: fr.icon ? `/video/uploads/users/${encodeURIComponent(fr.icon)}` : '',
                        online: isOnline,
                        showOnlineStatus: showOnline,
                        allowFriendWatchParty: friendAllowWp,
                        inParty,
                        isPartyHost,
                        invitePending,
                        canInvite: !inParty && !invitePending && myAllowWp && friendAllowWp,
                        deviceCount: devs.length,
                        activity: devs.find(d => d.activity && d.activity.type !== 'idle')?.activity || null
                    };
                    if (isOnline || inParty) onlineFriends.push(item);
                    else offlineFriends.push(item);
                }

                res.json({
                    activeRoomId: activeRoomId || '',
                    ownDevices,
                    onlineFriends,
                    offlineFriends,
                    mySettings: {
                        allow_friend_watch_party: myAllowWp,
                        show_online_status: myRow ? Number(myRow.show_online_status) === 1 : true,
                        allow_friend_requests: myRow ? Number(myRow.allow_friend_requests) === 1 : true
                    }
                });
            } catch (e) {
                res.status(500).json({ error: e.message });
            }
        });

        // 7. REST Presence Heartbeat (WS未接続端末やバックグラウンドフォールバック用)
        router.post('/api/presence/heartbeat', requireAuth, (req, res) => {
            const uid = Number(req.user.id);
            const b = req.body || {};
            const platform = normalizePlatform(b.platform);
            const deviceId = String(b.deviceId || '').trim().slice(0, 80);
            if (!deviceId) return res.status(400).json({ error: 'deviceId required' });
            const deviceName = String(b.deviceName || defaultDeviceName(platform)).trim().slice(0, 60);
            restPresence.set(`${uid}:${deviceId}`, {
                userId: uid,
                username: req.user.username || '',
                displayName: req.user.display_name || req.user.username || '',
                icon: req.user.icon || '',
                deviceId,
                deviceName,
                platform,
                activity: sanitizeActivity(b.activity),
                lastSeenAt: Date.now()
            });
            res.json({
                ok: true,
                invites: getPendingInvitesForUser(uid),
                autoJoins: consumeAutoJoinsForDevice(uid, deviceId)
            });
        });

        // 8. Watch Party 招待 / 同一アカウント端末即時起動 API
        router.post('/api/watch-party/invite', requireAuth, async (req, res) => {
            const r = await handleInviteCreation({ senderUser: req.user, body: req.body || {} });
            res.status(r.status || (r.ok ? 200 : 400)).json(r);
        });

        // 9. 保留中の Watch Party 招待 / 自動参加キュー取得
        router.get('/api/watch-party/invites/pending', requireAuth, (req, res) => {
            const uid = Number(req.user.id);
            const deviceId = String(req.query.deviceId || '').trim();
            res.json({
                invites: getPendingInvitesForUser(uid),
                autoJoins: deviceId ? consumeAutoJoinsForDevice(uid, deviceId) : []
            });
        });

        // 10. フレンドからの Watch Party 招待への承認 / 辞退
        router.post('/api/watch-party/invites/:inviteId/respond', requireAuth, async (req, res) => {
            const r = await handleInviteRespond({
                responderUser: req.user,
                inviteId: req.params.inviteId,
                accept: Boolean(req.body && req.body.accept)
            });
            res.status(r.status || (r.ok ? 200 : 400)).json(r);
        });
    }

    return {
        initSchema,
        reloadFriendsCache,
        areUsersFriendsSync,
        handleWsMessage,
        handleWsClose,
        mountRoutes,
        getOnlineDevicesForUser
    };
}

module.exports = { createFriendsPresenceManager };
