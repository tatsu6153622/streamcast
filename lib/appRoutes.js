// StreamCast Android TV / Android モバイルアプリ向け最適化 BFF API (lib/appRoutes.js)
const fs = require('fs');
const path = require('path');

function mountAppRoutes(router, deps) {
    const {
        db,
        rootDir,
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
    } = deps;

    function parseChaptersFromDescription(description, durationSec = 0) {
        if (!description) return [];
        const lines = String(description).split(/\r?\n/);
        const raw = [];
        const timeRe = /(?:^|[\s\[\(（【・•\-])(\d{1,2}):([0-5]\d)(?::([0-5]\d))?(?=[\s\]\)）】\-–—:|：・]|$)/;
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const m = trimmed.match(timeRe);
            if (!m) continue;
            const sec = m[3] !== undefined
                ? (parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10))
                : (parseInt(m[1], 10) * 60 + parseInt(m[2], 10));
            if (!Number.isFinite(sec) || sec < 0) continue;
            if (durationSec > 0 && sec >= durationSec - 1) continue;
            const rawToken = m[3] !== undefined ? `${m[1]}:${m[2]}:${m[3]}` : `${m[1]}:${m[2]}`;
            let title = trimmed
                .replace(new RegExp(`[\\[\\(（【]?${rawToken.replace(/:/g, ':')}[\\]\\)）】]?`), '')
                .replace(/^[\s\-–—:|：・•]+/, '')
                .replace(/[\s\-–—:|：・•]+$/, '')
                .trim();
            if (!title) title = `チャプター ${raw.length + 1}`;
            raw.push({ start_sec: sec, title: title.slice(0, 120), kind: 'chapter' });
        }
        raw.sort((a, b) => a.start_sec - b.start_sec);
        const dedup = [];
        for (const c of raw) {
            if (dedup.length > 0 && Math.abs(dedup[dedup.length - 1].start_sec - c.start_sec) < 2) continue;
            dedup.push(c);
        }
        return dedup;
    }

    function mergeChaptersWithDescription(dbChapters, description, durationSec = 0) {
        const merged = [];
        const dbList = Array.isArray(dbChapters) ? dbChapters : [];
        for (const c of dbList) {
            const s = Number(c.start_sec);
            if (!Number.isFinite(s) || s < 0) continue;
            merged.push({
                id: c.id || 0,
                title: String(c.title || (c.kind === 'op' ? 'オープニング' : c.kind === 'ed' ? 'エンディング' : 'チャプター')).trim(),
                start_sec: s,
                end_sec: Number(c.end_sec) || 0,
                kind: String(c.kind || 'chapter')
            });
        }
        const descList = parseChaptersFromDescription(description, durationSec);
        for (const dc of descList) {
            const exists = merged.some(m => Math.abs(m.start_sec - dc.start_sec) < 2);
            if (!exists) {
                merged.push({ id: 0, title: dc.title, start_sec: dc.start_sec, end_sec: 0, kind: 'chapter' });
            }
        }
        merged.sort((a, b) => a.start_sec - b.start_sec);
        for (let i = 0; i < merged.length; i++) {
            if (!merged[i].end_sec || merged[i].end_sec <= merged[i].start_sec) {
                const nextStart = i + 1 < merged.length ? merged[i + 1].start_sec : (Number(durationSec) || merged[i].start_sec);
                merged[i].end_sec = Math.max(merged[i].start_sec, nextStart);
            }
        }
        return merged;
    }

    function buildStreamAssetUrl(baseUrl, videoId, relPath) {
        if (!relPath) return `${baseUrl}/video/default_thumb.jpg`;
        const s = String(relPath);
        if (s.startsWith('http://') || s.startsWith('https://')) return s;
        if (s.startsWith('/video/')) return `${baseUrl}${s}`;
        return `${baseUrl}/video/stream/${encodeURIComponent(videoId)}/${encodeURIComponent(s).replace(/%2F/g, '/')}`;
    }

    function mapVideoCard(v, baseUrl, extra = {}) {
        const thumbUrl = buildStreamAssetUrl(baseUrl, v.id, v.thumbnail || 'thumbnail.jpg');
        const uploaderIconUrl = v.uploader_icon
            ? `${baseUrl}/video/uploads/users/${encodeURIComponent(v.uploader_icon)}`
            : null;
        return {
            id: v.id,
            title: v.title || '無題',
            description: v.description || '',
            thumbnail: v.thumbnail || 'thumbnail.jpg',
            thumbnailUrl: thumbUrl,
            duration: Number(v.duration) || 0,
            views: Number(v.views) || 0,
            category: v.category || 'movie',
            rating: v.rating || 'G',
            visibility: v.visibility || 'public',
            isFeatured: Boolean(v.is_featured),
            hasPassword: Boolean(v.has_password || (v.password && String(v.password).trim() !== '')),
            scheduledAt: v.scheduled_at || null,
            createdAt: v.created_at || null,
            uploaderId: v.uploader_id || null,
            uploaderName: v.uploader_name || '',
            uploaderIconUrl,
            ...extra
        };
    }

    // 1. アプリ起動ブートストラップ (アカウント・プロフィール・字幕/再生設定・カテゴリ一覧)
    router.get('/api/app/bootstrap', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store, private');
        const baseUrl = getPublicBaseUrl(req);
        const wsBase = baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');

        let profiles = [];
        let playerSettings = null;
        if (req.user) {
            const [profRows, userRow] = await Promise.all([
                new Promise(r => db.all(
                    'SELECT id, name, avatar_color, is_kids, max_rating FROM user_profiles WHERE user_id = ? ORDER BY id ASC',
                    [req.user.id],
                    (e, rows) => r(rows || [])
                )),
                new Promise(r => db.get(
                    'SELECT player_settings, subtitle_settings FROM users WHERE id = ?',
                    [req.user.id],
                    (e, row) => r(row || null)
                ))
            ]);
            profiles = profRows;
            if (userRow) {
                try {
                    const ps = userRow.player_settings ? JSON.parse(userRow.player_settings) : null;
                    const ss = userRow.subtitle_settings ? JSON.parse(userRow.subtitle_settings) : null;
                    playerSettings = ps || (ss ? { subtitleStyle: ss } : null);
                } catch (e) {}
            }
        }

        const categories = await new Promise(r => db.all(
            'SELECT slug, name, sort_order FROM categories ORDER BY sort_order ASC, id ASC',
            [],
            (e, rows) => r(rows || [])
        ));

        res.json({
            serverInfo: {
                name: 'StreamCast',
                baseUrl,
                wsUrl: `${wsBase}/video/ws`,
                apiVersion: 1,
                capabilities: [
                    'hls', 'ondemand', 'native_stream_guard',
                    'tv_qr_login', 'tv_remote', 'tv_cast', 'tv_queue',
                    'watch_party', 'subtitles', 'chapters', 'profiles'
                ]
            },
            authenticated: Boolean(req.user),
            user: req.user ? {
                id: req.user.id,
                username: req.user.username,
                display_name: req.user.display_name,
                role: req.user.role,
                iconUrl: req.user.icon ? `${baseUrl}/video/uploads/users/${encodeURIComponent(req.user.icon)}` : null
            } : null,
            profiles,
            activeProfile: req.activeProfile || null,
            playerSettings,
            categories
        });
    });

    // 2. Android TV (Leanback / Compose TV) ホーム行レイアウト一括取得
    router.get('/api/app/tv/home', async (req, res) => {
        try {
            const baseUrl = getPublicBaseUrl(req);
            const maxRating = getEffectiveMaxRating(req, req.query.maxRating);
            const isAdmin = Boolean(req.user && req.user.role === 'admin');
            const now = new Date();
            const nowLocal = db.formatLocalDateTime ? db.formatLocalDateTime() : new Date().toISOString().slice(0, 19).replace('T', ' ');

            const [allVideos, categories, playlists, liveRows] = await Promise.all([
                new Promise(r => db.all(`
                    SELECT v.id, v.title, v.visibility, v.allowed_users, v.show_on_home, v.status, v.uploader_id,
                           v.thumbnail, v.views, v.category, v.tags, v.rating, v.duration, v.created_at, v.scheduled_at, v.is_featured, v.password,
                           u.display_name as uploader_name, u.icon as uploader_icon
                    FROM videos v
                    LEFT JOIN users u ON v.uploader_id = u.id
                    WHERE v.status = 'ready'
                    ORDER BY v.created_at DESC, v.id DESC
                    LIMIT 300
                `, [], (e, rows) => r(rows || []))),
                new Promise(r => db.all('SELECT slug, name, sort_order FROM categories ORDER BY sort_order ASC, id ASC', [], (e, rows) => r(rows || []))),
                new Promise(r => db.all(`
                    SELECT p.id, p.title, p.visibility, p.user_id, p.created_at, p.thumbnail, p.description,
                           (SELECT COUNT(*) FROM playlist_videos pv JOIN videos v0 ON v0.id = pv.video_id WHERE pv.playlist_id = p.id) as video_count,
                           (SELECT COUNT(DISTINCT COALESCE(pv_s.season_number, 1)) FROM playlist_videos pv_s WHERE pv_s.playlist_id = p.id) as season_count,
                           (SELECT v.id FROM videos v JOIN playlist_videos pv2 ON v.id = pv2.video_id WHERE pv2.playlist_id = p.id ORDER BY COALESCE(pv2.season_number, 1) ASC, pv2.position ASC LIMIT 1) as first_video_id,
                           (SELECT v.thumbnail FROM videos v JOIN playlist_videos pv3 ON v.id = pv3.video_id WHERE pv3.playlist_id = p.id ORDER BY COALESCE(pv3.season_number, 1) ASC, pv3.position ASC LIMIT 1) as first_thumbnail
                    FROM playlists p
                    ${!req.user ? "WHERE p.visibility = 'public' OR p.visibility IS NULL" : (isAdmin ? '' : "WHERE p.visibility = 'public' OR p.visibility IS NULL OR p.user_id = ?")}
                    ORDER BY p.created_at DESC
                    LIMIT 30
                `, (!req.user || isAdmin) ? [] : [req.user.id], (e, rows) => r(rows || []))),
                new Promise(r => db.all(`
                    SELECT ls.id, ls.title, ls.thumbnail, ls.is_live, ls.viewer_count, ls.scheduled_at, ls.visibility,
                           u.display_name as uploader_name, u.icon as uploader_icon
                    FROM live_streams ls
                    LEFT JOIN users u ON ls.uploader_id = u.id
                    WHERE (ls.is_live = 1 OR (ls.scheduled_at IS NOT NULL AND ls.scheduled_at > ?))
                      AND (ls.visibility = 'public' OR ls.visibility IS NULL)
                    ORDER BY ls.is_live DESC, ls.scheduled_at ASC
                    LIMIT 20
                `, [nowLocal], (e, rows) => r(rows || [])))
            ]);

            const visible = allVideos.filter(v => {
                if (!isAllowedByMaxRating(v.rating, maxRating)) return false;
                const isOwner = Boolean(req.user && Number(v.uploader_id) === Number(req.user.id));
                if (isAdmin || isOwner) return true;
                if (v.visibility === 'private') return false;
                if ((v.visibility === 'specific' || v.visibility === 'friends') && !canUserAccessVideo(v, req.user, '')) return false;
                if (v.scheduled_at && new Date(String(v.scheduled_at).replace(' ', 'T')) > now) return false;
                if (v.visibility === 'public' || v.visibility === 'friends') return true;
                if (v.visibility !== 'specific' && v.show_on_home === 0) return false;
                return true;
            });

            const featured = visible
                .filter(v => v.visibility === 'public')
                .sort((a, b) => (Number(b.is_featured || 0) - Number(a.is_featured || 0)) || (Number(b.views || 0) - Number(a.views || 0)))
                .slice(0, 6)
                .map(v => mapVideoCard(v, baseUrl));

            let continueWatching = [];
            let watchHistory = [];
            let watchlist = [];
            const progressMap = new Map();
            if (req.user) {
                const pid = req.activeProfile ? Number(req.activeProfile.id) : 0;
                const [allProgRows, progRows, wlRows] = await Promise.all([
                    new Promise(r => db.all(
                        'SELECT video_id, position, updated_at FROM profile_video_progress WHERE user_id = ? AND profile_id = ? AND position > 3 ORDER BY updated_at DESC LIMIT 500',
                        [req.user.id, pid],
                        (e, rows) => r(rows || [])
                    )),
                    new Promise(r => db.all(`
                        SELECT vp.video_id, vp.position, vp.updated_at,
                               v.id, v.title, v.thumbnail, v.duration, v.views, v.category, v.rating, v.visibility, v.uploader_id, v.created_at,
                               u.display_name as uploader_name, u.icon as uploader_icon
                        FROM profile_video_progress vp
                        JOIN videos v ON v.id = vp.video_id
                        LEFT JOIN users u ON v.uploader_id = u.id
                        WHERE vp.user_id = ? AND vp.profile_id = ? AND vp.position > 3 AND v.status = 'ready'
                        ORDER BY vp.updated_at DESC
                        LIMIT 40
                    `, [req.user.id, pid], (e, rows) => r(rows || []))),
                    new Promise(r => db.all(`
                        SELECT v.id, v.title, v.thumbnail, v.duration, v.views, v.category, v.rating, v.visibility, v.uploader_id, v.created_at,
                               u.display_name as uploader_name, u.icon as uploader_icon
                        FROM profile_watchlist wl
                        JOIN videos v ON v.id = wl.video_id
                        LEFT JOIN users u ON v.uploader_id = u.id
                        WHERE wl.user_id = ? AND wl.profile_id = ? AND v.status = 'ready'
                        ORDER BY wl.added_at DESC
                        LIMIT 30
                    `, [req.user.id, pid], (e, rows) => r(rows || [])))
                ]);
                for (const p of allProgRows) {
                    progressMap.set(p.video_id, Number(p.position) || 0);
                }
                const withProg = (v) => {
                    const dur = Number(v.duration) || 0;
                    const pos = progressMap.has(v.id) ? progressMap.get(v.id) : (Number(v.position) || 0);
                    const ratio = dur > 0 ? Math.min(1, pos / dur) : 0;
                    const watched = dur > 0 && (ratio >= 0.9 || pos >= Math.max(10, dur - 15));
                    return mapVideoCard(v, baseUrl, {
                        progressSec: Math.round(pos),
                        progressRatio: ratio,
                        watched
                    });
                };
                const allowedHistory = progRows.filter(v => isAllowedByMaxRating(v.rating, maxRating));
                watchHistory = allowedHistory.slice(0, 30).map(withProg);
                continueWatching = allowedHistory
                    .filter(v => !v.duration || v.position < Math.max(10, v.duration - 15))
                    .slice(0, 16)
                    .map(withProg);
                watchlist = wlRows
                    .filter(v => isAllowedByMaxRating(v.rating, maxRating))
                    .map(withProg);
            }

            const mapWithProg = (v) => {
                const dur = Number(v.duration) || 0;
                const pos = progressMap.get(v.id) || 0;
                const ratio = dur > 0 ? Math.min(1, pos / dur) : 0;
                const watched = dur > 0 && (ratio >= 0.9 || pos >= Math.max(10, dur - 15));
                return mapVideoCard(v, baseUrl, {
                    progressSec: Math.round(pos),
                    progressRatio: ratio,
                    watched
                });
            };

            // パーソナライズおすすめスコアリング (視聴履歴カテゴリ・タグ・未視聴優先・多様性)
            const prefCats = new Map();
            const prefTags = new Map();
            for (const h of watchHistory) {
                if (h.category) prefCats.set(h.category, (prefCats.get(h.category) || 0) + 2);
                String(h.tags || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean).forEach(t => {
                    prefTags.set(t, (prefTags.get(t) || 0) + 1.5);
                });
            }
            const nowMs = Date.now();
            const scoredRec = visible
                .filter(v => v.visibility === 'public')
                .map(v => {
                    const pos = progressMap.get(v.id) || 0;
                    const dur = Number(v.duration) || 0;
                    const watched = dur > 0 && (pos >= Math.max(10, dur - 15) || (pos / dur) >= 0.9);
                    let score = (prefCats.get(v.category) || 0) * 3.0;
                    String(v.tags || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean).forEach(t => {
                        score += (prefTags.get(t) || 0) * 4.0;
                    });
                    if (v.is_featured) score += 4.0;
                    score += Math.min(6, Math.log10((Number(v.views) || 0) + 1) * 2.2);
                    const createdMs = v.created_at ? new Date(String(v.created_at).replace(' ', 'T')).getTime() : 0;
                    if (createdMs && !isNaN(createdMs)) {
                        const ageDays = Math.max(0, (nowMs - createdMs) / 86400000);
                        score += Math.max(0, 4.5 - ageDays * 0.12);
                    }
                    if (watched) score -= (v.category === 'music' ? 2.5 : 9.0);
                    else if (pos > 10) score += 2.0;
                    score += Math.random() * 2.5;
                    return { v, score };
                })
                .sort((a, b) => b.score - a.score);

            const recommendedWithProg = scoredRec.slice(0, 18).map(x => mapWithProg(x.v));
            const featuredWithProg = recommendedWithProg.slice(0, 8);

            const FALLBACK_CAT_NAMES = {
                movie: '映画',
                anime: 'アニメ',
                music: '音楽',
                variety: 'バラエティ',
                documentary: 'ドキュメンタリー',
                game: 'ゲーム',
                live: 'ライブアーカイブ'
            };
            const catList = Array.isArray(categories) && categories.length > 0
                ? categories
                : Array.from(new Set(visible.map(v => v.category || 'movie'))).map(slug => ({
                    slug,
                    name: FALLBACK_CAT_NAMES[slug] || slug
                }));
            const catRows = [];
            for (const cat of catList) {
                const items = visible.filter(v => (v.category || 'movie') === cat.slug).slice(0, 20).map(mapWithProg);
                if (items.length > 0) {
                    catRows.push({ slug: cat.slug, name: cat.name, items });
                }
            }

            const mappedPlaylists = playlists.map(p => ({
                id: p.id,
                title: p.title,
                description: p.description || '',
                videoCount: Number(p.video_count) || 0,
                seasonCount: Number(p.season_count) || 1,
                firstVideoId: p.first_video_id || null,
                thumbnailUrl: p.thumbnail
                    ? `${baseUrl}${p.thumbnail}`
                    : (p.first_video_id ? buildStreamAssetUrl(baseUrl, p.first_video_id, p.first_thumbnail || 'thumbnail.jpg') : `${baseUrl}/video/default_thumb.jpg`)
            }));

            const mappedLives = liveRows.map(l => ({
                id: l.id,
                title: l.title,
                isLive: Boolean(l.is_live),
                viewerCount: Number(l.viewer_count) || 0,
                scheduledAt: l.scheduled_at || null,
                uploaderName: l.uploader_name || '',
                thumbnailUrl: l.thumbnail ? `${baseUrl}/video/uploads/live/${encodeURIComponent(l.thumbnail)}` : `${baseUrl}/video/default_thumb.jpg`
            }));

            res.json({
                featured: featuredWithProg,
                recommended: recommendedWithProg,
                continueWatching,
                watchHistory,
                watchlist,
                liveStreams: mappedLives,
                series: mappedPlaylists,
                recent: visible.slice(0, 24).map(mapWithProg),
                categoryRows: catRows
            });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // 3. ExoPlayer / Media3 ワンショット再生バンドル (署名セッション + 字幕 + チャプター + 次話 + 再生位置)
    async function handlePlaybackBundle(req, res) {
        res.setHeader('Cache-Control', 'no-store, private');
        const vid = String(req.params.id || '').trim();
        if (!isSafeId(vid)) return res.status(400).json({ error: 'Invalid video id' });

        const baseUrl = getPublicBaseUrl(req);
        const deviceId = String((req.headers['x-sc-device-id']) || (req.body && req.body.deviceId) || (req.query && req.query.deviceId) || '').trim().slice(0, 64);
        const access = await checkVideoReadAccess(req, vid);
        if (!access.ok) {
            if (access.requirePassword) {
                return res.status(200).json({ requirePassword: true, id: vid });
            }
            return res.status(access.status || 403).json({ error: access.error || 'アクセス権限がありません' });
        }

        const video = await new Promise(r => db.get(
            `SELECT v.*, u.display_name as uploader_name, u.icon as uploader_icon, u.username as uploader_username
             FROM videos v LEFT JOIN users u ON v.uploader_id = u.id WHERE v.id = ?`,
            [vid],
            (e, row) => r(row || null)
        ));
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });

        const profMaxRating = getEffectiveMaxRating(req, 'all');
        if (!access.validShareLink && profMaxRating !== 'all' && !isAllowedByMaxRating(video.rating, profMaxRating)) {
            return res.status(403).json({ error: '視聴制限により再生できません', blockedByProfile: true });
        }

        const isProcessing = (video.status === 'pending' || video.status === 'processing');
        const isOwnerOrAdmin = Boolean(access.isOwnerOrAdmin);
        if (isProcessing && !isOwnerOrAdmin) {
            return res.json({ id: video.id, title: video.title, is_processing: true, requireProcessing: true });
        }

        const stSession = createStreamSession(req, res, video.id, req.user ? req.user.id : 0, {
            clientMode: 'native_app',
            deviceId
        });

        const [chapters, encRows, progressRow, userRow] = await Promise.all([
            new Promise(r => db.all(
                'SELECT id, title, start_sec, end_sec, kind FROM video_chapters WHERE video_id = ? ORDER BY start_sec ASC',
                [vid],
                (e, rows) => r(rows || [])
            )),
            new Promise(r => db.all(
                'SELECT quality, status, progress FROM encoding_status WHERE video_id = ?',
                [vid],
                (e, rows) => r(rows || [])
            )),
            req.user
                ? (progressGuard
                    ? progressGuard.readProgress({
                        req,
                        userId: req.user.id,
                        profileId: req.activeProfile ? req.activeProfile.id : 0,
                        videoId: vid
                    })
                    : new Promise(r => db.get(
                        'SELECT position FROM profile_video_progress WHERE user_id = ? AND profile_id = ? AND video_id = ?',
                        [req.user.id, req.activeProfile ? req.activeProfile.id : 0, vid],
                        (e, row) => r(row || null)
                    )))
                : Promise.resolve(null),
            req.user
                ? new Promise(r => db.get(
                    'SELECT player_settings, subtitle_settings FROM users WHERE id = ?',
                    [req.user.id],
                    (e, row) => r(row || null)
                ))
                : Promise.resolve(null)
        ]);

        // 字幕 (.vtt) リスト
        const subtitles = [];
        const subDir = resolveInside(path.join(rootDir, 'uploads'), vid, 'subtitles');
        if (subDir && fs.existsSync(subDir)) {
            try {
                const files = fs.readdirSync(subDir).filter(f => f.endsWith('.vtt')).sort();
                for (const f of files) {
                    subtitles.push({
                        filename: f,
                        lang: path.basename(f, '.vtt').split('.')[0] || 'ja',
                        label: getSubtitleLabelFromFile(f),
                        url: `${baseUrl}/video/stream/${encodeURIComponent(vid)}/subtitles/${encodeURIComponent(f)}?st=${encodeURIComponent(stSession.stream_token)}`
                    });
                }
            } catch (e) {}
        }

        // ユーザー設定
        let subtitleStyle = null;
        let playerSettings = null;
        if (userRow) {
            try { playerSettings = userRow.player_settings ? JSON.parse(userRow.player_settings) : null; } catch (e) {}
            try { subtitleStyle = userRow.subtitle_settings ? JSON.parse(userRow.subtitle_settings) : (playerSettings && playerSettings.subtitleStyle) || null; } catch (e) {}
        }

        // 次話 (プレイリスト文脈またはレコメンド1位)
        let nextEpisode = null;
        const listId = String((req.body && req.body.listId) || (req.query && req.query.list) || '').trim();
        try {
            if (typeof computeVideoRecommendations === 'function') {
                const rec = await computeVideoRecommendations({
                    db,
                    videoId: vid,
                    activePlaylistId: listId,
                    user: req.user || null,
                    activeProfile: req.activeProfile || null,
                    isAllowedByMaxRating,
                    canUserAccessVideo,
                    limit: 6
                });
                if (rec && Array.isArray(rec.items) && rec.items.length > 0) {
                    nextEpisode = mapVideoCard(rec.items[0], baseUrl, {
                        reasonLabel: rec.items[0].reasonLabel || '',
                        playlistId: rec.items[0].playlistId || listId || ''
                    });
                }
            }
        } catch (e) {}

        const headers = {
            'X-SC-Stream-Key': stSession.stream_key,
            'X-SC-Nonce': stSession.stream_nonce
        };
        if (deviceId) headers['X-SC-Device-Id'] = deviceId;

        const mergedChapters = mergeChaptersWithDescription(chapters, video.description, Number(video.duration) || 0);

        let audioMeta = null;
        let audioStreams = [];
        let selectedAudioUrl = `${baseUrl}/video/stream/${encodeURIComponent(vid)}/audio.m4a?st=${encodeURIComponent(stSession.stream_token)}`;
        let selectedAudioHlsUrl = `${baseUrl}/video/stream/${encodeURIComponent(vid)}/audio_hls/standard/audio.m3u8?st=${encodeURIComponent(stSession.stream_token)}`;
        let selectedAudioTier = null;
        if (audioEngine) {
            try {
                const built = await audioEngine.buildAudioTiersForVideo(vid, Number(video.duration) || 0, baseUrl, stSession.stream_token);
                audioMeta = built.meta;
                audioStreams = built.tiers;
                const savedAudioQ = (playerSettings && playerSettings.audioDsp && (playerSettings.audioDsp.audioQuality || playerSettings.audioDsp.audioQualityWifi))
                    || (playerSettings && playerSettings.audioQuality) || 'auto';
                const reqAudioPref = String((req.body && req.body.audioProfile) || (req.query && req.query.audioProfile) || savedAudioQ).trim();
                const supportsAtmos = String((req.body && req.body.supportsAtmos) || (req.query && req.query.supportsAtmos) || '').toLowerCase() === 'true';
                selectedAudioTier = audioEngine.selectPreferredTier(audioStreams, reqAudioPref, { supportsAtmos, supportsOpus: true, supportsFlac: true });
                if (selectedAudioTier && selectedAudioTier.url) {
                    selectedAudioUrl = selectedAudioTier.url;
                    selectedAudioHlsUrl = selectedAudioTier.hlsUrl || '';
                }
            } catch (e) {}
        }

        const origLocalPath = path.join(rootDir, 'uploads', vid, 'original.mp4');
        const origExistsLocal = fs.existsSync(origLocalPath);
        const hasDirectSource = Boolean(video.storage_location === 'remote' || origExistsLocal);
        const directSizeBytes = origExistsLocal ? (() => { try { return fs.statSync(origLocalPath).size; } catch { return 0; } })() : 0;
        const hasPreReadyVideo = Array.isArray(encRows) && encRows.some(e => e.quality !== 'audio' && e.status === 'ready');
        const cachedAudioPath = path.join(rootDir, 'uploads', vid, 'audio.m4a');
        const hasCachedAudio = Boolean(fs.existsSync(cachedAudioPath) && fs.statSync(cachedAudioPath).size > 2000);
        // 通常動画は HLS を基本とし、3GB 超かつ 4K(2160p) 以下の超大容量動画のみ最初からダイレクト再生を優先
        const HUGE_DIRECT_THRESHOLD_BYTES = 3 * 1024 * 1024 * 1024;
        const origHeightNum = Number(video.orig_height) || 0;
        const preferDirectPlay = Boolean(hasDirectSource && directSizeBytes >= HUGE_DIRECT_THRESHOLD_BYTES && (origHeightNum <= 0 || origHeightNum <= 2160));
        const directPlayUrl = hasDirectSource ? `${baseUrl}/video/stream/${encodeURIComponent(vid)}/direct.mp4?st=${encodeURIComponent(stSession.stream_token)}` : '';
        const directCompatUrl = hasDirectSource ? `${baseUrl}/video/stream/${encodeURIComponent(vid)}/direct.mp4?compat=1&st=${encodeURIComponent(stSession.stream_token)}` : '';
        const directAudioUrl = (hasDirectSource && hasCachedAudio) ? `${baseUrl}/video/stream/${encodeURIComponent(vid)}/audio.m4a?st=${encodeURIComponent(stSession.stream_token)}` : '';

        res.json({
            video: mapVideoCard(video, baseUrl, {
                origWidth: Number(video.orig_width) || 0,
                origHeight: Number(video.orig_height) || 0,
                transcodeMode: video.transcode_mode || 'pre',
                ai_generated: Number(video.ai_generated) === 1 ? 1 : 0,
                encodings: encRows
            }),
            resumePositionSec: progressRow ? Math.max(0, Number(progressRow.position) || 0) : 0,
            playback: {
                hlsMasterUrl: `${baseUrl}/video/stream/${encodeURIComponent(vid)}/master.m3u8?st=${encodeURIComponent(stSession.stream_token)}`,
                directPlayUrl,
                directCompatUrl,
                directAudioUrl,
                directSizeBytes,
                preferDirectPlay,
                audioOnlyUrl: selectedAudioUrl,
                audioOnlyHlsUrl: selectedAudioHlsUrl,
                audioOnlyTier: selectedAudioTier ? selectedAudioTier.id : 'standard',
                audioOnlyCodec: selectedAudioTier ? selectedAudioTier.codec : 'aac',
                audioOnlyLabel: selectedAudioTier ? selectedAudioTier.shortLabel : 'AAC 192k',
                audioMeta,
                audioStreams,
                seekSpriteVttUrl: `${baseUrl}/video/stream/${encodeURIComponent(vid)}/thumb/seek/seek.vtt?st=${encodeURIComponent(stSession.stream_token)}`,
                headers,
                streamSid: stSession.stream_sid,
                streamToken: stSession.stream_token,
                expiresAt: stSession.expires_at
            },
            subtitles,
            chapters: mergedChapters,
            subtitleStyle,
            playerSettings,
            nextEpisode
        });
    }

    router.post('/api/app/videos/:id/playback-bundle', handlePlaybackBundle);
    router.get('/api/app/videos/:id/playback-bundle', handlePlaybackBundle);

    // 3b. マルチコーデック音声プロファイル一覧 (Web / Android / Windows 共通)
    router.get('/api/videos/:id/audio-profiles', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store, private');
        const vid = String(req.params.id || '').trim();
        if (!isSafeId(vid)) return res.status(400).json({ error: 'Invalid video id' });
        const access = await checkVideoReadAccess(req, vid);
        if (!access.ok) return res.status(access.status || 403).json({ error: access.error || 'アクセス権限がありません' });
        const video = access.video;
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });
        if (!audioEngine) return res.json({ meta: null, tiers: [] });

        const baseUrl = getPublicBaseUrl(req);
        const existingSt = String(req.query.st || '').trim();
        let streamToken = existingSt;
        let headers = null;
        if (!streamToken) {
            const clientMode = String(req.headers['x-sc-client'] || '') === 'native_app' ? 'native_app' : 'web';
            const deviceId = String(req.headers['x-sc-device-id'] || '').trim().slice(0, 64);
            const stSession = createStreamSession(req, res, video.id, req.user ? req.user.id : 0, { clientMode, deviceId });
            streamToken = stSession.stream_token;
            if (clientMode === 'native_app') {
                headers = { 'X-SC-Client': 'native_app', 'X-SC-Stream-Key': stSession.stream_key, 'X-SC-Nonce': stSession.stream_nonce };
                if (deviceId) headers['X-SC-Device-Id'] = deviceId;
            }
        }
        const built = await audioEngine.buildAudioTiersForVideo(vid, Number(video.duration) || 0, baseUrl, streamToken);
        res.json({
            videoId: vid,
            duration: Number(video.duration) || 0,
            meta: built.meta,
            tiers: built.tiers,
            streamToken,
            headers
        });
    });

    // 4. シーズン・視聴進捗付きプレイリスト詳細 (TVシリーズ詳細画面用)
    router.get('/api/app/playlists/:id/details', async (req, res) => {
        const pid = String(req.params.id || '').trim();
        if (!isSafeId(pid)) return res.status(400).json({ error: 'Invalid playlist id' });
        const baseUrl = getPublicBaseUrl(req);

        const pl = await new Promise(r => db.get(
            `SELECT p.*, u.display_name as uploader_name, u.icon as uploader_icon
             FROM playlists p LEFT JOIN users u ON p.user_id = u.id WHERE p.id = ?`,
            [pid],
            (e, row) => r(row || null)
        ));
        if (!pl) return res.status(404).json({ error: 'シリーズが見つかりません' });

        const isAdmin = Boolean(req.user && req.user.role === 'admin');
        const isOwner = Boolean(req.user && Number(pl.user_id) === Number(req.user.id));
        if (pl.visibility === 'private' && !isAdmin && !isOwner) {
            return res.status(403).json({ error: 'アクセス権限がありません' });
        }

        const [seasonRows, epRows, progRows] = await Promise.all([
            new Promise(r => db.all('SELECT * FROM playlist_seasons WHERE playlist_id = ? ORDER BY season_number ASC', [pid], (e, rows) => r(rows || []))),
            new Promise(r => db.all(`
                SELECT v.id, v.title, v.description, v.thumbnail, v.duration, v.views, v.category, v.rating, v.visibility, v.uploader_id, v.status, v.created_at,
                       COALESCE(pv.season_number, 1) as season_number, pv.position
                FROM playlist_videos pv
                JOIN videos v ON v.id = pv.video_id
                WHERE pv.playlist_id = ?
                ORDER BY COALESCE(pv.season_number, 1) ASC, pv.position ASC
            `, [pid], (e, rows) => r(rows || []))),
            req.user
                ? new Promise(r => db.all(
                    'SELECT video_id, position FROM profile_video_progress WHERE user_id = ? AND profile_id = ?',
                    [req.user.id, req.activeProfile ? req.activeProfile.id : 0],
                    (e, rows) => r(rows || [])
                ))
                : Promise.resolve([])
        ]);

        const progMap = new Map(progRows.map(r => [r.video_id, Number(r.position) || 0]));
        const visibleEps = epRows.filter(v => {
            if (isAdmin || isOwner) return true;
            if (v.visibility === 'private' || v.status !== 'ready') return false;
            return true;
        });

        const episodesBySeason = new Map();
        for (const ep of visibleEps) {
            const sn = Number(ep.season_number) || 1;
            if (!episodesBySeason.has(sn)) episodesBySeason.set(sn, []);
            const progSec = progMap.get(ep.id) || 0;
            const dur = Number(ep.duration) || 0;
            episodesBySeason.get(sn).push(mapVideoCard(ep, baseUrl, {
                seasonNumber: sn,
                episodePosition: Number(ep.position) || 0,
                progressSec: Math.round(progSec),
                progressRatio: dur > 0 ? Math.min(1, progSec / dur) : 0
            }));
        }

        const seasonMetaMap = new Map(seasonRows.map(s => [Number(s.season_number), s]));
        const allSeasonNums = Array.from(new Set([...seasonMetaMap.keys(), ...episodesBySeason.keys()])).sort((a, b) => a - b);
        const seasons = allSeasonNums.map(sn => {
            const meta = seasonMetaMap.get(sn);
            const eps = episodesBySeason.get(sn) || [];
            return {
                seasonNumber: sn,
                title: (meta && meta.title) || `シーズン${sn}`,
                thumbnailUrl: (meta && meta.thumbnail)
                    ? `${baseUrl}${meta.thumbnail}`
                    : (eps[0] ? eps[0].thumbnailUrl : `${baseUrl}/video/default_thumb.jpg`),
                episodes: eps
            };
        });

        res.json({
            playlist: {
                id: pl.id,
                title: pl.title,
                description: pl.description || '',
                visibility: pl.visibility || 'public',
                uploaderName: pl.uploader_name || '',
                thumbnailUrl: pl.thumbnail ? `${baseUrl}${pl.thumbnail}` : (seasons[0] ? seasons[0].thumbnailUrl : `${baseUrl}/video/default_thumb.jpg`)
            },
            seasons
        });
    });

    // 5. 再生ハートビート (視聴位置保存 + ヒートマップ一括処理)
    router.post('/api/app/videos/:id/heartbeat', requireAuth, async (req, res) => {
        const vid = String(req.params.id || '').trim();
        if (!isSafeId(vid)) return res.status(400).json({ error: 'Invalid video id' });

        const access = await checkVideoReadAccess(req, vid);
        if (!access.ok) return res.status(access.status || 403).json({ ok: false });

        const b = req.body || {};
        const pos = Math.max(0, Number(b.position) || 0);
        const dur = Math.max(0, Number(b.duration) || 0);
        const isPartyGuest = Boolean(b.isPartyGuest);
        const profileId = req.activeProfile ? Number(req.activeProfile.id) : 0;
        const nowDt = db.formatLocalDateTime ? db.formatLocalDateTime() : new Date().toISOString().slice(0, 19).replace('T', ' ');

        let saveMeta = { saved: true, concurrentPlayback: false };
        if (progressGuard) {
            saveMeta = await progressGuard.saveProgress({
                req,
                userId: req.user.id,
                profileId,
                videoId: vid,
                position: pos,
                isPartyGuest
            });
        } else {
            const sql = db.isMySQL
                ? 'REPLACE INTO profile_video_progress (user_id, profile_id, video_id, position, updated_at) VALUES (?, ?, ?, ?, ?)'
                : 'INSERT OR REPLACE INTO profile_video_progress (user_id, profile_id, video_id, position, updated_at) VALUES (?, ?, ?, ?, ?)';
            db.run(sql, [req.user.id, profileId, vid, pos, nowDt], () => {});
        }

        if (dur >= 10 && typeof db.incrementHeatmapHit === 'function') {
            const bucket = Math.max(0, Math.min(99, Math.floor((pos / dur) * 100)));
            db.incrementHeatmapHit(vid, bucket, () => {});
        }
        res.json({ ok: true, position: pos, profileId, ...saveMeta });
    });

    // 6. ネイティブアプリ限定: オフライン保存パッケージ情報取得 (StreamGuard native_app認証必須)
    router.get('/api/app/videos/:id/offline-package', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store, private');
        if (String(req.headers['x-sc-client'] || '') !== 'native_app') {
            return res.status(403).json({ error: 'オフライン保存はネイティブアプリ限定機能です' });
        }
        const vid = String(req.params.id || '').trim();
        if (!isSafeId(vid)) return res.status(400).json({ error: 'Invalid video id' });

        const access = await checkVideoReadAccess(req, vid);
        if (!access.ok) return res.status(access.status || 403).json({ error: access.error || 'アクセス権限がありません' });

        const video = await new Promise(r => db.get(
            `SELECT v.*, u.display_name as uploader_name, u.icon as uploader_icon
             FROM videos v LEFT JOIN users u ON v.uploader_id = u.id WHERE v.id = ?`,
            [vid], (e, row) => r(row || null)
        ));
        if (!video) return res.status(404).json({ error: '動画が見つかりません' });

        const baseUrl = getPublicBaseUrl(req);
        const deviceId = String(req.headers['x-sc-device-id'] || '').trim().slice(0, 64);
        const stSession = createStreamSession(req, res, video.id, req.user ? req.user.id : 0, {
            clientMode: 'native_app',
            deviceId
        });

        const [encRows, chapters] = await Promise.all([
            new Promise(r => db.all('SELECT quality, status FROM encoding_status WHERE video_id = ? AND status = "ready"', [vid], (e, rows) => r(rows || []))),
            new Promise(r => db.all('SELECT id, title, start_sec, end_sec, kind FROM video_chapters WHERE video_id = ? ORDER BY start_sec ASC', [vid], (e, rows) => r(rows || [])))
        ]);

        const subtitles = [];
        const subDir = resolveInside(path.join(rootDir, 'uploads'), vid, 'subtitles');
        if (subDir && fs.existsSync(subDir)) {
            try {
                for (const f of fs.readdirSync(subDir).filter(x => x.endsWith('.vtt')).sort()) {
                    subtitles.push({
                        filename: f,
                        lang: path.basename(f, '.vtt').split('.')[0] || 'ja',
                        label: getSubtitleLabelFromFile(f),
                        url: `${baseUrl}/video/stream/${encodeURIComponent(vid)}/subtitles/${encodeURIComponent(f)}?st=${encodeURIComponent(stSession.stream_token)}`
                    });
                }
            } catch (e) {}
        }

        const requestedMode = String(req.query.mode || 'video').trim().toLowerCase() === 'audio' ? 'audio' : 'video';
        const requestedQ = String(req.query.q || '720p').trim();
        const safeQ = /^(original|1080p|720p|480p|360p)$/.test(requestedQ) ? requestedQ : '720p';
        const requestedAudioQ = String(req.query.audioQuality || req.query.aq || 'standard').trim().toLowerCase();
        const readyQualities = encRows.map(r => r.quality).filter(q => q !== 'audio');

        const headers = {
            'X-SC-Client': 'native_app',
            'X-SC-Stream-Key': stSession.stream_key,
            'X-SC-Nonce': stSession.stream_nonce
        };
        if (deviceId) headers['X-SC-Device-Id'] = deviceId;

        const offlineChapters = mergeChaptersWithDescription(chapters, video.description, Number(video.duration) || 0);

        let audioMeta = null;
        let availableAudioQualities = [];
        let chosenAudio = null;
        let audioDownloadUrl = `${baseUrl}/video/stream/${encodeURIComponent(vid)}/audio.m4a?st=${encodeURIComponent(stSession.stream_token)}`;
        let audioFilename = 'audio.m4a';
        if (audioEngine) {
            try {
                const built = await audioEngine.buildAudioTiersForVideo(vid, Number(video.duration) || 0, baseUrl, stSession.stream_token);
                audioMeta = built.meta;
                availableAudioQualities = built.tiers;
                chosenAudio = audioEngine.selectPreferredTier(built.tiers, requestedAudioQ, { supportsAtmos: true, supportsOpus: true, supportsFlac: true });
                if (chosenAudio) {
                    audioDownloadUrl = chosenAudio.url;
                    audioFilename = `audio.${chosenAudio.ext}`;
                }
            } catch (e) {}
        }

        res.json({
            mode: requestedMode,
            video: mapVideoCard(video, baseUrl),
            chapters: offlineChapters,
            subtitles,
            availableQualities: ['original', ...readyQualities],
            selectedQuality: safeQ,
            audioQuality: chosenAudio ? chosenAudio.id : 'standard',
            audioLabel: chosenAudio ? chosenAudio.shortLabel : 'AAC 192k',
            audioCodec: chosenAudio ? chosenAudio.codec : 'aac',
            audioBitrateKbps: chosenAudio ? chosenAudio.bitrateKbps : 192,
            audioSampleRate: chosenAudio ? chosenAudio.sampleRate : 48000,
            audioChannels: chosenAudio ? chosenAudio.channels : 2,
            audioFilename,
            audioMeta,
            availableAudioQualities,
            videoDownloadUrl: requestedMode === 'audio' ? '' : `${baseUrl}/video/api/app/videos/${encodeURIComponent(vid)}/offline-file?q=${encodeURIComponent(safeQ)}&st=${encodeURIComponent(stSession.stream_token)}`,
            audioDownloadUrl,
            headers,
            expiresAt: stSession.expires_at
        });
    });

    // 7. スマホ・タブレットアプリ限定: オフライン保存用単一MP4ストリーム (HLS高速リマックスまたは元MP4配信)
    router.get('/api/app/videos/:id/offline-file', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store, private');
        if (String(req.headers['x-sc-client'] || '') !== 'native_app') {
            return res.status(403).send('Forbidden: native_app only');
        }
        const vid = String(req.params.id || '').trim();
        if (!isSafeId(vid)) return res.status(400).send('Invalid video id');
        if (typeof verifyAuxStreamRequest === 'function') {
            const auth = verifyAuxStreamRequest(req, vid);
            if (!auth.ok) return res.status(403).send(`Forbidden: ${auth.reason}`);
        }

        const q = String(req.query.q || '720p').trim();
        const videoRoot = resolveInside(path.join(rootDir, 'uploads'), vid);
        if (!videoRoot) return res.status(400).send('Bad Request');

        // 指定画質のローカルHLSが存在する場合は音声(audio.m4a)と結合して無劣化コピーMP4配信
        const qM3u8 = /^(1080p|720p|480p|360p)$/.test(q) ? resolveInside(videoRoot, 'video', q, `${q}.m3u8`) : null;
        const audioM4a = resolveInside(videoRoot, 'audio.m4a');
        if (qM3u8 && fs.existsSync(qM3u8) && typeof ffmpeg === 'function') {
            res.setHeader('Content-Type', 'video/mp4');
            res.setHeader('Content-Disposition', `attachment; filename="${vid}_${q}.mp4"`);
            const cmd = ffmpeg(qM3u8).inputOptions(['-allowed_extensions', 'ALL']);
            if (audioM4a && fs.existsSync(audioM4a)) {
                cmd.input(audioM4a);
                cmd.outputOptions(['-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4']);
            } else {
                cmd.outputOptions(['-c', 'copy', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4']);
            }
            cmd.on('error', () => { if (!res.headersSent) res.status(500).end(); });
            req.on('close', () => { try { cmd.kill('SIGKILL'); } catch (e) {} });
            cmd.pipe(res, { end: true });
            return;
        }

        // それ以外は元MP4を配信 (ローカル優先、なければリモート拡張ROMからプロキシ)
        let origPath = resolveInside(videoRoot, 'original.mp4');
        if ((!origPath || !fs.existsSync(origPath)) && typeof ensureOriginalMp4 === 'function') {
            try { origPath = await ensureOriginalMp4(vid); } catch (e) {}
        }
        if (origPath && fs.existsSync(origPath)) {
            res.type('video/mp4');
            res.setHeader('Content-Disposition', `attachment; filename="${vid}.mp4"`);
            return res.sendFile(origPath, { acceptRanges: true });
        }
        if (typeof proxyRemoteFile === 'function') {
            if (await proxyRemoteFile(req, res, vid, 'original.mp4', 'video/mp4')) return;
        }
        return res.status(404).send('Offline source not found');
    });

    // 8. アプリ内自動アップデート確認 API (builds/latest.json 配信)
    function readAppReleaseManifest(baseUrl) {
        const buildsDir = path.join(rootDir, 'builds');
        const manifestPath = path.join(buildsDir, 'latest.json');
        let meta = null;
        if (fs.existsSync(manifestPath)) {
            try { meta = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (e) {}
        }
        if (!meta) {
            meta = { android: { versionCode: 1, versionName: '1.0.0', file: '' }, windows: { version: '1.0.0', file: '', portableFile: '' }, notes: '' };
            if (fs.existsSync(buildsDir)) {
                const files = fs.readdirSync(buildsDir);
                const apks = files.filter(f => /^StreamCast-Android-.*\.apk$/i.test(f)).sort();
                const setups = files.filter(f => /^StreamCast-Setup-.*\.exe$/i.test(f)).sort();
                const ports = files.filter(f => /^StreamCast-Portable-.*\.exe$/i.test(f)).sort();
                if (apks.length) {
                    const latestApk = apks[apks.length - 1];
                    const m = latestApk.match(/(\d+\.\d+\.\d+)/);
                    meta.android.file = latestApk;
                    if (m) meta.android.versionName = m[1];
                }
                if (setups.length) {
                    const latestSetup = setups[setups.length - 1];
                    const m = latestSetup.match(/(\d+\.\d+\.\d+)/);
                    meta.windows.file = latestSetup;
                    if (m) meta.windows.version = m[1];
                }
                if (ports.length) meta.windows.portableFile = ports[ports.length - 1];
            }
        }
        return {
            updatedAt: meta.updatedAt || null,
            notes: meta.notes || '',
            android: {
                versionCode: Number((meta.android && meta.android.versionCode) || 1),
                versionName: (meta.android && meta.android.versionName) || '1.0.0',
                file: (meta.android && (meta.android.file || meta.android.filename)) || '',
                downloadUrl: `${baseUrl}/video/api/app/updates/download/android`
            },
            windows: {
                version: (meta.windows && meta.windows.version) || '1.0.0',
                file: (meta.windows && (meta.windows.file || meta.windows.filename)) || '',
                portableFile: (meta.windows && (meta.windows.portableFile || meta.windows.portableFilename)) || '',
                downloadUrl: `${baseUrl}/video/api/app/updates/download/windows`,
                portableUrl: `${baseUrl}/video/api/app/updates/download/windows-portable`
            }
        };
    }

    router.get('/api/app/updates/latest', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const baseUrl = getPublicBaseUrl(req);
        res.json(readAppReleaseManifest(baseUrl));
    });

    router.get('/api/app/updates/download/:target', (req, res) => {
        const target = String(req.params.target || '').toLowerCase();
        const baseUrl = getPublicBaseUrl(req);
        const info = readAppReleaseManifest(baseUrl);
        let filename = '';
        let contentType = 'application/octet-stream';
        if (target === 'android') {
            filename = path.basename(info.android.file || '');
            contentType = 'application/vnd.android.package-archive';
        } else if (target === 'windows') {
            filename = path.basename(info.windows.file || '');
        } else if (target === 'windows-portable') {
            filename = path.basename(info.windows.portableFile || '');
        } else {
            return res.status(400).send('Invalid target');
        }
        if (!filename) return res.status(404).send('Release binary not found');
        const fullPath = resolveInside(path.join(rootDir, 'builds'), filename);
        if (!fullPath || !fs.existsSync(fullPath)) return res.status(404).send('File not found');
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.sendFile(fullPath, { acceptRanges: true });
    });
}

module.exports = { mountAppRoutes };
