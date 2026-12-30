'use strict';

const fs = require('fs');
const path = require('path');

function redactSecrets(str, maxLen = 2000) {
    let s = String(str === null || str === undefined ? '' : str);
    s = s.replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED]');
    s = s.replace(/([?&](?:token|key|password|pwd|secret|sig)=)[^&\s]+/gi, '$1[REDACTED]');
    s = s.replace(/(sc_auth=)[^;\s]+/gi, '$1[REDACTED]');
    return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

function makeFingerprint({ platform, category, httpStatus, url, message }) {
    const cleanUrl = String(url || '')
        .replace(/^https?:\/\/[^/]+/i, '')
        .replace(/\?.*$/, '')
        .replace(/\/[A-Za-z0-9_-]{8,16}\//g, '/:id/')
        .replace(/\d{2,}\.ts$/i, ':seg.ts');
    const normMsg = String(message || '').replace(/\d+/g, 'N').slice(0, 120);
    return `${platform || 'web'}|${category || 'err'}|${httpStatus || 0}|${cleanUrl}|${normMsg}`.slice(0, 220);
}

function createClientErrorCollector({ db, rootDir, requireAdmin }) {
    const logDir = path.join(rootDir, 'logs');
    const jsonlPath = path.join(logDir, 'client-errors.jsonl');
    const ipRateMap = new Map(); // ip -> { count, resetAt }

    function initSchema() {
        try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
        if (db.isMySQL) {
            db.run(`
                CREATE TABLE IF NOT EXISTS client_error_logs (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    platform VARCHAR(32) DEFAULT 'web',
                    category VARCHAR(32) DEFAULT 'js_error',
                    level VARCHAR(16) DEFAULT 'error',
                    message TEXT,
                    url TEXT,
                    page_url VARCHAR(512) DEFAULT '',
                    http_method VARCHAR(16) DEFAULT '',
                    http_status INT DEFAULT 0,
                    stack MEDIUMTEXT,
                    context_json MEDIUMTEXT,
                    user_id INT DEFAULT 0,
                    username VARCHAR(64) DEFAULT '',
                    user_agent VARCHAR(300) DEFAULT '',
                    client_ip VARCHAR(64) DEFAULT '',
                    app_version VARCHAR(48) DEFAULT '',
                    device_info VARCHAR(191) DEFAULT '',
                    session_id VARCHAR(64) DEFAULT '',
                    fingerprint VARCHAR(191) DEFAULT '',
                    resolved TINYINT DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_client_err_created (created_at),
                    INDEX idx_client_err_plat (platform, category, resolved),
                    INDEX idx_client_err_fp (fingerprint)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `, () => {});
            return;
        }
        db.run(`
            CREATE TABLE IF NOT EXISTS client_error_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                platform TEXT DEFAULT 'web',
                category TEXT DEFAULT 'js_error',
                level TEXT DEFAULT 'error',
                message TEXT DEFAULT '',
                url TEXT DEFAULT '',
                page_url TEXT DEFAULT '',
                http_method TEXT DEFAULT '',
                http_status INTEGER DEFAULT 0,
                stack TEXT DEFAULT '',
                context_json TEXT DEFAULT '{}',
                user_id INTEGER DEFAULT 0,
                username TEXT DEFAULT '',
                user_agent TEXT DEFAULT '',
                client_ip TEXT DEFAULT '',
                app_version TEXT DEFAULT '',
                device_info TEXT DEFAULT '',
                session_id TEXT DEFAULT '',
                fingerprint TEXT DEFAULT '',
                resolved INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `, () => {
            db.run("CREATE INDEX IF NOT EXISTS idx_client_err_created ON client_error_logs(created_at DESC)", () => {});
            db.run("CREATE INDEX IF NOT EXISTS idx_client_err_plat ON client_error_logs(platform, category, resolved)", () => {});
            db.run("CREATE INDEX IF NOT EXISTS idx_client_err_fp ON client_error_logs(fingerprint)", () => {});
        });
    }

    function appendJsonl(record) {
        try {
            if (fs.existsSync(jsonlPath)) {
                const st = fs.statSync(jsonlPath);
                if (st.size > 20 * 1024 * 1024) {
                    const bak = path.join(logDir, 'client-errors.prev.jsonl');
                    try { fs.unlinkSync(bak); } catch {}
                    try { fs.renameSync(jsonlPath, bak); } catch {}
                }
            }
            fs.appendFileSync(jsonlPath, JSON.stringify(record) + '\n', 'utf8');
        } catch {}
    }

    function checkRateLimit(ip, batchLen) {
        const now = Date.now();
        const cur = ipRateMap.get(ip);
        if (!cur || now > cur.resetAt) {
            ipRateMap.set(ip, { count: batchLen, resetAt: now + 60 * 1000 });
            return true;
        }
        if (cur.count + batchLen > 120) return false;
        cur.count += batchLen;
        return true;
    }

    setInterval(() => {
        const now = Date.now();
        for (const [ip, rec] of ipRateMap.entries()) {
            if (now > rec.resetAt) ipRateMap.delete(ip);
        }
    }, 120000).unref();

    function normalizeEvent(raw, req) {
        const e = (raw && typeof raw === 'object') ? raw : {};
        const ua = String(req.headers['user-agent'] || '').slice(0, 260);
        let platform = String(e.platform || '').toLowerCase().trim();
        if (!platform) {
            if (/StreamCastAndroid/i.test(ua)) platform = 'android';
            else if (/StreamCastDesktop|Electron/i.test(ua)) platform = 'windows';
            else if (/iPad/i.test(ua)) platform = 'ipad';
            else platform = 'web';
        }
        platform = platform.slice(0, 24);
        const category = String(e.category || 'js_error').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'js_error';
        const levelRaw = String(e.level || 'error').toLowerCase();
        const level = ['fatal', 'crash', 'error', 'warn', 'info'].includes(levelRaw) ? levelRaw : 'error';
        const message = redactSecrets(e.message || '(no message)', 1200);
        const url = redactSecrets(e.url || '', 1000);
        const pageUrl = redactSecrets(e.pageUrl || e.page_url || req.headers.referer || '', 500);
        const httpMethod = String(e.httpMethod || e.method || '').toUpperCase().slice(0, 12);
        const httpStatus = Math.max(0, Math.min(999, parseInt(e.httpStatus || e.status || 0, 10) || 0));
        const stack = redactSecrets(e.stack || '', 4000);
        let ctxStr = '{}';
        try {
            const ctxObj = (e.context && typeof e.context === 'object') ? e.context : {};
            ctxStr = redactSecrets(JSON.stringify(ctxObj), 4000);
        } catch {}
        const appVersion = String(e.appVersion || e.app_version || '').slice(0, 48);
        const deviceInfo = String(e.deviceInfo || e.device || '').slice(0, 180);
        const sessionId = String(e.sessionId || e.session_id || req.headers['x-sc-session-id'] || '').slice(0, 64);
        const rawIp = String(req.headers['x-forwarded-for'] || req.ip || req.socket?.remoteAddress || '').split(',')[0].trim().replace(/^::ffff:/i, '').slice(0, 64);
        const userId = req.user && req.user.id ? Number(req.user.id) : 0;
        const username = req.user ? String(req.user.username || req.user.display_name || '').slice(0, 64) : '';
        const fingerprint = makeFingerprint({ platform, category, httpStatus, url, message });

        return {
            platform,
            category,
            level,
            message,
            url,
            page_url: pageUrl,
            http_method: httpMethod,
            http_status: httpStatus,
            stack,
            context_json: ctxStr,
            user_id: userId,
            username,
            user_agent: ua,
            client_ip: rawIp,
            app_version: appVersion,
            device_info: deviceInfo,
            session_id: sessionId,
            fingerprint
        };
    }

    function insertEvents(events, req) {
        return new Promise((resolve) => {
            if (!events.length) return resolve(0);
            let saved = 0;
            let pending = events.length;
            const nowIso = new Date().toISOString();
            for (const rawEv of events) {
                const rec = normalizeEvent(rawEv, req);
                appendJsonl({ ts: nowIso, ...rec });
                db.run(
                    `INSERT INTO client_error_logs
                     (platform, category, level, message, url, page_url, http_method, http_status, stack, context_json,
                      user_id, username, user_agent, client_ip, app_version, device_info, session_id, fingerprint)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        rec.platform, rec.category, rec.level, rec.message, rec.url, rec.page_url,
                        rec.http_method, rec.http_status, rec.stack, rec.context_json,
                        rec.user_id, rec.username, rec.user_agent, rec.client_ip,
                        rec.app_version, rec.device_info, rec.session_id, rec.fingerprint
                    ],
                    (err) => {
                        if (!err) saved++;
                        pending--;
                        if (pending <= 0) {
                            // 古いログは最新 5000 件だけ保持してDB肥大化を防止 (MySQL / SQLite 両対応)
                            db.get("SELECT id FROM client_error_logs ORDER BY id DESC LIMIT 1 OFFSET 5000", [], (_e, cutRow) => {
                                if (cutRow && cutRow.id) {
                                    db.run("DELETE FROM client_error_logs WHERE id <= ?", [cutRow.id], () => {});
                                }
                            });
                            resolve(saved);
                        }
                    }
                );
            }
        });
    }

    function mountRoutes(router) {
        // 1. クライアント詳細エラー受信 (Web / Windows / Android / iPad 共通・バッチ対応)
        router.post('/api/client-errors/report', async (req, res) => {
            const rawIp = String(req.headers['x-forwarded-for'] || req.ip || 'unknown').split(',')[0].trim();
            const body = req.body;
            let events = [];
            if (body && Array.isArray(body.events)) {
                events = body.events.slice(0, 30);
            } else if (body && typeof body === 'object' && (body.message || body.url || body.stack)) {
                events = [body];
            }
            if (!events.length) return res.status(204).end();
            if (!checkRateLimit(rawIp, events.length)) {
                return res.status(429).json({ ok: false, error: 'Rate limit exceeded' });
            }
            const saved = await insertEvents(events, req);
            res.json({ ok: true, saved });
        });

        // 2. 管理者向けエラー一覧・集計取得
        router.get('/api/admin/client-errors', requireAdmin, async (req, res) => {
            const platform = String(req.query.platform || '').trim();
            const category = String(req.query.category || '').trim();
            const level = String(req.query.level || '').trim();
            const resolved = String(req.query.resolved || 'all').trim();
            const q = String(req.query.q || '').trim();
            const limit = Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 150));

            const where = [];
            const params = [];
            if (platform && platform !== 'all') { where.push('platform LIKE ?'); params.push(platform + '%'); }
            if (category && category !== 'all') { where.push('category = ?'); params.push(category); }
            if (level && level !== 'all') { where.push('level = ?'); params.push(level); }
            if (resolved === '0' || resolved === '1') { where.push('resolved = ?'); params.push(Number(resolved)); }
            if (q) {
                where.push('(message LIKE ? OR url LIKE ? OR stack LIKE ? OR page_url LIKE ? OR username LIKE ?)');
                const lk = `%${q}%`;
                params.push(lk, lk, lk, lk, lk);
            }
            const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

            const [rows, stats, grouped] = await Promise.all([
                new Promise(r => db.all(
                    `SELECT * FROM client_error_logs ${whereSql} ORDER BY id DESC LIMIT ?`,
                    [...params, limit],
                    (e, list) => r(e || !list ? [] : list)
                )),
                new Promise(r => db.all(
                    `SELECT platform, category, COUNT(*) as cnt, SUM(CASE WHEN resolved = 0 THEN 1 ELSE 0 END) as open_cnt
                     FROM client_error_logs GROUP BY platform, category ORDER BY cnt DESC`,
                    [],
                    (e, list) => r(e || !list ? [] : list)
                )),
                new Promise(r => db.all(
                    `SELECT fingerprint, platform, category, http_status, MAX(message) as message, MAX(url) as url,
                            COUNT(*) as occurrences, MAX(created_at) as last_seen, MIN(resolved) as resolved
                     FROM client_error_logs WHERE resolved = 0
                     GROUP BY fingerprint ORDER BY occurrences DESC, last_seen DESC LIMIT 20`,
                    [],
                    (e, list) => r(e || !list ? [] : list)
                ))
            ]);

            res.json({ ok: true, total: rows.length, items: rows, stats, topGrouped: grouped });
        });

        // 3. 解決済みフラグ切替 (個別 or 同一 fingerprint 一括)
        router.post('/api/admin/client-errors/:id/resolve', requireAdmin, (req, res) => {
            const id = parseInt(req.params.id, 10);
            const resolved = (req.body && req.body.resolved === false) ? 0 : 1;
            const byFp = Boolean(req.body && req.body.byFingerprint);
            if (byFp) {
                db.get("SELECT fingerprint FROM client_error_logs WHERE id = ?", [id], (_e, row) => {
                    if (!row || !row.fingerprint) return res.status(404).json({ error: '見つかりません' });
                    db.run("UPDATE client_error_logs SET resolved = ? WHERE fingerprint = ?", [resolved, row.fingerprint], () => {
                        res.json({ ok: true });
                    });
                });
            } else {
                db.run("UPDATE client_error_logs SET resolved = ? WHERE id = ?", [resolved, id], () => {
                    res.json({ ok: true });
                });
            }
        });

        // 4. ログ削除 (解決済みのみ / 全消去)
        router.delete('/api/admin/client-errors', requireAdmin, (req, res) => {
            const mode = String(req.query.mode || 'resolved');
            if (mode === 'all') {
                db.run("DELETE FROM client_error_logs", [], () => {
                    try { fs.writeFileSync(jsonlPath, '', 'utf8'); } catch {}
                    res.json({ ok: true, message: 'すべてのクライアントエラーログを消去しました' });
                });
            } else {
                db.run("DELETE FROM client_error_logs WHERE resolved = 1", [], () => {
                    res.json({ ok: true, message: '解決済みのエラーログを削除しました' });
                });
            }
        });

        // 5. 生ログダウンロード (JSONL / JSON)
        router.get('/api/admin/client-errors/export', requireAdmin, (req, res) => {
            const fmt = String(req.query.format || 'jsonl');
            if (fmt === 'json') {
                db.all("SELECT * FROM client_error_logs ORDER BY id DESC LIMIT 1000", [], (_e, rows) => {
                    res.setHeader('Content-Disposition', 'attachment; filename="streamcast-client-errors.json"');
                    res.json(rows || []);
                });
            } else {
                res.setHeader('Content-Disposition', 'attachment; filename="streamcast-client-errors.jsonl"');
                res.type('application/x-ndjson; charset=utf-8');
                if (fs.existsSync(jsonlPath)) return res.sendFile(jsonlPath);
                res.send('');
            }
        });
    }

    return { initSchema, mountRoutes };
}

module.exports = { createClientErrorCollector };
