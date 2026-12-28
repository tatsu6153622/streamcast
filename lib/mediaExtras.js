// 内蔵字幕抽出・マルチ音声プローブ・字幕FTS5インデックス(セリフ検索)・ローカルWhisper導入＆文字起こし
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFile, spawn } = require('child_process');
const ffmpeg = require('fluent-ffmpeg');

function parseVttTimeToSec(str) {
    const clean = String(str || '').trim().split(' ')[0];
    const parts = clean.split(':').map(Number);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return 0;
}

function parseVttFileToCues(vttPath) {
    if (!vttPath || !fs.existsSync(vttPath)) return [];
    const text = fs.readFileSync(vttPath, 'utf8').replace(/^\uFEFF/, '');
    const blocks = text.replace(/\r\n/g, '\n').split(/\n\n+/);
    const cues = [];
    for (const blk of blocks) {
        const lines = blk.split('\n').map(l => l.trim()).filter(Boolean);
        const tsIdx = lines.findIndex(l => l.includes('-->'));
        if (tsIdx === -1) continue;
        const startSec = parseVttTimeToSec(lines[tsIdx].split('-->')[0]);
        const cueText = lines.slice(tsIdx + 1).join(' ').replace(/<[^>]+>/g, '').trim();
        if (cueText.length >= 2) {
            cues.push({ startSec: Math.floor(startSec), text: cueText.slice(0, 300) });
        }
    }
    return cues;
}

// 動画ディレクトリ内の全 .vtt ファイルを統合解析して subtitle_cues / subtitle_cues_fts へ登録 (多言語共存・セリフ全文検索対応)
function indexVttFileToDb(db, videoId, vttPath, ftsAvailable = true) {
    if (!vttPath || !fs.existsSync(vttPath)) return Promise.resolve(0);
    try {
        const subDir = path.dirname(vttPath);
        const vttFiles = new Set([path.resolve(vttPath)]);
        try {
            if (fs.existsSync(subDir) && fs.statSync(subDir).isDirectory()) {
                for (const f of fs.readdirSync(subDir)) {
                    if (f.toLowerCase().endsWith('.vtt')) {
                        vttFiles.add(path.resolve(path.join(subDir, f)));
                    }
                }
            }
        } catch (e) {}

        const seen = new Set();
        const cues = [];
        for (const fp of vttFiles) {
            for (const c of parseVttFileToCues(fp)) {
                const key = `${c.startSec}|${c.text.toLowerCase()}`;
                if (seen.has(key)) continue;
                seen.add(key);
                cues.push(c);
            }
        }

        return new Promise((resolve) => {
            const useFts = Boolean(ftsAvailable && !db.isMySQL);
            db.serialize(() => {
                db.run("DELETE FROM subtitle_cues WHERE video_id = ?", [videoId]);
                if (useFts) db.run("DELETE FROM subtitle_cues_fts WHERE video_id = ?", [videoId], () => {});
                const stmt = db.prepare("INSERT INTO subtitle_cues (video_id, start_sec, text) VALUES (?, ?, ?)");
                const ftsStmt = useFts ? db.prepare("INSERT INTO subtitle_cues_fts (video_id, start_sec, text) VALUES (?, ?, ?)") : null;
                for (const c of cues) {
                    stmt.run([videoId, c.startSec, c.text]);
                    if (ftsStmt) ftsStmt.run([videoId, String(c.startSec), c.text], () => {});
                }
                stmt.finalize(() => {
                    if (ftsStmt) ftsStmt.finalize(() => resolve(cues.length));
                    else resolve(cues.length);
                });
            });
        });
    } catch (e) {
        return Promise.resolve(0);
    }
}

function indexAllSubtitlesForVideo(db, videoId, rootDir, ftsAvailable = true) {
    try {
        const subDir = path.join(rootDir, 'uploads', String(videoId || ''), 'subtitles');
        if (!fs.existsSync(subDir)) return Promise.resolve(0);
        const vtts = fs.readdirSync(subDir).filter(f => f.toLowerCase().endsWith('.vtt'));
        if (vtts.length === 0) return Promise.resolve(0);
        return indexVttFileToDb(db, videoId, path.join(subDir, vtts[0]), ftsAvailable);
    } catch (e) {
        return Promise.resolve(0);
    }
}

// MKV / MP4 内のソフト字幕トラックを .vtt へ自動抽出
function extractEmbeddedSubtitles(inputFile, videoId, rootDir, db, ftsAvailable = true) {
    return new Promise((resolve) => {
        if (!inputFile || !fs.existsSync(inputFile)) return resolve([]);
        ffmpeg.ffprobe(inputFile, async (err, meta) => {
            if (err || !meta || !Array.isArray(meta.streams)) return resolve([]);
            const subStreams = meta.streams.filter(s => s.codec_type === 'subtitle' && !['hdmv_pgs_subtitle', 'dvd_subtitle'].includes(s.codec_name));
            if (subStreams.length === 0) return resolve([]);

            const subDir = path.join(rootDir, 'uploads', videoId, 'subtitles');
            fs.mkdirSync(subDir, { recursive: true });
            const extracted = [];

            for (let i = 0; i < Math.min(subStreams.length, 4); i++) {
                const st = subStreams[i];
                const lang = (st.tags && st.tags.language) ? String(st.tags.language).replace(/[^a-zA-Z0-9_-]/g, '') : `sub${i + 1}`;
                const outFile = path.join(subDir, `${lang}_${i}.vtt`);
                const ok = await new Promise((res) => {
                    const proc = spawn('ffmpeg', [
                        '-y', '-v', 'error', '-i', inputFile,
                        '-map', `0:${st.index}`, '-c:s', 'webvtt', outFile
                    ]);
                    proc.on('error', () => res(false));
                    proc.on('close', (code) => res(code === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 20));
                });
                if (ok) {
                    extracted.push(path.basename(outFile));
                    if (i === 0 && db) await indexVttFileToDb(db, videoId, outFile, ftsAvailable);
                }
            }
            resolve(extracted);
        });
    });
}

// 動画の複数音声トラック情報をプローブ
function probeAudioTracks(inputFile) {
    return new Promise((resolve) => {
        if (!inputFile || !fs.existsSync(inputFile)) return resolve([]);
        ffmpeg.ffprobe(inputFile, (err, meta) => {
            if (err || !meta || !Array.isArray(meta.streams)) return resolve([]);
            const tracks = meta.streams
                .filter(s => s.codec_type === 'audio')
                .map((s, idx) => ({
                    streamIndex: s.index,
                    trackNumber: idx + 1,
                    codec: s.codec_name || 'aac',
                    channels: s.channels || 2,
                    language: (s.tags && s.tags.language) || `track${idx + 1}`,
                    title: (s.tags && s.tags.title) || ((s.tags && s.tags.language) === 'jpn' ? '日本語' : ((s.tags && s.tags.language) === 'eng' ? 'English' : `音声トラック ${idx + 1}`))
                }));
            resolve(tracks);
        });
    });
}

function getWhisperVenvDir(rootDir) {
    return path.join(rootDir || process.cwd(), 'data', 'whisper-venv');
}

function getWhisperCacheDir(rootDir) {
    return path.join(rootDir || process.cwd(), 'data', 'whisper-cache');
}

function testPythonFasterWhisper(pyBin) {
    return new Promise((resolve) => {
        if (!pyBin) return resolve(false);
        execFile(pyBin, ['-c', 'import faster_whisper; print("ok")'], { timeout: 10000 }, (err, stdout) => {
            resolve(!err && String(stdout || '').includes('ok'));
        });
    });
}

// ローカル Whisper (専用venv faster-whisper / システム faster-whisper / whisper CLI) を検出
async function detectWhisperBinary(rootDir) {
    const venvPy = path.join(getWhisperVenvDir(rootDir), 'bin', 'python');
    if (fs.existsSync(venvPy)) {
        if (await testPythonFasterWhisper(venvPy)) {
            return { type: 'faster_whisper', cmd: venvPy };
        }
    }
    if (await testPythonFasterWhisper('python3')) {
        return { type: 'faster_whisper', cmd: 'python3' };
    }
    const cli = await new Promise((resolve) => {
        execFile('which', ['whisper'], { timeout: 5000 }, (err, stdout) => {
            resolve(!err && stdout && stdout.trim() ? stdout.trim() : null);
        });
    });
    if (cli) return { type: 'cli', cmd: cli };
    return null;
}

const whisperInstallState = {
    installing: false,
    step: 'idle',
    logs: [],
    error: null,
    startedAt: null,
    finishedAt: null
};

function appendInstallLog(msg) {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${String(msg).trim()}`;
    whisperInstallState.logs.push(line);
    if (whisperInstallState.logs.length > 80) whisperInstallState.logs.shift();
}

function runCmdLogged(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        appendInstallLog(`$ ${cmd} ${args.join(' ')}`);
        const proc = spawn(cmd, args, opts);
        let stderrTail = '';
        proc.stdout.on('data', (d) => {
            const s = d.toString().trim();
            if (s) appendInstallLog(s.slice(-240));
        });
        proc.stderr.on('data', (d) => {
            const s = d.toString().trim();
            if (s) {
                stderrTail = (stderrTail + '\n' + s).slice(-600);
                appendInstallLog(s.slice(-240));
            }
        });
        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`${cmd} exited with code ${code}: ${stderrTail.slice(-200)}`));
        });
    });
}

function downloadHttpsToFile(url, destPath) {
    return new Promise((resolve, reject) => {
        const file = fs.createWriteStream(destPath);
        https.get(url, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                file.close();
                return downloadHttpsToFile(res.headers.location, destPath).then(resolve, reject);
            }
            if (res.statusCode !== 200) {
                file.close();
                return reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
            }
            res.pipe(file);
            file.on('finish', () => file.close(() => resolve(destPath)));
        }).on('error', (err) => {
            try { file.close(); fs.unlinkSync(destPath); } catch (e) {}
            reject(err);
        });
    });
}

// 専用仮想環境 (data/whisper-venv) へ faster-whisper を自動導入 (sudo不要・Ubuntu PEP668完全対応)
async function installLocalWhisper(rootDir) {
    if (whisperInstallState.installing) {
        return { started: false, alreadyRunning: true, state: getWhisperInstallState() };
    }
    const existing = await detectWhisperBinary(rootDir);
    if (existing) {
        return { started: false, alreadyInstalled: true, bin: existing, state: getWhisperInstallState() };
    }

    whisperInstallState.installing = true;
    whisperInstallState.step = 'preparing';
    whisperInstallState.logs = [];
    whisperInstallState.error = null;
    whisperInstallState.startedAt = new Date().toISOString();
    whisperInstallState.finishedAt = null;

    const venvDir = getWhisperVenvDir(rootDir);
    const cacheDir = getWhisperCacheDir(rootDir);
    fs.mkdirSync(path.dirname(venvDir), { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    (async () => {
        try {
            let pyBin = path.join(venvDir, 'bin', 'python');
            let pipReady = false;

            whisperInstallState.step = 'creating_venv';
            try {
                if (fs.existsSync(venvDir)) fs.rmSync(venvDir, { recursive: true, force: true });
                await runCmdLogged('python3', ['-m', 'venv', venvDir]);
                pipReady = fs.existsSync(path.join(venvDir, 'bin', 'pip'));
            } catch (e1) {
                appendInstallLog(`Standard venv failed (${e1.message}), trying --without-pip + get-pip.py`);
                try {
                    if (fs.existsSync(venvDir)) fs.rmSync(venvDir, { recursive: true, force: true });
                    await runCmdLogged('python3', ['-m', 'venv', '--without-pip', venvDir]);
                    const getPipPath = path.join(rootDir, 'temp', 'get-pip.py');
                    fs.mkdirSync(path.dirname(getPipPath), { recursive: true });
                    whisperInstallState.step = 'bootstrapping_pip';
                    await downloadHttpsToFile('https://bootstrap.pypa.io/get-pip.py', getPipPath);
                    await runCmdLogged(pyBin, [getPipPath, '--no-warn-script-location']);
                    try { fs.unlinkSync(getPipPath); } catch (e) {}
                    pipReady = true;
                } catch (e2) {
                    appendInstallLog(`Venv fallback failed (${e2.message}), trying user pip install`);
                    pyBin = 'python3';
                }
            }

            whisperInstallState.step = 'installing_faster_whisper';
            if (pipReady && pyBin !== 'python3') {
                await runCmdLogged(pyBin, ['-m', 'pip', 'install', '--no-cache-dir', '--upgrade', 'pip', 'faster-whisper']);
            } else {
                try {
                    await runCmdLogged('python3', ['-m', 'pip', 'install', '--user', '--break-system-packages', '--no-cache-dir', 'faster-whisper']);
                } catch (e3) {
                    const getPipPath = path.join(rootDir, 'temp', 'get-pip.py');
                    fs.mkdirSync(path.dirname(getPipPath), { recursive: true });
                    await downloadHttpsToFile('https://bootstrap.pypa.io/get-pip.py', getPipPath);
                    await runCmdLogged('python3', [getPipPath, '--user', '--break-system-packages']);
                    try { fs.unlinkSync(getPipPath); } catch (e) {}
                    await runCmdLogged('python3', ['-m', 'pip', 'install', '--user', '--break-system-packages', '--no-cache-dir', 'faster-whisper']);
                }
            }

            whisperInstallState.step = 'verifying';
            const verified = await detectWhisperBinary(rootDir);
            if (!verified) throw new Error('インストール完了後の faster_whisper 読み込み確認に失敗しました');

            appendInstallLog(`Whisper ready: ${verified.type} (${verified.cmd})`);
            whisperInstallState.step = 'done';
        } catch (err) {
            whisperInstallState.error = err.message;
            whisperInstallState.step = 'failed';
            appendInstallLog(`FAILED: ${err.message}`);
        } finally {
            whisperInstallState.installing = false;
            whisperInstallState.finishedAt = new Date().toISOString();
        }
    })();

    return { started: true, state: getWhisperInstallState() };
}

function getWhisperInstallState() {
    return {
        installing: whisperInstallState.installing,
        step: whisperInstallState.step,
        error: whisperInstallState.error,
        startedAt: whisperInstallState.startedAt,
        finishedAt: whisperInstallState.finishedAt,
        logs: whisperInstallState.logs.slice(-20)
    };
}

const transcribeJobs = new Map(); // videoId -> { status, videoId, lang, model, cuesCount, filename, progressSec, durationSec, error, logs, startedAt, finishedAt }
const whisperQueue = [];
let whisperRunning = false;
let whisperQueuePaused = false;
let activeWhisperVideoId = null;
const activeWhisperProcs = new Set();

function signalActiveWhisperProcs(sig) {
    for (const p of activeWhisperProcs) {
        try { p.kill(sig); } catch (e) {}
    }
}

function isWhisperQueuePaused() {
    return whisperQueuePaused;
}

function setWhisperQueuePaused(paused) {
    whisperQueuePaused = Boolean(paused);
    if (whisperQueuePaused) {
        signalActiveWhisperProcs('SIGSTOP');
        if (activeWhisperVideoId) {
            const j = transcribeJobs.get(activeWhisperVideoId);
            if (j && j.status === 'running') j.paused = true;
        }
    } else {
        signalActiveWhisperProcs('SIGCONT');
        if (activeWhisperVideoId) {
            const j = transcribeJobs.get(activeWhisperVideoId);
            if (j && j.status === 'running') j.paused = false;
        }
        drainWhisperQueue();
    }
    persistWhisperJobsToDisk(true);
    return whisperQueuePaused;
}

function pauseWhisperJob(videoId, paused) {
    const vid = String(videoId);
    const job = transcribeJobs.get(vid);
    if (!job) return false;
    const pFlag = Boolean(paused);
    if (job.status === 'running' && activeWhisperVideoId === vid) {
        signalActiveWhisperProcs(pFlag ? 'SIGSTOP' : 'SIGCONT');
        job.paused = pFlag;
        persistWhisperJobsToDisk(true);
        return true;
    }
    if (job.status === 'queued') {
        job.paused = pFlag;
        const qi = whisperQueue.find(x => x.job && x.job.videoId === vid);
        if (qi) qi.paused = pFlag;
        persistWhisperJobsToDisk(true);
        if (!pFlag && !whisperQueuePaused) drainWhisperQueue();
        return true;
    }
    return false;
}

function reorderWhisperJob(videoId, action, priorityLabel = null) {
    const vid = String(videoId);
    const idx = whisperQueue.findIndex(x => x.job && x.job.videoId === vid);
    if (idx < 0) return false;
    const item = whisperQueue[idx];
    if (action === 'priority') {
        const pMap = { high: 10, normal: 0, low: -10 };
        const pVal = Object.prototype.hasOwnProperty.call(pMap, priorityLabel) ? pMap[priorityLabel] : 0;
        item.priority = pVal;
        item.job.priority = pVal;
        whisperQueue.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    } else if (action === 'top') {
        whisperQueue.splice(idx, 1);
        const topP = whisperQueue.length > 0 ? Math.max(10, (whisperQueue[0].priority || 0)) : 10;
        item.priority = topP;
        item.job.priority = topP;
        whisperQueue.unshift(item);
    } else if (action === 'up' && idx > 0) {
        [whisperQueue[idx - 1], whisperQueue[idx]] = [whisperQueue[idx], whisperQueue[idx - 1]];
    } else if (action === 'down' && idx < whisperQueue.length - 1) {
        [whisperQueue[idx + 1], whisperQueue[idx]] = [whisperQueue[idx], whisperQueue[idx + 1]];
    }
    persistWhisperJobsToDisk(true);
    return true;
}

let remoteWhisperBridge = null;
const activeRemoteWhisperJobs = new Map(); // videoId -> { job, opts }
let activeLocalWhisperItem = null; // { job, opts }

function setRemoteWhisperBridge(bridge) {
    remoteWhisperBridge = bridge || null;
}

function setWhisperJobTarget(videoId, targetNode) {
    const vid = String(videoId);
    const norm = ['auto', 'local', 'remote'].includes(targetNode) ? targetNode : 'auto';

    // 1. 待機中ジョブの実行先指定変更
    const qItem = whisperQueue.find(x => x && x.job && x.job.videoId === vid);
    if (qItem) {
        if (norm === 'remote') {
            const check = remoteWhisperBridge && typeof remoteWhisperBridge.canRunRemote === 'function'
                ? remoteWhisperBridge.canRunRemote(0, { manualOverride: true })
                : null;
            if (!check || !check.nodeAvailable) {
                return { ok: false, error: '拡張ROMのWhisperが利用できません（管理画面 → ストレージから拡張ROMへWhisperを導入してください）' };
            }
        }
        qItem.targetNode = norm;
        qItem.job.targetNode = norm;
        if (norm !== 'local') qItem._forceLocal = false;
        persistWhisperJobsToDisk(true);
        if (!whisperQueuePaused) setImmediate(drainWhisperQueue);
        return { ok: true, message: norm === 'remote' ? '実行先を「拡張ROM」に指定しました' : (norm === 'local' ? '実行先を「メイン」に指定しました' : '実行先を「自動」に戻しました') };
    }

    // 2. ローカル実行中ジョブを拡張ROMへ移動
    if (activeLocalWhisperItem && activeLocalWhisperItem.job && activeLocalWhisperItem.job.videoId === vid) {
        if (norm === 'local' || norm === 'auto') {
            activeLocalWhisperItem.job.targetNode = norm;
            activeLocalWhisperItem.job._migratingTo = null;
            persistWhisperJobsToDisk(true);
            return { ok: true, message: 'メインサーバーで継続します' };
        }
        const check = remoteWhisperBridge && typeof remoteWhisperBridge.canRunRemote === 'function'
            ? remoteWhisperBridge.canRunRemote(0, { manualOverride: true })
            : null;
        if (!check || !check.nodeAvailable) {
            return { ok: false, error: '拡張ROMのWhisperが利用できません（管理画面 → ストレージから拡張ROMへWhisperを導入してください）' };
        }
        const job = activeLocalWhisperItem.job;
        job._migratingTo = 'remote';
        job.targetNode = 'remote';
        job.paused = false;
        signalActiveWhisperProcs('SIGCONT');
        for (const p of activeWhisperProcs) {
            try { p.kill('SIGTERM'); } catch (e) {}
        }
        return { ok: true, message: '拡張ROMワーカーへ移動します...' };
    }

    // 3. 拡張ROM実行中ジョブをメインサーバーへ移動
    if (activeRemoteWhisperJobs.has(vid)) {
        const entry = activeRemoteWhisperJobs.get(vid);
        if (norm === 'remote' || norm === 'auto') {
            entry.job.targetNode = norm;
            entry.job._migratingTo = null;
            persistWhisperJobsToDisk(true);
            return { ok: true, message: '拡張ROMで継続します' };
        }
        entry.job._migratingTo = 'local';
        entry.job.targetNode = 'local';
        entry.job.paused = false;
        if (entry.job.remoteJobId && remoteWhisperBridge && typeof remoteWhisperBridge.cancelRemoteWhisper === 'function') {
            remoteWhisperBridge.cancelRemoteWhisper(entry.job.remoteJobId).catch(() => {});
        }
        return { ok: true, message: 'メインサーバーへ移動します...' };
    }

    return { ok: false, error: '対象の文字起こしジョブが見つかりません' };
}

function cancelWhisperJob(videoId) {
    const vid = String(videoId);
    const qIdx = whisperQueue.findIndex(x => x.job && x.job.videoId === vid);
    if (qIdx >= 0) {
        const removed = whisperQueue.splice(qIdx, 1)[0];
        if (removed && removed.job) {
            removed.job.status = 'error';
            removed.job.error = 'キャンセルされました';
            removed.job.paused = false;
            removed.job.finishedAt = new Date().toISOString();
        }
        persistWhisperJobsToDisk(true);
        return true;
    }
    if (activeRemoteWhisperJobs.has(vid)) {
        const entry = activeRemoteWhisperJobs.get(vid);
        const job = entry && entry.job;
        if (job) {
            job._cancelled = true;
            job._migratingTo = null;
            job.paused = false;
            if (job.remoteJobId && remoteWhisperBridge && typeof remoteWhisperBridge.cancelRemoteWhisper === 'function') {
                remoteWhisperBridge.cancelRemoteWhisper(job.remoteJobId).catch(() => {});
            }
        }
        return true;
    }
    if (activeWhisperVideoId === vid) {
        const job = transcribeJobs.get(vid);
        if (job) {
            job._cancelled = true;
            job._migratingTo = null;
            job.paused = false;
        }
        signalActiveWhisperProcs('SIGCONT');
        killActiveWhisperProcs();
        return true;
    }
    return false;
}

function killActiveWhisperProcs() {
    whisperQueue.length = 0;
    for (const p of activeWhisperProcs) {
        try { p.kill('SIGTERM'); } catch (e) {}
    }
    activeWhisperProcs.clear();
}

function getWhisperTranscribeStatus(videoId) {
    return transcribeJobs.get(String(videoId)) || { status: 'idle', videoId: String(videoId) };
}

function listWhisperTranscribeJobs() {
    const arr = Array.from(transcribeJobs.values());
    const rank = { running: 0, queued: 1, done: 2, error: 3 };
    arr.sort((a, b) => {
        const ra = rank[a.status] ?? 9;
        const rb = rank[b.status] ?? 9;
        if (ra !== rb) return ra - rb;
        return String(b.startedAt || '').localeCompare(String(a.startedAt || ''));
    });
    return arr.slice(0, 40);
}

let whisperJobsStateFile = null;
let lastWhisperPersistMs = 0;

function persistWhisperJobsToDisk(force = false) {
    if (!whisperJobsStateFile) return;
    const now = Date.now();
    if (!force && (now - lastWhisperPersistMs) < 6000) return;
    lastWhisperPersistMs = now;
    try {
        fs.mkdirSync(path.dirname(whisperJobsStateFile), { recursive: true });
        const list = listWhisperTranscribeJobs().slice(0, 60).map(j => ({
            status: j.status,
            videoId: j.videoId,
            lang: j.lang,
            model: j.model,
            cuesCount: j.cuesCount || 0,
            filename: j.filename || '',
            progressSec: j.progressSec || 0,
            durationSec: j.durationSec || 0,
            targetNode: j.targetNode || 'auto',
            error: j.error || null,
            startedAt: j.startedAt || null,
            finishedAt: j.finishedAt || null
        }));
        const tmp = whisperJobsStateFile + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
        fs.renameSync(tmp, whisperJobsStateFile);
    } catch (e) {}
}

function initWhisperJobsPersistence({ rootDir, db, getFtsAvailable, downloadFileFromRemote }) {
    whisperJobsStateFile = path.join(rootDir, 'data', 'whisper_jobs.json');
    if (!fs.existsSync(whisperJobsStateFile)) return;
    try {
        const raw = JSON.parse(fs.readFileSync(whisperJobsStateFile, 'utf8'));
        if (!Array.isArray(raw)) return;
        const toResume = [];
        for (const item of raw) {
            if (!item || !item.videoId) continue;
            const vid = String(item.videoId);
            const job = {
                status: item.status || 'done',
                videoId: vid,
                lang: item.lang || 'ja',
                model: item.model || 'small',
                cuesCount: Number(item.cuesCount) || 0,
                filename: item.filename || `${item.lang || 'ja'}_whisper.vtt`,
                progressSec: Number(item.progressSec) || 0,
                durationSec: Number(item.durationSec) || 0,
                targetNode: ['auto', 'local', 'remote'].includes(item.targetNode) ? item.targetNode : 'auto',
                error: item.error || null,
                logs: [],
                startedAt: item.startedAt || new Date().toISOString(),
                finishedAt: item.finishedAt || null
            };
            if (job.status === 'running' || job.status === 'queued') {
                job.status = 'queued';
                job.progressSec = 0;
                job.cuesCount = 0;
                job.finishedAt = null;
                toResume.push(job);
            }
            transcribeJobs.set(vid, job);
        }
        if (toResume.length > 0) {
            console.log(`[Whisper Persistence] サーバー再起動後に未完了の文字起こし ${toResume.length}件 を自動再開します`);
            for (const job of toResume) {
                whisperQueue.push({
                    job,
                    targetNode: job.targetNode || 'auto',
                    opts: {
                        videoId: job.videoId,
                        rootDir,
                        db,
                        lang: job.lang,
                        model: job.model,
                        ftsAvailable: typeof getFtsAvailable === 'function' ? getFtsAvailable() : true,
                        downloadFileFromRemote
                    }
                });
            }
            setTimeout(() => drainWhisperQueue(), 2500);
        }
    } catch (e) {
        console.warn('[Whisper Persistence Warn]:', e.message);
    }
}

function drainWhisperQueue() {
    if (whisperQueuePaused || whisperQueue.length === 0) return;

    const pickItemMatching = (pred) => {
        const idx = whisperQueue.findIndex(x => x && !x.paused && !(x.job && x.job.paused) && pred(x));
        if (idx < 0) return null;
        return whisperQueue.splice(idx, 1)[0];
    };

    const launchRemoteItem = (item, remoteInfo) => {
        const { job, opts } = item;
        activeRemoteWhisperJobs.set(job.videoId, item);
        job._migratingTo = null;
        job.status = 'running';
        job.paused = false;
        job.node = 'remote';
        job.nodeName = remoteInfo.nodeName || '拡張ROM';
        job.hwUsed = remoteInfo.cuda ? 'cuda' : 'cpu';
        job.stage = 'preparing';
        job.stageDetail = '拡張ROMワーカーへ送信準備中...';
        job.stageProgress = 0;
        job.transcribeStartedAt = null;
        job.speedFactor = 0;
        job.etaSec = 0;
        job.lastCueText = '';
        job.startedAt = new Date().toISOString();
        persistWhisperJobsToDisk(true);

        remoteWhisperBridge.runRemoteWhisper({ ...opts, job, indexVttFileToDb })
            .then((res) => {
                if (job._migratingTo === 'local') {
                    job._migratingTo = null;
                    job.status = 'queued';
                    job.node = 'local';
                    job.nodeName = 'メイン';
                    job.targetNode = 'local';
                    job.remoteJobId = null;
                    job.progressSec = 0;
                    job.cuesCount = 0;
                    job.stage = '';
                    job.stageDetail = '';
                    job.logs.push('[Migrate] メインサーバーへ移動します');
                    whisperQueue.unshift({ job, opts, targetNode: 'local', _forceLocal: true, priority: 20 });
                    persistWhisperJobsToDisk(true);
                    return;
                }
                if (job._cancelled) {
                    job.status = 'error';
                    job.error = 'キャンセルされました';
                    job.stage = '';
                    job.stageDetail = '';
                } else if (res && res.ok) {
                    job.status = 'done';
                    job.cuesCount = res.cuesCount || 0;
                    job.filename = res.filename || job.filename;
                    job.stage = 'done';
                    job.stageDetail = '';
                    if (job.durationSec > 0) job.progressSec = job.durationSec;
                } else {
                    throw new Error((res && res.error) || 'リモート文字起こし失敗');
                }
                job.paused = false;
                job.finishedAt = new Date().toISOString();
                persistWhisperJobsToDisk(true);
            })
            .catch((err) => {
                if (job._migratingTo === 'local') {
                    job._migratingTo = null;
                    job.status = 'queued';
                    job.node = 'local';
                    job.nodeName = 'メイン';
                    job.targetNode = 'local';
                    job.remoteJobId = null;
                    job.progressSec = 0;
                    job.cuesCount = 0;
                    job.stage = '';
                    job.stageDetail = '';
                    job.logs.push('[Migrate] メインサーバーへ移動します');
                    whisperQueue.unshift({ job, opts, targetNode: 'local', _forceLocal: true, priority: 20 });
                    persistWhisperJobsToDisk(true);
                } else if (job._cancelled) {
                    job.status = 'error';
                    job.error = 'キャンセルされました';
                    job.stage = '';
                    job.stageDetail = '';
                    job.paused = false;
                    job.finishedAt = new Date().toISOString();
                    persistWhisperJobsToDisk(true);
                } else {
                    // 拡張ROMで失敗した場合はローカルWhisperキュー先頭へ安全フォールバック
                    job.logs.push(`[Fallback] 拡張ROM失敗(${err.message}) -> ローカルへ自動切替`);
                    job.status = 'queued';
                    job.node = 'local';
                    job.nodeName = 'メイン';
                    job.targetNode = 'auto';
                    job.remoteJobId = null;
                    job.stage = '';
                    job.stageDetail = '';
                    whisperQueue.unshift({ job, opts, targetNode: 'local', _forceLocal: true, priority: (job.priority || 0) + 5 });
                    persistWhisperJobsToDisk(true);
                }
            })
            .finally(() => {
                activeRemoteWhisperJobs.delete(job.videoId);
                setImmediate(drainWhisperQueue);
            });
        return true;
    };

    const launchLocalItem = (item) => {
        if (whisperRunning) return false;
        whisperRunning = true;
        activeLocalWhisperItem = item;
        const { job, opts } = item;
        activeWhisperVideoId = job.videoId;
        job._migratingTo = null;
        job.status = 'running';
        job.paused = false;
        job.node = 'local';
        job.nodeName = 'メイン';
        job.hwUsed = 'cpu';
        job.stage = 'preparing';
        job.stageDetail = '音声ファイルを準備中...';
        job.stageProgress = 0;
        job.transcribeStartedAt = null;
        job.speedFactor = 0;
        job.etaSec = 0;
        job.lastCueText = '';
        job.startedAt = new Date().toISOString();
        persistWhisperJobsToDisk(true);

        runWhisperTranscribe({ ...opts, job })
            .then((res) => {
                if (job._migratingTo === 'remote') {
                    job._migratingTo = null;
                    job.status = 'queued';
                    job.targetNode = 'remote';
                    job.progressSec = 0;
                    job.cuesCount = 0;
                    job.stage = '';
                    job.stageDetail = '';
                    job.logs.push('[Migrate] 拡張ROMワーカーへ移動します');
                    whisperQueue.unshift({ job, opts, targetNode: 'remote', _forceLocal: false, priority: 20 });
                    persistWhisperJobsToDisk(true);
                    return;
                }
                if (job._cancelled) {
                    job.status = 'error';
                    job.error = 'キャンセルされました';
                    job.stage = '';
                    job.stageDetail = '';
                } else if (res && res.ok) {
                    job.status = 'done';
                    job.cuesCount = res.cuesCount || 0;
                    job.filename = res.filename || job.filename;
                    job.stage = 'done';
                    job.stageDetail = '';
                    if (job.durationSec > 0) job.progressSec = job.durationSec;
                } else {
                    job.status = 'error';
                    job.error = (res && res.error) || '文字起こしに失敗しました';
                    job.stage = '';
                    job.stageDetail = '';
                }
                job.paused = false;
                job.finishedAt = new Date().toISOString();
                persistWhisperJobsToDisk(true);
            })
            .catch((err) => {
                if (job._migratingTo === 'remote') {
                    job._migratingTo = null;
                    job.status = 'queued';
                    job.targetNode = 'remote';
                    job.progressSec = 0;
                    job.cuesCount = 0;
                    job.stage = '';
                    job.stageDetail = '';
                    job.logs.push('[Migrate] 拡張ROMワーカーへ移動します');
                    whisperQueue.unshift({ job, opts, targetNode: 'remote', _forceLocal: false, priority: 20 });
                    persistWhisperJobsToDisk(true);
                } else {
                    job.status = 'error';
                    job.error = job._cancelled ? 'キャンセルされました' : (err.message || String(err));
                    job.stage = '';
                    job.stageDetail = '';
                    job.paused = false;
                    job.finishedAt = new Date().toISOString();
                    persistWhisperJobsToDisk(true);
                }
            })
            .finally(() => {
                activeLocalWhisperItem = null;
                activeWhisperVideoId = null;
                whisperRunning = false;
                setImmediate(drainWhisperQueue);
            });
        return true;
    };

    const getRemoteInfo = (manualOverride) => (
        remoteWhisperBridge && typeof remoteWhisperBridge.canRunRemote === 'function'
            ? remoteWhisperBridge.canRunRemote(activeRemoteWhisperJobs.size, { manualOverride })
            : null
    );

    // 1. 手動で「拡張ROM」に指定されたジョブを最優先で拡張ROMスロットへ投入
    const remManual = getRemoteInfo(true);
    if (remManual && remManual.ok) {
        const pinnedRemote = pickItemMatching(x => (x.targetNode || (x.job && x.job.targetNode)) === 'remote' && !x._forceLocal);
        if (pinnedRemote) launchRemoteItem(pinnedRemote, remManual);
    }

    // 2. 自動方針で拡張ROM優先・またはローカル稼働中なら自動ジョブを拡張ROMへ
    const remAuto = getRemoteInfo(false);
    if (remAuto && remAuto.ok && (remAuto.preferRemote || whisperRunning)) {
        const autoItem = pickItemMatching(x => ((x.targetNode || (x.job && x.job.targetNode) || 'auto') === 'auto') && !x._forceLocal);
        if (autoItem) launchRemoteItem(autoItem, remAuto);
    }

    // 3. ローカルスロットが空いていれば「メイン指定」または「自動」ジョブをローカルで実行
    if (!whisperRunning) {
        const localItem = pickItemMatching(x => (x.targetNode || (x.job && x.job.targetNode) || 'auto') !== 'remote');
        if (localItem) launchLocalItem(localItem);
    }

    // 4. まだ拡張ROMスロットが空いていて待機ジョブがあれば並列投入
    const remAuto2 = getRemoteInfo(false);
    if (remAuto2 && remAuto2.ok) {
        const autoItem2 = pickItemMatching(x => ((x.targetNode || (x.job && x.job.targetNode) || 'auto') === 'auto') && !x._forceLocal);
        if (autoItem2) launchRemoteItem(autoItem2, remAuto2);
    }
}

const ALLOWED_WHISPER_MODELS = ['tiny', 'base', 'small', 'medium', 'large-v2', 'large-v3-turbo', 'large-v3'];

function normalizeWhisperModel(model, fallback = 'small') {
    const raw = String(model || '').trim().toLowerCase();
    if (raw === 'high' || raw === 'turbo') return 'large-v3-turbo';
    if (raw === 'large') return 'large-v3';
    if (ALLOWED_WHISPER_MODELS.includes(raw)) return raw;
    return fallback;
}

function startWhisperTranscribeJob({ videoId, rootDir, db, lang = 'ja', model = 'small', ftsAvailable = true, downloadFileFromRemote = null }) {
    const vid = String(videoId);
    const existing = transcribeJobs.get(vid);
    if (existing && (existing.status === 'running' || existing.status === 'queued')) {
        return { started: false, alreadyRunning: true, job: existing };
    }
    const safeLang = lang === 'auto' ? 'auto' : (String(lang || 'ja').replace(/[^a-zA-Z-]/g, '').slice(0, 8) || 'ja');
    const safeModel = normalizeWhisperModel(model, 'small');
    const job = {
        status: whisperRunning ? 'queued' : 'running',
        videoId: vid,
        lang: safeLang,
        model: safeModel,
        cuesCount: 0,
        filename: `${safeLang === 'auto' ? 'auto' : safeLang}_whisper.vtt`,
        progressSec: 0,
        durationSec: 0,
        error: null,
        logs: [],
        startedAt: new Date().toISOString(),
        finishedAt: null
    };
    transcribeJobs.set(vid, job);
    whisperQueue.push({
        job,
        opts: { videoId: vid, rootDir, db, lang: safeLang, model: safeModel, ftsAvailable, downloadFileFromRemote }
    });
    persistWhisperJobsToDisk(true);
    drainWhisperQueue();
    return { started: true, job };
}

async function runWhisperTranscribe({ videoId, rootDir, db, lang = 'ja', model = 'base', ftsAvailable = true, downloadFileFromRemote = null, job = null }) {
    const pushLog = (msg) => {
        if (job) {
            job.logs.push(`[${new Date().toISOString().slice(11, 19)}] ${String(msg).trim().slice(-240)}`);
            if (job.logs.length > 40) job.logs.shift();
        }
    };
    const bin = await detectWhisperBinary(rootDir);
    if (!bin) {
        return {
            ok: false,
            error: 'サーバーにローカル Whisper が未導入です。管理画面（Studio → 変換・画質設定）の「自動導入」ボタンから導入できます。'
        };
    }

    let cleanupTempAudio = null;
    let audioPath = [
        path.join(rootDir, 'uploads', videoId, 'audio.m4a'),
        path.join(rootDir, 'uploads', videoId, 'original.mp4')
    ].find(p => fs.existsSync(p) && fs.statSync(p).size > 5000);

    if (!audioPath && typeof downloadFileFromRemote === 'function') {
        const tmpDir = path.join(rootDir, 'temp');
        fs.mkdirSync(tmpDir, { recursive: true });
        const dlTarget = path.join(tmpDir, `whisper_${videoId}_${Date.now()}.m4a`);
        try {
            pushLog('拡張ROMから音声ファイルを取得中...');
            await downloadFileFromRemote(videoId, 'audio.m4a', dlTarget);
            if (fs.existsSync(dlTarget) && fs.statSync(dlTarget).size > 5000) {
                audioPath = dlTarget;
                cleanupTempAudio = dlTarget;
            }
        } catch (e) {
            try { if (fs.existsSync(dlTarget)) fs.unlinkSync(dlTarget); } catch (e2) {}
        }
    }

    if (!audioPath) {
        const videoDir = path.join(rootDir, 'uploads', videoId, 'video');
        if (fs.existsSync(videoDir)) {
            const qDirs = fs.readdirSync(videoDir);
            for (const qd of qDirs) {
                const m3u8 = path.join(videoDir, qd, `${qd}.m3u8`);
                if (fs.existsSync(m3u8)) {
                    const tmpWav = path.join(rootDir, 'temp', `whisper_${videoId}_${Date.now()}.wav`);
                    fs.mkdirSync(path.dirname(tmpWav), { recursive: true });
                    pushLog('HLSから音声を抽出中...');
                    const ok = await new Promise((res) => {
                        const p = spawn('ffmpeg', ['-y', '-v', 'error', '-i', m3u8, '-vn', '-ar', '16000', '-ac', '1', tmpWav]);
                        p.on('error', () => res(false));
                        p.on('close', (c) => res(c === 0 && fs.existsSync(tmpWav) && fs.statSync(tmpWav).size > 2000));
                    });
                    if (ok) {
                        audioPath = tmpWav;
                        cleanupTempAudio = tmpWav;
                        break;
                    }
                }
            }
        }
    }

    if (!audioPath) {
        return { ok: false, error: '文字起こし元の音声ファイル (audio.m4a / original.mp4) が見つかりません' };
    }

    const safeModel = normalizeWhisperModel(model, 'small');
    const subDir = path.join(rootDir, 'uploads', videoId, 'subtitles');
    const cacheDir = getWhisperCacheDir(rootDir);
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    const outVtt = path.join(subDir, `${lang}_whisper.vtt`);
    const cpuThreads = Math.min(8, Math.max(2, (os.cpus() || []).length - 1));
    const env = {
        ...process.env,
        HF_HOME: cacheDir,
        XDG_CACHE_HOME: cacheDir,
        HF_HUB_DISABLE_XET: '1',
        HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
        OMP_NUM_THREADS: String(cpuThreads),
        OPENBLAS_NUM_THREADS: '1',
        OMP_WAIT_POLICY: 'PASSIVE'
    };

    try {
        if (bin.type === 'cli') {
            await new Promise((resolve, reject) => {
                const proc = spawn(bin.cmd, [audioPath, '--language', lang, '--model', safeModel, '--output_format', 'vtt', '--output_dir', subDir], { env });
                let errTxt = '';
                proc.stderr.on('data', d => { errTxt = (errTxt + d.toString()).slice(-400); pushLog(d.toString()); });
                proc.on('error', reject);
                proc.on('close', (code, sig) => {
                    const base = path.basename(audioPath, path.extname(audioPath)) + '.vtt';
                    const genPath = path.join(subDir, base);
                    if (code === 0 && fs.existsSync(genPath)) {
                        try { fs.renameSync(genPath, outVtt); } catch (e) {}
                        resolve();
                    } else {
                        reject(new Error(`whisper exit ${code}/${sig}: ${errTxt}`));
                    }
                });
            });
        } else {
            const pyCode = [
                'import sys, os, subprocess, numpy as np',
                'from faster_whisper import WhisperModel',
                'try:',
                '    from faster_whisper import BatchedInferencePipeline',
                'except Exception:',
                '    BatchedInferencePipeline = None',
                'audio_path, out_vtt, lang, model_name, cache_dir, threads_str = sys.argv[1:7]',
                'threads = max(2, int(threads_str))',
                'print("STAGE decoding_audio", flush=True)',
                'ff = subprocess.run(["ffmpeg", "-v", "error", "-i", audio_path, "-vn", "-ar", "16000", "-ac", "1", "-f", "f32le", "pipe:1"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)',
                'if ff.returncode != 0 or len(ff.stdout) < 64:',
                '    raise RuntimeError("ffmpeg audio decode failed: " + ff.stderr.decode("utf-8", "ignore")[-200:])',
                'audio = np.frombuffer(ff.stdout, dtype=np.float32)',
                'dur = len(audio) / 16000.0',
                'print(f"DURATION {dur:.1f}", flush=True)',
                'print(f"STAGE loading_model {model_name}", flush=True)',
                'try:',
                '    m = WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=threads, num_workers=1, download_root=cache_dir)',
                'except ValueError:',
                '    if model_name in ("large-v3-turbo", "turbo"):',
                '        m = WhisperModel("deepdml/faster-whisper-large-v3-turbo-ct2", device="cpu", compute_type="int8", cpu_threads=threads, num_workers=1, download_root=cache_dir)',
                '    else:',
                '        raise',
                'print("STAGE transcribing", flush=True)',
                'lang_arg = None if (not lang or lang == "auto") else lang',
                'vad_opts = dict(min_silence_duration_ms=350, speech_pad_ms=150)',
                'segs = None',
                'info = None',
                'if BatchedInferencePipeline is not None:',
                '    try:',
                '        bp = BatchedInferencePipeline(model=m)',
                '        segs, info = bp.transcribe(audio, language=lang_arg, batch_size=8, beam_size=1, best_of=1, vad_filter=True, vad_parameters=vad_opts, condition_on_previous_text=False)',
                '    except Exception:',
                '        segs = None',
                'if segs is None:',
                '    try:',
                '        segs, info = m.transcribe(audio, language=lang_arg, beam_size=1, best_of=1, vad_filter=True, vad_parameters=vad_opts, hallucination_silence_threshold=1.5, condition_on_previous_text=False)',
                '    except TypeError:',
                '        segs, info = m.transcribe(audio, language=lang_arg, beam_size=1, vad_filter=True, condition_on_previous_text=False)',
                'print(f"INFO lang={info.language} dur={info.duration:.1f}", flush=True)',
                'def fmt(t):',
                '    t = max(0.0, float(t))',
                '    h = int(t // 3600)',
                '    mn = int((t % 3600) // 60)',
                '    s = t % 60',
                '    return f"{h:02d}:{mn:02d}:{s:06.3f}"',
                'def split_tight_cues(sg):',
                '    txt = (sg.text or "").strip()',
                '    if not txt: return []',
                '    st, en = float(sg.start), float(sg.end)',
                '    max_d = max(2.0, min(6.5, len(txt) * 0.24 + 1.3))',
                '    if (en - st) > max_d + 1.8: st = max(st, en - max_d)',
                '    return [(max(0.0, st), max(st + 0.4, en), txt)]',
                'cnt = 0',
                'with open(out_vtt, "w", encoding="utf-8") as f:',
                '    f.write("WEBVTT\\n\\n")',
                '    f.flush()',
                '    for sg in segs:',
                '        for st, en, txt in split_tight_cues(sg):',
                '            if en <= st: en = st + 0.4',
                '            f.write(f"{fmt(st)} --> {fmt(en)}\\n{txt}\\n\\n")',
                '            f.flush()',
                '            cnt += 1',
                '            print(f"PROGRESS {en:.1f} {cnt} {txt[:40]}", flush=True)',
                'print(f"DONE {cnt}", flush=True)'
            ].join('\n');
            await new Promise((resolve, reject) => {
                const proc = spawn(bin.cmd, ['-u', '-c', pyCode, audioPath, outVtt, lang, safeModel, cacheDir, String(cpuThreads)], { env });
                activeWhisperProcs.add(proc);
                let errTxt = '';
                proc.stdout.on('data', d => {
                    for (const line of d.toString().split(/\r?\n/)) {
                        if (!line.trim()) continue;
                        pushLog(line);
                        if (job) {
                            const sm = line.match(/^STAGE\s+(.+)/);
                            if (sm) {
                                job.stage = sm[1].trim();
                                if (job.stage === 'decoding_audio') {
                                    job.stageProgress = 0;
                                    job.stageDetail = '音声を16kHzモノラルへ解析・デコード中...';
                                } else if (job.stage.startsWith('loading_model')) {
                                    job.stageProgress = 0;
                                    job.stageDetail = `モデル読込・初回DL中 (${safeModel})...`;
                                } else if (job.stage === 'transcribing') {
                                    job.stageProgress = 0;
                                    if (!job.transcribeStartedAt) job.transcribeStartedAt = Date.now();
                                    job.stageDetail = '最初の音声区間を解析中...';
                                }
                            }
                            const dm = line.match(/^DURATION\s+([\d.]+)/);
                            if (dm) job.durationSec = parseFloat(dm[1]) || 0;
                            const pm = line.match(/^PROGRESS\s+([\d.]+)\s+(\d+)(?:\s+(.*))?/);
                            if (pm) {
                                job.progressSec = parseFloat(pm[1]) || 0;
                                job.cuesCount = parseInt(pm[2], 10) || job.cuesCount;
                                if (pm[3]) job.lastCueText = pm[3].trim();
                                job.stageDetail = '';
                                if (job.durationSec > 0 && job.transcribeStartedAt) {
                                    const elap = Math.max(1, (Date.now() - job.transcribeStartedAt) / 1000);
                                    const factor = job.progressSec / elap;
                                    job.speedFactor = Math.round(factor * 10) / 10;
                                    job.etaSec = factor > 0.05 ? Math.ceil(Math.max(0, job.durationSec - job.progressSec) / factor) : 0;
                                }
                                persistWhisperJobsToDisk(false);
                            }
                        }
                    }
                });
                proc.stderr.on('data', d => {
                    const s = d.toString();
                    for (const seg of s.split(/\r\n|\r|\n/)) {
                        const t = seg.trim();
                        if (!t) continue;
                        const dlM = t.match(/(\d{1,3})%\|[^|]*\|\s*([\d.]+[KMGT]?B?\/[\d.]+[KMGT]?B?)(?:.*?([\d.]+[KMGT]?B\/s))?/i);
                        if (dlM && job) {
                            const dlPct = Math.min(100, parseInt(dlM[1], 10) || 0);
                            const spd = dlM[3] ? ` · ${dlM[3]}` : '';
                            job.stageProgress = dlPct;
                            job.stageDetail = `初回モデルDL中 (${safeModel}: ${dlPct}% · ${dlM[2]}${spd})`;
                            continue;
                        }
                        errTxt = (errTxt + '\n' + t).slice(-600);
                        pushLog(t);
                    }
                });
                proc.on('error', (err) => { activeWhisperProcs.delete(proc); reject(err); });
                proc.on('close', (code, sig) => {
                    activeWhisperProcs.delete(proc);
                    if (code === 0 && fs.existsSync(outVtt)) resolve();
                    else reject(new Error(`faster-whisper exit ${code}/${sig}: ${errTxt}`));
                });
            });
        }
    } finally {
        if (cleanupTempAudio && fs.existsSync(cleanupTempAudio)) {
            try { fs.unlinkSync(cleanupTempAudio); } catch (e) {}
        }
    }

    const cuesCount = await indexVttFileToDb(db, videoId, outVtt, ftsAvailable);
    return { ok: true, filename: `${lang}_whisper.vtt`, cuesCount, model: safeModel };
}

module.exports = {
    indexVttFileToDb,
    indexAllSubtitlesForVideo,
    extractEmbeddedSubtitles,
    probeAudioTracks,
    runWhisperTranscribe,
    startWhisperTranscribeJob,
    initWhisperJobsPersistence,
    getWhisperTranscribeStatus,
    listWhisperTranscribeJobs,
    isWhisperQueuePaused,
    setWhisperQueuePaused,
    pauseWhisperJob,
    reorderWhisperJob,
    cancelWhisperJob,
    killActiveWhisperProcs,
    detectWhisperBinary,
    installLocalWhisper,
    getWhisperInstallState,
    setRemoteWhisperBridge,
    setWhisperJobTarget,
    drainWhisperQueue
};
