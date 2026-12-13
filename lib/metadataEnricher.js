// AniList GraphQL 公式アニメメタデータ補完 & 放送スケジュールカレンダー
const ANILIST_ENDPOINT = 'https://graphql.anilist.co';

const ANILIST_SEARCH_QUERY = `
query ($search: String) {
  Media(search: $search, type: ANIME, sort: POPULARITY_DESC) {
    id
    title { native romaji english }
    description(asHtml: false)
    genres
    averageScore
    episodes
    status
    seasonYear
    coverImage { extraLarge large }
    bannerImage
    studios(isMain: true) { nodes { name } }
    nextAiringEpisode { airingAt timeUntilAiring episode }
  }
}
`;

function stripHtmlTags(s) {
    return String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim();
}

async function fetchAniListMetadata(titleQuery) {
    const q = String(titleQuery || '').replace(/総集編|シーズン\d+|第\d+期/g, '').trim();
    if (!q) return null;
    const resp = await fetch(ANILIST_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ query: ANILIST_SEARCH_QUERY, variables: { search: q } })
    });
    if (!resp.ok) return null;
    const json = await resp.json();
    const media = json && json.data && json.data.Media;
    if (!media) return null;
    return {
        source: 'AniList',
        anilistId: media.id,
        nativeTitle: media.title && media.title.native ? media.title.native : '',
        romajiTitle: media.title && media.title.romaji ? media.title.romaji : '',
        englishTitle: media.title && media.title.english ? media.title.english : '',
        description: stripHtmlTags(media.description),
        genres: Array.isArray(media.genres) ? media.genres : [],
        averageScore: media.averageScore || null,
        totalEpisodes: media.episodes || null,
        status: media.status || '',
        year: media.seasonYear || null,
        studio: (media.studios && media.studios.nodes && media.studios.nodes[0]) ? media.studios.nodes[0].name : '',
        posterUrl: (media.coverImage && (media.coverImage.extraLarge || media.coverImage.large)) || '',
        bannerUrl: media.bannerImage || '',
        nextAiringEpisode: media.nextAiringEpisode || null,
        fetchedAt: new Date().toISOString()
    };
}

async function enrichPlaylistWithAniList({ db, playlistId, customQuery = '', saveRemoteThumbnailAsJpg, rootDir }) {
    const pl = await new Promise(r => db.get("SELECT * FROM playlists WHERE id = ?", [playlistId], (e, row) => r(row)));
    if (!pl) throw new Error('プレイリストが見つかりません');
    const meta = await fetchAniListMetadata(customQuery || pl.title);
    if (!meta) throw new Error(`「${customQuery || pl.title}」に一致するメタデータが見つかりませんでした`);

    const metaJson = JSON.stringify(meta);
    await new Promise(resolve => {
        db.run(
            "UPDATE playlists SET metadata_json = ?, description = CASE WHEN description IS NULL OR description = '' THEN ? ELSE description END WHERE id = ?",
            [metaJson, meta.description || '', playlistId],
            () => resolve()
        );
    });

    // カバー画像が未設定なら公式ポスターをローカル保存
    if (!pl.thumbnail && meta.posterUrl && typeof saveRemoteThumbnailAsJpg === 'function') {
        const path = require('path');
        const fs = require('fs');
        const dir = path.join(rootDir, 'uploads', 'playlists', playlistId);
        fs.mkdirSync(dir, { recursive: true });
        const ok = await saveRemoteThumbnailAsJpg(meta.posterUrl, path.join(dir, 'cover.jpg'), null, null).catch(() => false);
        if (ok) {
            db.run("UPDATE playlists SET thumbnail = ? WHERE id = ?", [`/video/uploads/playlists/${playlistId}/cover.jpg`, playlistId]);
        }
    }
    return meta;
}

module.exports = { fetchAniListMetadata, enrichPlaylistWithAniList };
