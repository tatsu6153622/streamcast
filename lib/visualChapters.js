// 字幕なし動画向け 高精度ビジュアルチャプター抽出エンジン
// 1) MP4 埋め込みチャプター (ffprobe)
// 2) FFmpeg 高速キーフレーム抽出 (-ss パイプ直接出力・ディスク一時ファイル不要) または seek.vtt/sprite.jpg 切り出し
// 3) 2段階（全体粗スキャン 16〜18枚 → 境界ズーム 5分割）でシーン切替・テロップ・コーナー開始位置を高精度特定

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function formatSecLabel(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function parseTimeLabelToSec(ts) {
    const s = String(ts || '').trim();
    const parts = s.split(':').map(x => parseInt(x, 10));
    if (parts.some(n => !Number.isFinite(n) || n < 0)) return -1;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return -1;
}

function probeVideoInfo(filePath) {
    return new Promise((resolve) => {
        if (!filePath || !fs.existsSync(filePath)) return resolve({ durationSec: 0, embeddedChapters: [] });
        let out = '';
        const p = spawn('ffprobe', [
            '-v', 'quiet',
            '-print_format', 'json',
            '-show_format',
            '-show_chapters',
            filePath
        ], { stdio: ['ignore', 'pipe', 'ignore'] });
        const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 8000);
        p.stdout.on('data', c => { out += c.toString('utf8'); });
        p.on('error', () => { clearTimeout(timer); resolve({ durationSec: 0, embeddedChapters: [] }); });
        p.on('close', () => {
            clearTimeout(timer);
            try {
                const j = JSON.parse(out || '{}');
                const dur = Number(j.format && j.format.duration) || 0;
                const chaps = Array.isArray(j.chapters) ? j.chapters.map(ch => {
                    const startSec = Math.max(0, Math.floor(Number(ch.start_time) || 0));
                    const title = String((ch.tags && ch.tags.title) || '').trim();
                    return title ? { startSec, timeLabel: formatSecLabel(startSec), title } : null;
                }).filter(Boolean) : [];
                resolve({ durationSec: dur > 0 ? Math.floor(dur) : 0, embeddedChapters: chaps });
            } catch {
                resolve({ durationSec: 0, embeddedChapters: [] });
            }
        });
    });
}

function parseSeekVtt(vttText) {
    const lines = String(vttText || '').replace(/\r/g, '').split('\n');
    const items = [];
    let curStart = -1;
    let curEnd = -1;
    for (const raw of lines) {
        const l = raw.trim();
        if (!l || l === 'WEBVTT') continue;
        const tm = l.match(/^(\d{2}:\d{2}:\d{2})[.,]\d+\s*-->\s*(\d{2}:\d{2}:\d{2})[.,]\d+/);
        if (tm) {
            curStart = parseTimeLabelToSec(tm[1]);
            curEnd = parseTimeLabelToSec(tm[2]);
            continue;
        }
        const xy = l.match(/#xywh=(\d+),(\d+),(\d+),(\d+)/i);
        if (xy && curStart >= 0) {
            items.push({
                startSec: curStart,
                endSec: curEnd >= curStart ? curEnd : curStart + 10,
                x: parseInt(xy[1], 10),
                y: parseInt(xy[2], 10),
                w: parseInt(xy[3], 10),
                h: parseInt(xy[4], 10)
            });
            curStart = -1;
        }
    }
    return items;
}

async function findBestVisualSource({ rootDir, videoId, safeJoin, downloadFileFromRemote }) {
    const vidDir = safeJoin(rootDir, 'uploads', videoId);
    const cleanupList = [];
    const cleanup = () => {
        for (const f of cleanupList) { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {} }
    };

    // 1. ローカル original.mp4 (最速・高解像度テロップ読取可)
    const orig = safeJoin(vidDir, 'original.mp4');
    if (fs.existsSync(orig) && fs.statSync(orig).size > 10000) {
        const probe = await probeVideoInfo(orig);
        return { kind: 'video', path: orig, durationSec: probe.durationSec, embeddedChapters: probe.embeddedChapters, cleanup };
    }

    // 2. ローカル HLS プレイリスト (テロップ読取可能な解像度を優先)
    const hlsCandidates = [
        safeJoin(vidDir, 'hls', '720p', 'index.m3u8'),
        safeJoin(vidDir, 'hls', '480p', 'index.m3u8'),
        safeJoin(vidDir, 'hls', '1080p', 'index.m3u8'),
        safeJoin(vidDir, 'hls', '360p', 'index.m3u8'),
        safeJoin(vidDir, 'hls', 'master.m3u8')
    ];
    for (const hp of hlsCandidates) {
        if (fs.existsSync(hp)) {
            const probe = await probeVideoInfo(hp);
            return { kind: 'video', path: hp, durationSec: probe.durationSec, embeddedChapters: [], cleanup };
        }
    }

    // 3. ローカル シークスプライト (thumb/seek/sprite.jpg + seek.vtt)
    const localSprite = safeJoin(vidDir, 'thumb', 'seek', 'sprite.jpg');
    const localVtt = safeJoin(vidDir, 'thumb', 'seek', 'seek.vtt');
    if (fs.existsSync(localSprite) && fs.existsSync(localVtt)) {
        const entries = parseSeekVtt(fs.readFileSync(localVtt, 'utf8'));
        if (entries.length >= 2) {
            const dur = entries[entries.length - 1].endSec || 0;
            return { kind: 'sprite', path: localSprite, entries, durationSec: dur, embeddedChapters: [], cleanup };
        }
    }

    // 4. リモート増設ROM の軽量シークスプライトのみ一時取得 (<1MB)
    if (typeof downloadFileFromRemote === 'function') {
        const tmpDir = safeJoin(rootDir, 'uploads', 'temp');
        fs.mkdirSync(tmpDir, { recursive: true });
        const stamp = `${videoId}_${Date.now()}`;
        const tmpVtt = safeJoin(tmpDir, `vc_${stamp}_seek.vtt`);
        const tmpSprite = safeJoin(tmpDir, `vc_${stamp}_sprite.jpg`);
        cleanupList.push(tmpVtt, tmpSprite);
        try {
            const okV = await downloadFileFromRemote(videoId, 'thumb/seek/seek.vtt', tmpVtt);
            const okS = okV ? await downloadFileFromRemote(videoId, 'thumb/seek/sprite.jpg', tmpSprite) : false;
            if (okV && okS && fs.existsSync(tmpVtt) && fs.existsSync(tmpSprite)) {
                const entries = parseSeekVtt(fs.readFileSync(tmpVtt, 'utf8'));
                if (entries.length >= 2) {
                    const dur = entries[entries.length - 1].endSec || 0;
                    return { kind: 'sprite', path: tmpSprite, entries, durationSec: dur, embeddedChapters: [], cleanup };
                }
            }
        } catch {}
        cleanup();
    }

    return null;
}

function runFfmpegToJpegBuffer(args, timeoutMs = 15000) {
    return new Promise((resolve) => {
        const chunks = [];
        const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] });
        const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, timeoutMs);
        p.stdout.on('data', c => chunks.push(c));
        p.on('error', () => { clearTimeout(timer); resolve(null); });
        p.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) return resolve(null);
            const buf = Buffer.concat(chunks);
            resolve(buf.length > 500 ? buf : null);
        });
    });
}

async function extractSingleFrame(source, sec, { width = 480, quality = 6 } = {}) {
    const safeSec = Math.max(0, Math.floor(Number(sec) || 0));
    let buf = null;
    if (source.kind === 'video') {
        buf = await runFfmpegToJpegBuffer([
            '-v', 'error',
            '-ss', String(safeSec),
            '-i', source.path,
            '-frames:v', '1',
            '-vf', `scale=${width}:-2`,
            '-q:v', String(quality),
            '-f', 'image2pipe',
            '-vcodec', 'mjpeg',
            'pipe:1'
        ], 15000);
    } else if (source.kind === 'sprite' && Array.isArray(source.entries) && source.entries.length) {
        let best = source.entries[0];
        let bestDiff = Math.abs(best.startSec - safeSec);
        for (const e of source.entries) {
            const d = Math.abs(e.startSec - safeSec);
            if (d < bestDiff) { best = e; bestDiff = d; }
        }
        buf = await runFfmpegToJpegBuffer([
            '-v', 'error',
            '-i', source.path,
            '-vf', `crop=${best.w}:${best.h}:${best.x}:${best.y},scale=320:-2`,
            '-frames:v', '1',
            '-q:v', '4',
            '-f', 'image2pipe',
            '-vcodec', 'mjpeg',
            'pipe:1'
        ], 10000);
    }
    if (!buf) return null;
    return {
        timeSec: safeSec,
        timeLabel: formatSecLabel(safeSec),
        base64: buf.toString('base64'),
        mimeType: 'image/jpeg'
    };
}

async function extractFramesAtTimestamps(source, timestampsSec, opts = {}) {
    const concurrency = Math.max(1, Math.min(4, opts.concurrency || 4));
    const unique = Array.from(new Set(timestampsSec.map(t => Math.max(0, Math.floor(Number(t) || 0))))).sort((a, b) => a - b);
    const results = new Array(unique.length).fill(null);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
        while (cursor < unique.length) {
            const myIdx = cursor++;
            results[myIdx] = await extractSingleFrame(source, unique[myIdx], opts);
        }
    });
    await Promise.all(workers);
    return results.filter(Boolean);
}

function buildCoarseTimestamps(durationSec, targetCount = 16) {
    const dur = Math.max(0, Math.floor(Number(durationSec) || 0));
    if (dur < 20) return [0];
    const count = dur < 90
        ? Math.max(4, Math.min(8, Math.floor(dur / 10)))
        : (dur < 600 ? Math.min(12, targetCount) : targetCount);
    const maxSec = Math.max(1, Math.floor(dur * 0.96));
    const step = maxSec / (count - 1);
    const out = [];
    for (let i = 0; i < count; i++) {
        out.push(Math.min(maxSec, Math.round(i * step)));
    }
    return Array.from(new Set(out)).sort((a, b) => a - b);
}

function buildRefinementPlan(transitions, durationSec, stepsPerGap = 5, maxTransitions = 5) {
    const dur = Math.max(0, Math.floor(Number(durationSec) || 0));
    const plan = [];
    for (const tr of (Array.isArray(transitions) ? transitions : [])) {
        if (plan.length >= maxTransitions) break;
        const prevSec = Math.max(0, Math.floor(Number(tr.prevSec) || 0));
        const nextSec = Math.min(dur > 0 ? dur : 999999, Math.floor(Number(tr.firstSeenSec) || 0));
        const gap = nextSec - prevSec;
        if (gap < 30) continue;
        const probes = [];
        const step = gap / (stepsPerGap + 1);
        for (let k = 1; k <= stepsPerGap; k++) {
            const t = Math.round(prevSec + step * k);
            if (t > prevSec && t < nextSec) probes.push(t);
        }
        if (probes.length > 0) {
            plan.push({
                id: plan.length,
                title: String(tr.title || '').trim(),
                prevSec,
                firstSeenSec: nextSec,
                probes: Array.from(new Set(probes)).sort((a, b) => a - b)
            });
        }
    }
    return plan;
}

function normalizeAndSortChapters(rawChapters, durationSec = 0) {
    const dur = Math.max(0, Math.floor(Number(durationSec) || 0));
    const items = [];
    for (const ch of (Array.isArray(rawChapters) ? rawChapters : [])) {
        let sec = -1;
        let title = '';
        if (typeof ch === 'string') {
            const m = ch.trim().match(/^(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/);
            if (!m) continue;
            sec = parseTimeLabelToSec(m[1]);
            title = m[2].trim();
        } else if (ch && typeof ch === 'object') {
            sec = Number.isFinite(Number(ch.timeSec)) ? Math.floor(Number(ch.timeSec)) : parseTimeLabelToSec(ch.time || ch.approxTime || ch.firstSeenTime);
            title = String(ch.title || '').trim();
        }
        if (sec < 0 || !title) continue;
        if (dur > 0 && sec > dur) continue;
        items.push({ sec, title });
    }
    items.sort((a, b) => a.sec - b.sec);
    // 15秒以内の重複チャプターをマージ
    const dedup = [];
    for (const it of items) {
        if (dedup.length > 0 && Math.abs(it.sec - dedup[dedup.length - 1].sec) < 15) continue;
        dedup.push(it);
    }
    return dedup.slice(0, 20).map(it => `${formatSecLabel(it.sec)} ${it.title}`);
}

module.exports = {
    formatSecLabel,
    parseTimeLabelToSec,
    probeVideoInfo,
    parseSeekVtt,
    findBestVisualSource,
    extractFramesAtTimestamps,
    buildCoarseTimestamps,
    buildRefinementPlan,
    normalizeAndSortChapters
};
