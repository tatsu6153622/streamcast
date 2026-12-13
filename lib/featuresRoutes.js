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
        downloadFileFromRemote, invalidateUserProfileCache, getEffectiveMaxRating, isAllowedByMaxRating
    } = deps;

    function setProfileCookie(req, res, profileId) {
        const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
        const parts = [
            `sc_profile_id=${encodeURIComponent(String(profileId))}`,
            'Path=/video',
            'SameSite=Lax',
            'Max-Age=2592000'
        ];
        if (isHttps) parts.push('Secure');
        res.append('Set-Cookie', parts.join('; '));
    }

    // 1. 死活監視 & 総合ヘルスチェック (/api/health)
    router.get('/api/health', async (req, res) => {
        try {
            const dbOk = await new Promise(r => db.get("SELECT 1 as ok", [], (e, row) => r(!e && row && row.ok === 1)));
            const walPath = path.join(rootDir, 'database.sqlite-wal');
            const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
            const freeGb = Math.round(getLocalFreeDiskGb() * 10) / 10;
            const whisperBin = await detectWhisperBinary(rootDir);
            const lru = lruCache ? lruCache.getStats() : null;
            const backups = backupManager ? backupManager.listBackups() : [];
            const remoteCfg = getRemoteConfig ? getRemoteConfig() : { enabled: false };

            res.status(dbOk ? 200 : 503).json({
                status: dbOk ? 'ok' : 'degraded',
                timestamp: new Date().toISOString(),
                uptime_seconds: Math.floor(process.uptime()),
                db: { ok: dbOk, wal_bytes: walBytes },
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
            res.status(503).json({ status: 'error', error: e.message });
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
    router.get('/api/videos/:id/chapters', (req, res) => {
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

    // 5. 視聴ヒートマップ (YouTube風「最もリプレイされた箇所」100バケット集計)
    router.post('/api/videos/:id/heatmap-hit', (req, res) => {
        const vid = req.params.id;
        const bucket = parseInt(req.body && req.body.bucket, 10);
        if (isNaN(bucket) || bucket < 0 || bucket >= 100) return res.status(400).json({ error: 'Invalid bucket' });
        db.run(`
            INSERT INTO video_heatmap (video_id, bucket, hits) VALUES (?, ?, 1)
            ON CONFLICT(video_id, bucket) DO UPDATE SET hits = hits + 1
        `, [vid, bucket], () => res.json({ ok: true }));
    });

    router.get('/api/videos/:id/heatmap', (req, res) => {
        db.all("SELECT bucket, hits FROM video_heatmap WHERE video_id = ? ORDER BY bucket ASC", [req.params.id], (err, rows) => {
            const arr = new Array(100).fill(0);
            let maxHits = 0;
            (rows || []).forEach(r => {
                if (r.bucket >= 0 && r.bucket < 100) {
                    arr[r.bucket] = r.hits;
                    if (r.hits > maxHits) maxHits = r.hits;
                }
            });
            res.json({ buckets: arr, maxHits });
        });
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
        const name = String(req.body.name || '').trim().slice(0, 24);
        const isKids = req.body.is_kids ? 1 : 0;
        const maxRating = isKids ? 'G' : String(req.body.max_rating || 'all');
        const avatarColor = String(req.body.avatar_color || (isKids ? '#10b981' : '#0ea5e9')).slice(0, 20);
        const pin = String(req.body.pin || '').trim();
        if (!name) return res.status(400).json({ error: 'プロフィール名を入力してください' });
        if (pin && !/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'PINは4桁の数字で入力してください' });
        const pinHash = /^\d{4}$/.test(pin) ? crypto.createHash('sha256').update(pin + ':' + req.user.id).digest('hex') : '';
        db.run(
            "INSERT INTO user_profiles (user_id, name, avatar_color, is_kids, max_rating, pin_hash) VALUES (?, ?, ?, ?, ?, ?)",
            [req.user.id, name, avatarColor, isKids, maxRating, pinHash],
            function (err) {
                if (err) return res.status(500).json({ error: err.message });
                if (invalidateUserProfileCache) invalidateUserProfileCache(req.user.id);
                res.json({ id: this.lastID, name, avatar_color: avatarColor, is_kids: isKids, max_rating: maxRating, has_pin: Boolean(pinHash), history_count: 0, watchlist_count: 0 });
            }
        );
    });

    router.put('/api/profiles/:id', requireAuth, (req, res) => {
        const pid = parseInt(req.params.id, 10);
        db.get("SELECT * FROM user_profiles WHERE id = ? AND user_id = ?", [pid, req.user.id], (err, prof) => {
            if (!prof) return res.status(404).json({ error: 'プロフィールが見つかりません' });
            // 既存のPINがあるプロフィールを編集する場合（特にキッズ側からの改ざん防止）は現在PINを検証
            if (prof.pin_hash && req.activeProfile && Number(req.activeProfile.id) !== Number(prof.id)) {
                const curPin = String(req.body.current_pin || '').trim();
                const curHash = crypto.createHash('sha256').update(curPin + ':' + req.user.id).digest('hex');
                if (curHash !== prof.pin_hash) {
                    return res.status(403).json({ error: 'PIN保護されたプロフィールを編集するには現在の4桁PINが必要です', requirePin: true });
                }
            }
            const name = req.body.name !== undefined ? String(req.body.name || '').trim().slice(0, 24) : prof.name;
            if (!name) return res.status(400).json({ error: 'プロフィール名を入力してください' });
            const isKids = req.body.is_kids !== undefined ? (req.body.is_kids ? 1 : 0) : prof.is_kids;
            const maxRating = isKids ? 'G' : String(req.body.max_rating !== undefined ? req.body.max_rating : (prof.max_rating || 'all'));
            const avatarColor = String(req.body.avatar_color || prof.avatar_color || '#0ea5e9').slice(0, 20);
            let pinHash = prof.pin_hash || '';
            if (req.body.clear_pin) {
                pinHash = '';
            } else if (req.body.pin !== undefined && String(req.body.pin).trim() !== '') {
                const newPin = String(req.body.pin).trim();
                if (!/^\d{4}$/.test(newPin)) return res.status(400).json({ error: 'PINは4桁の数字で入力してください' });
                pinHash = crypto.createHash('sha256').update(newPin + ':' + req.user.id).digest('hex');
            }
            db.run(
                "UPDATE user_profiles SET name = ?, avatar_color = ?, is_kids = ?, max_rating = ?, pin_hash = ? WHERE id = ? AND user_id = ?",
                [name, avatarColor, isKids, maxRating, pinHash, pid, req.user.id],
                (uErr) => {
                    if (uErr) return res.status(500).json({ error: uErr.message });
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
                const hash = crypto.createHash('sha256').update(pin + ':' + req.user.id).digest('hex');
                if (hash !== prof.pin_hash) {
                    return res.status(403).json({ error: 'PINコード (4桁) が正しくありません', requirePin: true });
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
        db.all("SELECT id FROM user_profiles WHERE user_id = ? ORDER BY id ASC", [req.user.id], (err, rows) => {
            if (!rows || rows.length <= 1) {
                return res.status(400).json({ error: '最後の1つのプロフィールは削除できません' });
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
        const origPath = path.join(rootDir, 'uploads', req.params.id, 'original.mp4');
        const tracks = await probeAudioTracks(origPath);
        res.json(tracks);
    });

    router.get('/api/videos/:id/transcribe/status', (req, res) => {
        res.json(getWhisperTranscribeStatus(req.params.id));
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
        if (!bin) return res.status(400).json({ error: 'ローカル Whisper が未導入です。変換・画質設定から導入してください。' });
        const lang = String((req.body && req.body.lang) || 'ja').replace(/[^a-zA-Z-]/g, '').slice(0, 8) || 'ja';
        const model = String((req.body && req.body.model) || 'small').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 16) || 'small';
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
        const model = String((req.body && req.body.model) || 'small').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 16) || 'small';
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

    // 既存字幕のセリフ全文検索 (「あのセリフ何話の何分？」)
    router.get('/api/search/transcript', (req, res) => {
        const q = String(req.query.q || '').trim();
        if (!q) return res.json([]);
        const effMaxRating = getEffectiveMaxRating ? getEffectiveMaxRating(req, req.query.maxRating) : String(req.query.maxRating || 'all');
        const isAdmin = req.user && req.user.role === 'admin';
        const uid = req.user ? req.user.id : -1;
        const like = `%${q}%`;
        db.all(`
            SELECT c.video_id, c.start_sec, c.text, v.title as video_title, v.thumbnail, v.rating, v.visibility, v.uploader_id
            FROM subtitle_cues c
            JOIN videos v ON v.id = c.video_id
            WHERE c.text LIKE ? AND v.status = 'ready'
              AND (v.visibility = 'public' OR ? = 1 OR v.uploader_id = ?)
            ORDER BY v.views DESC, c.start_sec ASC
            LIMIT 60
        `, [like, isAdmin ? 1 : 0, uid], (err, rows) => {
            const filtered = (rows || []).filter(r => !isAllowedByMaxRating || isAllowedByMaxRating(r.rating, effMaxRating)).slice(0, 40);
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
        const [playlists, schedVideos, schedLives] = await Promise.all([
            new Promise(r => db.all("SELECT id, title, thumbnail, metadata_json, auto_sync_interval_hours FROM playlists WHERE visibility = 'public' OR visibility IS NULL", [], (e, rows) => r(rows || []))),
            new Promise(r => db.all("SELECT id, title, thumbnail, scheduled_at FROM videos WHERE visibility = 'public' AND scheduled_at IS NOT NULL AND datetime(replace(scheduled_at, 'T', ' ')) > datetime('now', 'localtime') ORDER BY scheduled_at ASC LIMIT 20", [], (e, rows) => r(rows || []))),
            new Promise(r => db.all("SELECT id, title, thumbnail, scheduled_at FROM live_streams WHERE (visibility = 'public' OR visibility IS NULL) AND scheduled_at IS NOT NULL AND datetime(replace(scheduled_at, 'T', ' ')) > datetime('now', 'localtime') ORDER BY scheduled_at ASC LIMIT 20", [], (e, rows) => r(rows || [])))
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
                db.run("INSERT OR REPLACE INTO live_chat_bans (stream_id, user_id, banned_until) VALUES (?, ?, ?)", [st.id, targetUserId, until], () => {
                    recordAuditLog(req, 'live_chat_ban', `${st.id}:${targetUserId}`, `mins=${mins}`);
                    res.json({ message: `ユーザーを ${mins}分間 タイムアウトしました` });
                });
                return;
            }
            res.status(400).json({ error: '未対応のモデレーション操作です' });
        });
    });

    router.get('/api/videos/:id/chat-replay', (req, res) => {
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
        position: 'bottom'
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
    const sanitizeSubtitleSettings = (raw) => {
        const src = (raw && typeof raw === 'object') ? raw : {};
        const hexOk = (v, fb) => /^#[0-9a-fA-F]{6}$/.test(String(v || '')) ? String(v).toLowerCase() : fb;
        const sizeNum = Math.round(Number(src.fontSize));
        const opNum = Math.round(Number(src.bgOpacity));
        return {
            fontFamily: VALID_SUB_FONTS.has(src.fontFamily) ? src.fontFamily : DEFAULT_SUBTITLE_SETTINGS.fontFamily,
            fontSize: (!isNaN(sizeNum) && sizeNum >= 60 && sizeNum <= 200) ? sizeNum : DEFAULT_SUBTITLE_SETTINGS.fontSize,
            color: hexOk(src.color, DEFAULT_SUBTITLE_SETTINGS.color),
            edgeStyle: VALID_SUB_EDGES.has(src.edgeStyle) ? src.edgeStyle : DEFAULT_SUBTITLE_SETTINGS.edgeStyle,
            bgColor: hexOk(src.bgColor, DEFAULT_SUBTITLE_SETTINGS.bgColor),
            bgOpacity: (!isNaN(opNum) && opNum >= 0 && opNum <= 100) ? opNum : DEFAULT_SUBTITLE_SETTINGS.bgOpacity,
            position: VALID_SUB_POS.has(src.position) ? src.position : DEFAULT_SUBTITLE_SETTINGS.position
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
            subtitleStyle: sanitizeSubtitleSettings(src.subtitleStyle || fallbackSubStyle)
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
                    : (prevPlayer.subtitleStyle || prevSub || undefined)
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

    return { indexVttFileToDb };
}

module.exports = { mountFeatureRoutes };
