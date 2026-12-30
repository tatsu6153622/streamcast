#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const envPath = path.join(ROOT, '.env');
if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('=');
        if (eq <= 0) continue;
        const k = t.slice(0, eq).trim();
        let v = t.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
        }
        if (process.env[k] === undefined) process.env[k] = v;
    }
}

const { createDatabase } = require(path.join(ROOT, 'lib', 'db.js'));

function hasLocalMedia(videoId) {
    const vDir = path.join(ROOT, 'uploads', videoId);
    const orig = path.join(vDir, 'original.mp4');
    try {
        if (fs.existsSync(orig) && fs.statSync(orig).size > 10000) return true;
    } catch {}
    const tempDir = path.join(ROOT, 'uploads', 'temp');
    try {
        if (fs.existsSync(tempDir)) {
            for (const fn of fs.readdirSync(tempDir)) {
                if (fn.startsWith(videoId + '.') && /\.(mp4|mkv|webm|mov|ts)$/i.test(fn)) {
                    if (fs.statSync(path.join(tempDir, fn)).size > 10000) return true;
                }
            }
        }
    } catch {}
    const hlsRoot = path.join(vDir, 'video');
    try {
        if (fs.existsSync(hlsRoot)) {
            for (const qEnt of fs.readdirSync(hlsRoot, { withFileTypes: true })) {
                if (!qEnt.isDirectory()) continue;
                const qDir = path.join(hlsRoot, qEnt.name);
                for (const fn of fs.readdirSync(qDir)) {
                    if (fn.endsWith('.ts') && fs.statSync(path.join(qDir, fn)).size > 1000) return true;
                }
            }
        }
    } catch {}
    return false;
}

const REF_TABLES = [
    'playlist_videos',
    'watchlist',
    'video_progress',
    'profile_watchlist',
    'profile_video_progress',
    'device_video_progress',
    'comments',
    'video_likes',
    'daily_views',
    'encoding_status',
    'video_chapters',
    'video_heatmap',
    'subtitle_cues',
    'share_links'
];

async function main() {
    const dryRun = process.argv.includes('--dry-run');
    const db = createDatabase({ sqlitePath: path.join(ROOT, 'database.sqlite') });
    await db.readyPromise;

    const allAsync = (sql, params = []) => new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
    const runAsync = (sql, params = []) => new Promise((resolve) => {
        db.run(sql, params, () => resolve());
    });

    const manualIds = new Set();
    const statusFile = path.join(ROOT, 'logs', 'recovery_status.json');
    if (fs.existsSync(statusFile)) {
        try {
            const rep = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
            for (const m of (rep.manualOnly || [])) {
                if (m && m.id) manualIds.add(String(m.id));
            }
        } catch {}
    }

    const rows = await allAsync(
        "SELECT id, title, status, storage_location, source_url FROM videos ORDER BY created_at DESC"
    );

    const targets = [];
    for (const r of rows) {
        if (r.storage_location === 'remote') continue;
        if (['downloading', 'processing', 'queued'].includes(String(r.status || ''))) continue;
        if (hasLocalMedia(r.id)) continue;
        const hasSource = /^https?:\/\/\S+/i.test(String(r.source_url || '').trim());
        if (manualIds.has(r.id) || !hasSource) {
            targets.push(r);
        }
    }

    console.log(`[delete_empty_videos] dryRun=${dryRun} | found=${targets.length} empty non-recoverable videos`);
    for (const t of targets) {
        console.log(`  - ${t.id} | status=${t.status} | ${t.title}`);
        if (!dryRun) {
            for (const tbl of REF_TABLES) {
                await runAsync(`DELETE FROM ${tbl} WHERE video_id = ?`, [t.id]);
            }
            await runAsync("DELETE FROM videos WHERE id = ?", [t.id]);
            try { fs.rmSync(path.join(ROOT, 'uploads', t.id), { recursive: true, force: true }); } catch {}
        }
    }

    const remaining = await allAsync("SELECT id, status FROM videos");
    const counts = { total: remaining.length, readyWithMedia: 0, readyNoMedia: 0, downloading: 0, processing: 0, error: 0 };
    for (const r of remaining) {
        const st = String(r.status || '');
        if (st === 'downloading') counts.downloading++;
        else if (st === 'processing' || st === 'queued') counts.processing++;
        else if (st === 'error') counts.error++;
        else if (st === 'ready') {
            if (hasLocalMedia(r.id)) counts.readyWithMedia++;
            else counts.readyNoMedia++;
        }
    }
    console.log('[delete_empty_videos] Remaining summary:', JSON.stringify(counts));
    await new Promise(resolve => db.close(() => resolve()));
}

main().catch((err) => {
    console.error('[delete_empty_videos] ERROR:', err);
    process.exit(1);
});
