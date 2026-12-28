// 同一アカウント・同一動画の複数端末／複数タブ同時再生時の視聴プログレス干渉防止マネージャー
// ・各端末の進捗は device_video_progress に独立保存し、別端末の上書きで再生位置が行ったり来たりするのを完全防止
// ・同時再生が起きていない通常利用時は profile_video_progress による端末間引き継ぎを維持
const crypto = require('crypto');

const ACTIVE_WRITER_TTL_MS = 35 * 1000; // 35秒以内に進捗送信している端末をアクティブ同時再生中とみなす

function sanitizeId(raw, maxLen = 64) {
    return String(raw || '').trim().replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, maxLen);
}

function resolveClientProgressIdentity(req) {
    const headers = (req && req.headers) || {};
    const body = (req && req.body) || {};
    const query = (req && req.query) || {};
    const deviceId = sanitizeId(headers['x-sc-device-id'] || body.deviceId || query.deviceId || '', 64);
    const sessionId = sanitizeId(headers['x-sc-session-id'] || body.sessionId || query.sessionId || '', 48);
    const ip = String((req && (req.ip || (req.socket && req.socket.remoteAddress))) || '').trim().replace(/^::ffff:/i, '');
    const ua = String(headers['user-agent'] || '');
    const fallbackFingerprint = crypto.createHash('sha256').update(`${ip}|${ua}`).digest('hex').slice(0, 16);
    const effectiveDeviceId = deviceId || `fp_${fallbackFingerprint}`;
    const writerKey = sessionId ? `${effectiveDeviceId}:${sessionId}` : effectiveDeviceId;
    return { deviceId: effectiveDeviceId, rawDeviceId: deviceId, sessionId, writerKey };
}

function createProgressGuard({ db }) {
    // key: `${userId}:${profileId}:${videoId}` -> Map<writerKey, { deviceId, position, updatedAtMs }>
    const activeWriters = new Map();

    function getScopeKey(userId, profileId, videoId) {
        return `${Number(userId) || 0}:${Number(profileId) || 0}:${String(videoId || '')}`;
    }

    function pruneScope(scopeKey, nowMs = Date.now()) {
        const m = activeWriters.get(scopeKey);
        if (!m) return null;
        for (const [k, v] of m.entries()) {
            if (!v || (nowMs - v.updatedAtMs) > ACTIVE_WRITER_TTL_MS) {
                m.delete(k);
            }
        }
        if (m.size === 0) {
            activeWriters.delete(scopeKey);
            return null;
        }
        return m;
    }

    setInterval(() => {
        const now = Date.now();
        for (const key of activeWriters.keys()) pruneScope(key, now);
    }, 60 * 1000).unref();

    function getOtherActiveWriters(userId, profileId, videoId, myWriterKey, nowMs = Date.now()) {
        const scopeKey = getScopeKey(userId, profileId, videoId);
        const m = pruneScope(scopeKey, nowMs);
        if (!m) return [];
        const others = [];
        for (const [k, v] of m.entries()) {
            if (k !== myWriterKey) others.push({ key: k, ...v });
        }
        return others;
    }

    function upsertDeviceProgress(userId, profileId, deviceId, videoId, position, nowDt) {
        return new Promise((resolve) => {
            if (!deviceId) return resolve();
            const sql = db.isMySQL
                ? 'REPLACE INTO device_video_progress (user_id, profile_id, device_id, video_id, position, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
                : 'INSERT OR REPLACE INTO device_video_progress (user_id, profile_id, device_id, video_id, position, updated_at) VALUES (?, ?, ?, ?, ?, ?)';
            db.run(sql, [userId, profileId, deviceId, videoId, position, nowDt], () => resolve());
        });
    }

    function upsertSharedProgress(userId, profileId, videoId, position, nowDt) {
        return new Promise((resolve) => {
            const sql = db.isMySQL
                ? 'REPLACE INTO profile_video_progress (user_id, profile_id, video_id, position, updated_at) VALUES (?, ?, ?, ?, ?)'
                : 'INSERT OR REPLACE INTO profile_video_progress (user_id, profile_id, video_id, position, updated_at) VALUES (?, ?, ?, ?, ?)';
            db.run(sql, [userId, profileId, videoId, position, nowDt], () => resolve());
        });
    }

    /**
     * 再生位置を保存。
     * ・自端末の進捗は device_video_progress へ常に保存
     * ・同一アカウントの別端末／別タブが同じ動画を同時再生中の場合は、
     *   profile_video_progress が前後に行ったり来たりしないよう干渉をブロックし、
     *   共有進捗は最前線位置のみ単調更新する（かつ Watch Party ゲストの定期送信は共有進捗を上書きしない）
     */
    async function saveProgress({ req, userId, profileId, videoId, position, isPartyGuest = false }) {
        const uid = Number(userId) || 0;
        const pid = Number(profileId) || 0;
        const vid = String(videoId || '').trim();
        const pos = Math.max(0, Number(position) || 0);
        if (!uid || !vid) return { saved: false, concurrentPlayback: false, activeCount: 0 };

        const nowMs = Date.now();
        const nowDt = db.formatLocalDateTime ? db.formatLocalDateTime() : new Date().toISOString().slice(0, 19).replace('T', ' ');
        const idInfo = resolveClientProgressIdentity(req);
        const scopeKey = getScopeKey(uid, pid, vid);

        // 1. 自端末専用の進捗テーブルへ確実に保存（別端末から絶対に上書きされない）
        await upsertDeviceProgress(uid, pid, idInfo.deviceId, vid, pos, nowDt);

        // 2. 現在のアクティブ再生端末を記録し、同時再生中の別端末／別タブが存在するか判定
        let scopeMap = pruneScope(scopeKey, nowMs);
        if (!scopeMap) {
            scopeMap = new Map();
            activeWriters.set(scopeKey, scopeMap);
        }
        if (pos > 0) {
            scopeMap.set(idInfo.writerKey, { deviceId: idInfo.deviceId, position: pos, updatedAtMs: nowMs });
        } else {
            scopeMap.delete(idInfo.writerKey);
        }

        const others = [];
        for (const [k, v] of scopeMap.entries()) {
            if (k !== idInfo.writerKey) others.push(v);
        }
        const concurrent = others.length > 0;

        // Watch Party ゲストはホストの進捗と競合させないため共有進捗へ書かない
        if (isPartyGuest) {
            return { saved: true, concurrentPlayback: true, activeCount: others.length + 1, isolated: true };
        }

        if (!concurrent) {
            await upsertSharedProgress(uid, pid, vid, pos, nowDt);
            return { saved: true, concurrentPlayback: false, activeCount: 1, isolated: false };
        }

        // 複数端末・複数タブで同一動画を同時再生中:
        // 共有プログレス(続けて視聴)が行ったり来たりしないよう、現在保存済みの位置より進んだ場合のみ単調更新する
        const existingShared = await new Promise((resolve) => {
            db.get(
                'SELECT position FROM profile_video_progress WHERE user_id = ? AND profile_id = ? AND video_id = ?',
                [uid, pid, vid],
                (_e, row) => resolve(row ? Number(row.position) || 0 : 0)
            );
        });
        const maxActivePos = others.reduce((mx, o) => Math.max(mx, Number(o.position) || 0), pos);
        if (pos > 0 && maxActivePos >= existingShared) {
            await upsertSharedProgress(uid, pid, vid, maxActivePos, nowDt);
        }
        return { saved: true, concurrentPlayback: true, activeCount: others.length + 1, isolated: true };
    }

    /**
     * レジューム用の再生位置を取得。
     * ・他端末／他タブが今まさに同じ動画を同時再生している場合は、
     *   その別端末の進捗を絶対に引っ張らず、この端末独自の進捗(未視聴なら0)のみを返す。
     * ・他端末が再生中でない通常時は、自端末と共有プログレスの新しい方を返し、端末間引き継ぎを維持する。
     */
    async function readProgress({ req, userId, profileId, videoId }) {
        const uid = Number(userId) || 0;
        const pid = Number(profileId) || 0;
        const vid = String(videoId || '').trim();
        if (!uid || !vid) return { position: 0, profileId: pid, isolated: false, concurrentPlayback: false };

        const nowMs = Date.now();
        const idInfo = resolveClientProgressIdentity(req);
        const others = getOtherActiveWriters(uid, pid, vid, idInfo.writerKey, nowMs);
        const concurrent = others.length > 0;

        const [devRow, sharedRow] = await Promise.all([
            new Promise((resolve) => {
                db.get(
                    'SELECT position, updated_at FROM device_video_progress WHERE user_id = ? AND profile_id = ? AND device_id = ? AND video_id = ?',
                    [uid, pid, idInfo.deviceId, vid],
                    (_e, row) => resolve(row || null)
                );
            }),
            new Promise((resolve) => {
                db.get(
                    'SELECT position, updated_at FROM profile_video_progress WHERE user_id = ? AND profile_id = ? AND video_id = ?',
                    [uid, pid, vid],
                    (_e, row) => resolve(row || null)
                );
            })
        ]);

        if (concurrent) {
            // 別端末・別タブが同時再生中 → 絶対に他端末の位置で上書き干渉しない
            return {
                position: devRow ? (Number(devRow.position) || 0) : 0,
                profileId: pid,
                isolated: true,
                concurrentPlayback: true
            };
        }

        if (devRow && sharedRow) {
            const devTs = Date.parse(String(devRow.updated_at || '').replace(' ', 'T')) || 0;
            const shTs = Date.parse(String(sharedRow.updated_at || '').replace(' ', 'T')) || 0;
            const chosen = devTs >= shTs ? (Number(devRow.position) || 0) : (Number(sharedRow.position) || 0);
            return { position: chosen, profileId: pid, isolated: false, concurrentPlayback: false };
        }
        if (devRow) {
            return { position: Number(devRow.position) || 0, profileId: pid, isolated: false, concurrentPlayback: false };
        }
        return { position: sharedRow ? (Number(sharedRow.position) || 0) : 0, profileId: pid, isolated: false, concurrentPlayback: false };
    }

    return {
        saveProgress,
        readProgress,
        resolveClientProgressIdentity
    };
}

module.exports = {
    createProgressGuard,
    resolveClientProgressIdentity
};
