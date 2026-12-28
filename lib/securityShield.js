/**
 * StreamCast 統合セキュリティシールド (lib/securityShield.js)
 *
 * 多層防御機能:
 *  1. 階層型レートリミット (通常API / 高負荷検索 / 更新系 / アップロード / メディア配信別・メモリ上限付き)
 *  2. インライン WAF 異常検知 (パストラバーサル / 隠しファイル探索 / SQLi / コマンド注入 / Log4Shell / 自動スキャナUA)
 *  3. 脅威スコア蓄積による自動IP一時BAN (15分 -> 2時間 -> 24時間の段階エスカレーション + SQLite永続化 + Webhook通知)
 *  4. Prototype Pollution 除去 (__proto__ / constructor / prototype キーの再帰除去)
 *  5. Hostヘッダー検証・クエリ長制限・Nullバイト遮断
 *  6. 保存データ暗号化ヘルパー (AES-256-GCM: 2FAシークレット・外部ストレージトークン等のDB暗号化保存)
 *  7. 管理者向けリアルタイムセキュリティ監視・手動BAN/解除 API 用ステート管理
 */
const crypto = require('crypto');

const MAX_TRACKED_IPS = 20000;
const MAX_RECENT_EVENTS = 200;

const SCANNER_UA_RE = /\b(sqlmap|nikto|nessus|openvas|masscan|zgrab|dirbuster|gobuster|ffuf|feroxbuster|wpscan|nuclei|acunetix|netsparker|havij|hydra|medusa|burpsuite|w3af|skipfish|arachni|metasploit|nmap)\b/i;

const PATH_PROBE_RE = /(\.\.%2f|%2e%2e%2f|%2e%2e\/|\.\.\\|\/\.\.(?:\/|$)|\/\.env(?:\.|$|\/)|\/\.git(?:\/|$)|\/\.htaccess|\/\.htpasswd|\/\.aws\/|\/\.ssh\/|\/wp-login\.php|\/wp-admin(?:\/|$)|\/xmlrpc\.php|\/phpmyadmin|\/pma\/|\/adminer|\/etc\/passwd|\/proc\/self\/|\/win\.ini|database\.sqlite|\/cgi-bin\/|\/boaform\/|\/vendor\/phpunit)/i;

const QUERY_SQLI_RE = /(\bunion\s+(?:all\s+)?select\b|\binformation_schema\b|\bsqlite_master\b|\bsleep\s*\(\s*\d|\bbenchmark\s*\(|\bwaitfor\s+delay\b|\bload_file\s*\(|\binto\s+outfile\b|(?:'|%27)\s*(?:or|and)\s*(?:'|%27)?\d+(?:'|%27)?\s*=\s*(?:'|%27)?\d+)/i;

const CMD_OR_JNDI_RE = /(\$\{jndi:(?:ldap|ldaps|rmi|dns|iiop|http):|\$\(\s*(?:curl|wget|sh|bash|nc|python|perl|id|cat|uname)\b|`\s*(?:curl|wget|sh|bash|id|cat|uname)\b)/i;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeClientIp(req) {
    if (!req) return 'unknown';
    const raw = String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown').trim();
    return raw.replace(/^::ffff:/i, '') || 'unknown';
}

function isLoopbackIp(ip) {
    return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function boundedSet(map, key, val, limit = MAX_TRACKED_IPS) {
    if (!map.has(key) && map.size >= limit) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, val);
}

function stripDangerousKeys(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 12) return obj;
    if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) {
            stripDangerousKeys(obj[i], depth + 1);
        }
        return obj;
    }
    for (const key of Object.keys(obj)) {
        if (DANGEROUS_KEYS.has(key)) {
            delete obj[key];
            continue;
        }
        stripDangerousKeys(obj[key], depth + 1);
    }
    return obj;
}

function createCryptoHelper(secretKey) {
    const keyBuf = crypto.createHash('sha256').update('streamcast:at-rest:v1:' + String(secretKey || '')).digest();

    function encryptSecret(plaintext) {
        const str = String(plaintext === null || plaintext === undefined ? '' : plaintext);
        if (!str) return '';
        if (str.startsWith('enc:v1:')) return str;
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
        const ct = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return `enc:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
    }

    function decryptSecret(stored) {
        const str = String(stored === null || stored === undefined ? '' : stored);
        if (!str) return '';
        if (!str.startsWith('enc:v1:')) return str; // 旧平文データとの透過互換
        try {
            const parts = str.split(':');
            if (parts.length !== 5) return '';
            const iv = Buffer.from(parts[2], 'base64url');
            const tag = Buffer.from(parts[3], 'base64url');
            const ct = Buffer.from(parts[4], 'base64url');
            const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
            decipher.setAuthTag(tag);
            return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
        } catch (e) {
            return '';
        }
    }

    return { encryptSecret, decryptSecret };
}

function createSecurityShield({ db, recordAuditLog, sendWebhookNotification, isVerifiedAdminRequest } = {}) {
    const rateBuckets = new Map();       // `${tier}:${ip}` -> { count, resetAt }
    const threatScores = new Map();      // ip -> { score, strikes, lastAt, reasons: [] }
    const activeBans = new Map();        // ip -> { ip, reason, bannedAt, expiresAt, strikes, manual }
    const recentEvents = [];             // ring buffer of recent security blocks
    const lastAlertByIp = new Map();     // ip -> timestamp ms (webhook flood guard)

    const metrics = {
        startedAt: Date.now(),
        wafBlocked: 0,
        rateLimited: 0,
        banDrops: 0,
        badHostDrops: 0,
        wsRejected: 0
    };

    // 永続BANテーブル初期化 & 復元 (MySQL / SQLite 両対応)
    if (db) {
        const loadBans = () => {
            const now = Date.now();
            db.all("SELECT * FROM security_bans WHERE expires_at > ? OR expires_at = 0", [now], (err, rows) => {
                if (!err && Array.isArray(rows)) {
                    rows.forEach(r => {
                        activeBans.set(r.ip, {
                            ip: r.ip,
                            reason: r.reason || 'auto_ban',
                            bannedAt: Number(r.banned_at) || now,
                            expiresAt: Number(r.expires_at) || 0,
                            strikes: Number(r.strikes) || 1,
                            manual: Boolean(r.manual)
                        });
                    });
                    if (rows.length > 0) {
                        console.log(`[SecurityShield] Loaded ${rows.length} active IP ban(s) from ${db.isMySQL ? 'MySQL' : 'SQLite'}`);
                    }
                }
            });
        };
        if (db.isMySQL) {
            loadBans();
        } else {
            db.run(`
                CREATE TABLE IF NOT EXISTS security_bans (
                    ip TEXT PRIMARY KEY,
                    reason TEXT,
                    banned_at INTEGER,
                    expires_at INTEGER,
                    strikes INTEGER DEFAULT 1,
                    manual INTEGER DEFAULT 0
                )
            `, loadBans);
        }
    }

    function pushEvent(evt) {
        recentEvents.unshift({
            ts: new Date().toISOString(),
            ...evt
        });
        if (recentEvents.length > MAX_RECENT_EVENTS) recentEvents.length = MAX_RECENT_EVENTS;
    }

    function isIpBanned(ip) {
        if (!ip || isLoopbackIp(ip)) return null;
        const ban = activeBans.get(ip);
        if (!ban) return null;
        if (ban.expiresAt > 0 && Date.now() > ban.expiresAt) {
            activeBans.delete(ip);
            if (db) db.run("DELETE FROM security_bans WHERE ip = ?", [ip], () => {});
            return null;
        }
        return ban;
    }

    function banIp(ip, { reason = 'suspicious_activity', durationMs = 15 * 60 * 1000, manual = false, strikes = 1, req = null } = {}) {
        const cleanIp = String(ip || '').trim().replace(/^::ffff:/i, '');
        if (!cleanIp || isLoopbackIp(cleanIp)) return null;
        const now = Date.now();
        const expiresAt = durationMs > 0 ? (now + durationMs) : 0; // 0 = 永久BAN (手動のみ)
        const entry = {
            ip: cleanIp,
            reason: String(reason).slice(0, 200),
            bannedAt: now,
            expiresAt,
            strikes: Number(strikes) || 1,
            manual: Boolean(manual)
        };
        boundedSet(activeBans, cleanIp, entry, 10000);
        if (db) {
            const upsertBanSql = db.isMySQL
                ? "REPLACE INTO security_bans (ip, reason, banned_at, expires_at, strikes, manual) VALUES (?, ?, ?, ?, ?, ?)"
                : "INSERT OR REPLACE INTO security_bans (ip, reason, banned_at, expires_at, strikes, manual) VALUES (?, ?, ?, ?, ?, ?)";
            db.run(
                upsertBanSql,
                [entry.ip, entry.reason, entry.bannedAt, entry.expiresAt, entry.strikes, entry.manual ? 1 : 0],
                () => {}
            );
        }
        pushEvent({ kind: 'ip_banned', ip: cleanIp, reason: entry.reason, durationMin: durationMs > 0 ? Math.round(durationMs / 60000) : 0, manual });
        if (typeof recordAuditLog === 'function') {
            recordAuditLog(req || { ip: cleanIp, headers: {} }, manual ? 'security_manual_ban' : 'security_auto_ban', cleanIp, entry.reason);
        }
        const prevAlert = lastAlertByIp.get(cleanIp) || 0;
        if (typeof sendWebhookNotification === 'function' && (now - prevAlert) > 10 * 60 * 1000) {
            lastAlertByIp.set(cleanIp, now);
            const durText = durationMs > 0 ? `${Math.round(durationMs / 60000)}分間` : '無期限';
            sendWebhookNotification('security', `不正アクセス自動遮断 (${cleanIp})`, `理由: ${entry.reason}\n遮断期間: ${durText} (累積警告: ${entry.strikes})`, 0xdc2626).catch(() => {});
        }
        return entry;
    }

    function unbanIp(ip, req = null) {
        const cleanIp = String(ip || '').trim().replace(/^::ffff:/i, '');
        const existed = activeBans.delete(cleanIp);
        threatScores.delete(cleanIp);
        if (db) db.run("DELETE FROM security_bans WHERE ip = ?", [cleanIp], () => {});
        if (existed && typeof recordAuditLog === 'function') {
            recordAuditLog(req, 'security_unban', cleanIp, '');
        }
        return existed;
    }

    function clearAllBans(req = null) {
        const count = activeBans.size;
        activeBans.clear();
        threatScores.clear();
        if (db) db.run("DELETE FROM security_bans", [], () => {});
        if (typeof recordAuditLog === 'function') {
            recordAuditLog(req, 'security_clear_all_bans', 'all', `cleared=${count}`);
        }
        return count;
    }

    function addThreatPoints(ip, points, reason, req = null) {
        if (!ip || isLoopbackIp(ip)) return;
        // ログイン済み管理者（暗号検証済みトークン）の誤BANを防止
        if (req && ((req.user && req.user.role === 'admin') || (typeof isVerifiedAdminRequest === 'function' && isVerifiedAdminRequest(req)))) return;
        const now = Date.now();
        let rec = threatScores.get(ip);
        if (!rec || (now - rec.lastAt) > 30 * 60 * 1000) {
            rec = { score: 0, strikes: rec ? rec.strikes : 0, lastAt: now, reasons: [] };
        }
        rec.score += points;
        rec.lastAt = now;
        rec.reasons.push(reason);
        if (rec.reasons.length > 10) rec.reasons.shift();
        boundedSet(threatScores, ip, rec);

        // 脅威スコア >= 6 で段階エスカレーション自動BAN (15分 -> 2時間 -> 24時間)
        if (rec.score >= 6) {
            rec.strikes = (rec.strikes || 0) + 1;
            rec.score = 0;
            const banMs = rec.strikes === 1
                ? 15 * 60 * 1000
                : (rec.strikes === 2 ? 2 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000);
            banIp(ip, {
                reason: `自動遮断 (${rec.reasons.slice(-3).join(', ')})`,
                durationMs: banMs,
                manual: false,
                strikes: rec.strikes,
                req
            });
        }
    }

    function checkTierRateLimit(tier, ip, maxRequests, windowMs) {
        if (isLoopbackIp(ip)) return { ok: true };
        const key = `${tier}:${ip}`;
        const now = Date.now();
        let rec = rateBuckets.get(key);
        if (!rec || now > rec.resetAt) {
            rec = { count: 0, resetAt: now + windowMs };
        }
        rec.count++;
        boundedSet(rateBuckets, key, rec);
        if (rec.count > maxRequests) {
            return { ok: false, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)), count: rec.count };
        }
        return { ok: true, remaining: Math.max(0, maxRequests - rec.count) };
    }

    function inspectWaf(req) {
        const rawUrl = String(req.originalUrl || req.url || '');
        const ua = String(req.headers['user-agent'] || '');

        if (rawUrl.includes('\0') || rawUrl.includes('%00')) {
            return { blocked: true, points: 4, rule: 'null_byte_injection' };
        }
        if (rawUrl.length > 4096) {
            return { blocked: true, points: 2, rule: 'oversized_url' };
        }
        if (SCANNER_UA_RE.test(ua)) {
            return { blocked: true, points: 6, rule: 'automated_scanner_ua' };
        }

        let decodedUrl = rawUrl;
        try { decodedUrl = decodeURIComponent(rawUrl); } catch (e) {}

        const qIdx = rawUrl.indexOf('?');
        const pathPart = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
        const decodedPath = qIdx >= 0 ? decodedUrl.slice(0, decodedUrl.indexOf('?') >= 0 ? decodedUrl.indexOf('?') : decodedUrl.length) : decodedUrl;
        const queryPart = qIdx >= 0 ? decodedUrl.slice(qIdx + 1) : '';

        if (PATH_PROBE_RE.test(pathPart) || PATH_PROBE_RE.test(decodedPath)) {
            return { blocked: true, points: 3, rule: 'path_traversal_or_sensitive_probe' };
        }
        if (queryPart && QUERY_SQLI_RE.test(queryPart)) {
            return { blocked: true, points: 4, rule: 'sqli_query_probe' };
        }
        if ((queryPart && CMD_OR_JNDI_RE.test(queryPart)) || CMD_OR_JNDI_RE.test(ua) || CMD_OR_JNDI_RE.test(String(req.headers.referer || ''))) {
            return { blocked: true, points: 5, rule: 'cmd_or_jndi_probe' };
        }
        return { blocked: false };
    }

    // 1) Express 最前段ミドルウェア (IP BAN即時遮断 + Hostヘッダー検証 + WAF異常検知 + 階層レートリミット)
    function shieldMiddleware(req, res, next) {
        const ip = sanitizeClientIp(req);

        // 1. Hostヘッダー厳格検証 (Host Header Injection 防止)
        const hostHdr = String(req.headers.host || '').trim();
        if (hostHdr && !/^[a-zA-Z0-9._-]+(:\d{1,5})?$/.test(hostHdr)) {
            metrics.badHostDrops++;
            pushEvent({ kind: 'bad_host', ip, path: String(req.originalUrl || '').slice(0, 120), rule: 'invalid_host_header' });
            return res.status(400).send('Bad Request');
        }

        // 2. アクティブBANチェック (DBやルート処理へ一切到達させずに即遮断)
        const ban = isIpBanned(ip);
        if (ban) {
            // 暗号検証済みの管理者セッションは自動誤BAN時のみ救済（手動BANは厳格維持）
            if (!ban.manual && typeof isVerifiedAdminRequest === 'function' && isVerifiedAdminRequest(req)) {
                unbanIp(ip, req);
            } else {
                metrics.banDrops++;
                const retrySec = ban.expiresAt > 0 ? Math.max(60, Math.ceil((ban.expiresAt - Date.now()) / 1000)) : 86400;
                res.setHeader('Retry-After', String(retrySec));
                const acceptHdr = String(req.headers.accept || '');
                const isHtmlNav = req.method === 'GET' && acceptHdr.includes('text/html') && !String(req.path || '').includes('/api/');
                if (isHtmlNav) {
                    const mins = Math.max(1, Math.ceil(retrySec / 60));
                    return res.status(403).type('html').send(`<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>アクセス制限中 - StreamCast</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#070b14;color:#e5e7eb;font-family:system-ui,-apple-system,sans-serif;padding:24px}.card{max-width:420px;width:100%;background:#111827;border:1px solid rgba(255,255,255,.12);border-radius:16px;padding:24px;text-align:center}h1{margin:0 0 10px;font-size:18px;color:#fff}p{margin:0 0 16px;font-size:13px;color:#9ca3af;line-height:1.6}a{display:inline-block;padding:9px 18px;border-radius:999px;background:#00a8e1;color:#000;font-weight:700;font-size:13px;text-decoration:none}</style></head><body><div class="card"><h1>一時的に接続を制限しています</h1><p>短時間に多数のリクエストが検出されたため制限中です。約 ${mins} 分後に再試行してください。</p><a href="javascript:location.reload()">再読み込み</a></div></body></html>`);
                }
                return res.status(403).json({ error: '不正なアクセスが検出されたため一時的に接続を制限しています。' });
            }
        }

        // 3. インライン WAF 異常検知
        const waf = inspectWaf(req);
        if (waf.blocked) {
            metrics.wafBlocked++;
            pushEvent({ kind: 'waf_block', ip, method: req.method, path: String(req.originalUrl || '').slice(0, 160), rule: waf.rule });
            addThreatPoints(ip, waf.points, waf.rule, req);
            return res.status(403).json({ error: '不正なリクエストパターンが検出されました' });
        }

        // 4. 階層型レートリミット (複数端末・ミニプレイヤー同時再生でも誤検知しない設計)
        const p = String(req.path || '');
        const m = String(req.method || 'GET').toUpperCase();
        let rl = { ok: true };
        let tier = 'general';

        if (p.includes('/stream/') || p.includes('/uploads/')) {
            // HLS セグメント・サムネイル・シークスプライトは家庭内NAT複数端末でも誤BANしない高上限
            tier = 'media';
            rl = checkTierRateLimit('media', ip, 2400, 60 * 1000);
        } else if (m === 'POST' && (p.endsWith('/api/upload') || p.includes('/api/yt-download') || p.endsWith('/api/extract-stream'))) {
            tier = 'upload';
            rl = checkTierRateLimit('upload', ip, 30, 10 * 60 * 1000);
        } else if (p.includes('/api/search') || p.includes('/api/home-bootstrap') || p.includes('/recommendations') || p.endsWith('/stream-ticket') || p.endsWith('/api/watch-party')) {
            tier = 'heavy';
            rl = checkTierRateLimit('heavy', ip, 180, 60 * 1000);
        } else if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(m) && p.includes('/api/') && !p.includes('/api/upload/chunk/') && !p.includes('/progress') && !p.includes('/heatmap-hit') && !p.includes('/stream/revoke')) {
            tier = 'write';
            rl = checkTierRateLimit('write', ip, 90, 60 * 1000);
        } else if (p.includes('/api/')) {
            tier = 'api';
            rl = checkTierRateLimit('api', ip, 480, 60 * 1000);
        }

        if (!rl.ok) {
            metrics.rateLimited++;
            res.setHeader('Retry-After', String(rl.retryAfterSec || 15));
            pushEvent({ kind: 'rate_limit', ip, tier, path: p.slice(0, 120) });
            // メディアセグメント/サムネは自動IP BANへ昇格させない (通常視聴での誤BAN根絶)
            if (tier !== 'media' && rl.count && rl.count % 40 === 1) {
                addThreatPoints(ip, 1, `flood_${tier}`, req);
            }
            return res.status(429).json({ error: 'リクエストが集中しています。少し待ってから再度お試しください。' });
        }

        next();
    }

    // 2) JSON / Query Prototype Pollution 防御ミドルウェア (express.json の直後に配置)
    function sanitizePayloadMiddleware(req, res, next) {
        if (req.body && typeof req.body === 'object') stripDangerousKeys(req.body);
        if (req.query && typeof req.query === 'object') stripDangerousKeys(req.query);
        next();
    }

    // 定期クリーンアップ (メモリ肥大化防止)
    setInterval(() => {
        const now = Date.now();
        for (const [k, rec] of rateBuckets.entries()) {
            if (now > rec.resetAt) rateBuckets.delete(k);
        }
        for (const [ip, rec] of threatScores.entries()) {
            if ((now - rec.lastAt) > 60 * 60 * 1000) threatScores.delete(ip);
        }
        for (const [ip, ban] of activeBans.entries()) {
            if (ban.expiresAt > 0 && now > ban.expiresAt) {
                activeBans.delete(ip);
                if (db) db.run("DELETE FROM security_bans WHERE ip = ?", [ip], () => {});
            }
        }
        for (const [ip, ts] of lastAlertByIp.entries()) {
            if ((now - ts) > 30 * 60 * 1000) lastAlertByIp.delete(ip);
        }
    }, 5 * 60 * 1000).unref();

    function getStatus() {
        const now = Date.now();
        const bans = [];
        for (const ban of activeBans.values()) {
            if (ban.expiresAt === 0 || ban.expiresAt > now) {
                bans.push({
                    ...ban,
                    remainingSec: ban.expiresAt > 0 ? Math.max(0, Math.ceil((ban.expiresAt - now) / 1000)) : null
                });
            }
        }
        bans.sort((a, b) => b.bannedAt - a.bannedAt);
        const topThreats = Array.from(threatScores.entries())
            .filter(([, v]) => v.score > 0)
            .map(([ip, v]) => ({ ip, score: v.score, strikes: v.strikes || 0, reasons: v.reasons.slice(-3), lastAt: v.lastAt }))
            .sort((a, b) => b.score - a.score)
            .slice(0, 20);
        return {
            metrics: { ...metrics, uptimeSec: Math.floor((now - metrics.startedAt) / 1000) },
            activeBanCount: bans.length,
            bans,
            topThreats,
            recentEvents: recentEvents.slice(0, 60)
        };
    }

    return {
        shieldMiddleware,
        sanitizePayloadMiddleware,
        sanitizeClientIp,
        isLoopbackIp,
        isIpBanned,
        banIp,
        unbanIp,
        clearAllBans,
        addThreatPoints,
        getStatus,
        recordWsRejected: (ip, reason) => {
            metrics.wsRejected++;
            pushEvent({ kind: 'ws_rejected', ip, rule: reason });
        }
    };
}

module.exports = {
    createSecurityShield,
    createCryptoHelper,
    stripDangerousKeys,
    sanitizeClientIp,
    isLoopbackIp
};
