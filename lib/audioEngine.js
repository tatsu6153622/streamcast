/**
 * StreamCast Multi-Codec Audiophile Audio Engine
 * - Probes source audio (Dolby Atmos / E-AC-3 JOC, AC-3, TrueHD, DTS, FLAC, ALAC, Opus, AAC, PCM)
 * - Generates & caches multi-tier / multi-codec audio streams on-demand with single-flight dedup:
 *     atmos      : Dolby Atmos / E-AC-3 (5.1ch passthrough or 640k/384k E-AC-3 in MP4)
 *     lossless   : FLAC (24-bit/source sample rate up to 96kHz)
 *     alac       : ALAC in M4A (Apple/Safari lossless)
 *     opus_hi    : Opus 256kbps in WebM (transparent modern codec)
 *     aac_hi     : AAC-LC 320kbps in M4A (universal high-bitrate)
 *     standard   : AAC-LC 192kbps in M4A (balanced default)
 *     saver      : Opus 96kbps in WebM (low-bandwidth high-clarity)
 *     saver_aac  : AAC-LC 96kbps in M4A (low-bandwidth universal fallback)
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const TIER_DEFS = {
    atmos: {
        id: 'atmos',
        label: '空間オーディオ (Dolby Atmos / E-AC-3)',
        shortLabel: 'Atmos / E-AC-3',
        codec: 'eac3',
        ext: 'mp4',
        mime: 'audio/mp4',
        bitrateKbps: 640,
        minBand: 'high',
        order: 1
    },
    lossless: {
        id: 'lossless',
        label: 'ロスレス (FLAC)',
        shortLabel: 'FLAC ロスレス',
        codec: 'flac',
        ext: 'flac',
        mime: 'audio/flac',
        bitrateKbps: 1411,
        minBand: 'high',
        order: 2
    },
    alac: {
        id: 'alac',
        label: 'ロスレス (ALAC)',
        shortLabel: 'ALAC ロスレス',
        codec: 'alac',
        ext: 'm4a',
        mime: 'audio/mp4',
        bitrateKbps: 1411,
        minBand: 'high',
        order: 3
    },
    opus_hi: {
        id: 'opus_hi',
        label: '高音質 (Opus 256kbps)',
        shortLabel: 'Opus 256k',
        codec: 'opus',
        ext: 'webm',
        mime: 'audio/webm',
        bitrateKbps: 256,
        minBand: 'medium',
        order: 4
    },
    aac_hi: {
        id: 'aac_hi',
        label: '高音質 (AAC 320kbps)',
        shortLabel: 'AAC 320k',
        codec: 'aac',
        ext: 'm4a',
        mime: 'audio/mp4',
        bitrateKbps: 320,
        minBand: 'medium',
        order: 5
    },
    standard: {
        id: 'standard',
        label: '標準 (AAC 192kbps)',
        shortLabel: 'AAC 192k',
        codec: 'aac',
        ext: 'm4a',
        mime: 'audio/mp4',
        bitrateKbps: 192,
        minBand: 'normal',
        order: 6
    },
    saver: {
        id: 'saver',
        label: '低速回線・データ節約 (Opus 96kbps)',
        shortLabel: 'Opus 96k',
        codec: 'opus',
        ext: 'webm',
        mime: 'audio/webm',
        bitrateKbps: 96,
        minBand: 'low',
        order: 7
    },
    saver_aac: {
        id: 'saver_aac',
        label: '低速回線・データ節約 (AAC 96kbps)',
        shortLabel: 'AAC 96k',
        codec: 'aac',
        ext: 'm4a',
        mime: 'audio/mp4',
        bitrateKbps: 96,
        minBand: 'low',
        order: 8
    }
};

const HLS_AUDIO_TIERS = new Set(['standard', 'aac_hi', 'saver_aac', 'atmos', 'alac']);
const AUDIO_HLS_SEG_SEC = 6;
const AUDIO_HLS_WINDOW_SEGS = 10; // 60 seconds per on-demand audio window

function createAudioEngine({ rootDir, resolveInside, ensureOriginalMp4 }) {
    const uploadsRoot = path.join(rootDir, 'uploads');
    const metaCache = new Map(); // videoId -> { meta, ts }
    const inflightJobs = new Map(); // `${videoId}:${tierId}` -> Promise<string>
    const inflightHlsJobs = new Map(); // `${videoId}:${tierId}:${windowKey}` -> Promise<void>
    let availableEncoders = null;
    let encoderProbePromise = null;

    function probeEncoders() {
        if (availableEncoders) return Promise.resolve(availableEncoders);
        if (encoderProbePromise) return encoderProbePromise;
        encoderProbePromise = new Promise((resolve) => {
            execFile('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 6000 }, (err, stdout) => {
                const set = new Set(['aac', 'flac', 'alac', 'eac3', 'ac3', 'libopus']);
                if (!err && stdout) {
                    const found = new Set();
                    for (const enc of ['aac', 'flac', 'alac', 'eac3', 'ac3', 'libopus', 'opus']) {
                        const re = new RegExp(`\\s${enc}\\s`, 'i');
                        if (re.test(stdout)) found.add(enc);
                    }
                    if (found.size > 0) {
                        availableEncoders = found;
                        return resolve(availableEncoders);
                    }
                }
                availableEncoders = set;
                resolve(availableEncoders);
            });
        });
        return encoderProbePromise;
    }

    function findBestInputSource(videoId) {
        const vDir = resolveInside(uploadsRoot, videoId);
        if (!vDir) return null;
        const candidates = [
            path.join(vDir, 'original.mp4'),
            path.join(vDir, 'audio.m4a'),
            path.join(vDir, 'video', '2160p', '2160p.m3u8'),
            path.join(vDir, 'video', '1440p', '1440p.m3u8'),
            path.join(vDir, 'video', '1080p', '1080p.m3u8'),
            path.join(vDir, 'video', '720p', '720p.m3u8'),
            path.join(vDir, 'video', '480p', '480p.m3u8'),
            path.join(vDir, 'playlist.m3u8')
        ];
        for (const p of candidates) {
            try {
                if (fs.existsSync(p) && fs.statSync(p).size > 256) return p;
            } catch (e) {}
        }
        return null;
    }

    function parseAudioStreamFromProbe(probeJson) {
        const streams = Array.isArray(probeJson && probeJson.streams) ? probeJson.streams : [];
        const audioStreams = streams.filter(s => s && s.codec_type === 'audio');
        if (audioStreams.length === 0) return null;

        // Prefer Atmos / surround / highest channel & sample rate stream
        const scoreStream = (s) => {
            const codec = String(s.codec_name || '').toLowerCase();
            const profile = String(s.profile || '').toLowerCase();
            const ch = Number(s.channels) || 2;
            const sr = Number(s.sample_rate) || 48000;
            let sc = ch * 100 + Math.floor(sr / 1000);
            if (profile.includes('atmos') || profile.includes('joc')) sc += 5000;
            if (codec === 'truehd' || codec === 'eac3' || codec === 'flac' || codec === 'alac') sc += 800;
            return sc;
        };
        audioStreams.sort((a, b) => scoreStream(b) - scoreStream(a));
        const best = audioStreams[0];

        const codec = String(best.codec_name || 'aac').toLowerCase();
        const profile = String(best.profile || '');
        const profileLower = profile.toLowerCase();
        const channels = Math.max(1, Number(best.channels) || 2);
        const channelLayout = String(best.channel_layout || (channels >= 8 ? '7.1' : channels >= 6 ? '5.1' : channels === 1 ? 'mono' : 'stereo'));
        const sampleRate = Number(best.sample_rate) || 48000;
        const bitDepth = Number(best.bits_per_raw_sample || best.bits_per_sample) || (codec === 'flac' || codec === 'alac' || codec === 'truehd' ? 24 : 16);
        const bitrate = Number(best.bit_rate) || 0;
        const sideData = JSON.stringify(best.side_data_list || []).toLowerCase();
        const tags = JSON.stringify(best.tags || {}).toLowerCase();

        const isAtmos = profileLower.includes('atmos')
            || profileLower.includes('joc')
            || sideData.includes('atmos')
            || tags.includes('atmos')
            || (codec === 'truehd' && channels >= 6 && profileLower.includes('mlp'))
            || (codec === 'eac3' && channels >= 6 && (profileLower.includes('atmos') || bitrate >= 448000));
        const isSurround = channels >= 6 || isAtmos;
        const isLosslessSource = ['flac', 'alac', 'truehd', 'wavpack', 'ape'].includes(codec) || codec.startsWith('pcm_');
        const isHiRes = sampleRate > 48000 || bitDepth >= 24;

        let displayCodec = codec.toUpperCase();
        if (isAtmos) displayCodec = 'Dolby Atmos';
        else if (codec === 'eac3') displayCodec = 'Dolby Digital Plus';
        else if (codec === 'ac3') displayCodec = 'Dolby Digital';
        else if (codec === 'truehd') displayCodec = 'Dolby TrueHD';
        else if (codec === 'dts') displayCodec = 'DTS';
        else if (codec === 'flac') displayCodec = 'FLAC';
        else if (codec === 'alac') displayCodec = 'ALAC';
        else if (codec === 'opus') displayCodec = 'Opus';
        else if (codec === 'aac') displayCodec = 'AAC';

        return {
            codec,
            displayCodec,
            profile,
            channels,
            channelLayout,
            sampleRate,
            bitDepth,
            bitrateKbps: bitrate > 0 ? Math.round(bitrate / 1000) : 192,
            isAtmos,
            isSurround,
            isLosslessSource,
            isHiRes,
            trackCount: audioStreams.length
        };
    }

    async function probeVideoAudio(videoId, { allowRemoteFetch = false } = {}) {
        const cached = metaCache.get(videoId);
        if (cached && (Date.now() - cached.ts) < 10 * 60 * 1000) {
            return cached.meta;
        }
        const vDir = resolveInside(uploadsRoot, videoId);
        if (!vDir) return getDefaultAudioMeta();
        const metaPath = path.join(vDir, 'audio_meta.json');
        if (fs.existsSync(metaPath)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                if (parsed && parsed.codec) {
                    metaCache.set(videoId, { meta: parsed, ts: Date.now() });
                    return parsed;
                }
            } catch (e) {}
        }

        let inputPath = findBestInputSource(videoId);
        if (!inputPath && allowRemoteFetch && typeof ensureOriginalMp4 === 'function') {
            try { inputPath = await ensureOriginalMp4(videoId); } catch (e) {}
        }
        if (!inputPath) return getDefaultAudioMeta();

        const probeJson = await new Promise((resolve) => {
            execFile('ffprobe', [
                '-v', 'quiet',
                '-print_format', 'json',
                '-show_streams',
                '-select_streams', 'a',
                inputPath
            ], { timeout: 10000 }, (err, stdout) => {
                if (err || !stdout) return resolve(null);
                try { resolve(JSON.parse(stdout)); } catch (e) { resolve(null); }
            });
        });

        const meta = parseAudioStreamFromProbe(probeJson) || getDefaultAudioMeta();
        metaCache.set(videoId, { meta, ts: Date.now() });
        try {
            if (fs.existsSync(vDir)) {
                fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
            }
        } catch (e) {}
        return meta;
    }

    function getDefaultAudioMeta() {
        return {
            codec: 'aac',
            displayCodec: 'AAC',
            profile: '',
            channels: 2,
            channelLayout: 'stereo',
            sampleRate: 48000,
            bitDepth: 16,
            bitrateKbps: 192,
            isAtmos: false,
            isSurround: false,
            isLosslessSource: false,
            isHiRes: false,
            trackCount: 1
        };
    }

    async function buildAudioTiersForVideo(videoId, durationSec, baseUrl, streamToken, metaOverride = null) {
        const meta = metaOverride || await probeVideoAudio(videoId);
        const encs = await probeEncoders();
        const dur = Math.max(0, Number(durationSec) || 0);
        const stQ = streamToken ? `?st=${encodeURIComponent(streamToken)}` : '';
        const list = [];

        const pushTier = (tierId, overrides = {}) => {
            const def = TIER_DEFS[tierId];
            if (!def) return;
            const bitrateKbps = overrides.bitrateKbps || def.bitrateKbps;
            const channels = overrides.channels || 2;
            const sampleRate = overrides.sampleRate || 48000;
            const estBytes = dur > 0 ? Math.round((bitrateKbps * 1000 / 8) * dur) : 0;
            const urlPath = tierId === 'standard'
                ? `/video/stream/${encodeURIComponent(videoId)}/audio.m4a${stQ}`
                : `/video/stream/${encodeURIComponent(videoId)}/audio_tier/${tierId}.${def.ext}${stQ}`;
            const fullUrl = baseUrl ? `${baseUrl}${urlPath}` : urlPath;
            const hlsSupported = HLS_AUDIO_TIERS.has(tierId);
            const hlsPath = hlsSupported
                ? `/video/stream/${encodeURIComponent(videoId)}/audio_hls/${tierId}/audio.m3u8${stQ}`
                : '';
            const fullHlsUrl = hlsPath ? (baseUrl ? `${baseUrl}${hlsPath}` : hlsPath) : '';
            list.push({
                id: def.id,
                label: overrides.label || def.label,
                shortLabel: overrides.shortLabel || def.shortLabel,
                codec: def.codec,
                ext: def.ext,
                mime: def.mime,
                bitrateKbps,
                channels,
                sampleRate,
                bitDepth: overrides.bitDepth || (def.codec === 'flac' || def.codec === 'alac' ? Math.max(16, meta.bitDepth || 16) : 16),
                spatial: Boolean(overrides.spatial),
                lossless: def.codec === 'flac' || def.codec === 'alac',
                lowBandwidth: def.minBand === 'low',
                estSizeBytes: estBytes,
                url: fullUrl,
                hlsSupported,
                hlsUrl: fullHlsUrl,
                filename: `audio_${tierId}.${def.ext}`
            });
        };

        // 1. Dolby Atmos / E-AC-3 空間オーディオ
        if (encs.has('eac3') || meta.codec === 'eac3') {
            const ch = meta.isSurround ? Math.min(6, meta.channels) : 2;
            const br = meta.isAtmos ? Math.max(448, meta.bitrateKbps || 640) : (meta.isSurround ? 640 : 384);
            pushTier('atmos', {
                label: meta.isAtmos
                    ? 'Dolby Atmos (E-AC-3 JOC)'
                    : (meta.isSurround ? 'Dolby Digital Plus 5.1 (E-AC-3)' : '空間オーディオ (E-AC-3 384kbps)'),
                shortLabel: meta.isAtmos ? 'Dolby Atmos' : (meta.isSurround ? 'E-AC-3 5.1' : 'E-AC-3 384k'),
                bitrateKbps: br,
                channels: ch,
                sampleRate: 48000,
                spatial: true
            });
        }

        // 2. ロスレス FLAC
        if (encs.has('flac')) {
            const sr = Math.min(96000, Math.max(44100, meta.sampleRate || 48000));
            const bd = meta.bitDepth >= 24 ? 24 : 16;
            const ch = meta.isSurround ? Math.min(6, meta.channels) : 2;
            const estKbps = Math.round((sr * bd * ch * 0.55) / 1000);
            pushTier('lossless', {
                label: `ロスレス FLAC (${bd}bit/${Math.round(sr / 1000)}kHz${ch >= 6 ? ' 5.1ch' : ''})`,
                shortLabel: `FLAC ${bd}bit/${Math.round(sr / 1000)}kHz`,
                bitrateKbps: Math.max(700, estKbps),
                channels: ch,
                sampleRate: sr,
                bitDepth: bd
            });
        }

        // 3. 高音質 Opus 256kbps
        if (encs.has('libopus') || encs.has('opus')) {
            pushTier('opus_hi', { channels: 2, sampleRate: 48000 });
        }

        // 4. 高音質 AAC 320kbps
        pushTier('aac_hi', { channels: 2, sampleRate: 48000 });

        // 5. 標準 AAC 192kbps (audio.m4a)
        pushTier('standard', { channels: 2, sampleRate: 48000 });

        // 6. 低速回線・データ節約 Opus 96kbps (高明瞭・省通信)
        if (encs.has('libopus') || encs.has('opus')) {
            pushTier('saver', { channels: 2, sampleRate: 48000 });
        }

        // 7. 低速回線・データ節約 AAC 96kbps (汎用フォールバック)
        pushTier('saver_aac', { channels: 2, sampleRate: 48000 });

        // 8. ロスレス ALAC (オプション)
        if (encs.has('alac')) {
            const sr = Math.min(96000, Math.max(44100, meta.sampleRate || 48000));
            pushTier('alac', {
                label: `ロスレス ALAC (${Math.round(sr / 1000)}kHz)`,
                shortLabel: `ALAC ${Math.round(sr / 1000)}kHz`,
                bitrateKbps: Math.round((sr * 16 * 2 * 0.6) / 1000),
                channels: 2,
                sampleRate: sr
            });
        }

        return { meta, tiers: list };
    }

    function selectPreferredTier(tiers, preference = 'auto', { supportsAtmos = false, supportsOpus = true, supportsFlac = true } = {}) {
        const byId = (id) => tiers.find(t => t.id === id) || null;
        const pref = String(preference || 'auto').toLowerCase();
        if (pref === 'atmos' || pref === 'spatial') {
            return byId('atmos') || byId('lossless') || byId('opus_hi') || byId('aac_hi') || byId('standard');
        }
        if (pref === 'lossless' || pref === 'flac') {
            return (supportsFlac ? byId('lossless') : byId('alac')) || byId('aac_hi') || byId('standard');
        }
        if (pref === 'alac') {
            return byId('alac') || byId('lossless') || byId('aac_hi') || byId('standard');
        }
        if (pref === 'high' || pref === 'opus_hi') {
            return (supportsOpus ? byId('opus_hi') : byId('aac_hi')) || byId('aac_hi') || byId('standard');
        }
        if (pref === 'aac_hi') {
            return byId('aac_hi') || byId('standard');
        }
        if (pref === 'saver' || pref === 'low') {
            return byId('saver_aac') || (supportsOpus ? byId('saver') : null) || byId('standard');
        }
        if (pref === 'saver_aac') {
            return byId('saver_aac') || byId('standard');
        }
        if (pref === 'standard') {
            return byId('standard') || tiers[0] || null;
        }
        // auto: Atmos if supported & source is Atmos/surround, else prefer existing standard AAC (avoid heavy background Opus transcode on long videos)
        const atmosTier = byId('atmos');
        if (supportsAtmos && atmosTier && atmosTier.channels >= 6) return atmosTier;
        return byId('standard') || (supportsOpus ? byId('opus_hi') : byId('aac_hi')) || tiers[0] || null;
    }

    async function ensureAudioTierFile(videoId, tierId) {
        const def = TIER_DEFS[tierId];
        if (!def) throw new Error('Invalid audio tier');

        const vDir = resolveInside(uploadsRoot, videoId);
        if (!vDir) throw new Error('Invalid video directory');

        if (tierId === 'standard') {
            const stdPath = path.join(vDir, 'audio.m4a');
            if (fs.existsSync(stdPath) && fs.statSync(stdPath).size > 1000) return { filePath: stdPath, def };
        }

        const tiersDir = path.join(vDir, 'audio_tiers');
        const outPath = path.join(tiersDir, `${tierId}.${def.ext}`);
        if (fs.existsSync(outPath) && fs.statSync(outPath).size > 1000) {
            return { filePath: outPath, def };
        }

        const jobKey = `${videoId}:${tierId}`;
        if (inflightJobs.has(jobKey)) {
            const p = await inflightJobs.get(jobKey);
            return { filePath: p, def };
        }

        const job = (async () => {
            let inputPath = findBestInputSource(videoId);
            if (!inputPath && typeof ensureOriginalMp4 === 'function') {
                try { inputPath = await ensureOriginalMp4(videoId); } catch (e) {}
            }
            if (!inputPath || !fs.existsSync(inputPath)) {
                throw new Error('音声生成用の元ファイルが見つかりません');
            }

            const meta = await probeVideoAudio(videoId);
            const encs = await probeEncoders();
            fs.mkdirSync(tiersDir, { recursive: true });
            const tmpPath = path.join(tiersDir, `${tierId}.tmp.${Date.now()}.${def.ext}`);

            const args = ['-y', '-v', 'error', '-threads', '2'];
            if (inputPath.endsWith('.m3u8')) {
                args.push('-allowed_extensions', 'ALL');
            }
            args.push('-i', inputPath, '-vn', '-sn', '-dn');

            if (tierId === 'atmos') {
                if (meta.codec === 'eac3' && inputPath.endsWith('.mp4')) {
                    // Preserve Dolby Atmos E-AC-3 JOC metadata losslessly!
                    args.push('-c:a', 'copy', '-movflags', '+faststart');
                } else if (encs.has('eac3')) {
                    const ch = meta.isSurround ? '6' : '2';
                    const br = meta.isSurround ? '640k' : '384k';
                    args.push('-c:a', 'eac3', '-b:a', br, '-ac', ch, '-ar', '48000', '-movflags', '+faststart');
                } else {
                    args.push('-c:a', 'aac', '-b:a', '320k', '-ac', '2', '-ar', '48000', '-movflags', '+faststart');
                }
            } else if (tierId === 'lossless') {
                const sr = Math.min(96000, Math.max(44100, meta.sampleRate || 48000));
                const ch = meta.isSurround ? String(Math.min(6, meta.channels)) : '2';
                const sampleFmt = meta.bitDepth >= 24 ? 's32' : 's16';
                args.push('-c:a', 'flac', '-compression_level', '5', '-sample_fmt', sampleFmt, '-ar', String(sr), '-ac', ch);
            } else if (tierId === 'alac') {
                const sr = Math.min(96000, Math.max(44100, meta.sampleRate || 48000));
                args.push('-c:a', 'alac', '-ar', String(sr), '-ac', '2', '-movflags', '+faststart');
            } else if (tierId === 'opus_hi') {
                const opusEnc = encs.has('libopus') ? 'libopus' : 'opus';
                args.push('-c:a', opusEnc, '-b:a', '256k', '-vbr', 'on', '-application', 'audio', '-ar', '48000', '-ac', '2', '-f', 'webm');
            } else if (tierId === 'aac_hi') {
                args.push('-c:a', 'aac', '-b:a', '320k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart');
            } else if (tierId === 'saver') {
                const opusEnc = encs.has('libopus') ? 'libopus' : 'opus';
                args.push('-c:a', opusEnc, '-b:a', '96k', '-vbr', 'on', '-application', 'audio', '-ar', '48000', '-ac', '2', '-f', 'webm');
            } else if (tierId === 'saver_aac') {
                args.push('-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart');
            } else {
                args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart');
            }

            args.push(tmpPath);

            await new Promise((resolve, reject) => {
                const p = spawn('ffmpeg', args);
                let errBuf = '';
                p.stderr.on('data', (d) => { errBuf = (errBuf + d.toString()).slice(-800); });
                p.on('error', reject);
                p.on('close', (code) => {
                    if (code === 0 && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 512) {
                        resolve();
                    } else {
                        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e) {}
                        reject(new Error(`ffmpeg audio tier (${tierId}) failed: ${errBuf || 'code ' + code}`));
                    }
                });
            });

            try {
                if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
                fs.renameSync(tmpPath, outPath);
            } catch (e) {
                try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
                throw e;
            }
            return outPath;
        })();

        inflightJobs.set(jobKey, job);
        try {
            const finalPath = await job;
            return { filePath: finalPath, def };
        } finally {
            inflightJobs.delete(jobKey);
        }
    }

    // =========================================================================
    // 音楽モード用 音声専用 HLS (fMP4 init.mp4 + seg_N.m4s オンデマンド分割配信)
    // =========================================================================
    function getAudioHlsDir(videoId, tierId) {
        const vDir = resolveInside(uploadsRoot, videoId);
        if (!vDir) return null;
        return path.join(vDir, 'audio_hls', tierId);
    }

    const FULL_COPY_MAX_BYTES = 50 * 1024 * 1024; // 50MB以下かつ10分以下の通常楽曲のみ一括コピー
    const FULL_COPY_MAX_SEC = 600;

    function canStreamCopyForAudioHls(videoId, tierId, meta, durationSec = 0) {
        const vDir = resolveInside(uploadsRoot, videoId);
        if (!vDir) return null;
        if (tierId === 'standard') {
            const stdPath = path.join(vDir, 'audio.m4a');
            try {
                if (fs.existsSync(stdPath)) {
                    const sz = fs.statSync(stdPath).size;
                    if (sz > 2000) {
                        const allowFull = sz <= FULL_COPY_MAX_BYTES && (durationSec <= 0 || durationSec <= FULL_COPY_MAX_SEC);
                        return { path: stdPath, allowFull };
                    }
                }
            } catch (e) {}
        }
        if (tierId === 'atmos' && meta && meta.codec === 'eac3') {
            const origPath = path.join(vDir, 'original.mp4');
            try {
                if (fs.existsSync(origPath)) {
                    const sz = fs.statSync(origPath).size;
                    if (sz > 2000) {
                        // 15GB 等の大容量 MP4 は全尺走査すると数十秒かかるため常に 60 秒ウィンドウ単位の高速ストリームコピーにする
                        const allowFull = sz <= FULL_COPY_MAX_BYTES && (durationSec > 0 && durationSec <= FULL_COPY_MAX_SEC);
                        return { path: origPath, allowFull };
                    }
                }
            } catch (e) {}
        }
        return null;
    }

    function buildAudioCodecArgsForHls(tierId, meta, encs) {
        if (tierId === 'atmos') {
            if (encs.has('eac3')) {
                const ch = meta && meta.isSurround ? '6' : '2';
                const br = meta && meta.isSurround ? '640k' : '384k';
                return ['-c:a', 'eac3', '-b:a', br, '-ac', ch, '-ar', '48000'];
            }
            return ['-c:a', 'aac', '-b:a', '320k', '-ac', '2', '-ar', '48000'];
        }
        if (tierId === 'alac') {
            const sr = Math.min(96000, Math.max(44100, (meta && meta.sampleRate) || 48000));
            return ['-c:a', 'alac', '-ar', String(sr), '-ac', '2'];
        }
        if (tierId === 'aac_hi') {
            return ['-c:a', 'aac', '-b:a', '320k', '-ar', '48000', '-ac', '2'];
        }
        if (tierId === 'saver_aac') {
            return ['-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '2'];
        }
        return ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];
    }

    async function probeDurationFallback(inputPath) {
        return new Promise((resolve) => {
            execFile('ffprobe', [
                '-v', 'error',
                '-show_entries', 'format=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                inputPath
            ], { timeout: 8000 }, (err, stdout) => {
                const d = parseFloat(String(stdout || '').trim());
                resolve(Number.isFinite(d) && d > 0 ? d : 0);
            });
        });
    }

    async function ensureFullCopyAudioHls(videoId, tierId, copySourcePath) {
        const hlsDir = getAudioHlsDir(videoId, tierId);
        if (!hlsDir) throw new Error('Invalid audio HLS directory');
        const m3u8Path = path.join(hlsDir, 'audio.m3u8');
        const initPath = path.join(hlsDir, 'init.mp4');
        const seg0Path = path.join(hlsDir, 'seg_0.m4s');
        if (fs.existsSync(m3u8Path) && fs.existsSync(initPath) && fs.existsSync(seg0Path)) {
            return m3u8Path;
        }

        const jobKey = `${videoId}:${tierId}:fullcopy`;
        if (inflightHlsJobs.has(jobKey)) {
            await inflightHlsJobs.get(jobKey);
            return m3u8Path;
        }

        const job = (async () => {
            fs.mkdirSync(hlsDir, { recursive: true });
            const tmpM3u8 = path.join(hlsDir, `audio.tmp.${Date.now()}.m3u8`);
            const args = [
                '-y', '-v', 'error', '-threads', '2',
                '-i', copySourcePath,
                '-vn', '-sn', '-dn',
                '-c:a', 'copy',
                '-f', 'hls',
                '-hls_time', String(AUDIO_HLS_SEG_SEC),
                '-hls_segment_type', 'fmp4',
                '-hls_fmp4_init_filename', 'init.mp4',
                '-hls_playlist_type', 'vod',
                '-hls_flags', 'independent_segments+temp_file',
                '-hls_segment_filename', path.join(hlsDir, 'seg_%d.m4s'),
                tmpM3u8
            ];
            await new Promise((resolve, reject) => {
                const p = spawn('ffmpeg', args);
                let errBuf = '';
                p.stderr.on('data', (d) => { errBuf = (errBuf + d.toString()).slice(-600); });
                p.on('error', reject);
                p.on('close', (code) => {
                    if (code === 0 && fs.existsSync(tmpM3u8) && fs.existsSync(initPath)) {
                        try {
                            if (fs.existsSync(m3u8Path)) fs.unlinkSync(m3u8Path);
                            fs.renameSync(tmpM3u8, m3u8Path);
                        } catch (e) {}
                        resolve();
                    } else {
                        try { if (fs.existsSync(tmpM3u8)) fs.unlinkSync(tmpM3u8); } catch (e) {}
                        reject(new Error(`ffmpeg audio HLS copy (${tierId}) failed: ${errBuf || 'code ' + code}`));
                    }
                });
            });
        })();

        inflightHlsJobs.set(jobKey, job);
        try {
            await job;
            return m3u8Path;
        } finally {
            inflightHlsJobs.delete(jobKey);
        }
    }

    function rewriteAudioM3u8WithQuery(rawContent, stQuery) {
        const q = stQuery || '';
        return String(rawContent || '')
            .replace(/#EXT-X-MAP:URI="([^"?]+)(?:\?[^"]*)?"/g, (_, u) => `#EXT-X-MAP:URI="${u}${q}"`)
            .replace(/^(seg_\d+\.m4s)(?:\?[^\s]*)?$/gm, (_, fn) => `${fn}${q}`);
    }

    function buildVirtualAudioHlsM3u8(durationSec, stQuery) {
        const dur = Math.max(1, Number(durationSec) || 0);
        const totalSegs = Math.max(1, Math.ceil(dur / AUDIO_HLS_SEG_SEC));
        const q = stQuery || '';
        const lines = [
            '#EXTM3U',
            '#EXT-X-VERSION:7',
            `#EXT-X-TARGETDURATION:${AUDIO_HLS_SEG_SEC}`,
            '#EXT-X-MEDIA-SEQUENCE:0',
            '#EXT-X-PLAYLIST-TYPE:VOD',
            '#EXT-X-INDEPENDENT-SEGMENTS',
            `#EXT-X-MAP:URI="init.mp4${q}"`
        ];
        for (let i = 0; i < totalSegs; i++) {
            const rem = dur - i * AUDIO_HLS_SEG_SEC;
            const segDur = (i === totalSegs - 1 && rem > 0.05 && rem < AUDIO_HLS_SEG_SEC)
                ? rem
                : AUDIO_HLS_SEG_SEC;
            lines.push(`#EXTINF:${segDur.toFixed(6)},`);
            lines.push(`seg_${i}.m4s${q}`);
        }
        lines.push('#EXT-X-ENDLIST');
        return lines.join('\n') + '\n';
    }

    async function ensureAudioHlsWindow(videoId, tierId, windowStart, durationSec = 0) {
        if (!HLS_AUDIO_TIERS.has(tierId)) throw new Error('Audio HLS unsupported for tier: ' + tierId);
        const hlsDir = getAudioHlsDir(videoId, tierId);
        if (!hlsDir) throw new Error('Invalid audio HLS directory');

        const meta = await probeVideoAudio(videoId);
        const copyInfo = canStreamCopyForAudioHls(videoId, tierId, meta, durationSec);
        if (copyInfo && copyInfo.allowFull) {
            try {
                await ensureFullCopyAudioHls(videoId, tierId, copyInfo.path);
                return;
            } catch (e) {
                // Fallback to windowed processing if full copy fails
            }
        }

        const winStart = Math.max(0, Math.floor(windowStart / AUDIO_HLS_WINDOW_SEGS) * AUDIO_HLS_WINDOW_SEGS);
        const jobKey = `${videoId}:${tierId}:w${winStart}`;
        if (inflightHlsJobs.has(jobKey)) {
            await inflightHlsJobs.get(jobKey);
            return;
        }

        const job = (async () => {
            const useWindowCopy = Boolean(copyInfo && copyInfo.path && fs.existsSync(copyInfo.path));
            let inputPath = useWindowCopy ? copyInfo.path : findBestInputSource(videoId);
            if (!inputPath && typeof ensureOriginalMp4 === 'function') {
                try { inputPath = await ensureOriginalMp4(videoId); } catch (e) {}
            }
            if (!inputPath || !fs.existsSync(inputPath)) {
                throw new Error('音声HLS生成用の元ファイルが見つかりません');
            }
            const encs = await probeEncoders();
            fs.mkdirSync(hlsDir, { recursive: true });

            const startSec = winStart * AUDIO_HLS_SEG_SEC;
            const winDur = AUDIO_HLS_WINDOW_SEGS * AUDIO_HLS_SEG_SEC;
            const dur = durationSec > 0 ? durationSec : await probeDurationFallback(inputPath);
            if (dur > 0 && startSec >= dur + 0.5) return;
            const isLastWindow = dur > 0 && (startSec + winDur) >= dur - 0.5;
            const initName = `init_w${winStart}.mp4`;
            const tmpM3u8 = path.join(hlsDir, `win_${winStart}.m3u8`);

            const args = ['-y', '-v', 'error', '-threads', '2'];
            if (inputPath.endsWith('.m3u8')) args.push('-allowed_extensions', 'ALL');
            if (startSec > 0) args.push('-ss', String(startSec));
            args.push('-i', inputPath);
            if (!isLastWindow) args.push('-t', String(winDur + 0.25));
            args.push('-vn', '-sn', '-dn');
            if (useWindowCopy) {
                args.push('-c:a', 'copy');
            } else {
                if (startSec > 0) args.push('-af', 'asetpts=PTS-STARTPTS');
                args.push(...buildAudioCodecArgsForHls(tierId, meta, encs));
            }
            if (startSec > 0) args.push('-output_ts_offset', String(startSec));
            args.push(
                '-f', 'hls',
                '-hls_time', String(AUDIO_HLS_SEG_SEC),
                '-hls_segment_type', 'fmp4',
                '-hls_fmp4_init_filename', initName,
                '-hls_playlist_type', 'vod',
                '-hls_flags', 'independent_segments+temp_file',
                '-start_number', String(winStart),
                '-hls_segment_filename', path.join(hlsDir, 'seg_%d.m4s'),
                tmpM3u8
            );

            await new Promise((resolve, reject) => {
                const p = spawn('ffmpeg', args);
                let errBuf = '';
                p.stderr.on('data', (d) => { errBuf = (errBuf + d.toString()).slice(-600); });
                p.on('error', reject);
                p.on('close', (code) => {
                    try { if (fs.existsSync(tmpM3u8)) fs.unlinkSync(tmpM3u8); } catch (e) {}
                    const genInit = path.join(hlsDir, initName);
                    const mainInit = path.join(hlsDir, 'init.mp4');
                    if (fs.existsSync(genInit)) {
                        try {
                            if (!fs.existsSync(mainInit) || fs.statSync(mainInit).size < 100) {
                                fs.renameSync(genInit, mainInit);
                            } else {
                                fs.unlinkSync(genInit);
                            }
                        } catch (e) {}
                    }
                    if (code === 0) resolve();
                    else reject(new Error(`ffmpeg audio HLS window (${tierId} w${winStart}) failed: ${errBuf || 'code ' + code}`));
                });
            });
        })();

        inflightHlsJobs.set(jobKey, job);
        try {
            await job;
        } finally {
            inflightHlsJobs.delete(jobKey);
        }
    }

    async function getAudioHlsPlaylist(videoId, tierId, durationSec, stQuery = '') {
        if (!HLS_AUDIO_TIERS.has(tierId)) {
            throw new Error('Unsupported audio HLS tier');
        }
        const hlsDir = getAudioHlsDir(videoId, tierId);
        if (!hlsDir) throw new Error('Invalid video directory');
        const realM3u8 = path.join(hlsDir, 'audio.m3u8');
        if (fs.existsSync(realM3u8) && fs.existsSync(path.join(hlsDir, 'init.mp4'))) {
            return rewriteAudioM3u8WithQuery(fs.readFileSync(realM3u8, 'utf8'), stQuery);
        }

        // 小容量・10分以下の通常楽曲のみ高速一括コピー。大容量・長時間動画は 0ms で仮想VODプレイリストを即返し、再生位置の60秒分だけオンデマンド高速抽出する
        const meta = await probeVideoAudio(videoId);
        const copyInfo = canStreamCopyForAudioHls(videoId, tierId, meta, durationSec);
        if (copyInfo && copyInfo.allowFull) {
            try {
                await ensureFullCopyAudioHls(videoId, tierId, copyInfo.path);
                if (fs.existsSync(realM3u8)) {
                    return rewriteAudioM3u8WithQuery(fs.readFileSync(realM3u8, 'utf8'), stQuery);
                }
            } catch (e) {}
        }

        let dur = Math.max(0, Number(durationSec) || 0);
        if (dur <= 0) {
            let inputPath = (copyInfo && copyInfo.path) || findBestInputSource(videoId);
            if (!inputPath && typeof ensureOriginalMp4 === 'function') {
                try { inputPath = await ensureOriginalMp4(videoId); } catch (e) {}
            }
            if (inputPath && fs.existsSync(inputPath)) {
                dur = await probeDurationFallback(inputPath);
            }
        }
        if (dur <= 0) throw new Error('音声の長さを取得できませんでした');

        // 先頭ウィンドウを裏でプリウォーム開始 (init.mp4 の初回応答を高速化)
        ensureAudioHlsWindow(videoId, tierId, 0, dur).catch(() => {});
        return buildVirtualAudioHlsM3u8(dur, stQuery);
    }

    async function ensureAudioHlsInit(videoId, tierId, durationSec = 0) {
        if (!HLS_AUDIO_TIERS.has(tierId)) throw new Error('Unsupported audio HLS tier');
        const hlsDir = getAudioHlsDir(videoId, tierId);
        if (!hlsDir) throw new Error('Invalid video directory');
        const initPath = path.join(hlsDir, 'init.mp4');
        if (fs.existsSync(initPath) && fs.statSync(initPath).size > 100) return initPath;
        await ensureAudioHlsWindow(videoId, tierId, 0, durationSec);
        if (fs.existsSync(initPath) && fs.statSync(initPath).size > 100) return initPath;
        throw new Error('Audio HLS init segment unavailable');
    }

    async function ensureAudioHlsSegment(videoId, tierId, segIdx, durationSec = 0) {
        if (!HLS_AUDIO_TIERS.has(tierId)) throw new Error('Unsupported audio HLS tier');
        const hlsDir = getAudioHlsDir(videoId, tierId);
        if (!hlsDir) throw new Error('Invalid video directory');
        const idx = Math.max(0, parseInt(segIdx, 10) || 0);
        const segPath = path.join(hlsDir, `seg_${idx}.m4s`);

        // ウィンドウ後半のセグメント要求時に次ウィンドウを先読み生成
        const winStart = Math.floor(idx / AUDIO_HLS_WINDOW_SEGS) * AUDIO_HLS_WINDOW_SEGS;
        const offsetInWin = idx - winStart;
        if (offsetInWin >= Math.floor(AUDIO_HLS_WINDOW_SEGS * 0.6)) {
            const nextWin = winStart + AUDIO_HLS_WINDOW_SEGS;
            const nextSegPath = path.join(hlsDir, `seg_${nextWin}.m4s`);
            const nextStartSec = nextWin * AUDIO_HLS_SEG_SEC;
            if (!fs.existsSync(nextSegPath) && (durationSec <= 0 || nextStartSec < durationSec)) {
                ensureAudioHlsWindow(videoId, tierId, nextWin, durationSec).catch(() => {});
            }
        }

        if (fs.existsSync(segPath) && fs.statSync(segPath).size > 100) return segPath;

        // オンデマンドウィンドウ生成を起動し、該当セグメントが書き出され次第即返却
        const winPromise = ensureAudioHlsWindow(videoId, tierId, winStart, durationSec);
        const deadline = Date.now() + 25000;
        let done = false;
        let winErr = null;
        winPromise.then(() => { done = true; }).catch((e) => { done = true; winErr = e; });

        while (!done && Date.now() < deadline) {
            if (fs.existsSync(segPath) && fs.statSync(segPath).size > 100) {
                return segPath;
            }
            await new Promise(r => setTimeout(r, 80));
        }
        if (fs.existsSync(segPath) && fs.statSync(segPath).size > 100) return segPath;
        if (winErr) throw winErr;
        throw new Error(`Audio HLS segment seg_${idx}.m4s not found`);
    }

    return {
        TIER_DEFS,
        HLS_AUDIO_TIERS,
        probeEncoders,
        probeVideoAudio,
        buildAudioTiersForVideo,
        selectPreferredTier,
        ensureAudioTierFile,
        getAudioHlsPlaylist,
        ensureAudioHlsInit,
        ensureAudioHlsSegment
    };
}

module.exports = { createAudioEngine, TIER_DEFS, HLS_AUDIO_TIERS };
