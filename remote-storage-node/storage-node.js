const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { URL } = require('url');
const { spawn, execFile } = require('child_process');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const DEFAULT_CPU_CORES = (os.cpus() || []).length || 2;
let config = {
    port: parseInt(process.env.PORT || '4100', 10),
    host: process.env.HOST || '127.0.0.1',
    rootDir: process.env.ROOT_DIR || 'C:\\StreamCastROM',
    token: process.env.STORAGE_TOKEN || '',
    nodeName: process.env.NODE_NAME || os.hostname(),
    computeEnabled: process.env.COMPUTE_ENABLED !== '0',
    maxConcurrentTranscodes: parseInt(process.env.MAX_CONCURRENT_TRANSCODES || String(Math.max(1, Math.min(3, Math.floor(DEFAULT_CPU_CORES / 4) || 1))), 10),
    maxConcurrentWhisper: parseInt(process.env.MAX_CONCURRENT_WHISPER || '1', 10),
    ffmpegPath: process.env.FFMPEG_PATH || '',
    ffprobePath: process.env.FFPROBE_PATH || '',
    pythonPath: process.env.PYTHON_PATH || ''
};

if (fs.existsSync(CONFIG_PATH)) {
    try {
        const rawCfg = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '').trim();
        const loaded = JSON.parse(rawCfg);
        config = Object.assign(config, loaded);
    } catch (e) {
        console.error('[Config Load Warn]:', e.message);
    }
}

if (!config.token || config.token === 'change_this_secret_token' || String(config.token).trim().length < 16) {
    console.error('[Security Error] STORAGE_TOKEN (or config.json token) must be set to a strong secret (>= 16 chars). Refusing to start.');
    process.exit(1);
}

const ROOT_DIR = path.resolve(config.rootDir);
fs.mkdirSync(ROOT_DIR, { recursive: true });
const WORK_ROOT = path.join(ROOT_DIR, '_work');
fs.mkdirSync(WORK_ROOT, { recursive: true });

const BLOCKED_TOP_DIRS = new Set(['runtime', '_whisper-venv', 'node_modules']);
const BLOCKED_WRITE_EXTS = new Set(['.exe', '.bat', '.cmd', '.ps1', '.sh', '.dll', '.so', '.dylib', '.py', '.js', '.mjs', '.cjs', '.vbs', '.com', '.msi', '.scr', '.php', '.html', '.htm', '.svg']);
const ALLOWED_FFMPEG_PRESETS = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow']);

function safeDecodeURIComponent(s) {
    try { return decodeURIComponent(String(s || '')); } catch (e) { return null; }
}

function safeResolvePath(relPath, { allowRoot = false, forWrite = false } = {}) {
    const decoded = safeDecodeURIComponent(relPath);
    if (decoded === null || decoded.includes('\0')) return null;
    const cleanRel = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel && !allowRoot) return null;
    const segments = cleanRel.split('/').filter(Boolean);
    if (segments.some(seg => seg === '..' || seg === '.' || seg.startsWith('.'))) return null;
    if (segments.length > 0 && BLOCKED_TOP_DIRS.has(segments[0].toLowerCase())) return null;
    if (segments.length === 1 && segments[0].toLowerCase() === 'config.json') return null;
    if (forWrite && segments.length > 0) {
        const ext = path.extname(segments[segments.length - 1]).toLowerCase();
        if (BLOCKED_WRITE_EXTS.has(ext)) return null;
    }
    const target = path.resolve(ROOT_DIR, cleanRel);
    const rootWithSep = ROOT_DIR.endsWith(path.sep) ? ROOT_DIR : ROOT_DIR + path.sep;
    if (target === ROOT_DIR) return allowRoot ? target : null;
    if (!target.startsWith(rootWithSep)) return null;
    return target;
}

const MIME_MAP = {
    '.m3u8': 'application/vnd.apple.mpegurl',
    '.ts': 'video/mp2t',
    '.mp4': 'video/mp4',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.vtt': 'text/vtt; charset=utf-8',
    '.json': 'application/json'
};

function getDiskStats() {
    try {
        if (typeof fs.statfsSync === 'function') {
            const st = fs.statfsSync(ROOT_DIR);
            const totalBytes = Number(st.blocks) * Number(st.bsize);
            const freeBytes = Number(st.bavail) * Number(st.bsize);
            const usedBytes = Math.max(0, totalBytes - freeBytes);
            return { totalBytes, freeBytes, usedBytes };
        }
    } catch (e) {}
    return { totalBytes: 0, freeBytes: 0, usedBytes: 0 };
}

function getDirStatsSync(dirPath) {
    let totalSize = 0;
    let fileCount = 0;
    try {
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        for (const ent of entries) {
            const p = path.join(dirPath, ent.name);
            if (ent.isDirectory()) {
                const sub = getDirStatsSync(p);
                totalSize += sub.totalSize;
                fileCount += sub.fileCount;
            } else if (ent.isFile()) {
                totalSize += fs.statSync(p).size;
                fileCount++;
            }
        }
    } catch (e) {}
    return { totalSize, fileCount };
}

function listFilesRecursive(dirPath, baseDir = dirPath, out = []) {
    try {
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        for (const ent of entries) {
            const full = path.join(dirPath, ent.name);
            if (ent.isDirectory()) {
                listFilesRecursive(full, baseDir, out);
            } else if (ent.isFile()) {
                const rel = path.relative(baseDir, full).replace(/\\/g, '/');
                const st = fs.statSync(full);
                out.push({ path: rel, size: st.size, mtimeMs: st.mtimeMs });
            }
        }
    } catch (e) {}
    return out;
}

function timingSafeMatch(a, b) {
    if (!a || !b) return false;
    const ba = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function checkAuth(req) {
    const hdr = req.headers['x-storage-token'] || '';
    const auth = req.headers['authorization'] || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    return timingSafeMatch(hdr, config.token) || timingSafeMatch(bearer, config.token);
}

function computeFileSha256(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const rs = fs.createReadStream(filePath, { highWaterMark: 512 * 1024 });
        rs.on('data', c => hash.update(c));
        rs.on('end', () => resolve(hash.digest('hex')));
        rs.on('error', reject);
    });
}

function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer'
    });
    res.end(body);
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', c => {
            total += c.length;
            if (total > maxBytes) {
                req.destroy();
                return reject(new Error('Request body too large'));
            }
            chunks.push(c);
        });
        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf8').trim();
                resolve(raw ? JSON.parse(raw) : {});
            } catch (e) {
                reject(new Error('Invalid JSON payload'));
            }
        });
        req.on('error', reject);
    });
}

// ==========================================
// CPU負荷リアルタイム計測 (2秒間隔)
// ==========================================
let prevCpuSnap = os.cpus();
let currentCpuPercent = 0;
setInterval(() => {
    const cur = os.cpus();
    let idleDiff = 0;
    let totalDiff = 0;
    for (let i = 0; i < cur.length; i++) {
        const p = (prevCpuSnap && prevCpuSnap[i]) ? prevCpuSnap[i].times : cur[i].times;
        const c = cur[i].times;
        const pTotal = p.user + p.nice + p.sys + p.idle + p.irq;
        const cTotal = c.user + c.nice + c.sys + c.idle + c.irq;
        idleDiff += Math.max(0, c.idle - p.idle);
        totalDiff += Math.max(0, cTotal - pTotal);
    }
    prevCpuSnap = cur;
    if (totalDiff > 0) {
        currentCpuPercent = Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100)));
    }
}, 2000).unref();

// ==========================================
// リモート計算ワーカー機能検出 (FFmpeg / GPU / Whisper)
// ==========================================
const computeCaps = {
    probedAt: 0,
    ffmpegPath: null,
    ffmpegVersion: '',
    ffprobePath: null,
    hwEncoders: [],
    whisper: { available: false, type: null, cmd: null, cuda: false },
    pythonBaseCmd: null
};

const whisperInstallState = { running: false, status: 'idle', message: '', logs: [] };

function runExec(cmd, args, timeoutMs = 8000) {
    return new Promise((resolve) => {
        try {
            execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
                resolve({
                    ok: !err,
                    code: err ? (err.code || 1) : 0,
                    stdout: String(stdout || ''),
                    stderr: String(stderr || '')
                });
            });
        } catch (e) {
            resolve({ ok: false, code: 1, stdout: '', stderr: e.message });
        }
    });
}

function getCandidateBinaries(kind) {
    const isWin = process.platform === 'win32';
    const exe = isWin ? `${kind}.exe` : kind;
    const cands = [];
    if (kind === 'ffmpeg' && config.ffmpegPath) cands.push(config.ffmpegPath);
    if (kind === 'ffprobe' && config.ffprobePath) cands.push(config.ffprobePath);
    cands.push(kind);
    if (isWin) {
        cands.push(
            path.join(ROOT_DIR, 'runtime', exe),
            path.join(__dirname, 'runtime', exe),
            path.join('C:\\cmd', exe),
            path.join('C:\\ffmpeg\\bin', exe),
            path.join('C:\\Program Files\\ffmpeg\\bin', exe),
            path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', exe)
        );
    } else {
        cands.push(`/usr/local/bin/${kind}`, `/usr/bin/${kind}`);
    }
    return [...new Set(cands.filter(Boolean))];
}

function getCandidatePythons() {
    const isWin = process.platform === 'win32';
    const venvDir = path.join(ROOT_DIR, '_whisper-venv');
    const cands = [];
    if (config.pythonPath) cands.push(config.pythonPath);
    if (isWin) {
        cands.push(
            path.join(venvDir, 'Scripts', 'python.exe'),
            'python',
            'python3',
            'py',
            path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe'),
            path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python311', 'python.exe'),
            'C:\\msys64\\ucrt64\\bin\\python.exe'
        );
    } else {
        cands.push(
            path.join(venvDir, 'bin', 'python'),
            'python3',
            'python'
        );
    }
    return [...new Set(cands.filter(Boolean))];
}

async function testHwEncoderUsable(ffmpegBin, encoderName) {
    // 実GPUデバイスが本当に利用可能か 1フレームテストで検証 (エンコーダ列挙だけではドライバ有無が分からないため)
    const args = [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.1',
        '-frames:v', '2',
        '-c:v', encoderName,
        '-f', 'null', '-'
    ];
    const r = await runExec(ffmpegBin, args, 8000);
    return r.ok;
}

async function probeComputeCapabilities() {
    if (!config.computeEnabled) return computeCaps;

    // 1. FFmpeg & HWエンコーダ検出
    let foundFfmpeg = null;
    let ffVer = '';
    for (const c of getCandidateBinaries('ffmpeg')) {
        const r = await runExec(c, ['-version'], 4000);
        if (r.ok && /ffmpeg version/i.test(r.stdout)) {
            foundFfmpeg = c;
            const m = r.stdout.match(/ffmpeg version\s+([^\s]+)/i);
            ffVer = m ? m[1] : 'ok';
            break;
        }
    }
    computeCaps.ffmpegPath = foundFfmpeg;
    computeCaps.ffmpegVersion = ffVer;

    let foundFfprobe = null;
    for (const c of getCandidateBinaries('ffprobe')) {
        const r = await runExec(c, ['-version'], 4000);
        if (r.ok && /ffprobe version/i.test(r.stdout)) {
            foundFfprobe = c;
            break;
        }
    }
    computeCaps.ffprobePath = foundFfprobe;

    const usableHw = [];
    if (foundFfmpeg) {
        const encRes = await runExec(foundFfmpeg, ['-hide_banner', '-encoders'], 5000);
        const encTxt = encRes.stdout || '';
        const hwChecks = [
            { id: 'nvenc', enc: 'h264_nvenc' },
            { id: 'qsv', enc: 'h264_qsv' },
            { id: 'amf', enc: 'h264_amf' },
            { id: 'videotoolbox', enc: 'h264_videotoolbox' },
            { id: 'vaapi', enc: 'h264_vaapi' }
        ];
        for (const hc of hwChecks) {
            if (encTxt.includes(hc.enc)) {
                if (await testHwEncoderUsable(foundFfmpeg, hc.enc)) {
                    usableHw.push(hc.id);
                }
            }
        }
    }
    computeCaps.hwEncoders = usableHw;

    // 2. Python & Whisper (faster-whisper / CUDA GPU対応チェック)
    let foundBasePy = null;
    let whisperInfo = { available: false, type: null, cmd: null, cuda: false };
    for (const py of getCandidatePythons()) {
        const args = py === 'py' ? ['-3', '-c', 'import sys; print(sys.executable)'] : ['-c', 'import sys; print(sys.executable)'];
        const verRes = await runExec(py, args, 4000);
        if (!verRes.ok) continue;
        const resolvedPy = verRes.stdout.trim().split(/\r?\n/)[0] || py;
        if (!foundBasePy && !resolvedPy.includes('_whisper-venv')) {
            foundBasePy = resolvedPy;
        }
        const fwRes = await runExec(resolvedPy, [
            '-c',
            'import faster_whisper, ctranslate2; print("OK", ctranslate2.get_cuda_device_count())'
        ], 10000);
        if (fwRes.ok && fwRes.stdout.includes('OK')) {
            const m = fwRes.stdout.match(/OK\s+(\d+)/);
            const cudaCount = m ? parseInt(m[1], 10) : 0;
            whisperInfo = { available: true, type: 'faster-whisper', cmd: resolvedPy, cuda: cudaCount > 0 };
            break;
        }
    }
    if (!whisperInfo.available) {
        const cliRes = await runExec('whisper', ['--help'], 4000);
        if (cliRes.ok) {
            whisperInfo = { available: true, type: 'cli', cmd: 'whisper', cuda: false };
        }
    }
    computeCaps.pythonBaseCmd = foundBasePy;
    computeCaps.whisper = whisperInfo;
    computeCaps.probedAt = Date.now();

    console.log(
        `[Compute Caps] ffmpeg=${foundFfmpeg ? ffVer : 'none'} hw=[${usableHw.join(',') || 'cpu'}] ` +
        `whisper=${whisperInfo.available ? `${whisperInfo.type}${whisperInfo.cuda ? '(CUDA)' : '(CPU)'}` : 'none'}`
    );
    return computeCaps;
}

// ==========================================
// リモート計算ジョブ管理 (動画変換 / オンデマンド / Whisper)
// ==========================================
const computeJobs = new Map(); // jobId -> jobState

function killChildTree(proc) {
    if (!proc || !proc.pid) return;
    try {
        if (process.platform === 'win32') {
            spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
        } else {
            try { process.kill(-proc.pid, 'SIGKILL'); } catch (e) { proc.kill('SIGKILL'); }
        }
    } catch (e) {
        try { proc.kill('SIGKILL'); } catch (e2) {}
    }
}

function parseFfmpegTimeToSec(str) {
    const m = String(str || '').match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (!m) return 0;
    return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
}

function markPtsV2Segments(qDir, segStart, segEnd) {
    try {
        const markerPath = path.join(qDir, '.pts_v2.json');
        let map = {};
        if (fs.existsSync(markerPath)) {
            try { map = JSON.parse(fs.readFileSync(markerPath, 'utf8')) || {}; } catch (e) { map = {}; }
        }
        for (let i = segStart; i <= segEnd; i++) map[String(i)] = 1;
        fs.writeFileSync(markerPath, JSON.stringify(map), 'utf8');
    } catch (e) {}
}

function resolveRemoteHwMode(requested) {
    const req = String(requested || 'auto').toLowerCase();
    if (req === 'cpu' || req === 'none') return 'cpu';
    if (req !== 'auto') {
        return computeCaps.hwEncoders.includes(req) ? req : 'cpu';
    }
    const order = ['nvenc', 'qsv', 'amf', 'videotoolbox', 'vaapi'];
    for (const hw of order) {
        if (computeCaps.hwEncoders.includes(hw)) return hw;
    }
    return 'cpu';
}

function pushJobLog(job, line) {
    const clean = String(line || '').trim();
    if (!clean) return;
    job.logs.push(`[${new Date().toISOString().slice(11, 19)}] ${clean.slice(-240)}`);
    if (job.logs.length > 50) job.logs.shift();
}

function serializeJob(job) {
    return {
        jobId: job.jobId,
        type: job.type,
        videoId: job.videoId,
        status: job.status,
        stage: job.stage || '',
        stageDetail: job.stageDetail || '',
        stageProgress: Math.round(job.stageProgress || 0),
        progress: Math.round(job.progress || 0),
        currentQuality: job.currentQuality || null,
        qualityProgress: job.qualityProgress || {},
        progressSec: job.progressSec || 0,
        currentSec: job.currentSec || 0,
        durationSec: job.durationSec || 0,
        etaSec: job.etaSec || 0,
        cuesCount: job.cuesCount || 0,
        lastCueText: job.lastCueText || '',
        hwUsed: job.hwUsed || 'cpu',
        speed: job.speed || '',
        storeOutputInRom: Boolean(job.storeOutputInRom),
        outputRelPrefix: job.outputRelPrefix || '',
        outputRelPath: job.outputRelPath || '',
        outputFiles: job.outputFiles || [],
        error: job.error || null,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt || null,
        logs: job.logs || []
    };
}

function runFfmpegProcess(job, args, onStderrLine = null) {
    return new Promise((resolve, reject) => {
        if (job.cancelled) return reject(new Error('Job cancelled'));
        const proc = spawn(computeCaps.ffmpegPath, args, { windowsHide: true });
        job._proc = proc;
        let errTail = [];
        let buf = '';
        proc.stderr.on('data', d => {
            buf += d.toString();
            const parts = buf.split(/\r\n|\r|\n/);
            buf = parts.pop();
            for (const line of parts) {
                if (!line.trim()) continue;
                errTail.push(line);
                if (errTail.length > 20) errTail.shift();
                if (onStderrLine) onStderrLine(line);
            }
        });
        proc.on('error', err => {
            if (job._proc === proc) job._proc = null;
            reject(err);
        });
        proc.on('close', code => {
            if (job._proc === proc) job._proc = null;
            if (job.cancelled) return reject(new Error('Job cancelled'));
            if (code === 0) return resolve();
            const msg = errTail.filter(l => /error|invalid|failed|cannot|no such|conversion/i.test(l)).slice(-3).join(' | ') || errTail.slice(-2).join(' | ') || `ffmpeg exit ${code}`;
            reject(new Error(msg));
        });
    });
}

async function executeRemoteTranscodeJob(job, payload) {
    const inputPath = safeResolvePath(payload.inputRelPath);
    if (!inputPath || !fs.existsSync(inputPath)) {
        throw new Error(`Input file not found on ROM node: ${payload.inputRelPath}`);
    }

    const outBaseDir = payload.storeOutputInRom
        ? safeResolvePath(payload.videoId)
        : path.join(WORK_ROOT, job.jobId, 'out');
    if (!outBaseDir) throw new Error('Invalid output directory');
    fs.mkdirSync(outBaseDir, { recursive: true });
    job.outputRelPrefix = payload.storeOutputInRom ? `${payload.videoId}` : `_work/${job.jobId}/out`;

    const isVertical = Boolean(payload.isVertical);
    const hasAudioStream = payload.hasAudioStream !== false;
    const totalDur = Number(payload.duration) || 0;
    const segTime = Math.max(2, Number(payload.segTime) || 4);
    const hlsSplitTime = (Math.max(1, segTime - 0.15)).toFixed(2);
    const useHevc = payload.hlsCodec === 'hevc';
    const qualities = Array.isArray(payload.qualities) ? payload.qualities : [];

    // 1. 音声抽出 (audio.m4a)
    job.durationSec = totalDur;
    if (payload.generateAudio && hasAudioStream) {
        job.stage = 'audio';
        job.stageProgress = 0;
        job.stageDetail = '音声トラック (audio.m4a) を抽出中...';
        job.currentQuality = 'audio';
        job.qualityProgress.audio = { status: 'processing', progress: 0 };
        const audioOut = path.join(outBaseDir, 'audio.m4a');
        try {
            const audioArgs = [
                '-y', '-i', inputPath, '-vn',
                ...(payload.isLiveArchive
                    ? ['-c:a', 'copy', '-movflags', '+faststart']
                    : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000', '-movflags', '+faststart']),
                audioOut
            ];
            await runFfmpegProcess(job, audioArgs, line => {
                if (totalDur > 0 && line.includes('time=')) {
                    const sec = parseFfmpegTimeToSec(line);
                    const pct = Math.min(99, Math.round((sec / totalDur) * 100));
                    job.currentSec = sec;
                    job.stageProgress = pct;
                    job.stageDetail = `音声トラック (audio.m4a) を抽出中 (${pct}%)`;
                    job.qualityProgress.audio.progress = pct;
                }
            });
            job.qualityProgress.audio = { status: 'ready', progress: 100 };
        } catch (err) {
            if (job.cancelled) throw err;
            pushJobLog(job, `[audio warn] ${err.message}`);
            job.qualityProgress.audio = { status: 'error', progress: 0, error: err.message };
        }
    }

    // 2. ポスターサムネイル & シークスプライト生成
    if (payload.generatePoster) {
        job.stage = 'poster';
        job.stageProgress = 0;
        job.stageDetail = 'サムネイル画像を生成中...';
        const posterDir = path.join(outBaseDir, 'thumb', 'poster');
        fs.mkdirSync(posterDir, { recursive: true });
        const posterFile = path.join(posterDir, 'thumbnail.jpg');
        const rootThumb = path.join(outBaseDir, 'thumbnail.jpg');
        const posterScale = isVertical ? 'scale=1080:-2' : 'scale=-2:1080';
        try {
            await runFfmpegProcess(job, ['-y', '-ss', '00:00:01', '-i', inputPath, '-vframes', '1', '-vf', posterScale, '-q:v', '2', posterFile]);
            if (fs.existsSync(posterFile)) fs.copyFileSync(posterFile, rootThumb);
        } catch (e) {
            if (job.cancelled) throw e;
            try {
                await runFfmpegProcess(job, ['-y', '-i', inputPath, '-vframes', '1', '-vf', posterScale, '-q:v', '2', posterFile]);
                if (fs.existsSync(posterFile)) fs.copyFileSync(posterFile, rootThumb);
            } catch (e2) {}
        }
    }

    if (payload.generateSprite) {
        job.stage = 'sprite';
        job.stageProgress = 0;
        job.stageDetail = 'シークバー用スプライト画像を生成中...';
        const seekDir = path.join(outBaseDir, 'thumb', 'seek');
        fs.mkdirSync(seekDir, { recursive: true });
        const spritePath = path.join(seekDir, 'sprite.jpg');
        const vttPath = path.join(seekDir, 'seek.vtt');
        const seekIntervalSec = Number(payload.seekIntervalSec) || (payload.isLiveArchive
            ? 30
            : (totalDur > 0 && totalDur <= 10
                ? Math.max(0.5, Math.round((totalDur / 6) * 10) / 10)
                : (totalDur > 0 && totalDur <= 30 ? 2 : (totalDur > 0 && totalDur <= 120 ? 5 : 10))));
        const isShortClip = totalDur > 0 && totalDur <= 30;
        const tileW = isVertical ? 90 : 160;
        const tileH = isVertical ? 160 : 90;
        const estFrames = Math.max(1, Math.min(600, Math.ceil((totalDur || 600) / seekIntervalSec)));
        const cols = Math.min(10, estFrames);
        const rows = Math.max(1, Math.ceil(estFrames / cols));
        let finalFrames = estFrames;
        let finalInterval = seekIntervalSec;
        try {
            const fpsVal = Number((1 / seekIntervalSec).toFixed(4));
            const sprVf = `fps=${fpsVal},scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2,tile=${cols}x${rows}`;
            if (!isShortClip) {
                try {
                    await runFfmpegProcess(job, [
                        '-y', '-skip_frame', 'nokey', '-i', inputPath,
                        '-vf', sprVf, '-frames:v', '1', '-q:v', '5', spritePath
                    ]);
                } catch (fastErr) {
                    if (job.cancelled) throw fastErr;
                }
            }
            if (!fs.existsSync(spritePath) || fs.statSync(spritePath).size < 200) {
                try {
                    await runFfmpegProcess(job, [
                        '-y', '-i', inputPath,
                        '-vf', sprVf, '-frames:v', '1', '-q:v', '5', spritePath
                    ]);
                } catch (e2) {
                    if (job.cancelled) throw e2;
                }
            }
            if (!fs.existsSync(spritePath) || fs.statSync(spritePath).size < 200) {
                await runFfmpegProcess(job, [
                    '-y', '-i', inputPath,
                    '-vf', `scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2`,
                    '-frames:v', '1', '-q:v', '5', spritePath
                ]);
                finalFrames = 1;
                finalInterval = Math.max(1, totalDur || 10);
            }
            const fmtVtt = (sec) => {
                const totalMs = Math.max(0, Math.round(sec * 1000));
                const h = Math.floor(totalMs / 3600000);
                const m = Math.floor((totalMs % 3600000) / 60000);
                const s = Math.floor((totalMs % 60000) / 1000);
                const ms = totalMs % 1000;
                return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
            };
            const cCols = Math.min(10, finalFrames);
            const lines = ['WEBVTT', ''];
            for (let i = 0; i < finalFrames; i++) {
                const start = i * finalInterval;
                const end = (i === finalFrames - 1 && totalDur > 0) ? Math.max(start + finalInterval, totalDur) : ((i + 1) * finalInterval);
                const x = (i % cCols) * tileW;
                const y = Math.floor(i / cCols) * tileH;
                lines.push(`${fmtVtt(start)} --> ${fmtVtt(end)}`);
                lines.push(`sprite.jpg#xywh=${x},${y},${tileW},${tileH}`);
                lines.push('');
            }
            fs.writeFileSync(vttPath, lines.join('\n'), 'utf8');
        } catch (e) {
            if (job.cancelled) throw e;
            pushJobLog(job, `[sprite warn] ${e.message}`);
        }
    }

    // 3. 各画質 HLS エンコード (メインサーバーと完全同一のPTS整列仕様)
    const preferredHw = resolveRemoteHwMode(payload.hwAccel || 'auto');
    for (const q of qualities) {
        job.qualityProgress[q.name] = { status: 'pending', progress: 0 };
    }

    let completedQualities = 0;
    for (const q of qualities) {
        if (job.cancelled) throw new Error('Job cancelled');
        const safeQName = String(q.name || '').trim();
        if (!/^[a-zA-Z0-9_-]{1,24}$/.test(safeQName)) {
            throw new Error(`Invalid quality name: ${safeQName}`);
        }
        const safeHeight = Math.max(144, Math.min(4320, parseInt(q.height, 10) || 720));
        job.stage = `encode:${safeQName}`;
        job.currentQuality = safeQName;
        job.qualityProgress[safeQName] = { status: 'processing', progress: 0 };
        const qDir = path.join(outBaseDir, 'video', safeQName);
        fs.mkdirSync(qDir, { recursive: true });
        const outM3u8 = path.join(qDir, `${safeQName}.m3u8`);

        const vfScale = isVertical ? `scale=${safeHeight}:-2` : `scale=-2:${safeHeight}`;
        const crfVal = Math.max(0, Math.min(40, Number(q.crf || 0)));
        const validRate = (v, fb) => (/^\d{2,6}[kKmM]?$/.test(String(v || '')) ? String(v) : fb);
        const maxrateVal = validRate(q.maxrate || q.bitrate, '3500k');
        const bufsizeVal = validRate(q.bufsize, '5000k');
        const bitrateVal = validRate(q.bitrate, maxrateVal);
        const encPreset = payload.isLiveArchive ? 'veryfast' : (ALLOWED_FFMPEG_PRESETS.has(String(q.preset || '')) ? String(q.preset) : 'fast');
        const h264Level = safeHeight > 1080 ? '4.2' : '4.1';
        const audioOpts = hasAudioStream
            ? (payload.loudnorm
                ? ['-c:a', 'aac', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ac', '2', '-ar', '48000', '-b:a', '128k']
                : ['-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k'])
            : ['-an'];

        const buildEncodeArgs = (hwMode) => {
            let vOpts = [];
            if (hwMode === 'nvenc') {
                vOpts = [
                    '-c:v', useHevc ? 'hevc_nvenc' : 'h264_nvenc',
                    '-preset', 'p4', '-rc', 'vbr',
                    '-cq', String(crfVal > 0 ? crfVal : 23),
                    '-maxrate', maxrateVal, '-bufsize', bufsizeVal,
                    '-vf', vfScale, '-pix_fmt', 'yuv420p'
                ];
            } else if (hwMode === 'qsv') {
                vOpts = [
                    '-c:v', useHevc ? 'hevc_qsv' : 'h264_qsv',
                    '-preset', 'fast',
                    '-global_quality', String(crfVal > 0 ? crfVal : 23),
                    '-maxrate', maxrateVal, '-bufsize', bufsizeVal,
                    '-vf', vfScale, '-pix_fmt', 'nv12'
                ];
            } else if (hwMode === 'amf') {
                vOpts = [
                    '-c:v', useHevc ? 'hevc_amf' : 'h264_amf',
                    '-quality', 'balanced',
                    '-b:v', bitrateVal,
                    '-maxrate', maxrateVal, '-bufsize', bufsizeVal,
                    '-vf', vfScale, '-pix_fmt', 'yuv420p'
                ];
            } else if (hwMode === 'videotoolbox') {
                vOpts = [
                    '-c:v', useHevc ? 'hevc_videotoolbox' : 'h264_videotoolbox',
                    '-b:v', bitrateVal,
                    '-maxrate', maxrateVal, '-bufsize', bufsizeVal,
                    '-vf', vfScale, '-pix_fmt', 'yuv420p'
                ];
            } else {
                vOpts = [
                    '-c:v', useHevc ? 'libx265' : 'libx264',
                    ...(useHevc ? ['-tag:v', 'hvc1'] : ['-profile:v', 'high', '-level:v', h264Level]),
                    '-pix_fmt', 'yuv420p',
                    '-vf', vfScale,
                    ...(crfVal > 0
                        ? ['-crf', String(crfVal), '-maxrate', maxrateVal, '-bufsize', bufsizeVal]
                        : ['-b:v', bitrateVal, '-maxrate', maxrateVal, '-bufsize', bufsizeVal]),
                    '-preset', encPreset
                ];
            }

            return [
                '-y', '-i', inputPath,
                ...vOpts,
                ...audioOpts,
                '-max_muxing_queue_size', '1024',
                '-g', '9999',
                '-force_key_frames', `expr:gte(t,n_forced*${segTime})`,
                '-sc_threshold', '0',
                '-flags', '+cgop',
                '-output_ts_offset', '0.1',
                '-muxdelay', '0', '-muxpreload', '0',
                '-avoid_negative_ts', 'disabled',
                '-hls_time', hlsSplitTime,
                '-hls_list_size', '0',
                '-hls_segment_filename', path.join(qDir, `${q.name}%d.ts`),
                '-hls_flags', 'temp_file+independent_segments',
                '-f', 'hls',
                outM3u8
            ];
        };

        const runOneQuality = async (hwMode) => {
            job.hwUsed = hwMode;
            job.stageProgress = 0;
            job.currentSec = 0;
            job.etaSec = 0;
            job.stageDetail = `${q.name} を ${hwMode.toUpperCase()} で変換開始中...`;
            pushJobLog(job, `Encoding ${q.name} using ${hwMode}...`);
            await runFfmpegProcess(job, buildEncodeArgs(hwMode), line => {
                const sp = line.match(/speed=\s*([^\s]+)/);
                if (sp) job.speed = sp[1];
                if (totalDur > 0 && line.includes('time=')) {
                    const sec = parseFfmpegTimeToSec(line);
                    const pct = Math.min(99, Math.max(0, Math.round((sec / totalDur) * 100)));
                    const spNum = parseFloat(String(job.speed || '').replace(/x$/i, '')) || 0;
                    const etaSec = (totalDur > sec && spNum > 0.05) ? Math.ceil((totalDur - sec) / spNum) : 0;
                    job.currentSec = sec;
                    job.etaSec = etaSec;
                    job.stageProgress = pct;
                    job.qualityProgress[q.name].progress = pct;
                    const overall = qualities.length > 0 ? Math.round(((completedQualities + pct / 100) / qualities.length) * 100) : pct;
                    job.progress = Math.min(99, overall);
                    job.stageDetail = `${q.name} 変換中 (${pct}%${job.speed ? ` · ${job.speed}` : ''})`;
                }
            });
            // PTS v2 マーカー生成
            try {
                const tsFiles = fs.readdirSync(qDir).filter(f => f.endsWith('.ts'));
                let maxIdx = -1;
                for (const tf of tsFiles) {
                    const mm = tf.match(/(\d+)\.ts$/);
                    if (mm) maxIdx = Math.max(maxIdx, parseInt(mm[1], 10));
                }
                if (maxIdx >= 0) markPtsV2Segments(qDir, 0, maxIdx);
            } catch (e) {}
            job.qualityProgress[q.name] = { status: 'ready', progress: 100, hwUsed: hwMode };
        };

        try {
            await runOneQuality(preferredHw);
        } catch (err) {
            if (job.cancelled) throw err;
            if (preferredHw !== 'cpu') {
                pushJobLog(job, `HW encode (${preferredHw}) failed for ${q.name}, falling back to libx264: ${err.message}`);
                try {
                    await runOneQuality('cpu');
                } catch (err2) {
                    if (job.cancelled) throw err2;
                    job.qualityProgress[q.name] = { status: 'error', progress: 0, error: err2.message };
                    pushJobLog(job, `Encode error (${q.name}): ${err2.message}`);
                }
            } else {
                job.qualityProgress[q.name] = { status: 'error', progress: 0, error: err.message };
                pushJobLog(job, `Encode error (${q.name}): ${err.message}`);
            }
        }
        completedQualities++;
        job.progress = qualities.length > 0 ? Math.min(99, Math.round((completedQualities / qualities.length) * 100)) : 99;
    }

    job.outputFiles = listFilesRecursive(outBaseDir, outBaseDir).map(f => ({ relPath: f.path, size: f.size }));
    job.progress = 100;
    job.stage = 'done';
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
}

async function executeRemoteOndemandWindow(payload) {
    if (!computeCaps.ffmpegPath) throw new Error('FFmpeg is not installed on ROM node');
    const videoId = String(payload.videoId || '');
    const qName = String(payload.qName || '720p');
    const windowStart = Math.max(0, parseInt(payload.windowStart, 10) || 0);
    const windowSegs = Math.max(1, Math.min(16, parseInt(payload.windowSegs, 10) || 4));
    const segTime = Math.max(2, Number(payload.segTime) || 4);
    const baseStartOffset = Number(payload.baseStartOffset) || 0;
    const isVertical = Boolean(payload.isVertical);
    const hasAudioStream = payload.hasAudioStream !== false;
    const q = payload.quality || { name: qName, height: parseInt(qName, 10) || 720, bitrate: '2500k', crf: 23, maxrate: '3000k', bufsize: '4500k' };

    const inputPath = safeResolvePath(payload.inputRelPath || `${videoId}/original.mp4`);
    if (!inputPath || !fs.existsSync(inputPath)) {
        throw new Error(`Input file not found on ROM node: ${payload.inputRelPath || `${videoId}/original.mp4`}`);
    }

    const qDir = safeResolvePath(`${videoId}/video/${qName}`);
    if (!qDir) throw new Error('Invalid output directory');
    fs.mkdirSync(qDir, { recursive: true });

    const startSec = windowStart * segTime;
    const endSec = (windowStart + windowSegs) * segTime;
    const absStart = baseStartOffset + startSec;
    const absEnd = baseStartOffset + endSec;
    const vfScale = isVertical ? `scale=${q.height}:-2` : `scale=-2:${q.height}`;
    const vfChain = baseStartOffset > 0
        ? `trim=start=${absStart}:end=${absEnd},setpts=PTS-${baseStartOffset}/TB,${vfScale}`
        : `trim=start=${absStart}:end=${absEnd},${vfScale}`;
    const audioOpts = hasAudioStream
        ? [
            '-af', baseStartOffset > 0
                ? `atrim=start=${absStart}:end=${absEnd},asetpts=PTS-${baseStartOffset}/TB`
                : `atrim=start=${absStart}:end=${absEnd}`,
            '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k'
        ]
        : ['-an'];
    const kfList = Array.from({ length: windowSegs }, (_, k) => String(startSec + k * segTime)).join(',');
    const h264Level = (q.height || 720) > 1080 ? '4.2' : '4.1';
    const hlsSplitTime = (Math.max(1, segTime - 0.15)).toFixed(2);
    const preSeek = Math.max(0, absStart - 4);
    const crfVal = Number(q.crf || 0);
    const rateCtrl = crfVal > 0 ? ['-crf', String(crfVal)] : ['-b:v', String(q.bitrate || '2500k')];
    const outM3u8 = path.join(qDir, `chunk_${windowStart}_${Date.now()}.m3u8`);

    const tempJob = { jobId: `od_${videoId}_${qName}_${windowStart}`, cancelled: false, logs: [] };
    const args = [
        '-y',
        '-copyts',
        ...(preSeek > 0 ? ['-ss', String(preSeek)] : []),
        '-i', inputPath,
        '-c:v', 'libx264', '-profile:v', 'high', '-level:v', h264Level, '-pix_fmt', 'yuv420p',
        '-vf', vfChain,
        ...audioOpts,
        ...rateCtrl,
        '-maxrate', String(q.maxrate || q.bitrate || '3000k'),
        '-bufsize', String(q.bufsize || '4500k'),
        '-preset', 'veryfast',
        '-max_muxing_queue_size', '1024',
        '-g', '9999', '-force_key_frames', kfList, '-sc_threshold', '0', '-flags', '+cgop',
        '-output_ts_offset', '0.1',
        '-muxdelay', '0', '-muxpreload', '0',
        '-avoid_negative_ts', 'disabled',
        '-start_number', String(windowStart),
        '-hls_time', hlsSplitTime,
        '-hls_list_size', '0',
        '-hls_segment_filename', path.join(qDir, `${qName}%d.ts`),
        '-hls_flags', 'temp_file+independent_segments',
        '-f', 'hls',
        outM3u8
    ];

    try {
        await runFfmpegProcess(tempJob, args);
    } finally {
        try { if (fs.existsSync(outM3u8)) fs.unlinkSync(outM3u8); } catch (e) {}
    }

    markPtsV2Segments(qDir, windowStart, windowStart + windowSegs - 1);
    const created = [];
    for (let i = windowStart; i < windowStart + windowSegs; i++) {
        const fp = path.join(qDir, `${qName}${i}.ts`);
        if (fs.existsSync(fp) && fs.statSync(fp).size > 100) {
            created.push({ segIdx: i, relPath: `${videoId}/video/${qName}/${qName}${i}.ts`, size: fs.statSync(fp).size });
        }
    }
    return { ok: true, videoId, qName, windowStart, hwUsed: 'cpu', files: created };
}

async function executeRemoteWhisperJob(job, payload) {
    if (!computeCaps.whisper.available) {
        throw new Error('Whisper is not installed on ROM node');
    }
    if (!computeCaps.ffmpegPath) {
        throw new Error('FFmpeg is not installed on ROM node (required for Whisper audio decode)');
    }
    const inputPath = safeResolvePath(payload.inputRelPath);
    if (!inputPath || !fs.existsSync(inputPath)) {
        throw new Error(`Audio file not found on ROM node: ${payload.inputRelPath}`);
    }

    const outDir = path.join(WORK_ROOT, job.jobId, 'out');
    const cacheDir = path.join(ROOT_DIR, '_whisper-cache');
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    const safeLang = payload.lang === 'auto' ? 'auto' : (String(payload.lang || 'ja').replace(/[^a-zA-Z-]/g, '').slice(0, 8) || 'ja');
    const rawModel = String(payload.model || '').trim().toLowerCase();
    const mappedModel = (rawModel === 'high' || rawModel === 'turbo') ? 'large-v3-turbo' : (rawModel === 'large' ? 'large-v3' : rawModel);
    const safeModel = ['tiny', 'base', 'small', 'medium', 'large-v2', 'large-v3-turbo', 'large-v3'].includes(mappedModel) ? mappedModel : 'small';
    const outVttName = `${safeLang}_whisper.vtt`;
    const outVtt = path.join(outDir, outVttName);
    job.outputRelPrefix = `_work/${job.jobId}/out`;
    job.outputRelPath = `_work/${job.jobId}/out/${outVttName}`;
    job.hwUsed = computeCaps.whisper.cuda ? 'cuda' : 'cpu';

    const env = Object.assign({}, process.env, {
        HF_HOME: cacheDir,
        XDG_CACHE_HOME: cacheDir,
        HF_HUB_DISABLE_XET: '1',
        HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1'
    });

    // 以前の hf-xet で中断された一時ファイルを整理 (標準HTTPS DLへスムーズ切替)
    try {
        const candidateDirs = [
            `models--Systran--faster-whisper-${safeModel}`,
            `models--mobiuslabsgmbh--faster-whisper-${safeModel}`,
            `models--deepdml--faster-whisper-${safeModel}-ct2`
        ];
        for (const dirName of candidateDirs) {
            const blobsDir = path.join(cacheDir, dirName, 'blobs');
            if (fs.existsSync(blobsDir)) {
                for (const f of fs.readdirSync(blobsDir)) {
                    if (/\.[0-9a-f]{8}\.incomplete$/i.test(f)) {
                        try { fs.unlinkSync(path.join(blobsDir, f)); } catch (e) {}
                    }
                }
            }
        }
    } catch (e) {}

    if (computeCaps.whisper.type === 'faster-whisper') {
        const cpuThreads = Math.min(12, Math.max(4, Math.floor(DEFAULT_CPU_CORES * 0.75)));
        const device = computeCaps.whisper.cuda ? 'cuda' : 'cpu';
        const computeType = computeCaps.whisper.cuda ? 'int8_float16' : 'int8';
        const pyCode = [
            'import sys, subprocess, numpy as np',
            'from faster_whisper import WhisperModel',
            'try:',
            '    from faster_whisper import BatchedInferencePipeline',
            'except Exception:',
            '    BatchedInferencePipeline = None',
            'audio_path, out_vtt, lang, model_name, cache_dir, ff_bin, dev, ctype, threads = sys.argv[1:10]',
            'print("STAGE decoding_audio", flush=True)',
            'ff = subprocess.run([ff_bin, "-v", "error", "-i", audio_path, "-vn", "-ar", "16000", "-ac", "1", "-f", "f32le", "pipe:1"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)',
            'if ff.returncode != 0 or len(ff.stdout) < 64:',
            '    raise RuntimeError("ffmpeg audio decode failed: " + ff.stderr.decode("utf-8", "ignore")[-200:])',
            'audio = np.frombuffer(ff.stdout, dtype=np.float32)',
            'dur = len(audio) / 16000.0',
            'print(f"DURATION {dur:.1f}", flush=True)',
            'print(f"STAGE loading_model {model_name} ({dev}/{ctype})", flush=True)',
            'def _load_fw(mname, d, ct):',
            '    try:',
            '        return WhisperModel(mname, device=d, compute_type=ct, cpu_threads=int(threads), download_root=cache_dir)',
            '    except ValueError:',
            '        if mname in ("large-v3-turbo", "turbo"):',
            '            return WhisperModel("deepdml/faster-whisper-large-v3-turbo-ct2", device=d, compute_type=ct, cpu_threads=int(threads), download_root=cache_dir)',
            '        raise',
            'used_dev = dev',
            'try:',
            '    m = _load_fw(model_name, dev, ctype)',
            'except Exception:',
            '    if dev == "cuda":',
            '        try:',
            '            m = _load_fw(model_name, "cuda", "float16")',
            '        except Exception:',
            '            print("STAGE fallback_cpu", flush=True)',
            '            used_dev = "cpu"',
            '            m = _load_fw(model_name, "cpu", "int8")',
            '    else:',
            '        raise',
            'print("STAGE transcribing", flush=True)',
            'lang_arg = None if (not lang or lang == "auto") else lang',
            'batch_sz = 16 if used_dev == "cuda" else 8',
            'vad_opts = dict(min_silence_duration_ms=350, speech_pad_ms=150)',
            'segs = None',
            'info = None',
            'if BatchedInferencePipeline is not None:',
            '    try:',
            '        bp = BatchedInferencePipeline(model=m)',
            '        segs, info = bp.transcribe(audio, language=lang_arg, batch_size=batch_sz, beam_size=1, best_of=1, vad_filter=True, vad_parameters=vad_opts, condition_on_previous_text=False)',
            '    except Exception:',
            '        segs = None',
            'if segs is None:',
            '    try:',
            '        segs, info = m.transcribe(audio, language=lang_arg, beam_size=1, best_of=1, vad_filter=True, vad_parameters=vad_opts, hallucination_silence_threshold=1.5, condition_on_previous_text=False)',
            '    except TypeError:',
            '        segs, info = m.transcribe(audio, language=lang_arg, beam_size=1, vad_filter=True, condition_on_previous_text=False)',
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
            const proc = spawn(computeCaps.whisper.cmd, [
                '-u', '-c', pyCode,
                inputPath, outVtt, safeLang, safeModel, cacheDir, computeCaps.ffmpegPath, device, computeType, String(cpuThreads)
            ], { env, windowsHide: true });
            job._proc = proc;
            let errTxt = '';
            proc.stdout.on('data', d => {
                for (const line of d.toString().split(/\r?\n/)) {
                    if (!line.trim()) continue;
                    pushJobLog(job, line);
                    const sm = line.match(/^STAGE\s+(.+)/);
                    if (sm) {
                        job.stage = sm[1].trim();
                        if (job.stage === 'decoding_audio') job.stageDetail = '音声を解析・デコード中...';
                        else if (job.stage.startsWith('loading_model')) job.stageDetail = `モデル読込・初回DL中 (${safeModel})...`;
                        else if (job.stage === 'transcribing') job.stageDetail = '最初の音声区間を解析中...';
                        if (job.stage === 'fallback_cpu') job.hwUsed = 'cpu';
                    }
                    const dm = line.match(/^DURATION\s+([\d.]+)/);
                    if (dm) job.durationSec = parseFloat(dm[1]) || 0;
                    const pm = line.match(/^PROGRESS\s+([\d.]+)\s+(\d+)(?:\s+(.*))?/);
                    if (pm) {
                        job.progressSec = parseFloat(pm[1]) || 0;
                        job.cuesCount = parseInt(pm[2], 10) || job.cuesCount;
                        if (pm[3]) job.lastCueText = pm[3].trim();
                        job.stageDetail = '';
                        job.stageProgress = 0;
                        if (job.durationSec > 0) {
                            job.progress = Math.min(99, Math.round((job.progressSec / job.durationSec) * 100));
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
                    if (dlM) {
                        const dlPct = Math.min(100, parseInt(dlM[1], 10) || 0);
                        const spd = dlM[3] ? ` · ${dlM[3]}` : '';
                        job.stageProgress = dlPct;
                        job.stageDetail = `初回モデルDL中 (${safeModel}: ${dlPct}% · ${dlM[2]}${spd})`;
                        continue;
                    }
                    errTxt = (errTxt + '\n' + t).slice(-600);
                    pushJobLog(job, t);
                }
            });
            proc.on('error', err => { if (job._proc === proc) job._proc = null; reject(err); });
            proc.on('close', code => {
                if (job._proc === proc) job._proc = null;
                if (job.cancelled) return reject(new Error('Job cancelled'));
                if (code === 0 && fs.existsSync(outVtt)) return resolve();
                reject(new Error(`faster-whisper exit ${code}: ${errTxt}`));
            });
        });
    } else {
        await new Promise((resolve, reject) => {
            const proc = spawn(computeCaps.whisper.cmd, [
                inputPath, '--language', safeLang, '--model', safeModel, '--output_format', 'vtt', '--output_dir', outDir
            ], { env, windowsHide: true });
            job._proc = proc;
            let errTxt = '';
            proc.stderr.on('data', d => { errTxt = (errTxt + d.toString()).slice(-500); pushJobLog(job, d.toString()); });
            proc.on('error', err => { if (job._proc === proc) job._proc = null; reject(err); });
            proc.on('close', code => {
                if (job._proc === proc) job._proc = null;
                if (job.cancelled) return reject(new Error('Job cancelled'));
                const base = path.basename(inputPath, path.extname(inputPath)) + '.vtt';
                const gen = path.join(outDir, base);
                if (code === 0 && fs.existsSync(gen)) {
                    try { fs.renameSync(gen, outVtt); } catch (e) {}
                    return resolve();
                }
                reject(new Error(`whisper cli exit ${code}: ${errTxt}`));
            });
        });
    }

    job.progress = 100;
    if (job.durationSec > 0) job.progressSec = job.durationSec;
    job.stage = 'done';
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
    job.outputFiles = [{ relPath: outVttName, size: fs.statSync(outVtt).size }];
}

function startRemoteWhisperInstall() {
    if (whisperInstallState.running) return whisperInstallState;
    if (!computeCaps.pythonBaseCmd) {
        whisperInstallState.status = 'error';
        whisperInstallState.message = '拡張ROMサーバーに Python 3 が見つかりません';
        return whisperInstallState;
    }
    whisperInstallState.running = true;
    whisperInstallState.status = 'installing';
    whisperInstallState.message = '仮想環境を作成して faster-whisper を導入中...';
    whisperInstallState.logs = [];
    const pushLog = (s) => {
        for (const l of String(s || '').split(/\r?\n/)) {
            if (!l.trim()) continue;
            whisperInstallState.logs.push(l.trim().slice(-200));
            if (whisperInstallState.logs.length > 40) whisperInstallState.logs.shift();
        }
    };

    (async () => {
        try {
            const venvDir = path.join(ROOT_DIR, '_whisper-venv');
            const isWin = process.platform === 'win32';
            const venvPy = isWin ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python');
            if (!fs.existsSync(venvPy)) {
                pushLog('Creating venv at ' + venvDir);
                const mk = await runExec(computeCaps.pythonBaseCmd, ['-m', 'venv', venvDir], 120000);
                pushLog(mk.stdout + '\n' + mk.stderr);
                if (!mk.ok) throw new Error('venv creation failed');
            }
            pushLog('Installing faster-whisper...');
            await new Promise((resolve, reject) => {
                const p = spawn(venvPy, ['-m', 'pip', 'install', '--upgrade', 'pip', 'faster-whisper'], { windowsHide: true });
                p.stdout.on('data', d => pushLog(d.toString()));
                p.stderr.on('data', d => pushLog(d.toString()));
                p.on('error', reject);
                p.on('close', c => c === 0 ? resolve() : reject(new Error(`pip install exit ${c}`)));
            });
            await probeComputeCapabilities();
            whisperInstallState.status = computeCaps.whisper.available ? 'done' : 'error';
            whisperInstallState.message = computeCaps.whisper.available
                ? `導入完了 (${computeCaps.whisper.cuda ? 'CUDA GPU対応' : 'CPU対応'})`
                : '導入後に faster-whisper の読み込みを確認できませんでした';
        } catch (err) {
            whisperInstallState.status = 'error';
            whisperInstallState.message = err.message || '導入に失敗しました';
            pushLog('ERROR: ' + whisperInstallState.message);
        } finally {
            whisperInstallState.running = false;
        }
    })();

    return whisperInstallState;
}

// 古い完了済みジョブ履歴と孤立 _work フォルダを定期掃除 (6時間経過)
setInterval(() => {
    const now = Date.now();
    for (const [jid, job] of computeJobs.entries()) {
        if (job.status !== 'running' && job.finishedAt && (now - new Date(job.finishedAt).getTime()) > 6 * 3600 * 1000) {
            try { fs.rmSync(path.join(WORK_ROOT, jid), { recursive: true, force: true }); } catch (e) {}
            computeJobs.delete(jid);
        }
    }
}, 30 * 60 * 1000).unref();

const authFailByIp = new Map(); // ip -> { count, resetAt, bannedUntil }
function getRemoteClientIp(req) {
    const rawRem = String((req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/i, '');
    if (rawRem === '127.0.0.1' || rawRem === '::1') {
        const xff = String(req.headers['x-forwarded-for'] || '').trim();
        if (xff) return xff.split(',').pop().trim().replace(/^::ffff:/i, '');
    }
    return rawRem;
}
setInterval(() => {
    const now = Date.now();
    for (const [ip, rec] of authFailByIp.entries()) {
        if (now > rec.resetAt && now > (rec.bannedUntil || 0)) authFailByIp.delete(ip);
    }
}, 5 * 60 * 1000).unref();

const server = http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const rawUrl = String(req.url || '');
    if (rawUrl.length > 2048 || rawUrl.includes('\0')) {
        return sendJson(res, 400, { error: 'Bad Request' });
    }
    let urlObj;
    try {
        urlObj = new URL(rawUrl, 'http://localhost');
    } catch (e) {
        return sendJson(res, 400, { error: 'Malformed URL' });
    }
    const pathname = urlObj.pathname;
    const clientIp = getRemoteClientIp(req);

    // 公開ヘルスチェック以外は必須認証 (Funnel公開URLからの総当たり攻撃・不正アクセスを自動遮断)
    if (pathname === '/' && req.method === 'GET') {
        return sendJson(res, 200, { status: 'ok' });
    }

    const nowMs = Date.now();
    const failRec = authFailByIp.get(clientIp);
    if (failRec && failRec.bannedUntil && nowMs < failRec.bannedUntil) {
        return sendJson(res, 429, { error: 'Too Many Failed Attempts' });
    }

    if (!checkAuth(req)) {
        const nextRec = (failRec && nowMs < failRec.resetAt) ? failRec : { count: 0, resetAt: nowMs + 10 * 60 * 1000, bannedUntil: 0 };
        nextRec.count++;
        if (nextRec.count >= 10) {
            nextRec.bannedUntil = nowMs + 30 * 60 * 1000;
            console.warn(`[Security] Banned IP ${clientIp} for 30m after ${nextRec.count} failed auth attempts`);
        }
        if (authFailByIp.size > 5000) {
            const oldest = authFailByIp.keys().next().value;
            if (oldest) authFailByIp.delete(oldest);
        }
        authFailByIp.set(clientIp, nextRec);
        return sendJson(res, 401, { error: 'Unauthorized' });
    }
    if (failRec) authFailByIp.delete(clientIp);

    if (pathname === '/health' && req.method === 'GET') {
        const disk = getDiskStats();
        const rom = getDirStatsSync(ROOT_DIR);
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const memUsedPercent = totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 100) : 0;
        const activeJobs = Array.from(computeJobs.values())
            .filter(j => j.status === 'running')
            .map(j => ({
                jobId: j.jobId,
                type: j.type,
                videoId: j.videoId,
                stage: j.stage,
                currentQuality: j.currentQuality,
                progress: Math.round(j.progress || 0),
                hwUsed: j.hwUsed,
                speed: j.speed,
                startedAt: j.startedAt
            }));
        const caps = ['chunked-upload', 'keep-alive', 'sha256-verify', 'async-commit'];
        if (config.computeEnabled && computeCaps.ffmpegPath) {
            caps.push('compute-transcode', 'compute-ondemand');
        }
        if (config.computeEnabled && computeCaps.whisper.available && computeCaps.ffmpegPath) {
            caps.push('compute-whisper');
        }
        return sendJson(res, 200, {
            ok: true,
            version: 2,
            nodeName: config.nodeName,
            rootDir: ROOT_DIR,
            totalBytes: disk.totalBytes,
            freeBytes: disk.freeBytes,
            usedBytes: disk.usedBytes,
            romUsedBytes: rom.totalSize,
            romFileCount: rom.fileCount,
            platform: process.platform,
            uptimeSec: Math.floor(process.uptime()),
            capabilities: caps,
            compute: {
                enabled: Boolean(config.computeEnabled),
                cpuCores: DEFAULT_CPU_CORES,
                cpuModel: (os.cpus()[0] && os.cpus()[0].model) || '',
                cpuPercent: currentCpuPercent,
                memTotalBytes: totalMem,
                memFreeBytes: freeMem,
                memUsedPercent,
                ffmpeg: Boolean(computeCaps.ffmpegPath),
                ffmpegVersion: computeCaps.ffmpegVersion,
                ffprobe: Boolean(computeCaps.ffprobePath),
                hwEncoders: computeCaps.hwEncoders,
                whisper: {
                    available: Boolean(computeCaps.whisper.available),
                    type: computeCaps.whisper.type,
                    cuda: Boolean(computeCaps.whisper.cuda)
                },
                pythonAvailable: Boolean(computeCaps.pythonBaseCmd),
                whisperInstall: {
                    running: whisperInstallState.running,
                    status: whisperInstallState.status,
                    message: whisperInstallState.message
                },
                maxConcurrentTranscodes: config.maxConcurrentTranscodes,
                maxConcurrentWhisper: config.maxConcurrentWhisper,
                activeJobs
            }
        });
    }

    if (pathname === '/stats' && req.method === 'GET') {
        const videos = [];
        try {
            const entries = fs.readdirSync(ROOT_DIR, { withFileTypes: true });
            for (const ent of entries) {
                if (ent.isDirectory() && !['runtime', 'node_modules', '_chunks', '_work', '_whisper-venv', '_whisper-cache'].includes(ent.name)) {
                    const st = getDirStatsSync(path.join(ROOT_DIR, ent.name));
                    videos.push({ id: ent.name, size: st.totalSize, files: st.fileCount });
                }
            }
        } catch (e) {}
        return sendJson(res, 200, { rootDir: ROOT_DIR, videos, disk: getDiskStats() });
    }

    // ==========================================
    // リモート計算ワーカー API (/compute/*)
    // ==========================================
    if (pathname === '/compute/refresh-caps' && req.method === 'POST') {
        probeComputeCapabilities()
            .then(() => sendJson(res, 200, { ok: true, compute: computeCaps }))
            .catch(err => sendJson(res, 500, { error: err.message }));
        return;
    }

    if (pathname === '/compute/install-whisper' && req.method === 'POST') {
        const st = startRemoteWhisperInstall();
        return sendJson(res, 202, { ok: true, ...st });
    }

    if (pathname === '/compute/install-whisper' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, ...whisperInstallState, whisper: computeCaps.whisper });
    }

    if (pathname === '/compute/jobs' && req.method === 'GET') {
        const list = Array.from(computeJobs.values()).map(serializeJob);
        return sendJson(res, 200, { ok: true, jobs: list });
    }

    if (pathname.startsWith('/compute/jobs/') && req.method === 'GET') {
        const jobId = decodeURIComponent(pathname.slice('/compute/jobs/'.length));
        const job = computeJobs.get(jobId);
        if (!job) return sendJson(res, 404, { error: 'Compute job not found' });
        return sendJson(res, 200, { ok: true, job: serializeJob(job) });
    }

    if (pathname.startsWith('/compute/jobs/') && pathname.endsWith('/cancel') && req.method === 'POST') {
        const jobId = decodeURIComponent(pathname.slice('/compute/jobs/'.length, -'/cancel'.length));
        const job = computeJobs.get(jobId);
        if (!job) return sendJson(res, 404, { error: 'Compute job not found' });
        job.cancelled = true;
        job.status = 'cancelled';
        job.finishedAt = new Date().toISOString();
        killChildTree(job._proc);
        try { fs.rmSync(path.join(WORK_ROOT, jobId), { recursive: true, force: true }); } catch (e) {}
        return sendJson(res, 200, { ok: true, cancelled: true, jobId });
    }

    if (pathname.startsWith('/compute/jobs/') && req.method === 'DELETE') {
        const jobId = decodeURIComponent(pathname.slice('/compute/jobs/'.length));
        const job = computeJobs.get(jobId);
        if (job && job.status === 'running') {
            job.cancelled = true;
            killChildTree(job._proc);
        }
        computeJobs.delete(jobId);
        const wDir = safeResolvePath(`_work/${jobId}`);
        if (wDir && fs.existsSync(wDir)) {
            try { fs.rmSync(wDir, { recursive: true, force: true }); } catch (e) {}
        }
        return sendJson(res, 200, { ok: true, cleaned: true, jobId });
    }

    if (pathname === '/compute/transcode' && req.method === 'POST') {
        if (!config.computeEnabled || !computeCaps.ffmpegPath) {
            return sendJson(res, 503, { error: 'Remote FFmpeg transcoding is unavailable on this node' });
        }
        const runningTc = Array.from(computeJobs.values()).filter(j => j.type === 'transcode' && j.status === 'running').length;
        if (runningTc >= config.maxConcurrentTranscodes) {
            return sendJson(res, 429, { error: 'ROM node transcode slots full', running: runningTc, max: config.maxConcurrentTranscodes });
        }
        readJsonBody(req).then(payload => {
            const jobId = String(payload.jobId || `tc_${payload.videoId || 'v'}_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '');
            const job = {
                jobId,
                type: 'transcode',
                videoId: String(payload.videoId || ''),
                status: 'running',
                stage: 'starting',
                progress: 0,
                currentQuality: null,
                qualityProgress: {},
                hwUsed: resolveRemoteHwMode(payload.hwAccel || 'auto'),
                speed: '',
                storeOutputInRom: Boolean(payload.storeOutputInRom),
                outputRelPrefix: '',
                outputFiles: [],
                error: null,
                cancelled: false,
                _proc: null,
                logs: [],
                startedAt: new Date().toISOString(),
                finishedAt: null
            };
            computeJobs.set(jobId, job);
            executeRemoteTranscodeJob(job, payload).catch(err => {
                if (!job.cancelled) {
                    job.status = 'error';
                    job.error = err.message || 'Remote transcode failed';
                    job.finishedAt = new Date().toISOString();
                    pushJobLog(job, `ERROR: ${job.error}`);
                }
            });
            return sendJson(res, 202, { ok: true, job: serializeJob(job) });
        }).catch(err => sendJson(res, 400, { error: err.message }));
        return;
    }

    if (pathname === '/compute/ondemand-window' && req.method === 'POST') {
        if (!config.computeEnabled || !computeCaps.ffmpegPath) {
            return sendJson(res, 503, { error: 'Remote FFmpeg is unavailable on this node' });
        }
        readJsonBody(req)
            .then(payload => executeRemoteOndemandWindow(payload))
            .then(result => sendJson(res, 200, result))
            .catch(err => sendJson(res, 500, { ok: false, error: err.message }));
        return;
    }

    if (pathname === '/compute/whisper' && req.method === 'POST') {
        if (!config.computeEnabled || !computeCaps.whisper.available || !computeCaps.ffmpegPath) {
            return sendJson(res, 503, { error: 'Remote Whisper is unavailable on this node' });
        }
        const runningWh = Array.from(computeJobs.values()).filter(j => j.type === 'whisper' && j.status === 'running').length;
        if (runningWh >= config.maxConcurrentWhisper) {
            return sendJson(res, 429, { error: 'ROM node Whisper slots full', running: runningWh, max: config.maxConcurrentWhisper });
        }
        readJsonBody(req).then(payload => {
            const jobId = String(payload.jobId || `wh_${payload.videoId || 'v'}_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '');
            const job = {
                jobId,
                type: 'whisper',
                videoId: String(payload.videoId || ''),
                status: 'running',
                stage: 'starting',
                stageDetail: '起動中...',
                progress: 0,
                progressSec: 0,
                durationSec: 0,
                cuesCount: 0,
                hwUsed: computeCaps.whisper.cuda ? 'cuda' : 'cpu',
                outputRelPrefix: '',
                outputRelPath: '',
                outputFiles: [],
                error: null,
                cancelled: false,
                _proc: null,
                logs: [],
                startedAt: new Date().toISOString(),
                finishedAt: null
            };
            computeJobs.set(jobId, job);
            executeRemoteWhisperJob(job, payload).catch(err => {
                if (!job.cancelled) {
                    job.status = 'error';
                    job.error = err.message || 'Remote whisper failed';
                    job.finishedAt = new Date().toISOString();
                    pushJobLog(job, `ERROR: ${job.error}`);
                }
            });
            return sendJson(res, 202, { ok: true, job: serializeJob(job) });
        }).catch(err => sendJson(res, 400, { error: err.message }));
        return;
    }

    // /list/:videoId -> 動画フォルダ配下の全ファイル一覧
    if (pathname.startsWith('/list/') && req.method === 'GET') {
        const vidRel = pathname.slice('/list/'.length);
        const dirPath = safeResolvePath(vidRel);
        if (!dirPath || !fs.existsSync(dirPath)) {
            return sendJson(res, 404, { error: 'Not found', files: [] });
        }
        const files = listFilesRecursive(dirPath, dirPath);
        return sendJson(res, 200, { id: vidRel, files });
    }

    // /checksum/:videoId/... -> ファイルの SHA-256 + サイズ検証
    if (pathname.startsWith('/checksum/') && req.method === 'GET') {
        const rel = pathname.slice('/checksum/'.length);
        const targetPath = safeResolvePath(rel);
        if (!targetPath || !fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
            return sendJson(res, 404, { error: 'File not found' });
        }
        computeFileSha256(targetPath)
            .then(sha256 => sendJson(res, 200, { ok: true, path: rel, size: fs.statSync(targetPath).size, sha256 }))
            .catch(err => sendJson(res, 500, { error: err.message }));
        return;
    }

    // /files/:videoId/... -> ファイル保存・取得 (Range対応)・削除
    if (pathname.startsWith('/files/')) {
        const rel = pathname.slice('/files/'.length);
        const isWriteOp = req.method === 'PUT' || req.method === 'DELETE';
        const targetPath = safeResolvePath(rel, { allowRoot: false, forWrite: req.method === 'PUT' });
        if (!targetPath) return sendJson(res, 400, { error: 'Invalid or forbidden path' });

        if (req.method === 'PUT') {
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            const tmpPath = `${targetPath}.uploading_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
            const ws = fs.createWriteStream(tmpPath, { highWaterMark: 512 * 1024 });
            const hash = crypto.createHash('sha256');
            let received = 0;
            req.on('data', chunk => { received += chunk.length; hash.update(chunk); });
            req.pipe(ws);
            ws.on('finish', () => {
                try {
                    const expectedSha = String(req.headers['x-content-sha256'] || '').trim().toLowerCase();
                    const actualSha = hash.digest('hex');
                    if (expectedSha && expectedSha !== actualSha) {
                        try { fs.unlinkSync(tmpPath); } catch (e) {}
                        return sendJson(res, 422, { error: 'SHA-256 checksum mismatch', expectedSha, actualSha });
                    }
                    fs.renameSync(tmpPath, targetPath);
                    const finalSize = fs.statSync(targetPath).size;
                    sendJson(res, 200, { ok: true, path: rel, size: finalSize, received, sha256: actualSha });
                } catch (err) {
                    sendJson(res, 500, { error: 'Write failed' });
                }
            });
            ws.on('error', () => {
                try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e) {}
                sendJson(res, 500, { error: 'Write stream error' });
            });
            return;
        }

        if (req.method === 'DELETE') {
            if (targetPath === ROOT_DIR || targetPath === WORK_ROOT) {
                return sendJson(res, 403, { error: 'Cannot delete root directory' });
            }
            if (!fs.existsSync(targetPath)) return sendJson(res, 200, { ok: true, deleted: false });
            try {
                fs.rmSync(targetPath, { recursive: true, force: true });
                return sendJson(res, 200, { ok: true, deleted: true });
            } catch (e) {
                return sendJson(res, 500, { error: 'Delete failed' });
            }
        }

        if (req.method === 'GET' || req.method === 'HEAD') {
            if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
                return sendJson(res, 404, { error: 'File not found' });
            }
            const stat = fs.statSync(targetPath);
            const ext = path.extname(targetPath).toLowerCase();
            const contentType = MIME_MAP[ext] || 'application/octet-stream';
            const total = stat.size;
            const rangeHeader = req.headers.range;

            if (rangeHeader) {
                const m = rangeHeader.match(/bytes=(\d*)-(\d*)/);
                if (m) {
                    const start = m[1] ? parseInt(m[1], 10) : 0;
                    const end = m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
                    if (start >= total || end < start) {
                        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
                        return res.end();
                    }
                    res.writeHead(206, {
                        'Content-Range': `bytes ${start}-${end}/${total}`,
                        'Accept-Ranges': 'bytes',
                        'Content-Length': (end - start) + 1,
                        'Content-Type': contentType
                    });
                    if (req.method === 'HEAD') return res.end();
                    return fs.createReadStream(targetPath, { start, end, highWaterMark: 512 * 1024 }).pipe(res);
                }
            }

            res.writeHead(200, {
                'Accept-Ranges': 'bytes',
                'Content-Length': total,
                'Content-Type': contentType
            });
            if (req.method === 'HEAD') return res.end();
            return fs.createReadStream(targetPath, { highWaterMark: 512 * 1024 }).pipe(res);
        }
    }

    // 並列チャンクアップロード受信 (/chunk-upload/:videoId/:uploadId/:partIdx)
    if (pathname.startsWith('/chunk-upload/') && req.method === 'PUT') {
        const parts = pathname.slice('/chunk-upload/'.length).split('/');
        if (parts.length !== 3) return sendJson(res, 400, { error: 'Invalid chunk path' });
        const decoded = parts.map(safeDecodeURIComponent);
        if (decoded.some(x => x === null)) return sendJson(res, 400, { error: 'Malformed URI component' });
        const [videoId, uploadId, partIdx] = decoded;
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(videoId) || !/^[a-zA-Z0-9_-]{1,80}$/.test(uploadId)) {
            return sendJson(res, 400, { error: 'Invalid chunk identifiers' });
        }
        if (!/^\d{1,4}$/.test(partIdx) || parseInt(partIdx, 10) > 2500) {
            return sendJson(res, 400, { error: 'Invalid part index' });
        }
        const partDir = safeResolvePath(`_chunks/${videoId}_${uploadId}`);
        if (!partDir) return sendJson(res, 400, { error: 'Invalid chunk dir' });
        fs.mkdirSync(partDir, { recursive: true });
        const partFile = path.join(partDir, `part_${partIdx}`);
        const ws = fs.createWriteStream(partFile, { highWaterMark: 512 * 1024 });
        req.pipe(ws);
        ws.on('finish', () => sendJson(res, 200, { ok: true, partIdx: parseInt(partIdx, 10) }));
        ws.on('error', () => sendJson(res, 500, { error: 'Chunk write failed' }));
        return;
    }

    // 並列チャンク結合 (/chunk-commit/:videoId/:uploadId)
    if (pathname.startsWith('/chunk-commit/') && req.method === 'POST') {
        const parts = pathname.slice('/chunk-commit/'.length).split('/');
        if (parts.length !== 2) return sendJson(res, 400, { error: 'Invalid commit path' });
        const decoded = parts.map(safeDecodeURIComponent);
        if (decoded.some(x => x === null)) return sendJson(res, 400, { error: 'Malformed URI component' });
        const [videoId, uploadId] = decoded;
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(videoId) || !/^[a-zA-Z0-9_-]{1,80}$/.test(uploadId)) {
            return sendJson(res, 400, { error: 'Invalid commit identifiers' });
        }
        readJsonBody(req, 1024 * 1024).then(async (payload) => {
            try {
                const relPath = String(payload.relPath || '').replace(/^\/+/, '');
                const totalParts = parseInt(payload.totalParts, 10);
                const expectedSha = String(payload.expectedSha256 || '').trim().toLowerCase();
                const targetPath = safeResolvePath(`${videoId}/${relPath}`, { allowRoot: false, forWrite: true });
                const partDir = safeResolvePath(`_chunks/${videoId}_${uploadId}`);
                if (!targetPath || !partDir || !totalParts || totalParts <= 0 || totalParts > 2500) {
                    return sendJson(res, 400, { error: 'Invalid commit parameters' });
                }
                fs.mkdirSync(path.dirname(targetPath), { recursive: true });
                const tmpDest = `${targetPath}.combining_${Date.now()}`;
                const hash = crypto.createHash('sha256');
                await new Promise((resolve, reject) => {
                    const ws = fs.createWriteStream(tmpDest, { highWaterMark: 512 * 1024 });
                    ws.on('error', reject);
                    ws.on('finish', resolve);
                    (async () => {
                        try {
                            for (let i = 0; i < totalParts; i++) {
                                const pf = path.join(partDir, `part_${i}`);
                                await new Promise((resP, rejP) => {
                                    const rs = fs.createReadStream(pf, { highWaterMark: 512 * 1024 });
                                    rs.on('data', chunk => {
                                        hash.update(chunk);
                                        if (!ws.write(chunk)) {
                                            rs.pause();
                                            ws.once('drain', () => rs.resume());
                                        }
                                    });
                                    rs.on('end', resP);
                                    rs.on('error', rejP);
                                });
                            }
                            ws.end();
                        } catch (err) { ws.destroy(err); }
                    })();
                });
                const actualSha = hash.digest('hex');
                if (expectedSha && expectedSha !== actualSha) {
                    try { fs.unlinkSync(tmpDest); } catch (e) {}
                    return sendJson(res, 422, { error: 'SHA-256 mismatch on commit', expectedSha, actualSha });
                }
                fs.renameSync(tmpDest, targetPath);
                try { fs.rmSync(partDir, { recursive: true, force: true }); } catch (e) {}
                return sendJson(res, 200, { ok: true, size: fs.statSync(targetPath).size, sha256: actualSha });
            } catch (err) {
                return sendJson(res, 500, { error: 'Commit failed' });
            }
        }).catch(err => sendJson(res, 400, { error: err.message }));
        return;
    }

    return sendJson(res, 404, { error: 'Endpoint not found' });
});

server.keepAliveTimeout = 60000;
server.requestTimeout = 0;
server.headersTimeout = 30000;
server.maxHeadersCount = 50;

probeComputeCapabilities().finally(() => {
    server.listen(config.port, config.host, () => {
        console.log(`[StreamCast ROM & Compute Node v2] Listening on http://${config.host}:${config.port}`);
        console.log(`[StreamCast ROM & Compute Node v2] Storage Root: ${ROOT_DIR}`);
        console.log(`[StreamCast ROM & Compute Node v2] Compute: enabled=${config.computeEnabled}, maxTC=${config.maxConcurrentTranscodes}, maxWhisper=${config.maxConcurrentWhisper}`);
    });
});
