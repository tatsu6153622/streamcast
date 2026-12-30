// StreamCast 拡張機能モジュラーAPIルーター
// (ヘルスチェック・DBバックアップ・Intro Skipper・ヒートマップ・期限付き共有・マルチプロフィール・セリフ検索・AniList/カレンダー・ライブモデレーション&リプレイ・LRUキャッシュ)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { detectSeasonIntros, startIntroDetectJob, getIntroDetectStatus } = require('./introSkipper');
const { probeAudioTracks, runWhisperTranscribe, startWhisperTranscribeJob, getWhisperTranscribeStatus, listWhisperTranscribeJobs, detectWhisperBinary, indexVttFileToDb, installLocalWhisper, getWhisperInstallState } = require('./mediaExtras');
const { enrichPlaylistWithAniList } = require('./metadataEnricher');

function mountFeatureRoutes(router, deps) {
    const {
        db, rootDir, requireAuth, requireAdmin, recordAuditLog,
        backupManager, lruCache, getLocalFreeDiskGb, getRemoteConfig,
        activeTranscodeWorkers, activeDownloadWorkers, transcodeQueue, globalDownloadQueue,
        saveRemoteThumbnailAsJpg, broadcastToRoom, getFtsAvailable,
        downloadFileFromRemote, invalidateUserProfileCache, getEffectiveMaxRating, isAllowedByMaxRating,
        checkVideoReadAccess, signProfileCookieValue, isSafeId, resolveInside
    } = deps;

    const pinFailRateMap = new Map(); // userId -> { count, resetAt }
    function checkPinRateLimit(userId) {
        const rec = pinFailRateMap.get(Number(userId));
        return !(rec && Date.now() < rec.resetAt && rec.count >= 5);
    }
    function recordPinFailure(userId) {
        const now = Date.now();
        const prev = pinFailRateMap.get(Number(userId));
        const rec = (prev && now < prev.resetAt) ? prev : { count: 0, resetAt: now + 15 * 60 * 1000 };
        rec.count++;
        pinFailRateMap.set(Number(userId), rec);
    }
    function clearPinFailure(userId) {
        pinFailRateMap.delete(Number(userId));
    }
    function hashProfilePin(pin) {
        const salt = crypto.randomBytes(16).toString('hex');
        const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
        return `scrypt$${salt}$${derived}`;
    }
    function verifyProfilePin(pin, storedHash, userId) {
        if (!storedHash) return true;
        const cleanPin = String(pin || '').trim();
        if (!cleanPin) return false;
        if (storedHash.startsWith('scrypt$')) {
            const parts = storedHash.split('$');
            if (parts.length !== 3) return false;
            const derived = crypto.scryptSync(cleanPin, parts[1], 32);
            const expected = Buffer.from(parts[2], 'hex');
            if (derived.length !== expected.length) return false;
            return crypto.timingSafeEqual(derived, expected);
        }
        // 旧 SHA-256 PIN の後方互換検証
        const legacy = crypto.createHash('sha256').update(cleanPin + ':' + userId).digest('hex');
        if (legacy.length !== storedHash.length) return false;
        return crypto.timingSafeEqual(Buffer.from(legacy), Buffer.from(storedHash));
    }

    function setProfileCookie(req, res, profileId) {
        const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
        const val = (req.user && typeof signProfileCookieValue === 'function')
            ? signProfileCookieValue(req.user.id, req.user.token_version || 1, profileId)
            : String(profileId);
        const parts = [
            `sc_profile_id=${encodeURIComponent(val)}`,
            'HttpOnly',
            'Path=/video',
            'SameSite=Lax',
            'Max-Age=2592000'
        ];
        if (isHttps) parts.push('Secure');
        res.append('Set-Cookie', parts.join('; '));
    }

    // 1. 死活監視 & 総合ヘルスチェック (/api/health — 内部詳細は管理者のみ返却)
    router.get('/api/health', async (req, res) => {
        try {
            const dbOk = await new Promise(r => db.get("SELECT 1 as ok", [], (e, row) => r(!e && row && Number(row.ok) === 1)));
            const isAdmin = Boolean(req.user && req.user.role === 'admin');
            if (!isAdmin) {
                return res.status(dbOk ? 200 : 503).json({
                    status: dbOk ? 'ok' : 'degraded',
                    timestamp: new Date().toISOString()
                });
            }
            const walPath = path.join(rootDir, 'database.sqlite-wal');
            const walBytes = (!db.isMySQL && fs.existsSync(walPath)) ? fs.statSync(walPath).size : 0;
            const freeGb = Math.round(getLocalFreeDiskGb() * 10) / 10;
            const whisperBin = await detectWhisperBinary(rootDir);
            const lru = lruCache ? lruCache.getStats() : null;
            const backups = backupManager ? backupManager.listBackups() : [];
            const remoteCfg = getRemoteConfig ? getRemoteConfig() : { enabled: false };

            res.status(dbOk ? 200 : 503).json({
                status: dbOk ? 'ok' : 'degraded',
                timestamp: new Date().toISOString(),
                uptime_seconds: Math.floor(process.uptime()),
                db: {
                    ok: dbOk,
                    dialect: db.dialect || 'sqlite',
                    version: db.serverVersion || '',
                    database: db.mysqlConfig ? db.mysqlConfig.database : 'database.sqlite',
                    wal_bytes: walBytes
                },
                disk: { free_gb: freeGb },
                workers: {
                    active_transcodes: activeTranscodeWorkers.size,
                    queued_transcodes: transcodeQueue.length,
                    active_downloads: activeDownloadWorkers.size,
                    queued_downloads: globalDownloadQueue.length
                },
                remote_storage: { enabled: Boolean(remoteCfg.enabled) },
                lru_cache: lru,
                whisper_available: Boolean(whisperBin),
                latest_backup: backups[0] || null
            });
        } catch (e) {
            res.status(503).json({ status: 'error' });
        }
    });

    // 2. DB バックアップ管理 API
    router.get('/api/admin/backups', requireAdmin, (req, res) => {
        res.json({ backups: backupManager.listBackups() });
    });

    router.post('/api/admin/backups', requireAdmin, async (req, res) => {
        try {
            const info = await backupManager.runBackup({ reason: 'manual', uploadRemote: true });
            recordAuditLog(req, 'db_backup_created', info.filename, `size=${info.size},remote=${info.remoteUploaded}`);
            res.json({ message: 'データベースのバックアップを作成しました', backup: info });
        } catch (e) {
            res.status(500).json({ error: 'バックアップ作成エラー: ' + e.message });
        }
    });

    router.get('/api/admin/backups/:filename', requireAdmin, (req, res) => {
        const fp = backupManager.getBackupFilePath(req.params.filename);
        if (!fp) return res.status(404).json({ error: 'バックアップファイルが見つかりません' });
        recordAuditLog(req, 'db_backup_downloaded', req.params.filename, '');
        res.download(fp);
    });

    // 3. ローカル LRU ホットキャッシュ管理 API
    router.get('/api/admin/lru-cache', requireAdmin, (req, res) => {
        res.json(lruCache ? lruCache.getStats() : { totalBytes: 0, maxBytes: 0, fileCount: 0, hits: 0, misses: 0 });
    });

    router.post('/api/admin/lru-cache/clear', requireAdmin, (req, res) => {
        if (lruCache && fs.existsSync(lruCache.cacheRoot)) {
            try {
                fs.rmSync(lruCache.cacheRoot, { recursive: true, force: true });
                fs.mkdirSync(lruCache.cacheRoot, { recursive: true });
            } catch (e) {}
        }
        recordAuditLog(req, 'lru_cache_cleared', 'remote_cache', '');
        res.json({ message: '拡張ROM用ローカルキャッシュをすべてクリアしました' });
    });

    // 4. DB チャプター & アニメ OP/ED 自動検出 (Intro Skipper)
    router.get('/api/videos/:id/chapters', async (req, res) => {
        if (typeof checkVideoReadAccess === 'function') {
            const access = await checkVideoReadAccess(req, String(req.params.id || ''));
            if (!access.ok) return res.status(access.status || 403).json([]);
        }
        db.all("SELECT id, title, start_sec, end_sec, kind FROM video_chapters WHERE video_id = ? ORDER BY start_sec ASC", [req.params.id], (err, rows) => {
            res.json(rows || []);
        });
    });

    router.post('/api/videos/:id/chapters', requireAuth, (req, res) => {
        const vid = req.params.id;
        db.get("SELECT uploader_id FROM videos WHERE id = ?", [vid], (err, v) => {
            if (!v) return res.status(404).json({ error: '動画が見つかりません' });
            if (v.uploader_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
            const chapters = Array.isArray(req.body.chapters) ? req.body.chapters : [];
            db.serialize(() => {
                db.run("DELETE FROM video_chapters WHERE video_id = ?", [vid]);
                const stmt = db.prepare("INSERT INTO video_chapters (video_id, title, start_sec, end_sec, kind) VALUES (?, ?, ?, ?, ?)");
                chapters.forEach(c => {
                    stmt.run([vid, String(c.title || 'チャプター').slice(0, 120), Number(c.start_sec) || 0, Number(c.end_sec) || 0, String(c.kind || 'chapter')]);
                });
                stmt.finalize(() => res.json({ message: 'チャプターを保存しました', count: chapters.length }));
            });
        });
    });

    router.get('/api/playlists/:id/detect-intros/status', async (req, res) => {
        const playlistId = req.params.id;
        const pl = await new Promise(r => db.get("SELECT id, user_id, visibility FROM playlists WHERE id = ?", [playlistId], (e, row) => r(row || null)));
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        const isOwnerOrAdmin = Boolean(req.user && (Number(pl.user_id) === Number(req.user.id) || req.user.role === 'admin'));
        if (pl.visibility === 'private' && !isOwnerOrAdmin) {
            return res.status(403).json({ error: 'アクセス権限がありません' });
        }
        const seasonNumber = Math.max(1, parseInt(req.query.season || '1', 10) || 1);
        const statusObj = getIntroDetectStatus(playlistId, seasonNumber);
        if (statusObj.status === 'idle') {
            try {
                const rows = await new Promise(r => db.all(`
                    SELECT v.id, v.title, pv.position,
                           vc.kind, vc.start_sec, vc.end_sec
                    FROM playlist_videos pv
                    JOIN videos v ON v.id = pv.video_id
                    LEFT JOIN video_chapters vc ON vc.video_id = v.id AND vc.kind IN ('op', 'ed')
                    WHERE pv.playlist_id = ? AND COALESCE(pv.season_number, 1) = ? AND v.status = 'ready'
                    ORDER BY pv.position ASC, vc.start_sec ASC
                `, [playlistId, seasonNumber], (e, rs) => r(rs || [])));
                const epMap = new Map();
                for (const r of rows) {
                    if (!epMap.has(r.id)) {
                        epMap.set(r.id, { videoId: r.id, title: r.title, position: r.position, op: null, ed: null });
                    }
                    const ent = epMap.get(r.id);
                    const fmt = (sec) => {
                        const s = Math.max(0, Math.round(Number(sec) || 0));
                        return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
                    };
                    if (r.kind === 'op' && !ent.op) {
                        ent.op = { start_sec: r.start_sec, end_sec: r.end_sec, label: `${fmt(r.start_sec)}〜${fmt(r.end_sec)}` };
                    } else if (r.kind === 'ed' && !ent.ed) {
                        ent.ed = { start_sec: r.start_sec, end_sec: r.end_sec, label: `${fmt(r.start_sec)}〜${fmt(r.end_sec)}` };
                    }
                }
                const list = Array.from(epMap.values());
                statusObj.existingSummary = {
                    totalEpisodes: list.length,
                    withOp: list.filter(x => x.op).length,
                    withEd: list.filter(x => x.ed).length,
                    details: list
                };
            } catch (e) {}
        }
        res.json(statusObj);
    });

    router.post('/api/playlists/:id/detect-intros', requireAuth, async (req, res) => {
        const pl = await new Promise(r => db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (e, row) => r(row)));
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.user_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
        const seasonNumber = Math.max(1, parseInt((req.body && req.body.season_number) || '1', 10) || 1);
        const result = startIntroDetectJob({
            db,
            rootDir,
            playlistId: pl.id,
            seasonNumber,
            downloadFileFromRemote
        });
        recordAuditLog(req, 'intro_detect_started', `${pl.id}:s${seasonNumber}`, result.alreadyRunning ? 'already_running' : 'started');
        res.status(202).json({
            message: result.alreadyRunning
                ? `シーズン${seasonNumber}のOP/ED解析はすでに進行中です`
                : `シーズン${seasonNumber}のOP/ED高精度解析をバックグラウンドで開始しました`,
            ...result
        });
    });

    // 5. 視聴ヒートマップ (DB負荷軽減のため停止・旧クライアント互換用ノーオペ応答)
    router.post('/api/videos/:id/heatmap-hit', (_req, res) => {
        res.json({ ok: true, disabled: true });
    });

    router.get('/api/videos/:id/heatmap', (_req, res) => {
        res.json({ buckets: [], maxHits: 0, disabled: true });
    });

    // 6. 期限付き・回数制限付きゲスト共有リンク (share_links)
    router.get('/api/videos/:id/share-links', requireAuth, (req, res) => {
        const vid = req.params.id;
        db.get("SELECT uploader_id FROM videos WHERE id = ?", [vid], (err, v) => {
            if (!v) return res.status(404).json({ error: '動画が見つかりません' });
            if (v.uploader_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
            db.all("SELECT * FROM share_links WHERE video_id = ? ORDER BY created_at DESC", [vid], (e, rows) => res.json(rows || []));
        });
    });

    router.post('/api/videos/:id/share-links', requireAuth, (req, res) => {
        const vid = req.params.id;
        db.get("SELECT uploader_id FROM videos WHERE id = ?", [vid], (err, v) => {
            if (!v) return res.status(404).json({ error: '動画が見つかりません' });
            if (v.uploader_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
            const expireHours = Math.max(0, Math.min(8760, parseInt(req.body.expire_hours, 10) || 24));
            const maxViews = Math.max(0, Math.min(10000, parseInt(req.body.max_views, 10) || 0));
            const note = String(req.body.note || '').trim().slice(0, 100);
            const token = crypto.randomBytes(16).toString('hex');
            const expiresAt = expireHours > 0 ? new Date(Date.now() + expireHours * 3600 * 1000).toISOString() : null;
            db.run(
                "INSERT INTO share_links (token, video_id, created_by, expires_at, max_views, views_used, note) VALUES (?, ?, ?, ?, ?, 0, ?)",
                [token, vid, req.user.id, expiresAt, maxViews, note],
                (insErr) => {
                    if (insErr) return res.status(500).json({ error: insErr.message });
                    recordAuditLog(req, 'share_link_created', vid, `exp=${expireHours}h,max=${maxViews}`);
                    res.json({
                        token,
                        url: `/video/watch.html?id=${encodeURIComponent(vid)}&share=${token}`,
                        expires_at: expiresAt,
                        max_views: maxViews
                    });
                }
            );
        });
    });

    router.delete('/api/share-links/:token', requireAuth, (req, res) => {
        db.get("SELECT * FROM share_links WHERE token = ?", [req.params.token], (err, row) => {
            if (!row) return res.status(404).json({ error: '共有リンクが見つかりません' });
            if (row.created_by !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
            db.run("DELETE FROM share_links WHERE token = ?", [req.params.token], () => {
                recordAuditLog(req, 'share_link_revoked', row.video_id, row.token.slice(0, 8));
                res.json({ message: '共有リンクを無効化しました' });
            });
        });
    });

    // 7. マルチプロフィール & キッズモード PIN 保護 (サーバー側Cookie連携 + プロフィール別履歴/マイリスト完全分離)
    router.get('/api/profiles', requireAuth, (req, res) => {
        const activePid = req.activeProfile ? req.activeProfile.id : 0;
        db.all(`
            SELECT p.id, p.name, p.avatar_color, p.is_kids, p.max_rating,
                   (p.pin_hash IS NOT NULL AND p.pin_hash != '') as has_pin,
                   (SELECT COUNT(*) FROM profile_video_progress pv WHERE pv.user_id = p.user_id AND pv.profile_id = p.id AND pv.position > 3) as history_count,
                   (SELECT COUNT(*) FROM profile_watchlist pw WHERE pw.user_id = p.user_id AND pw.profile_id = p.id) as watchlist_count
            FROM user_profiles p
            WHERE p.user_id = ?
            ORDER BY p.id ASC
        `, [req.user.id], (err, rows) => {
            if (!rows || rows.length === 0) {
                const defName = req.user.display_name || req.user.username || 'メイン';
                db.run("INSERT INTO user_profiles (user_id, name, avatar_color, is_kids, max_rating) VALUES (?, ?, '#0ea5e9', 0, 'all')", [req.user.id, defName], function () {
                    if (invalidateUserProfileCache) invalidateUserProfileCache(req.user.id);
                    res.json([{ id: this.lastID, name: defName, avatar_color: '#0ea5e9', is_kids: 0, max_rating: 'all', has_pin: 0, history_count: 0, watchlist_count: 0, is_active: true }]);
                });
                return;
            }
            res.json(rows.map(r => ({ ...r, is_active: Number(r.id) === Number(activePid) })));
        });
    });

    router.post('/api/profiles', requireAuth, (req, res) => {
        if (req.activeProfile && req.activeProfile.is_kids) {
            return res.status(403).json({ error: 'キッズプロフィールからはプロフィールを作成できません' });
        }
        const name = String(req.body.name || '').trim().slice(0, 24);
        const isKids = req.body.is_kids ? 1 : 0;
        const rawRating = String(req.body.max_rating || 'all');
        const maxRating = isKids ? 'G' : (['all', 'G', 'PG12', 'R15+', 'R18+'].includes(rawRating) ? rawRating : 'all');
        const rawColor = String(req.body.avatar_color || (isKids ? '#10b981' : '#0ea5e9')).trim();
        const avatarColor = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.toLowerCase() : (isKids ? '#10b981' : '#0ea5e9');
        const pin = String(req.body.pin || '').trim();
        if (!name) return res.status(400).json({ error: 'プロフィール名を入力してください' });
        if (pin && !/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'PINは4桁の数字で入力してください' });
        const pinHash = /^\d{4}$/.test(pin) ? hashProfilePin(pin) : '';
        db.run(
            "INSERT INTO user_profiles (user_id, name, avatar_color, is_kids, max_rating, pin_hash) VALUES (?, ?, ?, ?, ?, ?)",
            [req.user.id, name, avatarColor, isKids, maxRating, pinHash],
            function (err) {
                if (err) return res.status(500).json({ error: 'プロフィール作成エラー' });
                if (invalidateUserProfileCache) invalidateUserProfileCache(req.user.id);
                res.json({ id: this.lastID, name, avatar_color: avatarColor, is_kids: isKids, max_rating: maxRating, has_pin: Boolean(pinHash), history_count: 0, watchlist_count: 0 });
            }
        );
    });

    router.put('/api/profiles/:id', requireAuth, (req, res) => {
        const pid = parseInt(req.params.id, 10);
        if (req.activeProfile && req.activeProfile.is_kids && Number(req.activeProfile.id) !== pid) {
            return res.status(403).json({ error: 'キッズプロフィールからは他のプロフィールを編集できません' });
        }
        db.get("SELECT * FROM user_profiles WHERE id = ? AND user_id = ?", [pid, req.user.id], (err, prof) => {
            if (!prof) return res.status(404).json({ error: 'プロフィールが見つかりません' });
            // PIN保護されたプロフィールを編集する場合（PIN解除・変更やキッズ設定解除を含む）は現在PINを厳格検証
            const needsPin = Boolean(prof.pin_hash) && (
                (req.activeProfile && Number(req.activeProfile.id) !== Number(prof.id)) ||
                Boolean(req.body.clear_pin) ||
                (req.body.pin !== undefined && String(req.body.pin).trim() !== '') ||
                (req.body.is_kids !== undefined && Boolean(req.body.is_kids) !== Boolean(prof.is_kids)) ||
                (req.body.max_rating !== undefined && String(req.body.max_rating) !== String(prof.max_rating || 'all'))
            );
            if (needsPin) {
                if (!checkPinRateLimit(req.user.id)) {
                    return res.status(429).json({ error: 'PINの試行回数が上限に達しました。15分後に再度お試しください。', requirePin: true });
                }
                const curPin = String(req.body.current_pin || '').trim();
                if (!verifyProfilePin(curPin, prof.pin_hash, req.user.id)) {
                    recordPinFailure(req.user.id);
                    return res.status(403).json({ error: 'PIN保護されたプロフィールを変更するには現在の4桁PINが必要です', requirePin: true });
                }
                clearPinFailure(req.user.id);
            }
            const name = req.body.name !== undefined ? String(req.body.name || '').trim().slice(0, 24) : prof.name;
            if (!name) return res.status(400).json({ error: 'プロフィール名を入力してください' });
            const isKids = req.body.is_kids !== undefined ? (req.body.is_kids ? 1 : 0) : prof.is_kids;
            const rawRating = String(req.body.max_rating !== undefined ? req.body.max_rating : (prof.max_rating || 'all'));
            const maxRating = isKids ? 'G' : (['all', 'G', 'PG12', 'R15+', 'R18+'].includes(rawRating) ? rawRating : 'all');
            const rawColor = String(req.body.avatar_color || prof.avatar_color || '#0ea5e9').trim();
            const avatarColor = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.toLowerCase() : (prof.avatar_color || '#0ea5e9');
            let pinHash = prof.pin_hash || '';
            if (req.body.clear_pin) {
                pinHash = '';
            } else if (req.body.pin !== undefined && String(req.body.pin).trim() !== '') {
                const newPin = String(req.body.pin).trim();
                if (!/^\d{4}$/.test(newPin)) return res.status(400).json({ error: 'PINは4桁の数字で入力してください' });
                pinHash = hashProfilePin(newPin);
            }
            db.run(
                "UPDATE user_profiles SET name = ?, avatar_color = ?, is_kids = ?, max_rating = ?, pin_hash = ? WHERE id = ? AND user_id = ?",
                [name, avatarColor, isKids, maxRating, pinHash, pid, req.user.id],
                (uErr) => {
                    if (uErr) return res.status(500).json({ error: 'プロフィール更新エラー' });
                    if (invalidateUserProfileCache) invalidateUserProfileCache(req.user.id);
                    res.json({
                        message: 'プロフィールを更新しました',
                        profile: { id: pid, name, avatar_color: avatarColor, is_kids: Boolean(isKids), max_rating: maxRating, has_pin: Boolean(pinHash) }
                    });
                }
            );
        });
    });

    router.post('/api/profiles/switch', requireAuth, (req, res) => {
        const targetId = parseInt(req.body.profileId, 10);
        const pin = String(req.body.pin || '').trim();
        db.get("SELECT * FROM user_profiles WHERE id = ? AND user_id = ?", [targetId, req.user.id], (err, prof) => {
            if (!prof) return res.status(404).json({ error: 'プロフィールが見つかりません' });
            if (prof.pin_hash) {
                if (!checkPinRateLimit(req.user.id)) {
                    return res.status(429).json({ error: 'PINの試行回数が上限に達しました。15分後に再度お試しください。', requirePin: true });
                }
                if (!verifyProfilePin(pin, prof.pin_hash, req.user.id)) {
                    recordPinFailure(req.user.id);
                    return res.status(403).json({ error: 'PINコード (4桁) が正しくありません', requirePin: true });
                }
                clearPinFailure(req.user.id);
                // 旧SHA-256ハッシュならscryptへ自動アップグレード
                if (!prof.pin_hash.startsWith('scrypt$')) {
                    db.run("UPDATE user_profiles SET pin_hash = ? WHERE id = ?", [hashProfilePin(pin), prof.id], () => {
                        if (invalidateUserProfileCache) invalidateUserProfileCache(req.user.id);
                    });
                }
            }
            setProfileCookie(req, res, prof.id);
            res.json({
                profile: {
                    id: prof.id,
                    name: prof.name,
                    avatar_color: prof.avatar_color,
                    is_kids: Boolean(prof.is_kids),
                    max_rating: prof.is_kids ? 'G' : (prof.max_rating || 'all'),
                    has_pin: Boolean(prof.pin_hash)
                }
            });
        });
    });

    router.delete('/api/profiles/:id', requireAuth, (req, res) => {
        const pid = parseInt(req.params.id, 10);
        if (req.activeProfile && req.activeProfile.is_kids) {
            return res.status(403).json({ error: 'キッズプロフィールからはプロフィールを削除できません' });
        }
        db.all("SELECT id, pin_hash FROM user_profiles WHERE user_id = ? ORDER BY id ASC", [req.user.id], (err, rows) => {
            if (!rows || rows.length <= 1) {
                return res.status(400).json({ error: '最後の1つのプロフィールは削除できません' });
            }
            const target = rows.find(r => Number(r.id) === pid);
            if (!target) return res.status(404).json({ error: 'プロフィールが見つかりません' });
            if (target.pin_hash) {
                if (!checkPinRateLimit(req.user.id)) {
                    return res.status(429).json({ error: 'PINの試行回数が上限に達しました。15分後に再度お試しください。', requirePin: true });
                }
                const curPin = String((req.body && (req.body.current_pin || req.body.pin)) || req.headers['x-profile-pin'] || '').trim();
                if (!verifyProfilePin(curPin, target.pin_hash, req.user.id)) {
                    recordPinFailure(req.user.id);
                    return res.status(403).json({ error: 'PIN保護されたプロフィールを削除するには4桁PINが必要です', requirePin: true });
                }
                clearPinFailure(req.user.id);
            }
            db.serialize(() => {
                db.run("DELETE FROM user_profiles WHERE id = ? AND user_id = ?", [pid, req.user.id]);
                db.run("DELETE FROM profile_video_progress WHERE user_id = ? AND profile_id = ?", [req.user.id, pid]);
                db.run("DELETE FROM profile_watchlist WHERE user_id = ? AND profile_id = ?", [req.user.id, pid], () => {
                    if (invalidateUserProfileCache) invalidateUserProfileCache(req.user.id);
                    const fallback = rows.find(r => Number(r.id) !== pid);
                    if (req.activeProfile && Number(req.activeProfile.id) === pid && fallback) {
                        setProfileCookie(req, res, fallback.id);
                    }
                    res.json({ message: 'プロフィールを削除しました', fallbackProfileId: fallback ? fallback.id : null });
                });
            });
        });
    });

    // 8. マルチ音声トラック取得・ローカルWhisper自動導入＆文字起こし・セリフ全文検索
    router.get('/api/admin/whisper/status', requireAdmin, async (req, res) => {
        const bin = await detectWhisperBinary(rootDir);
        res.json({
            available: Boolean(bin),
            bin,
            install: getWhisperInstallState()
        });
    });

    router.post('/api/admin/whisper/install', requireAdmin, async (req, res) => {
        recordAuditLog(req, 'whisper_install_triggered', 'faster-whisper', '');
        const result = await installLocalWhisper(rootDir);
        res.json(result);
    });

    router.get('/api/videos/:id/audio-tracks', async (req, res) => {
        const vid = String(req.params.id || '');
        if (typeof isSafeId === 'function' && !isSafeId(vid)) return res.status(400).json([]);
        if (typeof checkVideoReadAccess === 'function') {
            const access = await checkVideoReadAccess(req, vid);
            if (!access.ok) return res.status(access.status || 403).json([]);
        }
        const origPath = typeof resolveInside === 'function'
            ? resolveInside(path.join(rootDir, 'uploads'), vid, 'original.mp4')
            : path.join(rootDir, 'uploads', vid, 'original.mp4');
        if (!origPath) return res.status(400).json([]);
        const tracks = await probeAudioTracks(origPath);
        res.json(tracks);
    });

    router.get('/api/videos/:id/transcribe/status', async (req, res) => {
        const vid = String(req.params.id || '');
        if (typeof checkVideoReadAccess === 'function') {
            const access = await checkVideoReadAccess(req, vid);
            if (!access.ok) return res.status(access.status || 403).json({ status: 'forbidden' });
        }
        res.json(getWhisperTranscribeStatus(vid));
    });

    router.get('/api/whisper/jobs', requireAuth, async (req, res) => {
        const jobs = listWhisperTranscribeJobs();
        if (jobs.length === 0) return res.json([]);
        const vids = [...new Set(jobs.map(j => j.videoId))];
        const placeholders = vids.map(() => '?').join(',');
        const rows = await new Promise(r => db.all(`SELECT id, title, uploader_id FROM videos WHERE id IN (${placeholders})`, vids, (e, rs) => r(rs || [])));
        const vMap = new Map(rows.map(r => [r.id, r]));
        const isAdmin = req.user.role === 'admin';
        const filtered = jobs
            .filter(j => {
                const v = vMap.get(j.videoId);
                return isAdmin || (v && Number(v.uploader_id) === Number(req.user.id));
            })
            .map(j => ({
                ...j,
                video_title: (vMap.get(j.videoId) && vMap.get(j.videoId).title) || j.videoId
            }));
        res.json(filtered);
    });

    router.post('/api/whisper/batch', requireAuth, async (req, res) => {
        const videoIds = Array.isArray(req.body && req.body.videoIds) ? req.body.videoIds.map(String).filter(Boolean).slice(0, 50) : [];
        if (videoIds.length === 0) return res.status(400).json({ error: '対象動画を選択してください' });
        const bin = await detectWhisperBinary(rootDir);
        const remoteWhisperOk = typeof deps.isRemoteWhisperAvailable === 'function' && deps.isRemoteWhisperAvailable();
        if (!bin && !remoteWhisperOk) return res.status(400).json({ error: 'ローカル Whisper が未導入です。変換・画質設定から導入するか、拡張ROMのWhisperを有効にしてください。' });
        const lang = String((req.body && req.body.lang) || 'ja').replace(/[^a-zA-Z-]/g, '').slice(0, 8) || 'ja';
        const model = String((req.body && req.body.model) || 'small').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'small';
        const isAdmin = req.user.role === 'admin';
        const placeholders = videoIds.map(() => '?').join(',');
        const rows = await new Promise(r => db.all(`SELECT id, uploader_id FROM videos WHERE id IN (${placeholders})`, videoIds, (e, rs) => r(rs || [])));
        const allowedIds = rows.filter(v => isAdmin || Number(v.uploader_id) === Number(req.user.id)).map(v => v.id);
        if (allowedIds.length === 0) return res.status(403).json({ error: '実行権限のある動画がありません' });

        const jobs = [];
        for (const vid of allowedIds) {
            const r = startWhisperTranscribeJob({
                videoId: vid,
                rootDir,
                db,
                lang,
                model,
                ftsAvailable: getFtsAvailable(),
                downloadFileFromRemote
            });
            jobs.push(r.job);
        }
        recordAuditLog(req, 'whisper_batch_started', `${allowedIds.length} videos`, `model=${model},lang=${lang}`);
        res.status(202).json({
            message: `${allowedIds.length}本の動画を Whisper (${model} / ${lang}) キューへ追加しました（1本ずつ順番に処理されます）`,
            count: allowedIds.length,
            jobs
        });
    });

    router.post('/api/videos/:id/transcribe', requireAuth, async (req, res) => {
        const vid = req.params.id;
        const v = await new Promise(r => db.get("SELECT uploader_id FROM videos WHERE id = ?", [vid], (e, row) => r(row)));
        if (!v) return res.status(404).json({ error: '動画が見つかりません' });
        if (v.uploader_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
        const bin = await detectWhisperBinary(rootDir);
        const remoteWhisperOk = typeof deps.isRemoteWhisperAvailable === 'function' && deps.isRemoteWhisperAvailable();
        if (!bin && !remoteWhisperOk) {
            return res.status(400).json({ error: 'ローカル Whisper が未導入です。管理画面（Studio → 変換・画質設定）から導入するか、拡張ROMのWhisperを有効にしてください。' });
        }
        const lang = String((req.body && req.body.lang) || 'ja').replace(/[^a-zA-Z-]/g, '').slice(0, 8) || 'ja';
        const model = String((req.body && req.body.model) || 'small').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'small';
        const result = startWhisperTranscribeJob({
            videoId: vid,
            rootDir,
            db,
            lang,
            model,
            ftsAvailable: getFtsAvailable(),
            downloadFileFromRemote
        });
        res.status(202).json({
            message: result.alreadyRunning
                ? 'すでに文字起こしが実行中または待機中です'
                : `Whisper (${model} / ${lang}) でAI字幕生成を開始しました`,
            ...result
        });
    });

    // 既存字幕のセリフ全文検索 (「あのセリフ何話の何分？」複数語AND検索・多言語対応)
    router.get('/api/search/transcript', (req, res) => {
        const q = String(req.query.q || '').trim();
        if (!q) return res.json([]);
        const tokens = q.split(/[\s\u3000]+/).map(s => s.trim()).filter(Boolean).slice(0, 6);
        if (tokens.length === 0) return res.json([]);
        const effMaxRating = getEffectiveMaxRating ? getEffectiveMaxRating(req, req.query.maxRating) : String(req.query.maxRating || 'all');
        const isAdmin = req.user && req.user.role === 'admin';
        const uid = req.user ? req.user.id : -1;
        const likeClauses = tokens.map(() => 'LOWER(c.text) LIKE LOWER(?)').join(' AND ');
        const params = [...tokens.map(t => `%${t}%`), isAdmin ? 1 : 0, uid];
        db.all(`
            SELECT c.video_id, c.start_sec, c.text,
                   v.title AS video_title, v.thumbnail, v.duration, v.views, v.created_at,
                   v.rating, v.visibility, v.uploader_id,
                   COALESCE(u.display_name, u.username, '') AS uploader_name
            FROM subtitle_cues c
            JOIN videos v ON v.id = c.video_id
            LEFT JOIN users u ON u.id = v.uploader_id
            WHERE (${likeClauses})
              AND v.status IN ('ready', 'processing')
              AND (v.visibility = 'public' OR ? = 1 OR v.uploader_id = ?)
            ORDER BY v.views DESC, c.start_sec ASC
            LIMIT 80
        `, params, (err, rows) => {
            if (err) return res.json([]);
            const seenHit = new Set();
            const filtered = [];
            for (const r of (rows || [])) {
                if (isAllowedByMaxRating && !isAllowedByMaxRating(r.rating, effMaxRating)) continue;
                const dedupKey = `${r.video_id}|${Math.floor(Number(r.start_sec || 0) / 2)}|${String(r.text || '').trim().toLowerCase()}`;
                if (seenHit.has(dedupKey)) continue;
                seenHit.add(dedupKey);
                filtered.push({
                    id: r.video_id,
                    video_id: r.video_id,
                    title: r.video_title || '',
                    video_title: r.video_title || '',
                    start_sec: Number(r.start_sec || 0),
                    text: r.text || '',
                    thumbnail: r.thumbnail || 'thumbnail.jpg',
                    duration: Number(r.duration || 0),
                    views: Number(r.views || 0),
                    created_at: r.created_at || '',
                    rating: r.rating || 'G',
                    uploader_id: r.uploader_id || 0,
                    uploader_name: r.uploader_name || ''
                });
                if (filtered.length >= 40) break;
            }
            res.json(filtered);
        });
    });

    // 9. AniList 公式アニメメタデータ補完 & 放送スケジュールカレンダー
    router.post('/api/playlists/:id/enrich-metadata', requireAuth, async (req, res) => {
        const pl = await new Promise(r => db.get("SELECT * FROM playlists WHERE id = ?", [req.params.id], (e, row) => r(row)));
        if (!pl) return res.status(404).json({ error: 'プレイリストが見つかりません' });
        if (pl.user_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '権限がありません' });
        try {
            const meta = await enrichPlaylistWithAniList({
                db,
                playlistId: pl.id,
                customQuery: (req.body && req.body.query) || '',
                saveRemoteThumbnailAsJpg,
                rootDir
            });
            res.json({ message: `AniList から公式メタデータ (${meta.nativeTitle || meta.romajiTitle}) を取得しました`, metadata: meta });
        } catch (e) {
            res.status(400).json({ error: e.message });
        }
    });

    router.get('/api/calendar/schedule', async (req, res) => {
        const nowLocal = db.formatLocalDateTime ? db.formatLocalDateTime() : new Date().toISOString().slice(0, 19).replace('T', ' ');
        const [playlists, schedVideos, schedLives] = await Promise.all([
            new Promise(r => db.all("SELECT id, title, thumbnail, metadata_json, auto_sync_interval_hours FROM playlists WHERE visibility = 'public' OR visibility IS NULL", [], (e, rows) => r(rows || []))),
            new Promise(r => db.all("SELECT id, title, thumbnail, scheduled_at FROM videos WHERE visibility = 'public' AND scheduled_at IS NOT NULL AND scheduled_at > ? ORDER BY scheduled_at ASC LIMIT 20", [nowLocal], (e, rows) => r(rows || []))),
            new Promise(r => db.all("SELECT id, title, thumbnail, scheduled_at FROM live_streams WHERE (visibility = 'public' OR visibility IS NULL) AND scheduled_at IS NOT NULL AND scheduled_at > ? ORDER BY scheduled_at ASC LIMIT 20", [nowLocal], (e, rows) => r(rows || [])))
        ]);
        const airingSeries = [];
        for (const p of playlists) {
            if (!p.metadata_json) continue;
            try {
                const m = JSON.parse(p.metadata_json);
                if (m && m.nextAiringEpisode && m.nextAiringEpisode.airingAt) {
                    airingSeries.push({
                        playlistId: p.id,
                        title: p.title,
                        thumbnail: p.thumbnail,
                        episode: m.nextAiringEpisode.episode,
                        airingAtMs: m.nextAiringEpisode.airingAt * 1000,
                        studio: m.studio || '',
                        autoSyncHours: p.auto_sync_interval_hours || 0
                    });
                }
            } catch (e) {}
        }
        airingSeries.sort((a, b) => a.airingAtMs - b.airingAtMs);
        res.json({ airingSeries, scheduledVideos: schedVideos, scheduledLives: schedLives });
    });

    // 10. ライブチャットモデレーション & アーカイブ同期チャットリプレイ
    router.post('/api/live/moderate', requireAuth, (req, res) => {
        const { streamId, action, value, targetUserId } = req.body || {};
        db.get("SELECT * FROM live_streams WHERE id = ? OR stream_key = ?", [streamId, streamId], (err, st) => {
            if (!st) return res.status(404).json({ error: '配信が見つかりません' });
            if (st.uploader_id !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: '配信者または管理者のみ操作できます' });

            if (action === 'slow_mode') {
                const sec = Math.max(0, Math.min(300, parseInt(value, 10) || 0));
                db.run("UPDATE live_streams SET slow_mode_sec = ? WHERE id = ?", [sec, st.id], () => {
                    if (broadcastToRoom) broadcastToRoom(st.id, { type: 'mod_update', slow_mode_sec: sec });
                    res.json({ message: sec > 0 ? `スローモードを ${sec}秒 に設定しました` : 'スローモードを解除しました', slow_mode_sec: sec });
                });
                return;
            }
            if (action === 'pin') {
                const msg = String(value || '').trim().slice(0, 200);
                db.run("UPDATE live_streams SET pinned_message = ? WHERE id = ?", [msg, st.id], () => {
                    if (broadcastToRoom) broadcastToRoom(st.id, { type: 'mod_pin', pinned_message: msg });
                    res.json({ message: msg ? '固定メッセージを設定しました' : '固定メッセージを解除しました', pinned_message: msg });
                });
                return;
            }
            if (action === 'ng_words') {
                const words = String(value || '').trim().slice(0, 500);
                db.run("UPDATE live_streams SET ng_words = ? WHERE id = ?", [words, st.id], () => {
                    res.json({ message: 'NGワードリストを更新しました' });
                });
                return;
            }
            if (action === 'ban_user' && targetUserId) {
                const mins = Math.max(1, Math.min(10080, parseInt(value, 10) || 60));
                const until = new Date(Date.now() + mins * 60 * 1000).toISOString();
                const banSql = db.isMySQL
                    ? "REPLACE INTO live_chat_bans (stream_id, user_id, banned_until) VALUES (?, ?, ?)"
                    : "INSERT OR REPLACE INTO live_chat_bans (stream_id, user_id, banned_until) VALUES (?, ?, ?)";
                db.run(banSql, [st.id, targetUserId, until], () => {
                    recordAuditLog(req, 'live_chat_ban', `${st.id}:${targetUserId}`, `mins=${mins}`);
                    res.json({ message: `ユーザーを ${mins}分間 タイムアウトしました` });
                });
                return;
            }
            res.status(400).json({ error: '未対応のモデレーション操作です' });
        });
    });

    router.get('/api/videos/:id/chat-replay', async (req, res) => {
        if (typeof checkVideoReadAccess === 'function') {
            const access = await checkVideoReadAccess(req, String(req.params.id || ''));
            if (!access.ok) return res.status(access.status || 403).json({ available: false, messages: [] });
        }
        db.get("SELECT id, archive_stream_id, archive_started_at, created_at FROM videos WHERE id = ?", [req.params.id], (err, v) => {
            if (!v || !v.archive_stream_id) return res.json({ available: false, messages: [] });
            const baseMs = v.archive_started_at ? new Date(String(v.archive_started_at).replace(' ', 'T')).getTime() : 0;
            db.all(
                "SELECT id, username, display_name, message, created_at FROM live_chat WHERE stream_id = ? AND created_at >= COALESCE(?, '1970-01-01') ORDER BY id ASC LIMIT 2000",
                [v.archive_stream_id, v.archive_started_at || '1970-01-01'],
                (e2, rows) => {
                    const msgs = (rows || []).map(r => {
                        const tMs = new Date(String(r.created_at).replace(' ', 'T')).getTime();
                        const offsetSec = (baseMs > 0 && !isNaN(tMs)) ? Math.max(0, Math.floor((tMs - baseMs) / 1000)) : 0;
                        return { ...r, offset_sec: offsetSec };
                    });
                    res.json({ available: msgs.length > 0, messages: msgs });
                }
            );
        });
    });

    // 11. ユーザー別 再生・字幕設定 (再生速度・優先画質・自動再生・リピート・シャッフル・音量・字幕設定をアカウントごとに同期保存)
    const DEFAULT_SUBTITLE_SETTINGS = {
        fontFamily: 'gothic',
        fontSize: 100,
        color: '#ffffff',
        edgeStyle: 'outline',
        bgColor: '#000000',
        bgOpacity: 0,
        position: 'bottom',
        bottomOffsetPct: 6
    };
    const DEFAULT_PLAYER_SETTINGS = {
        playbackRate: 1,
        preferredQuality: 'auto',
        autoplayNext: true,
        repeatMode: false,
        shuffleMode: false,
        volume: 1,
        subtitleEnabled: false,
        subtitleLang: 'ja',
        subtitleStyle: { ...DEFAULT_SUBTITLE_SETTINGS }
    };
    const VALID_SUB_FONTS = new Set(['gothic', 'rounded', 'mincho', 'bold', 'mono']);
    const VALID_SUB_EDGES = new Set(['outline', 'shadow', 'heavy', 'none']);
    const VALID_SUB_POS = new Set(['bottom', 'mid_low', 'top']);
    const POS_TO_DEFAULT_OFFSET = { bottom: 6, mid_low: 18, top: 82 };
    const VALID_AUDIO_QUALITIES = new Set(['auto', 'atmos', 'lossless', 'alac', 'opus_hi', 'aac_hi', 'standard', 'saver', 'saver_aac']);
    const VALID_SPATIAL_MODES = new Set(['off', 'headphone', 'cinema', 'hall', 'studio']);
    const DEFAULT_AUDIO_DSP = {
        enabled: true,
        preset: 'flat',
        preampDb: 0,
        bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        bassBoost: 0,
        clarity: 0,
        spatialMode: 'off',
        spatialMix: 38,
        stereoWidth: 100,
        crossfeed: false,
        nightMode: false,
        audioQuality: 'auto',
        audioQualityWifi: 'auto',
        audioQualityCellular: 'saver',
        audioDownloadQuality: 'opus_hi',
        updatedAt: 0
    };
    const sanitizeAudioDspSettings = (raw) => {
        const src = (raw && typeof raw === 'object') ? raw : {};
        const clampNum = (v, min, max, fb) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fb;
        };
        const bands = Array.isArray(src.bands) && src.bands.length === 10
            ? src.bands.map(v => Math.round(clampNum(v, -12, 12, 0) * 10) / 10)
            : DEFAULT_AUDIO_DSP.bands.slice();
        const aq = VALID_AUDIO_QUALITIES.has(String(src.audioQuality || '')) ? String(src.audioQuality) : DEFAULT_AUDIO_DSP.audioQuality;
        const aqWifi = VALID_AUDIO_QUALITIES.has(String(src.audioQualityWifi || '')) ? String(src.audioQualityWifi) : aq;
        const aqCell = VALID_AUDIO_QUALITIES.has(String(src.audioQualityCellular || '')) ? String(src.audioQualityCellular) : DEFAULT_AUDIO_DSP.audioQualityCellular;
        const aqDl = VALID_AUDIO_QUALITIES.has(String(src.audioDownloadQuality || '')) ? String(src.audioDownloadQuality) : DEFAULT_AUDIO_DSP.audioDownloadQuality;
        return {
            enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_AUDIO_DSP.enabled,
            preset: String(src.preset || DEFAULT_AUDIO_DSP.preset).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'flat',
            preampDb: Math.round(clampNum(src.preampDb, -12, 12, 0) * 10) / 10,
            bands,
            bassBoost: Math.round(clampNum(src.bassBoost, 0, 100, 0)),
            clarity: Math.round(clampNum(src.clarity, 0, 100, 0)),
            spatialMode: VALID_SPATIAL_MODES.has(String(src.spatialMode || '')) ? String(src.spatialMode) : DEFAULT_AUDIO_DSP.spatialMode,
            spatialMix: Math.round(clampNum(src.spatialMix, 0, 100, 38)),
            stereoWidth: Math.round(clampNum(src.stereoWidth, 0, 160, 100)),
            crossfeed: src.crossfeed !== undefined ? Boolean(src.crossfeed) : DEFAULT_AUDIO_DSP.crossfeed,
            nightMode: src.nightMode !== undefined ? Boolean(src.nightMode) : DEFAULT_AUDIO_DSP.nightMode,
            audioQuality: aq,
            audioQualityWifi: aqWifi,
            audioQualityCellular: aqCell,
            audioDownloadQuality: aqDl,
            updatedAt: Number.isFinite(Number(src.updatedAt)) ? Number(src.updatedAt) : Date.now()
        };
    };
    const sanitizeSubtitleSettings = (raw) => {
        const src = (raw && typeof raw === 'object') ? raw : {};
        const hexOk = (v, fb) => /^#[0-9a-fA-F]{6}$/.test(String(v || '')) ? String(v).toLowerCase() : fb;
        const sizeNum = Math.round(Number(src.fontSize));
        const opNum = Math.round(Number(src.bgOpacity));
        const cleanPos = VALID_SUB_POS.has(src.position) ? src.position : DEFAULT_SUBTITLE_SETTINGS.position;
        const hasOffset = src.bottomOffsetPct !== undefined && src.bottomOffsetPct !== null && src.bottomOffsetPct !== '';
        const rawOffset = hasOffset ? Math.round(Number(src.bottomOffsetPct)) : (POS_TO_DEFAULT_OFFSET[cleanPos] ?? DEFAULT_SUBTITLE_SETTINGS.bottomOffsetPct);
        const cleanOffset = (!isNaN(rawOffset) && rawOffset >= 1 && rawOffset <= 88) ? rawOffset : DEFAULT_SUBTITLE_SETTINGS.bottomOffsetPct;
        const derivedPos = hasOffset ? (cleanOffset >= 65 ? 'top' : (cleanOffset >= 14 ? 'mid_low' : 'bottom')) : cleanPos;
        return {
            fontFamily: VALID_SUB_FONTS.has(src.fontFamily) ? src.fontFamily : DEFAULT_SUBTITLE_SETTINGS.fontFamily,
            fontSize: (!isNaN(sizeNum) && sizeNum >= 60 && sizeNum <= 200) ? sizeNum : DEFAULT_SUBTITLE_SETTINGS.fontSize,
            color: hexOk(src.color, DEFAULT_SUBTITLE_SETTINGS.color),
            edgeStyle: VALID_SUB_EDGES.has(src.edgeStyle) ? src.edgeStyle : DEFAULT_SUBTITLE_SETTINGS.edgeStyle,
            bgColor: hexOk(src.bgColor, DEFAULT_SUBTITLE_SETTINGS.bgColor),
            bgOpacity: (!isNaN(opNum) && opNum >= 0 && opNum <= 100) ? opNum : DEFAULT_SUBTITLE_SETTINGS.bgOpacity,
            position: derivedPos,
            bottomOffsetPct: cleanOffset
        };
    };
    const sanitizePlayerSettings = (raw, fallbackSubStyle = null) => {
        const src = (raw && typeof raw === 'object') ? raw : {};
        const rateNum = Number(src.playbackRate);
        const volNum = Number(src.volume);
        let prefQ = 'auto';
        if (src.preferredQuality !== undefined && src.preferredQuality !== 'auto' && src.preferredQuality !== '') {
            const qn = parseInt(String(src.preferredQuality), 10);
            if (!isNaN(qn) && qn >= 144 && qn <= 4320) prefQ = qn;
        }
        const subLang = String(src.subtitleLang || DEFAULT_PLAYER_SETTINGS.subtitleLang).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'ja';
        return {
            playbackRate: (!isNaN(rateNum) && rateNum >= 0.25 && rateNum <= 4) ? Math.round(rateNum * 100) / 100 : DEFAULT_PLAYER_SETTINGS.playbackRate,
            preferredQuality: prefQ,
            autoplayNext: src.autoplayNext !== undefined ? Boolean(src.autoplayNext) : DEFAULT_PLAYER_SETTINGS.autoplayNext,
            repeatMode: src.repeatMode !== undefined ? Boolean(src.repeatMode) : DEFAULT_PLAYER_SETTINGS.repeatMode,
            shuffleMode: src.shuffleMode !== undefined ? Boolean(src.shuffleMode) : DEFAULT_PLAYER_SETTINGS.shuffleMode,
            volume: (!isNaN(volNum) && volNum >= 0 && volNum <= 1) ? Math.round(volNum * 100) / 100 : DEFAULT_PLAYER_SETTINGS.volume,
            subtitleEnabled: src.subtitleEnabled !== undefined ? Boolean(src.subtitleEnabled) : DEFAULT_PLAYER_SETTINGS.subtitleEnabled,
            subtitleLang: subLang,
            subtitleStyle: sanitizeSubtitleSettings(src.subtitleStyle || fallbackSubStyle),
            audioDsp: sanitizeAudioDspSettings(src.audioDsp)
        };
    };

    router.get('/api/user/player-settings', requireAuth, (req, res) => {
        db.get("SELECT player_settings, subtitle_settings FROM users WHERE id = ?", [req.user.id], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            let parsedPlayer = null;
            let parsedSub = null;
            if (row && row.player_settings) {
                try { parsedPlayer = JSON.parse(row.player_settings); } catch (e) {}
            }
            if (row && row.subtitle_settings) {
                try { parsedSub = JSON.parse(row.subtitle_settings); } catch (e) {}
            }
            res.json({
                saved: Boolean(parsedPlayer || parsedSub),
                settings: sanitizePlayerSettings(parsedPlayer, parsedSub)
            });
        });
    });

    router.put('/api/user/player-settings', requireAuth, (req, res) => {
        const incoming = (req.body && (req.body.settings || req.body)) || {};
        db.get("SELECT player_settings, subtitle_settings FROM users WHERE id = ?", [req.user.id], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            let prevPlayer = {};
            let prevSub = null;
            if (row && row.player_settings) {
                try { prevPlayer = JSON.parse(row.player_settings) || {}; } catch (e) {}
            }
            if (row && row.subtitle_settings) {
                try { prevSub = JSON.parse(row.subtitle_settings); } catch (e) {}
            }
            const mergedRaw = {
                ...prevPlayer,
                ...incoming,
                subtitleStyle: incoming.subtitleStyle
                    ? { ...(prevPlayer.subtitleStyle || prevSub || {}), ...incoming.subtitleStyle }
                    : (prevPlayer.subtitleStyle || prevSub || undefined),
                audioDsp: incoming.audioDsp
                    ? { ...(prevPlayer.audioDsp || {}), ...incoming.audioDsp, updatedAt: Date.now() }
                    : (prevPlayer.audioDsp || undefined)
            };
            const clean = sanitizePlayerSettings(mergedRaw, prevSub);
            db.run(
                "UPDATE users SET player_settings = ?, subtitle_settings = ? WHERE id = ?",
                [JSON.stringify(clean), JSON.stringify(clean.subtitleStyle), req.user.id],
                (uErr) => {
                    if (uErr) return res.status(500).json({ error: uErr.message });
                    res.json({ message: '再生設定を保存しました', settings: clean });
                }
            );
        });
    });

    router.get('/api/user/subtitle-settings', requireAuth, (req, res) => {
        db.get("SELECT subtitle_settings, player_settings FROM users WHERE id = ?", [req.user.id], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            let parsed = null;
            if (row && row.subtitle_settings) {
                try { parsed = JSON.parse(row.subtitle_settings); } catch (e) {}
            }
            if (!parsed && row && row.player_settings) {
                try {
                    const ps = JSON.parse(row.player_settings);
                    if (ps && ps.subtitleStyle) parsed = ps.subtitleStyle;
                } catch (e) {}
            }
            res.json({
                saved: Boolean(parsed),
                settings: sanitizeSubtitleSettings(parsed)
            });
        });
    });

    router.put('/api/user/subtitle-settings', requireAuth, (req, res) => {
        const cleanSub = sanitizeSubtitleSettings(req.body && (req.body.settings || req.body));
        db.get("SELECT player_settings FROM users WHERE id = ?", [req.user.id], (err, row) => {
            let prevPlayer = {};
            if (!err && row && row.player_settings) {
                try { prevPlayer = JSON.parse(row.player_settings) || {}; } catch (e) {}
            }
            const cleanPlayer = sanitizePlayerSettings({ ...prevPlayer, subtitleStyle: cleanSub }, cleanSub);
            db.run(
                "UPDATE users SET subtitle_settings = ?, player_settings = ? WHERE id = ?",
                [JSON.stringify(cleanSub), JSON.stringify(cleanPlayer), req.user.id],
                (uErr) => {
                    if (uErr) return res.status(500).json({ error: uErr.message });
                    res.json({ message: '字幕の表示設定を保存しました', settings: cleanSub });
                }
            );
        });
    });

    // ==========================================
    // 11. 通知センター API (チャンネル登録の新着・ライブ通知)
    // ==========================================
    router.get('/api/notifications', requireAuth, (req, res) => {
        res.setHeader('Cache-Control', 'no-store, private');
        db.all(
            `SELECT n.*, u.display_name as actor_name, u.username as actor_username, u.icon as actor_icon
             FROM user_notifications n
             LEFT JOIN users u ON n.actor_id = u.id
             WHERE n.user_id = ?
             ORDER BY n.id DESC LIMIT 40`,
            [req.user.id],
            (err, rows) => {
                const list = Array.isArray(rows) ? rows : [];
                const unreadCount = list.filter(r => !r.is_read).length;
                res.json({ notifications: list, unreadCount });
            }
        );
    });

    router.post('/api/notifications/read', requireAuth, (req, res) => {
        const nid = parseInt((req.body && req.body.id) || '0', 10) || 0;
        if (nid > 0) {
            db.run('UPDATE user_notifications SET is_read = 1 WHERE id = ? AND user_id = ?', [nid, req.user.id], () => res.json({ ok: true }));
        } else {
            db.run('UPDATE user_notifications SET is_read = 1 WHERE user_id = ?', [req.user.id], () => res.json({ ok: true }));
        }
    });

    // ==========================================
    // 12. 視聴履歴管理 API (検索・個別削除・全削除・履歴一時停止)
    // ==========================================
    router.get('/api/history', requireAuth, (req, res) => {
        res.setHeader('Cache-Control', 'no-store, private');
        const pid = req.activeProfile ? req.activeProfile.id : 0;
        const q = String(req.query.q || '').trim().toLowerCase();
        db.get('SELECT COALESCE(history_paused, 0) as history_paused FROM users WHERE id = ?', [req.user.id], (uErr, uRow) => {
            const paused = Boolean(uRow && uRow.history_paused);
            db.all(
                `SELECT p.video_id, p.position, p.updated_at,
                        v.id, v.title, v.thumbnail, v.duration, v.category, v.views, v.rating, v.uploader_id,
                        u.display_name as uploader_name, u.username as uploader_username
                 FROM profile_video_progress p
                 JOIN videos v ON v.id = p.video_id
                 LEFT JOIN users u ON u.id = v.uploader_id
                 WHERE p.user_id = ? AND p.profile_id = ? AND v.status = 'ready'
                 ORDER BY p.updated_at DESC
                 LIMIT 200`,
                [req.user.id, pid],
                (err, rows) => {
                    let list = Array.isArray(rows) ? rows : [];
                    if (q) {
                        list = list.filter(r =>
                            String(r.title || '').toLowerCase().includes(q) ||
                            String(r.uploader_name || r.uploader_username || '').toLowerCase().includes(q)
                        );
                    }
                    res.json({ paused, profileId: pid, items: list });
                }
            );
        });
    });

    router.put('/api/history/pause', requireAuth, (req, res) => {
        const paused = req.body && req.body.paused ? 1 : 0;
        db.run('UPDATE users SET history_paused = ? WHERE id = ?', [paused, req.user.id], (err) => {
            if (err) return res.status(500).json({ error: '設定の保存に失敗しました' });
            res.json({ ok: true, paused: Boolean(paused) });
        });
    });

    router.delete('/api/history/:videoId', requireAuth, (req, res) => {
        const pid = req.activeProfile ? req.activeProfile.id : 0;
        const vid = String(req.params.videoId || '').trim();
        db.run('DELETE FROM profile_video_progress WHERE user_id = ? AND profile_id = ? AND video_id = ?', [req.user.id, pid, vid], () => {
            db.run('DELETE FROM video_progress WHERE user_id = ? AND video_id = ?', [req.user.id, vid], () => {
                res.json({ ok: true, videoId: vid });
            });
        });
    });

    router.delete('/api/history', requireAuth, (req, res) => {
        const pid = req.activeProfile ? req.activeProfile.id : 0;
        db.run('DELETE FROM profile_video_progress WHERE user_id = ? AND profile_id = ?', [req.user.id, pid], () => {
            res.json({ ok: true });
        });
    });

    // ==========================================
    // 13. ショート動画 (縦スワイプ) フィード API
    //     おすすめ順＋毎回ランダム揺らぎ / ショート終了後は3分超動画も自動補完
    // ==========================================
    router.get('/api/shorts', async (req, res) => {
        const effMaxRating = getEffectiveMaxRating ? getEffectiveMaxRating(req, req.query.maxRating) : 'all';
        const limit = Math.min(50, Math.max(5, parseInt(req.query.limit || '30', 10) || 30));
        const excludeRaw = String(req.query.exclude || '').trim();
        const excludeSet = new Set(
            excludeRaw
                ? excludeRaw.split(',').map(s => s.trim()).filter(Boolean).slice(0, 300)
                : []
        );

        try {
            // ログイン中ユーザーは視聴履歴・高評価・登録チャンネル・マイリストを取得
            const watchedSet = new Set();
            const catAffinity = new Map();
            const uploaderAffinity = new Map();
            const myLikesMap = new Map();
            const mySubsSet = new Set();
            const myWatchlistSet = new Set();
            if (req.user && req.user.id) {
                const pid = req.activeProfile ? req.activeProfile.id : 0;
                const [histRows, likeRows, subRows, wlRows] = await Promise.all([
                    new Promise(resolve => db.all(
                        `SELECT p.video_id, v.category, v.uploader_id
                         FROM profile_video_progress p
                         JOIN videos v ON v.id = p.video_id
                         WHERE p.user_id = ? AND p.profile_id = ?
                         ORDER BY p.updated_at DESC
                         LIMIT 80`,
                        [req.user.id, pid],
                        (e, rows) => resolve(rows || [])
                    )),
                    new Promise(resolve => db.all(
                        `SELECT vl.video_id, vl.type, v.category, v.uploader_id
                         FROM video_likes vl
                         JOIN videos v ON v.id = vl.video_id
                         WHERE vl.user_id = ?
                         LIMIT 160`,
                        [req.user.id],
                        (e, rows) => resolve(rows || [])
                    )),
                    new Promise(resolve => db.all(
                        `SELECT channel_id FROM subscriptions WHERE subscriber_id = ?`,
                        [req.user.id],
                        (e, rows) => resolve(rows || [])
                    )),
                    new Promise(resolve => db.all(
                        `SELECT video_id FROM profile_watchlist WHERE user_id = ? AND profile_id = ?`,
                        [req.user.id, pid],
                        (e, rows) => resolve(rows || [])
                    ))
                ]);
                for (const h of histRows) {
                    if (h.video_id) watchedSet.add(String(h.video_id));
                    if (h.category) catAffinity.set(h.category, (catAffinity.get(h.category) || 0) + 1);
                    if (h.uploader_id) uploaderAffinity.set(Number(h.uploader_id), (uploaderAffinity.get(Number(h.uploader_id)) || 0) + 1);
                }
                for (const lk of likeRows) {
                    if (lk.video_id) myLikesMap.set(String(lk.video_id), lk.type);
                    if (lk.type === 'like') {
                        if (lk.category) catAffinity.set(lk.category, (catAffinity.get(lk.category) || 0) + 2);
                        if (lk.uploader_id) uploaderAffinity.set(Number(lk.uploader_id), (uploaderAffinity.get(Number(lk.uploader_id)) || 0) + 2);
                    }
                }
                for (const s of subRows) {
                    if (s.channel_id) mySubsSet.add(Number(s.channel_id));
                }
                for (const w of wlRows) {
                    if (w.video_id) myWatchlistSet.add(String(w.video_id));
                }
            }

            const allRows = await new Promise((resolve, reject) => {
                db.all(
                    `SELECT v.id, v.title, v.description, v.tags, v.thumbnail, v.duration, v.views, v.category, v.rating,
                            v.orig_width, v.orig_height, v.uploader_id, v.created_at,
                            u.display_name as uploader_name, u.username as uploader_username, u.icon as uploader_icon,
                            (SELECT COUNT(*) FROM video_likes vl WHERE vl.video_id = v.id AND vl.type = 'like') as likes,
                            (SELECT COUNT(*) FROM comments c WHERE c.video_id = v.id) as comments_count
                     FROM videos v
                     LEFT JOIN users u ON u.id = v.uploader_id
                     WHERE v.status = 'ready' AND v.visibility = 'public'
                     ORDER BY v.created_at DESC
                     LIMIT 300`,
                    [],
                    (err, rows) => (err ? reject(err) : resolve(rows || []))
                );
            });

            const nowMs = Date.now();
            const shortPool = [];
            const fallbackPool = [];

            const scoreRow = (r, isShortCandidate) => {
                const views = Math.max(0, Number(r.views) || 0);
                const likes = Math.max(0, Number(r.likes) || 0);
                const comments = Math.max(0, Number(r.comments_count) || 0);
                const createdMs = r.created_at ? new Date(String(r.created_at).replace(' ', 'T')).getTime() : 0;
                const ageDays = (createdMs && isFinite(createdMs)) ? Math.max(0, (nowMs - createdMs) / 86400000) : 30;

                const engagement = Math.log1p(views) * 0.55 + Math.log1p(likes) * 1.15 + Math.log1p(comments) * 0.65;
                const recency = Math.max(0, 3.8 - ageDays * 0.10);
                const catBoost = r.category ? Math.min(3.2, (catAffinity.get(r.category) || 0) * 0.75) : 0;
                const upBoost = r.uploader_id ? Math.min(3.0, (uploaderAffinity.get(Number(r.uploader_id)) || 0) * 0.85) : 0;
                const subBoost = (r.uploader_id && mySubsSet.has(Number(r.uploader_id))) ? 1.4 : 0;
                const dislikePen = myLikesMap.get(String(r.id)) === 'dislike' ? -6.0 : 0;
                const seenDelta = watchedSet.has(String(r.id)) ? -2.4 : 2.8;
                const isVertical = (Number(r.orig_height) || 0) > (Number(r.orig_width) || 0) && (Number(r.orig_width) || 0) > 0;
                const verticalBoost = (isShortCandidate && isVertical) ? 1.2 : 0;

                const u = Math.max(1e-6, Math.min(1 - 1e-6, Math.random()));
                const gumbel = -Math.log(-Math.log(u)) * 1.45;
                const jitter = (Math.random() - 0.5) * 4.5 + gumbel;

                return engagement + recency + catBoost + upBoost + subBoost + dislikePen + seenDelta + verticalBoost + jitter;
            };

            for (const r of allRows) {
                if (excludeSet.has(String(r.id))) continue;
                if (isAllowedByMaxRating && !isAllowedByMaxRating(r.rating, effMaxRating)) continue;
                const w = Number(r.orig_width) || 0;
                const h = Number(r.orig_height) || 0;
                const dur = Number(r.duration) || 0;
                const isShort = (h > w && w > 0) || (dur > 0 && dur <= 180);
                const enriched = {
                    ...r,
                    is_short_pool: isShort,
                    my_like: myLikesMap.get(String(r.id)) || null,
                    is_subscribed: Boolean(r.uploader_id && mySubsSet.has(Number(r.uploader_id))),
                    in_watchlist: myWatchlistSet.has(String(r.id)),
                    _score: scoreRow(r, isShort)
                };
                if (isShort) shortPool.push(enriched);
                else fallbackPool.push(enriched);
            }

            shortPool.sort((a, b) => b._score - a._score);
            fallbackPool.sort((a, b) => b._score - a._score);

            const combined = shortPool.concat(fallbackPool);
            const sliced = combined.slice(0, limit).map(({ _score, ...rest }) => rest);
            res.json({
                items: sliced,
                shortCount: shortPool.length,
                fallbackCount: fallbackPool.length,
                hasMore: combined.length > sliced.length
            });
        } catch (err) {
            res.status(500).json({ error: 'ショート動画の取得に失敗しました', items: [] });
        }
    });

    // ショート視聴シグナル記録 (視聴時間・完了を履歴へ反映して次回おすすめ精度向上)
    router.post('/api/shorts/signal', (req, res) => {
        if (!req.user || !req.user.id) return res.status(204).end();
        const vid = String((req.body && req.body.videoId) || '').trim();
        const watchedSec = Math.max(0, Number((req.body && req.body.watchedSec) || 0));
        if (!vid || watchedSec < 3) return res.status(204).end();
        const pid = req.activeProfile ? req.activeProfile.id : 0;
        db.run(
            "INSERT OR REPLACE INTO profile_video_progress (user_id, profile_id, video_id, position, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)",
            [req.user.id, pid, vid, watchedSec],
            () => res.status(204).end()
        );
    });

    // ==========================================
    // 14. Prime Video風 X-Ray メタデータ API (キャスト・作品情報・チャプター)
    // ==========================================
    router.get('/api/videos/:id/xray', async (req, res) => {
        const vid = String(req.params.id || '').trim();
        if (!vid || !isSafeId(vid)) return res.status(400).json({ error: 'Invalid video ID' });
        if (checkVideoReadAccess) {
            const acc = await checkVideoReadAccess(req, vid);
            if (!acc.ok) return res.status(acc.status || 403).json({ error: acc.error || 'アクセス権限がありません' });
        }
        const video = await new Promise(r => db.get(
            `SELECT v.id, v.title, v.description, v.category, v.tags, v.rating, v.duration, v.created_at, v.uploader_id,
                    u.display_name as uploader_name, u.username as uploader_username, u.icon as uploader_icon
             FROM videos v LEFT JOIN users u ON v.uploader_id = u.id WHERE v.id = ?`,
            [vid], (e, row) => r(row || null)
        ));
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });

        const chapters = await new Promise(r => db.all(
            'SELECT id, title, start_sec, end_sec, kind FROM video_chapters WHERE video_id = ? ORDER BY start_sec ASC',
            [vid], (e, rows) => r(rows || [])
        ));
        const plRow = await new Promise(r => db.get(
            `SELECT p.id, p.title, p.description, p.metadata_json
             FROM playlist_videos pv JOIN playlists p ON p.id = pv.playlist_id
             WHERE pv.video_id = ? AND p.metadata_json IS NOT NULL AND p.metadata_json != ''
             LIMIT 1`,
            [vid], (e, row) => r(row || null)
        ));
        let seriesMeta = null;
        if (plRow && plRow.metadata_json) {
            try { seriesMeta = JSON.parse(plRow.metadata_json); } catch (e) {}
        }
        res.json({
            video: {
                id: video.id,
                title: video.title,
                category: video.category,
                rating: video.rating,
                tags: String(video.tags || '').split(',').map(s => s.trim()).filter(Boolean),
                uploaderName: video.uploader_name || video.uploader_username || '',
                uploaderIcon: video.uploader_icon || ''
            },
            series: plRow ? {
                id: plRow.id,
                title: plRow.title,
                meta: seriesMeta
            } : null,
            chapters
        });
    });

    // ==========================================
    // 15. 字幕自動翻訳 API (既存VTTを指定言語へ翻訳してキャッシュ)
    // ==========================================
    const subtitleTranslateCache = new Map();
    async function translateBatchText(texts, targetLang) {
        const httpsMod = require('https');
        const joined = texts.join('\n[[[SC_SEP]]]\n');
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(joined)}`;
        const body = await new Promise((resolve, reject) => {
            const rq = httpsMod.get(url, { timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0' } }, (resp) => {
                if (resp.statusCode !== 200) return reject(new Error(`HTTP ${resp.statusCode}`));
                let d = '';
                resp.on('data', c => d += c);
                resp.on('end', () => resolve(d));
            });
            rq.on('error', reject);
            rq.on('timeout', () => { rq.destroy(); reject(new Error('timeout')); });
        });
        const parsed = JSON.parse(body);
        const translatedFull = Array.isArray(parsed && parsed[0]) ? parsed[0].map(x => (x && x[0]) || '').join('') : '';
        const parts = translatedFull.split(/\s*\[\[\[SC_SEP\]\]\]\s*/);
        if (parts.length === texts.length) return parts.map(s => s.trim());
        return texts.map((orig, idx) => (parts[idx] ? parts[idx].trim() : orig));
    }

    router.post('/api/videos/:id/subtitles/translate', async (req, res) => {
        const vid = String(req.params.id || '').trim();
        if (!vid || !isSafeId(vid)) return res.status(400).json({ error: 'Invalid video ID' });
        if (checkVideoReadAccess) {
            const acc = await checkVideoReadAccess(req, vid);
            if (!acc.ok) return res.status(acc.status || 403).json({ error: acc.error || 'アクセス権限がありません' });
        }
        const sourceFile = path.basename(String((req.body && req.body.sourceFile) || '').trim());
        const targetLang = String((req.body && req.body.targetLang) || 'en').trim();
        const allowedLangs = new Set(['ja', 'en', 'ko', 'zh-CN', 'zh-TW', 'es', 'fr']);
        if (!sourceFile || !sourceFile.endsWith('.vtt')) return res.status(400).json({ error: '元の字幕ファイルが必要です' });
        if (!allowedLangs.has(targetLang)) return res.status(400).json({ error: '未対応の翻訳言語です' });

        const subDir = path.join(rootDir, 'uploads', vid, 'subtitles');
        const srcPath = path.join(subDir, sourceFile);
        if (!fs.existsSync(srcPath)) return res.status(404).json({ error: '字幕ファイルが見つかりません' });

        const safeOutName = `tr_${targetLang.replace(/[^a-zA-Z0-9_-]/g, '')}_${sourceFile}`;
        const outPath = path.join(subDir, safeOutName);
        if (fs.existsSync(outPath) && fs.statSync(outPath).size > 20) {
            return res.json({ ok: true, filename: safeOutName, cached: true, vtt: fs.readFileSync(outPath, 'utf8') });
        }
        const cacheKey = `${vid}:${safeOutName}`;
        if (subtitleTranslateCache.has(cacheKey)) {
            return res.json({ ok: true, filename: safeOutName, cached: true, vtt: subtitleTranslateCache.get(cacheKey) });
        }

        try {
            const rawVtt = fs.readFileSync(srcPath, 'utf8').replace(/\r\n/g, '\n');
            const blocks = rawVtt.split(/\n\n+/);
            const cues = [];
            for (const blk of blocks) {
                const lines = blk.split('\n').map(l => l.trim()).filter(Boolean);
                const tsIdx = lines.findIndex(l => l.includes('-->'));
                if (tsIdx === -1) continue;
                const tsLine = lines[tsIdx];
                const txt = lines.slice(tsIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
                if (txt) cues.push({ tsLine, txt });
            }
            if (cues.length === 0) return res.status(400).json({ error: '翻訳対象の字幕がありません' });

            // 1バッチ最大1800文字で分割翻訳 (上限250キューまで安全に高速変換)
            const outLines = ['WEBVTT', ''];
            const maxCues = cues.slice(0, 400);
            let batch = [];
            let batchLen = 0;
            const flushBatch = async () => {
                if (batch.length === 0) return;
                const translated = await translateBatchText(batch.map(x => x.txt), targetLang);
                batch.forEach((item, idx) => {
                    outLines.push(item.tsLine);
                    outLines.push(translated[idx] || item.txt);
                    outLines.push('');
                });
                batch = [];
                batchLen = 0;
            };
            for (const c of maxCues) {
                if (batch.length >= 25 || (batchLen + c.txt.length) > 1500) {
                    await flushBatch();
                }
                batch.push(c);
                batchLen += c.txt.length + 14;
            }
            await flushBatch();
            const vttText = outLines.join('\n');
            try { fs.writeFileSync(outPath, vttText, 'utf8'); } catch (e) {}
            subtitleTranslateCache.set(cacheKey, vttText);
            if (subtitleTranslateCache.size > 40) {
                const firstKey = subtitleTranslateCache.keys().next().value;
                if (firstKey) subtitleTranslateCache.delete(firstKey);
            }
            res.json({ ok: true, filename: safeOutName, cached: false, vtt: vttText });
        } catch (e) {
            res.status(502).json({ error: '字幕翻訳に失敗しました（外部翻訳APIに接続できないか制限中）: ' + e.message });
        }
    });

    // ==========================================
    // 16. Studio 詳細アナリティクス API (日別推移・人気動画・カテゴリ比率・視聴維持率)
    // ==========================================
    router.get('/api/admin/analytics', requireAuth, async (req, res) => {
        const isAdmin = req.user.role === 'admin';
        const days = Math.min(90, Math.max(7, parseInt(req.query.days || '30', 10) || 30));
        const cutoffDate = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
        const ownerFilter = isAdmin ? '' : ' AND v.uploader_id = ?';
        const ownerParams = isAdmin ? [] : [req.user.id];

        const dailyRows = await new Promise(r => db.all(
            `SELECT d.date, SUM(d.views) as views
             FROM daily_views d
             JOIN videos v ON v.id = d.video_id
             WHERE d.date >= ?${ownerFilter}
             GROUP BY d.date
             ORDER BY d.date ASC`,
            [cutoffDate, ...ownerParams],
            (e, rows) => r(rows || [])
        ));

        const topVideos = await new Promise(r => db.all(
            `SELECT v.id, v.title, v.views, v.duration, v.category, v.thumbnail, v.created_at,
                    (SELECT COUNT(*) FROM video_likes vl WHERE vl.video_id = v.id AND vl.type = 'like') as likes,
                    (SELECT COUNT(*) FROM comments c WHERE c.video_id = v.id) as comments_count
             FROM videos v
             WHERE v.status = 'ready'${ownerFilter}
             ORDER BY v.views DESC LIMIT 12`,
            ownerParams,
            (e, rows) => r(rows || [])
        ));

        const categoryStats = await new Promise(r => db.all(
            `SELECT COALESCE(NULLIF(v.category, ''), 'other') as category, COUNT(*) as count, SUM(COALESCE(v.views, 0)) as views
             FROM videos v
             WHERE v.status = 'ready'${ownerFilter}
             GROUP BY COALESCE(NULLIF(v.category, ''), 'other')
             ORDER BY views DESC`,
            ownerParams,
            (e, rows) => r(rows || [])
        ));

        const retentionVid = String(req.query.videoId || (topVideos[0] ? topVideos[0].id : '')).trim();
        let retentionBuckets = [];
        if (retentionVid && isSafeId(retentionVid)) {
            retentionBuckets = await new Promise(r => db.all(
                'SELECT bucket, hits FROM video_heatmap WHERE video_id = ? ORDER BY bucket ASC',
                [retentionVid],
                (e, rows) => r(rows || [])
            ));
        }

        const totals = await new Promise(r => db.get(
            `SELECT COUNT(*) as total_videos, SUM(COALESCE(v.views, 0)) as total_views, SUM(COALESCE(v.duration, 0)) as total_duration
             FROM videos v WHERE v.status = 'ready'${ownerFilter}`,
            ownerParams,
            (e, row) => r(row || { total_videos: 0, total_views: 0, total_duration: 0 })
        ));

        res.json({
            days,
            totals,
            daily: dailyRows,
            topVideos,
            categories: categoryStats,
            retention: { videoId: retentionVid, buckets: retentionBuckets }
        });
    });

    return { indexVttFileToDb };
}

module.exports = { mountFeatureRoutes };
