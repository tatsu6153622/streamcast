/**
 * StreamCast 高精度ハイブリッド動画レコメンドエンジン
 *
 * 複数シグナルを統合して関連動画・おすすめ動画をスコアリングする:
 *  1. 日本語/英語対応 NFKC正規化 + 同義語展開 + 単語/文字N-gram によるコーパスTF-IDFコサイン類似度
 *     (タイトル / タグ / 説明文 / タイトル語幹の4層重み付け)
 *  2. プレイリスト・シリーズ連続性 (次のエピソード最優先、別シリーズの枠独占防止)
 *  3. 協調フィルタリング (同じ動画を視聴・高評価したユーザー/プロフィールの共起リフト)
 *  4. パーソナライズ (ログインユーザー/プロフィールの視聴履歴・完走率・高評価・低評価・マイリスト・登録チャンネル)
 *  5. 再生時間近接度・逆頻度スケーリング付きカテゴリ/投稿者一致・直近トレンド・新着度
 *  6. MMR風の多様性リランキング (無関係な単一プレイリストによる枠の埋め尽くしを防止)
 */

const STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'have', 'has',
    'you', 'your', 'not', 'but', 'all', 'can', 'will', 'one', 'two', 'out', 'new', 'now',
    'official', 'video', 'movie', 'full', 'ver', 'version', 'part', 'vol', 'episode', 'ep',
    'hd', '4k', '1080p', '720p', 'mp4', 'http', 'https', 'www', 'com', 'youtube', 'youtu',
    '動画', '公式', '最新', '最新版', '完全版', '高画質', '高音質', 'まとめ', '特集', '配信',
    '視聴', '無料', '再生', '一覧', '紹介', '解説', '検証', '企画', 'チャンネル', '登録',
    'お願い', 'します', 'ました', 'です', 'ます', 'こと', 'もの', 'よう', 'ため', 'から', 'まで',
    'ので', 'のに', 'だけ', 'など', 'について', 'による', 'において', 'として', 'という', 'ている'
]);

// 日本語/英語で表記揺れしやすい代表的エンティティの正規化マップ
const SYNONYM_RULES = [
    { re: /東京ディズニーランド|ディズニーランド|\btdl\b|tokyo\s*disneyland|disneyland/gi, tokens: ['__disney', '__disney_land'] },
    { re: /東京ディズニーシー|ディズニーシー|\btds\b|tokyo\s*disneysea|disneysea/gi, tokens: ['__disney', '__disney_sea'] },
    { re: /東京ディズニーリゾート|ディズニーリゾート|\btdr\b|disney/gi, tokens: ['__disney'] },
    { re: /ディズニー/gi, tokens: ['__disney'] },
    { re: /クリスマス|christmas|xmas/gi, tokens: ['__christmas'] },
    { re: /ハロウィン|ハロウィーン|halloween/gi, tokens: ['__halloween'] },
    { re: /\bbgm\b|area\s*music|background\s*music|soundtrack|メドレー|作業用|立体音響|8d/gi, tokens: ['__bgm_music'] },
    { re: /ファンタジースプリングス|fantasy\s*springs/gi, tokens: ['__disney_sea', '__fantasy_springs'] },
    { re: /ホーンテッドマンション|haunted\s*mansion/gi, tokens: ['__disney_land', '__haunted_mansion'] },
    { re: /ダッフィー|シェリーメイ|ジェラトーニ|ステラルー|リーナベル/gi, tokens: ['__disney_sea', '__duffy'] },
    { re: /ラプンツェル|rapunzel|snuggly\s*duckling/gi, tokens: ['__disney', '__rapunzel'] },
    { re: /ライブ|live|配信|アーカイブ/gi, tokens: ['__live'] },
    { re: /アニメ|anime/gi, tokens: ['__anime'] }
];

function normalizeText(str) {
    return String(str || '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
        .replace(/\b20\d{2}[./-]\d{1,2}[./-]\d{1,2}\b/g, ' ')
        .trim();
}

function extractTitleStem(title) {
    return normalizeText(title)
        .replace(/【[^】]{0,16}】/g, ' ')
        .replace(/[\[\(（][^\]\)）]{0,16}[\]\)）]/g, ' ')
        .replace(/(?:#|no\.?|ep\.?|part|vol\.?|第)\s*\d+\s*話?/gi, ' ')
        .replace(/[0-9０-９]+(?:曲|話|弾|回|編|選|分|時間)?/g, ' ')
        .replace(/[「」『』・/|｜\-_―〜～!！?？♬♪★☆,、。.\s]+/g, ' ')
        .trim();
}

function addWeightedToken(map, tok, weight) {
    if (!tok || tok.length < 2 || STOP_WORDS.has(tok)) return;
    map.set(tok, (map.get(tok) || 0) + weight);
}

/**
 * 日本語・英語混在テキストから重み付きトークン頻度マップを生成
 */
function tokenizeJaEn(rawText, { isTagField = false, includeBigrams = true } = {}) {
    const map = new Map();
    if (!rawText) return map;
    const norm = normalizeText(rawText);
    if (!norm) return map;

    // 1. 同義語エンティティ展開
    for (const rule of SYNONYM_RULES) {
        rule.re.lastIndex = 0;
        if (rule.re.test(norm)) {
            for (const tk of rule.tokens) {
                addWeightedToken(map, tk, isTagField ? 2.2 : 1.6);
            }
        }
    }

    // 2. タグフィールドはカンマ区切りのフレーズ自体を高重みで保持
    if (isTagField) {
        const rawTags = norm.split(/[,、\n]+/).map(s => s.trim()).filter(Boolean);
        for (const t of rawTags) {
            const cleanTag = t.replace(/^#+/, '').replace(/\s+/g, ' ').trim();
            if (cleanTag.length >= 2 && cleanTag.length <= 40 && !STOP_WORDS.has(cleanTag)) {
                addWeightedToken(map, `tag:${cleanTag}`, 2.6);
            }
        }
    }

    // 3. 文字種ごとの語抽出 (カタカナ / 漢字 / 英数字 / 長めのひらがな)
    const runs = norm.match(/[ァ-ヶー]{2,}|[一-龯々]{2,}|[a-z][a-z0-9_]{1,}|[0-9]+[a-z]+|[ぁ-ん]{3,}/g) || [];
    for (const run of runs) {
        if (STOP_WORDS.has(run)) continue;
        // 単語本体
        addWeightedToken(map, run, isTagField ? 1.5 : 1.3);

        // 長い日本語複合語 (例: 東京ディズニーランド, 立体音響) をN-gram分割して部分一致を拾う
        if (includeBigrams && /^[ァ-ヶー一-龯々]+$/.test(run) && run.length >= 3) {
            const maxLen = Math.min(run.length, 24);
            // 3-gram (カタカナ・漢字複合語に非常に高精度)
            if (maxLen >= 4) {
                for (let i = 0; i <= maxLen - 3; i++) {
                    const g3 = run.slice(i, i + 3);
                    if (!STOP_WORDS.has(g3)) addWeightedToken(map, `g3:${g3}`, 0.75);
                }
            }
            // 2-gram (漢字2文字熟語やカタカナ断片)
            const stepLimit = Math.min(maxLen - 2, 18);
            for (let i = 0; i <= stepLimit; i++) {
                const g2 = run.slice(i, i + 2);
                if (!STOP_WORDS.has(g2)) addWeightedToken(map, `g2:${g2}`, 0.42);
            }
        }
    }

    return map;
}

function buildTfIdfVector(tfMap, idfMap) {
    const vec = new Map();
    let normSq = 0;
    for (const [tok, tf] of tfMap.entries()) {
        const idf = idfMap.get(tok) || 1.0;
        // サブリニアTF (1 + log(tf)) で同一語の連打による歪みを抑制
        const w = (1 + Math.log(Math.max(1, tf))) * idf;
        vec.set(tok, w);
        normSq += w * w;
    }
    return { vec, norm: Math.sqrt(normSq) || 1 };
}

function cosineSim(a, b) {
    if (!a || !b || a.vec.size === 0 || b.vec.size === 0) return 0;
    const [small, large] = a.vec.size <= b.vec.size ? [a.vec, b.vec] : [b.vec, a.vec];
    let dot = 0;
    for (const [tok, wA] of small.entries()) {
        const wB = large.get(tok);
        if (wB) dot += wA * wB;
    }
    return dot > 0 ? dot / (a.norm * b.norm) : 0;
}

function extractDisplayTopics(video) {
    const topics = [];
    const seen = new Set();
    const pushTopic = (label) => {
        const clean = String(label || '').normalize('NFKC').replace(/^#+/, '').replace(/\s+/g, ' ').trim();
        if (!clean || clean.length < 2 || clean.length > 20) return;
        const key = clean.toLowerCase();
        if (STOP_WORDS.has(key) || seen.has(key)) return;
        seen.add(key);
        topics.push(clean);
    };

    // 1. タグから代表的な語を抽出
    if (video.tags) {
        const parts = String(video.tags).split(/[,、\n]+/).map(s => s.trim()).filter(Boolean);
        // 短すぎず長すぎない特徴的タグを優先
        parts.sort((a, b) => a.length - b.length);
        for (const p of parts) {
            if (p.length <= 16) pushTopic(p);
            if (topics.length >= 4) break;
        }
    }

    // 2. タイトルから特徴的なカタカナ/漢字語を補完
    if (topics.length < 3 && video.title) {
        const norm = String(video.title).normalize('NFKC');
        const runs = norm.match(/[ァ-ヶー]{3,14}|[一-龯々]{2,8}|[A-Za-z]{3,12}/g) || [];
        for (const r of runs) {
            pushTopic(r);
            if (topics.length >= 4) break;
        }
    }

    return topics.slice(0, 3);
}

function isReplayableMusicVideo(v) {
    const cat = String(v.category || '').toLowerCase();
    if (cat === 'music') return true;
    const txt = normalizeText(`${v.title || ''} ${v.tags || ''}`);
    return /\bbgm\b|メドレー|area\s*music|background\s*music|soundtrack|作業用|立体音響/.test(txt);
}

function dbAllAsync(db, sql, params = []) {
    return new Promise((resolve) => {
        db.all(sql, params, (err, rows) => resolve(err || !rows ? [] : rows));
    });
}

/**
 * メインのおすすめ算出関数
 */
async function computeVideoRecommendations({
    db,
    currentVideo,
    candidates,
    user = null,
    profileId = 0,
    activePlaylistId = '',
    limit = 20
}) {
    if (!currentVideo || !Array.isArray(candidates) || candidates.length === 0) {
        return { items: [], chips: [{ id: 'all', label: 'すべて' }] };
    }

    const curId = String(currentVideo.id);
    const allDocs = [currentVideo, ...candidates.filter(v => String(v.id) !== curId)];
    const candidateList = allDocs.slice(1);
    if (candidateList.length === 0) {
        return { items: [], chips: [{ id: 'all', label: 'すべて' }] };
    }

    const N = allDocs.length;

    // 1. 並列DB照会: プレイリスト所属 / 視聴履歴 / 高評価 / マイリスト / 登録チャンネル / 直近14日再生数
    const uid = user ? Number(user.id) : 0;
    const pid = Number(profileId) || 0;
    const [
        plRows,
        allProgressRows,
        allProfileProgRows,
        allLikesRows,
        userWatchlistRows,
        userSubRows,
        recentViewsRows
    ] = await Promise.all([
        dbAllAsync(db, `
            SELECT pv.playlist_id, pv.video_id, pv.position, COALESCE(pv.season_number, 1) as season_number, p.title as playlist_title
            FROM playlist_videos pv
            JOIN playlists p ON p.id = pv.playlist_id
        `),
        dbAllAsync(db, `SELECT user_id, video_id, position, updated_at FROM video_progress`),
        dbAllAsync(db, `SELECT user_id, profile_id, video_id, position, updated_at FROM profile_video_progress`),
        dbAllAsync(db, `SELECT user_id, video_id, type FROM video_likes`),
        uid > 0
            ? (pid > 0
                ? dbAllAsync(db, `SELECT video_id FROM profile_watchlist WHERE user_id = ? AND profile_id = ?`, [uid, pid])
                : dbAllAsync(db, `SELECT video_id FROM watchlist WHERE user_id = ?`, [uid]))
            : Promise.resolve([]),
        uid > 0
            ? dbAllAsync(db, `SELECT channel_id FROM subscriptions WHERE subscriber_id = ?`, [uid])
            : Promise.resolve([]),
        (() => {
            const cutoffDate = db.formatLocalDate
                ? db.formatLocalDate(new Date(Date.now() - 14 * 86400 * 1000))
                : new Date(Date.now() - 14 * 86400 * 1000).toISOString().slice(0, 10);
            return dbAllAsync(db, `
                SELECT video_id, SUM(views) as recent_views
                FROM daily_views
                WHERE date >= ?
                GROUP BY video_id
            `, [cutoffDate]);
        })()
    ]);

    // 2. プレイリスト所属マップ構築
    const videoPlaylistsMap = new Map(); // videoId -> [{ playlist_id, playlist_title, season_number, position }]
    const playlistVideosMap = new Map(); // playlist_id -> sorted [{ video_id, season_number, position }]
    for (const r of plRows) {
        const vid = String(r.video_id);
        const plId = String(r.playlist_id);
        if (!videoPlaylistsMap.has(vid)) videoPlaylistsMap.set(vid, []);
        videoPlaylistsMap.get(vid).push(r);
        if (!playlistVideosMap.has(plId)) playlistVideosMap.set(plId, []);
        playlistVideosMap.get(plId).push(r);
    }
    for (const arr of playlistVideosMap.values()) {
        arr.sort((a, b) => (a.season_number - b.season_number) || (a.position - b.position));
    }

    // 現在動画が属するプレイリストのコンテキスト (URL ?list= を最優先)
    const curPlEntries = videoPlaylistsMap.get(curId) || [];
    const primaryPlEntry = (activePlaylistId && curPlEntries.find(e => String(e.playlist_id) === String(activePlaylistId)))
        || curPlEntries[0]
        || null;
    const curPlIdSet = new Set(curPlEntries.map(e => String(e.playlist_id)));

    // 同一プレイリスト内での相対インデックス (次話 = +1, 次々話 = +2 ...)
    const samePlDeltaMap = new Map(); // videoId -> { delta, playlist_id, playlist_title }
    if (primaryPlEntry) {
        const ordered = playlistVideosMap.get(String(primaryPlEntry.playlist_id)) || [];
        const curIdx = ordered.findIndex(x => String(x.video_id) === curId);
        if (curIdx >= 0) {
            ordered.forEach((x, idx) => {
                const vid = String(x.video_id);
                if (vid !== curId) {
                    samePlDeltaMap.set(vid, {
                        delta: idx - curIdx,
                        playlist_id: String(primaryPlEntry.playlist_id),
                        playlist_title: primaryPlEntry.playlist_title || ''
                    });
                }
            });
        }
    }

    // 3. 視聴履歴・高評価・協調フィルタリング集計
    const actorVideosMap = new Map(); // actorKey -> Map(videoId -> weight)
    const addActorSignal = (actorKey, vid, weight) => {
        if (!actorVideosMap.has(actorKey)) actorVideosMap.set(actorKey, new Map());
        const m = actorVideosMap.get(actorKey);
        m.set(vid, Math.max(m.get(vid) || 0, weight));
    };

    const userProgressMap = new Map(); // videoId -> { position, updated_at }
    for (const r of allProgressRows) {
        const vid = String(r.video_id);
        const pos = Number(r.position) || 0;
        if (pos >= 15) addActorSignal(`u:${r.user_id}`, vid, 1.0);
        if (uid > 0 && Number(r.user_id) === uid && pid === 0) {
            userProgressMap.set(vid, { position: pos, updated_at: r.updated_at });
        }
    }
    for (const r of allProfileProgRows) {
        const vid = String(r.video_id);
        const pos = Number(r.position) || 0;
        if (pos >= 15) addActorSignal(`p:${r.user_id}:${r.profile_id}`, vid, 1.0);
        if (uid > 0 && Number(r.user_id) === uid && (pid === 0 || Number(r.profile_id) === pid)) {
            const prev = userProgressMap.get(vid);
            if (!prev || pos > prev.position) {
                userProgressMap.set(vid, { position: pos, updated_at: r.updated_at });
            }
        }
    }

    const userLikesSet = new Set();
    const userDislikesSet = new Set();
    const globalLikesCount = new Map();
    for (const r of allLikesRows) {
        const vid = String(r.video_id);
        if (r.type === 'like') {
            globalLikesCount.set(vid, (globalLikesCount.get(vid) || 0) + 1);
            addActorSignal(`u:${r.user_id}`, vid, 1.6);
        }
        if (uid > 0 && Number(r.user_id) === uid) {
            if (r.type === 'like') userLikesSet.add(vid);
            else if (r.type === 'dislike') userDislikesSet.add(vid);
        }
    }

    const userWatchlistSet = new Set(userWatchlistRows.map(r => String(r.video_id)));
    const userSubSet = new Set(userSubRows.map(r => Number(r.channel_id)));
    const recentViewsMap = new Map(recentViewsRows.map(r => [String(r.video_id), Number(r.recent_views) || 0]));

    // 協調フィルタリング: 現在動画を見たアクターが他に見ている動画のコサイン共起スコア
    const videoActorNorm = new Map();
    let curActorSumSq = 0;
    const curActors = [];
    for (const [actor, vmap] of actorVideosMap.entries()) {
        for (const [vid, w] of vmap.entries()) {
            videoActorNorm.set(vid, (videoActorNorm.get(vid) || 0) + w * w);
        }
        if (vmap.has(curId)) {
            const cw = vmap.get(curId);
            curActorSumSq += cw * cw;
            curActors.push({ cw, vmap });
        }
    }
    const coWatchScoreMap = new Map();
    if (curActorSumSq > 0 && curActors.length > 0) {
        const curNorm = Math.sqrt(curActorSumSq);
        const dotMap = new Map();
        for (const { cw, vmap } of curActors) {
            for (const [vid, w] of vmap.entries()) {
                if (vid === curId) continue;
                dotMap.set(vid, (dotMap.get(vid) || 0) + cw * w);
            }
        }
        for (const [vid, dot] of dotMap.entries()) {
            const vNorm = Math.sqrt(videoActorNorm.get(vid) || 1);
            coWatchScoreMap.set(vid, dot / (curNorm * vNorm));
        }
    }

    // 4. 全動画の日本語/英語トークン抽出 + コーパスIDF計算
    const titleDf = new Map();
    const tagDf = new Map();
    const descDf = new Map();
    const docFeatures = new Map();
    const uploaderCountMap = new Map();
    const categoryCountMap = new Map();

    for (const v of allDocs) {
        const vid = String(v.id);
        const titleTf = tokenizeJaEn(v.title || '', { isTagField: false, includeBigrams: true });
        const tagTf = tokenizeJaEn(v.tags || '', { isTagField: true, includeBigrams: true });
        const descSnippet = String(v.description || '').slice(0, 600);
        const descTf = tokenizeJaEn(descSnippet, { isTagField: false, includeBigrams: false });
        const stem = extractTitleStem(v.title || '');
        const stemTf = stem.length >= 3 ? tokenizeJaEn(stem, { isTagField: false, includeBigrams: true }) : new Map();

        // タイトル語もタグ側に軽く混ぜるとタグ未設定動画でもタグ付き動画と高精度にマッチする
        const combinedTf = new Map(titleTf);
        for (const [k, w] of tagTf.entries()) combinedTf.set(k, (combinedTf.get(k) || 0) + w * 1.15);

        for (const k of titleTf.keys()) titleDf.set(k, (titleDf.get(k) || 0) + 1);
        for (const k of combinedTf.keys()) tagDf.set(k, (tagDf.get(k) || 0) + 1);
        for (const k of descTf.keys()) descDf.set(k, (descDf.get(k) || 0) + 1);

        const upKey = Number(v.uploader_id) || 0;
        uploaderCountMap.set(upKey, (uploaderCountMap.get(upKey) || 0) + 1);
        const catKey = String(v.category || 'movie').toLowerCase();
        categoryCountMap.set(catKey, (categoryCountMap.get(catKey) || 0) + 1);

        docFeatures.set(vid, { titleTf, tagTf, combinedTf, descTf, stem, stemTf });
    }

    const toIdf = (dfMap) => {
        const idf = new Map();
        for (const [tok, df] of dfMap.entries()) {
            idf.set(tok, Math.log((N + 1) / (df + 1)) + 1);
        }
        return idf;
    };
    const titleIdf = toIdf(titleDf);
    const combinedIdf = toIdf(tagDf);
    const descIdf = toIdf(descDf);

    const docVecs = new Map();
    for (const v of allDocs) {
        const vid = String(v.id);
        const f = docFeatures.get(vid);
        docVecs.set(vid, {
            titleVec: buildTfIdfVector(f.titleTf, titleIdf),
            combinedVec: buildTfIdfVector(f.combinedTf, combinedIdf),
            descVec: buildTfIdfVector(f.descTf, descIdf),
            stemVec: buildTfIdfVector(f.stemTf, titleIdf),
            stem: f.stem
        });
    }

    // 5. パーソナライズ用: ユーザー嗜好ベクトル構築
    const userTasteTf = new Map();
    let hasUserTaste = false;
    const nowMs = Date.now();
    const docById = new Map(allDocs.map(v => [String(v.id), v]));

    if (uid > 0) {
        const addTasteFromVideo = (vid, weight) => {
            const f = docFeatures.get(vid);
            if (!f) return;
            hasUserTaste = true;
            for (const [tok, tf] of f.combinedTf.entries()) {
                userTasteTf.set(tok, (userTasteTf.get(tok) || 0) + tf * weight);
            }
        };
        for (const vid of userLikesSet) addTasteFromVideo(vid, 3.0);
        for (const vid of userWatchlistSet) addTasteFromVideo(vid, 2.4);
        for (const [vid, pr] of userProgressMap.entries()) {
            if (vid === curId) continue;
            const vObj = docById.get(vid);
            const dur = Number(vObj && vObj.duration) || 0;
            const ratio = dur > 0 ? Math.min(1, pr.position / dur) : (pr.position >= 60 ? 0.5 : 0.2);
            if (ratio < 0.15 && pr.position < 45) continue;
            const ageDays = pr.updated_at ? Math.max(0, (nowMs - new Date(pr.updated_at).getTime()) / 86400000) : 7;
            const decay = Math.exp(-ageDays / 30);
            addTasteFromVideo(vid, (0.8 + ratio * 1.6) * decay);
        }
        // 低評価動画の特徴語は嗜好から減点
        for (const vid of userDislikesSet) {
            const f = docFeatures.get(vid);
            if (!f) continue;
            for (const [tok, tf] of f.combinedTf.entries()) {
                const cur = userTasteTf.get(tok) || 0;
                const next = cur - tf * 0.8;
                if (next <= 0) userTasteTf.delete(tok);
                else userTasteTf.set(tok, next);
            }
        }
    }
    const userTasteVec = hasUserTaste && userTasteTf.size > 0
        ? buildTfIdfVector(userTasteTf, combinedIdf)
        : null;

    // 6. 各候補動画を多角スコアリング
    const curVecs = docVecs.get(curId);
    const curDur = Number(currentVideo.duration) || 0;
    const curCat = String(currentVideo.category || 'movie').toLowerCase();
    const curUp = Number(currentVideo.uploader_id) || 0;
    const curUpShare = (uploaderCountMap.get(curUp) || 1) / N;
    const curCatShare = (categoryCountMap.get(curCat) || 1) / N;
    const curDisplayTopics = extractDisplayTopics(currentVideo);
    const curTopicLower = curDisplayTopics.map(t => t.toLowerCase());

    const scored = candidateList.map(v => {
        const vid = String(v.id);
        const vecs = docVecs.get(vid);

        // (A) コンテンツ類似度 (タイトル + タグ結合 + 説明文 + タイトル語幹)
        const simTitle = cosineSim(curVecs.titleVec, vecs.titleVec);
        const simCombined = cosineSim(curVecs.combinedVec, vecs.combinedVec);
        const simDesc = cosineSim(curVecs.descVec, vecs.descVec);
        const simStem = (curVecs.stem.length >= 4 && vecs.stem.length >= 4)
            ? cosineSim(curVecs.stemVec, vecs.stemVec)
            : 0;

        const contentScore = (simTitle * 34) + (simCombined * 32) + (simDesc * 10) + (simStem >= 0.45 ? simStem * 16 : 0);

        // (B) プレイリスト・シリーズ連続性
        let seriesScore = 0;
        const plDelta = samePlDeltaMap.get(vid);
        if (plDelta) {
            if (plDelta.delta === 1) seriesScore = 44;
            else if (plDelta.delta > 1 && plDelta.delta <= 4) seriesScore = Math.max(14, 26 - plDelta.delta * 3);
            else if (plDelta.delta === -1) seriesScore = 10;
            else seriesScore = 8;
        }

        // (C) 協調フィルタリング (共視聴)
        const coWatch = coWatchScoreMap.get(vid) || 0;
        const collabScore = coWatch * 22;

        // (D) パーソナライズ (ユーザー嗜好 + 登録チャンネル + 視聴状態)
        let personalScore = 0;
        if (userTasteVec) {
            personalScore += cosineSim(userTasteVec, vecs.combinedVec) * 18;
        }
        if (userSubSet.has(Number(v.uploader_id))) personalScore += 5;
        if (userWatchlistSet.has(vid)) personalScore += 5;
        if (userDislikesSet.has(vid)) personalScore -= 38;

        // 視聴進捗による調整 (既視聴の未再生化 vs 途中視聴の引き上げ)
        const pr = userProgressMap.get(vid);
        const dur = Number(v.duration) || 0;
        let progressPos = pr ? pr.position : 0;
        let progressPct = (dur > 0 && progressPos > 0) ? Math.min(100, Math.round((progressPos / dur) * 100)) : 0;
        let completionAdj = 0;
        if (progressPct >= 88 && !isReplayableMusicVideo(v)) {
            completionAdj = -9;
        } else if (progressPct >= 6 && progressPct < 88) {
            completionAdj = contentScore >= 8 || seriesScore > 0 ? 5 : 2;
        }

        // (E) メタデータ補助 (逆頻度スケーリングで単一カテゴリ/単一投稿者の水増しを防止)
        let metaScore = 0;
        if (String(v.category || 'movie').toLowerCase() === curCat) {
            metaScore += 6 * Math.max(0.12, 1 - curCatShare);
        }
        if (curUp > 0 && Number(v.uploader_id) === curUp) {
            metaScore += 8 * Math.max(0.08, 1 - curUpShare);
        }
        // 再生時間の近さ (長尺同士・短尺同士を自然に寄せる)
        if (curDur > 30 && dur > 30) {
            const logDiff = Math.abs(Math.log(curDur) - Math.log(dur));
            metaScore += Math.max(0, 4.5 - logDiff * 2.2);
        }
        // 人気・トレンド・新着
        const recentV = recentViewsMap.get(vid) || 0;
        const totalV = Number(v.views) || 0;
        const likesV = globalLikesCount.get(vid) || 0;
        metaScore += Math.min(4.5, Math.log1p(recentV * 3 + totalV + likesV * 4) * 1.1);
        if (v.created_at) {
            const ageDays = Math.max(0, (nowMs - new Date(v.created_at).getTime()) / 86400000);
            if (ageDays <= 14) metaScore += 2.5 * (1 - ageDays / 14);
        }

        const totalScore = contentScore + seriesScore + collabScore + personalScore + metaScore + completionAdj;

        // 理由ラベル決定 (簡潔・1語)
        let reason = '';
        if (plDelta && plDelta.delta === 1) reason = '次の話';
        else if (plDelta) reason = '同シリーズ';
        else if (contentScore >= 24) reason = '高関連';
        else if (contentScore >= 11) reason = '同テーマ';
        else if (collabScore >= 8) reason = 'よく一緒に視聴';
        else if (progressPct >= 6 && progressPct < 88) reason = '続き';
        else if (personalScore >= 7) reason = 'あなたへ';
        else if (recentV >= 3 || totalV >= 10) reason = '人気';

        // フィルタチップ一致判定
        const vTextNorm = normalizeText(`${v.title || ''} ${v.tags || ''} ${String(v.description || '').slice(0, 200)}`);
        const matchedTopics = [];
        curTopicLower.forEach((tk, idx) => {
            if (vTextNorm.includes(tk)) matchedTopics.push(curDisplayTopics[idx]);
        });

        const vPlList = videoPlaylistsMap.get(vid) || [];
        const primaryCandPl = (plDelta && plDelta.playlist_id)
            ? { playlist_id: plDelta.playlist_id, playlist_title: plDelta.playlist_title }
            : (vPlList[0] ? { playlist_id: String(vPlList[0].playlist_id), playlist_title: vPlList[0].playlist_title || '' } : null);

        return {
            video: v,
            score: Math.round(totalScore * 100) / 100,
            contentScore: Math.round(contentScore * 100) / 100,
            seriesScore,
            personalScore: Math.round(personalScore * 100) / 100,
            reason,
            matchedTopics,
            progressPos,
            progressPct,
            inSameSeries: Boolean(plDelta),
            primaryPlId: primaryCandPl ? primaryCandPl.playlist_id : '',
            primaryPlTitle: primaryCandPl ? primaryCandPl.playlist_title : ''
        };
    });

    // 7. MMR風の多様性リランキング (無関係な単一プレイリストの独占を防止)
    scored.sort((a, b) => b.score - a.score);
    const maxItems = Math.max(8, Math.min(40, Number(limit) || 24));
    const reranked = [];
    const deferred = [];
    const unrelatedPlCounts = new Map();

    for (const item of scored) {
        const plId = item.primaryPlId;
        const isUnrelatedPl = Boolean(plId && !curPlIdSet.has(plId));
        if (isUnrelatedPl) {
            const cnt = unrelatedPlCounts.get(plId) || 0;
            const cap = reranked.length < 12 ? 2 : 3;
            if (cnt >= cap) {
                deferred.push(item);
                continue;
            }
            unrelatedPlCounts.set(plId, cnt + 1);
        }
        reranked.push(item);
        if (reranked.length >= maxItems) break;
    }
    while (reranked.length < maxItems && deferred.length > 0) {
        reranked.push(deferred.shift());
    }

    // 8. フィルタチップ構成 (件数が1件以上あるチップのみ出力)
    const chips = [{ id: 'all', label: 'すべて' }];
    if (primaryPlEntry && reranked.some(x => x.inSameSeries)) {
        chips.push({ id: 'series', label: '同じシリーズ' });
    }
    if (reranked.some(x => x.contentScore >= 8)) {
        chips.push({ id: 'related', label: '関連' });
    }
    if (hasUserTaste && reranked.some(x => x.personalScore >= 4)) {
        chips.push({ id: 'foryou', label: 'あなたへ' });
    }
    for (const topic of curDisplayTopics) {
        const cnt = reranked.filter(x => x.matchedTopics.includes(topic)).length;
        if (cnt >= 1 && chips.length < 6) {
            chips.push({ id: `topic:${topic}`, label: topic });
        }
    }

    const items = reranked.map(x => ({
        id: x.video.id,
        title: x.video.title,
        thumbnail: x.video.thumbnail || 'thumbnail.jpg',
        duration: Number(x.video.duration) || 0,
        views: Number(x.video.views) || 0,
        category: x.video.category || 'movie',
        status: x.video.status || 'ready',
        created_at: x.video.created_at,
        uploader_id: x.video.uploader_id,
        uploader_name: x.video.uploader_name || x.video.uploader_username || '公式',
        uploader_icon: x.video.uploader_icon || '',
        progress_position: x.progressPos,
        progress_percent: x.progressPct,
        playlist_id: x.primaryPlId,
        playlist_title: x.primaryPlTitle,
        in_same_series: x.inSameSeries,
        reason: x.reason,
        score: x.score,
        content_score: x.contentScore,
        personal_score: x.personalScore,
        matched_topics: x.matchedTopics
    }));

    return { items, chips };
}

module.exports = {
    computeVideoRecommendations,
    tokenizeJaEn,
    extractDisplayTopics
};
