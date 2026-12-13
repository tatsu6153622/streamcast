// アニメ OP / ED 高精度自動検出エンジン (マルチバンド音響スペクトル指紋 + 複数クール対応コンセンサス解析 + 非同期進捗管理)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SAMPLE_RATE = 8000;
const BIN_SEC = 0.5;
const SAMPLES_PER_BIN = Math.round(SAMPLE_RATE * BIN_SEC); // 4000 samples / 0.5s
const SUBFRAME_LEN = 256;
const SUBFRAME_OFFSETS = [256, 1280, 2304, 3328];
const BAND_FREQS = [110, 210, 360, 580, 920, 1450, 2200, 3200]; // 8バンド対数スペクトル
const FEAT_DIM = BAND_FREQS.length + 2; // 8 bands + logRMS + ZCR = 10次元

const CORE_BINS = 120;       // 60秒コア窓 (短縮OP〜通常90秒OPまで確実に包含)
const MIN_TPL_BINS = 96;     // 最小 48秒
const MAX_TPL_BINS = 230;    // 最大 115秒
const OP_WINDOW_SEC = 420;   // 先頭 7分を探索
const ED_WINDOW_SEC = 270;   // 末尾 4.5分を探索
const MAX_EPISODES = 50;

// 事前計算テーブル (Hann窓 + Goertzel係数)
const HANN_WIN = new Float32Array(SUBFRAME_LEN);
for (let n = 0; n < SUBFRAME_LEN; n++) {
    HANN_WIN[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / (SUBFRAME_LEN - 1)));
}
const GOERTZEL_COEFF = new Float32Array(BAND_FREQS.length);
for (let b = 0; b < BAND_FREQS.length; b++) {
    const omega = (2 * Math.PI * BAND_FREQS[b]) / SAMPLE_RATE;
    GOERTZEL_COEFF[b] = 2 * Math.cos(omega);
}

// アクティブなジョブ & FFmpeg プロセス管理
const introJobs = new Map();
const activeIntroProcs = new Set();

function killActiveIntroProcs() {
    for (const proc of activeIntroProcs) {
        try { proc.kill('SIGKILL'); } catch (e) {}
    }
    activeIntroProcs.clear();
}

function getJobKey(playlistId, seasonNumber) {
    return `${playlistId}:${Number(seasonNumber) || 1}`;
}

function formatSecShort(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, '0')}`;
}

// FFmpeg で指定区間の 8kHz モノラル PCM を抽出し、0.5秒ごとの 10次元音響スペクトル指紋を生成
function extractSpectralFeatures(mediaPath, startSec, durationSec) {
    return new Promise((resolve) => {
        const safeStart = Math.max(0, Number(startSec) || 0);
        const safeDur = Math.max(15, Number(durationSec) || 60);
        const args = [
            '-nostdin', '-v', 'error',
            '-ss', String(safeStart),
            '-t', String(safeDur),
            '-i', mediaPath,
            '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE),
            '-f', 's16le', 'pipe:1'
        ];
        const proc = spawn('ffmpeg', args);
        activeIntroProcs.add(proc);
        const chunks = [];
        let killedByTimeout = false;
        const timer = setTimeout(() => {
            killedByTimeout = true;
            try { proc.kill('SIGKILL'); } catch (e) {}
        }, 45000);

        proc.stdout.on('data', d => chunks.push(d));
        proc.on('error', () => {
            clearTimeout(timer);
            activeIntroProcs.delete(proc);
            resolve({ bins: 0, vecs: new Float32Array(0), rms: new Float32Array(0) });
        });
        proc.on('close', () => {
            clearTimeout(timer);
            activeIntroProcs.delete(proc);
            if (killedByTimeout && chunks.length === 0) {
                return resolve({ bins: 0, vecs: new Float32Array(0), rms: new Float32Array(0) });
            }
            try {
                const buf = Buffer.concat(chunks);
                const totalSamples = Math.floor(buf.length / 2);
                const numBins = Math.floor(totalSamples / SAMPLES_PER_BIN);
                if (numBins < 20) {
                    return resolve({ bins: 0, vecs: new Float32Array(0), rms: new Float32Array(0) });
                }

                const raw = new Float32Array(numBins * FEAT_DIM);
                const rmsArr = new Float32Array(numBins);
                const subBuf = new Float32Array(SUBFRAME_LEN);

                for (let bin = 0; bin < numBins; bin++) {
                    const baseSample = bin * SAMPLES_PER_BIN;
                    // RMS と ZCR を計算
                    let sumSq = 0;
                    let zc = 0;
                    let prevSign = 0;
                    for (let j = 0; j < SAMPLES_PER_BIN; j++) {
                        const s = buf.readInt16LE((baseSample + j) * 2) / 32768;
                        sumSq += s * s;
                        const sign = s >= 0 ? 1 : -1;
                        if (j > 0 && sign !== prevSign) zc++;
                        prevSign = sign;
                    }
                    const rms = Math.sqrt(sumSq / SAMPLES_PER_BIN);
                    rmsArr[bin] = rms;
                    const zcr = zc / SAMPLES_PER_BIN;

                    // 4つのサブフレームで 8バンド Goertzel パワーを集計
                    const bandSum = new Float32Array(BAND_FREQS.length);
                    for (let sf = 0; sf < SUBFRAME_OFFSETS.length; sf++) {
                        const sfStart = baseSample + SUBFRAME_OFFSETS[sf];
                        for (let n = 0; n < SUBFRAME_LEN; n++) {
                            subBuf[n] = (buf.readInt16LE((sfStart + n) * 2) / 32768) * HANN_WIN[n];
                        }
                        for (let b = 0; b < BAND_FREQS.length; b++) {
                            const coeff = GOERTZEL_COEFF[b];
                            let s0 = 0, s1 = 0, s2 = 0;
                            for (let n = 0; n < SUBFRAME_LEN; n++) {
                                s0 = subBuf[n] + coeff * s1 - s2;
                                s2 = s1;
                                s1 = s0;
                            }
                            const power = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
                            bandSum[b] += power;
                        }
                    }

                    const outBase = bin * FEAT_DIM;
                    for (let b = 0; b < BAND_FREQS.length; b++) {
                        raw[outBase + b] = Math.log1p(bandSum[b] * 2.5);
                    }
                    raw[outBase + BAND_FREQS.length] = Math.log1p(rms * 25);
                    raw[outBase + BAND_FREQS.length + 1] = zcr * 4.0;
                }

                // チャンネルごとにエピソード内 Z-score 正規化 (音量差・録音EQ差を吸収)
                const means = new Float32Array(FEAT_DIM);
                const stds = new Float32Array(FEAT_DIM);
                let activeCount = 0;
                for (let bin = 0; bin < numBins; bin++) {
                    if (rmsArr[bin] < 0.0012) continue;
                    activeCount++;
                    const base = bin * FEAT_DIM;
                    for (let d = 0; d < FEAT_DIM; d++) means[d] += raw[base + d];
                }
                if (activeCount < 10) {
                    return resolve({ bins: 0, vecs: new Float32Array(0), rms: rmsArr });
                }
                for (let d = 0; d < FEAT_DIM; d++) means[d] /= activeCount;

                for (let bin = 0; bin < numBins; bin++) {
                    if (rmsArr[bin] < 0.0012) continue;
                    const base = bin * FEAT_DIM;
                    for (let d = 0; d < FEAT_DIM; d++) {
                        const diff = raw[base + d] - means[d];
                        stds[d] += diff * diff;
                    }
                }
                for (let d = 0; d < FEAT_DIM; d++) {
                    stds[d] = Math.sqrt(stds[d] / activeCount) + 1e-6;
                }

                // 各フレームを L2 正規化 (無音フレームはゼロベクトルにして無音同士の誤一致を完全に防止)
                const vecs = new Float32Array(numBins * FEAT_DIM);
                for (let bin = 0; bin < numBins; bin++) {
                    if (rmsArr[bin] < 0.0012) continue;
                    const base = bin * FEAT_DIM;
                    let normSq = 0;
                    for (let d = 0; d < FEAT_DIM; d++) {
                        const v = (raw[base + d] - means[d]) / stds[d];
                        vecs[base + d] = v;
                        normSq += v * v;
                    }
                    const invNorm = normSq > 1e-8 ? (1 / Math.sqrt(normSq)) : 0;
                    for (let d = 0; d < FEAT_DIM; d++) vecs[base + d] *= invNorm;
                }

                resolve({ bins: numBins, vecs, rms: rmsArr });
            } catch (e) {
                resolve({ bins: 0, vecs: new Float32Array(0), rms: new Float32Array(0) });
            }
        });
    });
}

function frameDot(vecsA, binA, vecsB, binB) {
    const a = binA * FEAT_DIM;
    const b = binB * FEAT_DIM;
    let sum = 0;
    for (let d = 0; d < FEAT_DIM; d++) {
        sum += vecsA[a + d] * vecsB[b + d];
    }
    return sum;
}

function segmentSim(featA, offA, featB, offB, len, stride = 1) {
    if (offA < 0 || offB < 0 || offA + len > featA.bins || offB + len > featB.bins) return -1;
    let sum = 0;
    let count = 0;
    let active = 0;
    for (let k = 0; k < len; k += stride) {
        const ra = featA.rms[offA + k];
        const rb = featB.rms[offB + k];
        if (ra >= 0.0012 && rb >= 0.0012) active++;
        sum += frameDot(featA.vecs, offA + k, featB.vecs, offB + k);
        count++;
    }
    if (count === 0 || active / count < 0.6) return -1;
    return sum / count;
}

// 2話間で最も強く一致するコア区間 (60秒) を粗探索→精密探索で特定し、前後へ動的拡張して真の開始/終了境界を求める
function findSharedSegmentPair(featA, featB) {
    if (!featA || !featB || featA.bins < CORE_BINS + 8 || featB.bins < CORE_BINS + 8) return null;
    const maxI = featA.bins - CORE_BINS;
    const maxJ = featB.bins - CORE_BINS;

    // 粗探索: 4bin (2秒) 刻み・内部ストライド2
    const topPeaks = [];
    let bgSum = 0;
    let bgCnt = 0;
    for (let i = 0; i <= maxI; i += 4) {
        for (let j = 0; j <= maxJ; j += 4) {
            const s = segmentSim(featA, i, featB, j, CORE_BINS, 2);
            if (s > -0.5) {
                bgSum += s;
                bgCnt++;
            }
            if (s > 0.34) {
                if (topPeaks.length < 6) {
                    topPeaks.push({ score: s, offA: i, offB: j });
                    topPeaks.sort((x, y) => y.score - x.score);
                } else if (s > topPeaks[topPeaks.length - 1].score) {
                    // 既存ピークと近すぎるものは置換
                    const nearIdx = topPeaks.findIndex(p => Math.abs(p.offA - i) < 16 && Math.abs(p.offB - j) < 16);
                    if (nearIdx >= 0) {
                        if (s > topPeaks[nearIdx].score) topPeaks[nearIdx] = { score: s, offA: i, offB: j };
                    } else {
                        topPeaks[topPeaks.length - 1] = { score: s, offA: i, offB: j };
                    }
                    topPeaks.sort((x, y) => y.score - x.score);
                }
            }
        }
    }
    if (topPeaks.length === 0) return null;
    const bgMean = bgCnt > 0 ? bgSum / bgCnt : 0;

    // 精密探索: 上位ピークの周囲 ±4bin を 1bin (0.5秒) 刻み・フル密度で探索
    let best = { score: -1, offA: 0, offB: 0 };
    for (const peak of topPeaks.slice(0, 4)) {
        for (let di = -4; di <= 4; di++) {
            const ni = peak.offA + di;
            if (ni < 0 || ni > maxI) continue;
            for (let dj = -4; dj <= 4; dj++) {
                const nj = peak.offB + dj;
                if (nj < 0 || nj > maxJ) continue;
                const s = segmentSim(featA, ni, featB, nj, CORE_BINS, 1);
                if (s > best.score) best = { score: s, offA: ni, offB: nj };
            }
        }
    }

    if (best.score < 0.42 || (best.score - bgMean) < 0.24) return null;

    // 動的境界拡張 (開始・終了を0.5秒単位で正確に伸ばす)
    const smoothSimAt = (ia, ib) => {
        let sum = 0, cnt = 0;
        for (let d = -1; d <= 1; d++) {
            const pa = ia + d, pb = ib + d;
            if (pa >= 0 && pa < featA.bins && pb >= 0 && pb < featB.bins) {
                sum += frameDot(featA.vecs, pa, featB.vecs, pb);
                cnt++;
            }
        }
        return cnt > 0 ? sum / cnt : 0;
    };

    let startA = best.offA;
    let startB = best.offB;
    let endA = best.offA + CORE_BINS;
    let endB = best.offB + CORE_BINS;

    // 前方へ拡張 (最大 45秒 = 90bin)
    let dips = 0;
    let backSteps = 0;
    while (startA > 0 && startB > 0 && backSteps < 90 && (endA - startA) < MAX_TPL_BINS) {
        const s = smoothSimAt(startA - 1, startB - 1);
        if (s >= 0.28) {
            startA--; startB--; backSteps++; dips = 0;
        } else if (dips < 2 && startA > 1 && startB > 1 && smoothSimAt(startA - 2, startB - 2) >= 0.34) {
            startA--; startB--; backSteps++; dips++;
        } else {
            break;
        }
    }

    // 後方へ拡張 (最大 45秒 = 90bin)
    dips = 0;
    let fwdSteps = 0;
    while (endA < featA.bins && endB < featB.bins && fwdSteps < 90 && (endA - startA) < MAX_TPL_BINS) {
        const s = smoothSimAt(endA, endB);
        if (s >= 0.28) {
            endA++; endB++; fwdSteps++; dips = 0;
        } else if (dips < 2 && endA + 1 < featA.bins && endB + 1 < featB.bins && smoothSimAt(endA + 1, endB + 1) >= 0.34) {
            endA++; endB++; fwdSteps++; dips++;
        } else {
            break;
        }
    }

    // 両端の弱いフレームを内側へトリミング (曲の本当の入り・終わりへ合わせる)
    while ((endA - startA) > MIN_TPL_BINS && frameDot(featA.vecs, startA, featB.vecs, startB) < 0.30) {
        startA++; startB++;
    }
    while ((endA - startA) > MIN_TPL_BINS && frameDot(featA.vecs, endA - 1, featB.vecs, endB - 1) < 0.30) {
        endA--; endB--;
    }

    const len = endA - startA;
    if (len < MIN_TPL_BINS) return null;
    const fullScore = segmentSim(featA, startA, featB, startB, len, 1);
    if (fullScore < 0.42) return null;

    return {
        score: fullScore,
        margin: fullScore - bgMean,
        startA,
        startB,
        len
    };
}

// テンプレートをエピソード特徴列へ 1bin (0.5秒) 精度でマッチング
function matchTemplateToFeat(feat, tpl) {
    if (!feat || !tpl || feat.bins < tpl.bins) return null;
    const maxOff = feat.bins - tpl.bins;

    // まず 2bin (1秒) 刻みで全オフセットを走査し、中央値と上位候補を取得
    const coarseScores = [];
    let bestCoarse = { score: -1, off: 0 };
    for (let i = 0; i <= maxOff; i += 2) {
        const s = segmentSim(feat, i, tpl, 0, tpl.bins, 2);
        if (s > -0.5) coarseScores.push(s);
        if (s > bestCoarse.score) bestCoarse = { score: s, off: i };
    }
    if (coarseScores.length === 0 || bestCoarse.score < 0.34) return null;

    coarseScores.sort((a, b) => a - b);
    const medianScore = coarseScores[Math.floor(coarseScores.length / 2)];

    // ベスト周囲 ±4bin を 1bin (0.5秒) 刻み・フル密度で精密化
    let best = { score: -1, off: bestCoarse.off };
    for (let di = -4; di <= 4; di++) {
        const ni = bestCoarse.off + di;
        if (ni < 0 || ni > maxOff) continue;
        const s = segmentSim(feat, ni, tpl, 0, tpl.bins, 1);
        if (s > best.score) best = { score: s, off: ni };
    }

    const margin = best.score - medianScore;
    if (best.score < 0.43 || margin < 0.20) return null;

    // エッジ精密トリミング (話数固有のナレーション被り・フェード差を ±4秒 範囲で補正)
    let trimStart = 0;
    let trimEnd = 0;
    const maxTrim = Math.min(8, Math.floor((tpl.bins - MIN_TPL_BINS) / 2));
    while (trimStart < maxTrim && frameDot(feat.vecs, best.off + trimStart, tpl.vecs, trimStart) < 0.20) {
        trimStart++;
    }
    while (trimEnd < maxTrim && frameDot(feat.vecs, best.off + tpl.bins - 1 - trimEnd, tpl.vecs, tpl.bins - 1 - trimEnd) < 0.20) {
        trimEnd++;
    }

    // 信頼度スコア (0〜100%)
    const confRaw = Math.min(1, Math.max(0, ((best.score - 0.38) / 0.44) * 0.65 + ((margin - 0.16) / 0.42) * 0.35));
    const confidence = Math.round(50 + confRaw * 49);

    return {
        off: best.off + trimStart,
        len: tpl.bins - trimStart - trimEnd,
        rawOff: best.off,
        score: best.score,
        margin,
        confidence
    };
}

// 複数話の一致フレームを平均化して高精度コンセンサステンプレートを構築 + 境界を再精密化
function buildConsensusTemplate(entries, baseIdxA, baseIdxB, pairMatch) {
    // 初期テンプレート (A と B の平均)
    const makeAvgTpl = (alignedItems, len) => {
        const vecs = new Float32Array(len * FEAT_DIM);
        const rms = new Float32Array(len);
        const agreement = new Float32Array(len);
        for (let k = 0; k < len; k++) {
            const base = k * FEAT_DIM;
            let rSum = 0;
            for (const it of alignedItems) {
                const src = (it.off + k) * FEAT_DIM;
                for (let d = 0; d < FEAT_DIM; d++) vecs[base + d] += it.feat.vecs[src + d];
                rSum += it.feat.rms[it.off + k];
            }
            rms[k] = rSum / alignedItems.length;
            let normSq = 0;
            for (let d = 0; d < FEAT_DIM; d++) normSq += vecs[base + d] * vecs[base + d];
            const norm = Math.sqrt(normSq);
            // 平均ベクトルの長さ / 話数 = そのフレームにおける全話の一致度 (0〜1)
            agreement[k] = norm / alignedItems.length;
            if (norm > 1e-6) {
                const inv = 1 / norm;
                for (let d = 0; d < FEAT_DIM; d++) vecs[base + d] *= inv;
            }
        }
        return { bins: len, vecs, rms, agreement };
    };

    const seedTpl = makeAvgTpl([
        { feat: entries[baseIdxA].feat, off: pairMatch.startA },
        { feat: entries[baseIdxB].feat, off: pairMatch.startB }
    ], pairMatch.len);

    // 未割当エピソードからこの初期テンプレートに一致する話数を集めてコンセンサス化
    const aligned = [];
    for (const ent of entries) {
        if (!ent.feat || ent.feat.bins < seedTpl.bins) continue;
        const m = matchTemplateToFeat(ent.feat, seedTpl);
        if (m && m.score >= 0.46) {
            aligned.push({ feat: ent.feat, off: m.rawOff });
        }
    }
    if (aligned.length < 2) return seedTpl;

    // 前後最大8秒分の余白を含めて再集計し、全話一致度 (agreement) で正確な開始・終了を切り出す
    const padBefore = Math.min(16, ...aligned.map(a => a.off));
    const padAfter = Math.min(16, ...aligned.map(a => a.feat.bins - (a.off + seedTpl.bins)));
    const extLen = seedTpl.bins + padBefore + padAfter;
    const extAligned = aligned.map(a => ({ feat: a.feat, off: a.off - padBefore }));
    const extTpl = makeAvgTpl(extAligned, extLen);

    // 中心から左右へ一致度 >= 0.48 の連続区間を求める
    let s = padBefore;
    let e = padBefore + seedTpl.bins;
    while (s > 0 && extTpl.agreement[s - 1] >= 0.48 && (e - s) < MAX_TPL_BINS) s--;
    while (e < extLen && extTpl.agreement[e] >= 0.48 && (e - s) < MAX_TPL_BINS) e++;
    while ((e - s) > MIN_TPL_BINS && extTpl.agreement[s] < 0.44) s++;
    while ((e - s) > MIN_TPL_BINS && extTpl.agreement[e - 1] < 0.44) e--;

    const finalLen = e - s;
    const finalVecs = extTpl.vecs.slice(s * FEAT_DIM, e * FEAT_DIM);
    const finalRms = extTpl.rms.slice(s, e);
    return { bins: finalLen, vecs: finalVecs, rms: finalRms };
}

// 複数クール対応 (最大3曲の異なるOP/EDテンプレートを自動クラスタ発見して全話にマッチング)
function detectMultiClusterSegments(entries, maxClusters = 3) {
    const results = new Array(entries.length).fill(null);
    const unmatchedIndices = entries
        .map((e, idx) => (e.feat && e.feat.bins >= CORE_BINS + 8 ? idx : -1))
        .filter(idx => idx >= 0);

    let clusterCount = 0;

    for (let c = 0; c < maxClusters; c++) {
        if (unmatchedIndices.length < 2) break;

        // 未割当話数から均等に最大6話をサンプリングして参照ペアを探索 (1話目特殊構成にも対応)
        const samplePool = [];
        const n = unmatchedIndices.length;
        if (n <= 6) {
            // 2話目・3話目を優先しつつ全話含める
            if (n >= 3) {
                samplePool.push(unmatchedIndices[1], unmatchedIndices[2], unmatchedIndices[0]);
                for (let k = 3; k < n; k++) samplePool.push(unmatchedIndices[k]);
            } else {
                samplePool.push(...unmatchedIndices);
            }
        } else {
            // 前半・中盤・後半から代表話を抽出
            const picks = [1, 2, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n - 1];
            const seen = new Set();
            for (const p of picks) {
                const idx = unmatchedIndices[Math.min(n - 1, Math.max(0, p))];
                if (!seen.has(idx)) { seen.add(idx); samplePool.push(idx); }
            }
        }

        // 候補ペア生成 (隣接ペア + 1つ飛ばしペア、最大8ペア)
        const pairs = [];
        for (let i = 0; i < samplePool.length - 1; i++) {
            pairs.push([samplePool[i], samplePool[i + 1]]);
        }
        for (let i = 0; i < samplePool.length - 2 && pairs.length < 8; i++) {
            pairs.push([samplePool[i], samplePool[i + 2]]);
        }

        let bestPair = null;
        for (const [ia, ib] of pairs) {
            const m = findSharedSegmentPair(entries[ia].feat, entries[ib].feat);
            if (m && (!bestPair || m.score > bestPair.match.score)) {
                bestPair = { ia, ib, match: m };
                // 非常に高確信な一致 (0.74以上) が見つかれば即採用して高速化
                if (m.score >= 0.74) break;
            }
        }
        if (!bestPair) break;

        const unmatchedEntries = unmatchedIndices.map(idx => entries[idx]);
        const localA = unmatchedIndices.indexOf(bestPair.ia);
        const localB = unmatchedIndices.indexOf(bestPair.ib);
        const consensusTpl = buildConsensusTemplate(unmatchedEntries, localA, localB, bestPair.match);

        clusterCount++;
        const newlyMatched = [];
        for (const idx of unmatchedIndices) {
            const hit = matchTemplateToFeat(entries[idx].feat, consensusTpl);
            if (hit) {
                results[idx] = { ...hit, cluster: clusterCount };
                newlyMatched.push(idx);
            }
        }

        // 2話未満しか一致しなかった偽クラスタは破棄して終了
        if (newlyMatched.length < 2) {
            for (const idx of newlyMatched) results[idx] = null;
            clusterCount--;
            break;
        }

        const matchedSet = new Set(newlyMatched);
        for (let k = unmatchedIndices.length - 1; k >= 0; k--) {
            if (matchedSet.has(unmatchedIndices[k])) unmatchedIndices.splice(k, 1);
        }
    }

    return { results, clusterCount };
}

function findLocalEpisodeMedia(rootDir, videoId) {
    const baseDir = path.join(rootDir, 'uploads', videoId);
    const direct = [
        path.join(baseDir, 'audio.m4a'),
        path.join(baseDir, 'original.mp4')
    ];
    for (const p of direct) {
        if (fs.existsSync(p) && fs.statSync(p).size > 10000) return p;
    }
    // ローカル HLS プレイリストへのフォールバック
    const hlsCands = [
        path.join(baseDir, 'audio', 'index.m3u8'),
        path.join(baseDir, 'master.m3u8'),
        path.join(baseDir, '360p', 'index.m3u8'),
        path.join(baseDir, '480p', 'index.m3u8'),
        path.join(baseDir, '720p', 'index.m3u8'),
        path.join(baseDir, '1080p', 'index.m3u8')
    ];
    for (const p of hlsCands) {
        if (fs.existsSync(p) && fs.statSync(p).size > 50) return p;
    }
    return null;
}

async function resolveEpisodeMedia(rootDir, videoId, downloadFileFromRemote) {
    const local = findLocalEpisodeMedia(rootDir, videoId);
    if (local) return { mediaPath: local, cleanup: null };

    if (typeof downloadFileFromRemote === 'function') {
        const tmpFile = path.join(os.tmpdir(), `sc_intro_${videoId}_${Date.now()}.m4a`);
        try {
            const ok = await downloadFileFromRemote(videoId, 'audio.m4a', tmpFile);
            if (ok && fs.existsSync(tmpFile) && fs.statSync(tmpFile).size > 10000) {
                return {
                    mediaPath: tmpFile,
                    cleanup: () => { try { fs.unlinkSync(tmpFile); } catch (e) {} }
                };
            }
        } catch (e) {}
        try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (e) {}
    }
    return { mediaPath: null, cleanup: null };
}

async function detectSeasonIntros({ db, rootDir, playlistId, seasonNumber = 1, downloadFileFromRemote = null, onProgress = null }) {
    const sNum = Math.max(1, Number(seasonNumber) || 1);
    const report = (patch) => {
        if (typeof onProgress === 'function') {
            try { onProgress(patch); } catch (e) {}
        }
    };

    report({ stage: 'init', stageLabel: '対象エピソードを確認中...', percent: 2 });

    const episodes = await new Promise(r => db.all(`
        SELECT v.id, v.title, v.duration, pv.position
        FROM playlist_videos pv
        JOIN videos v ON v.id = pv.video_id
        WHERE pv.playlist_id = ? AND COALESCE(pv.season_number, 1) = ? AND v.status = 'ready'
        ORDER BY pv.position ASC
    `, [playlistId, sNum], (e, rows) => r(rows || [])));

    const eligible = episodes.filter(ep => (Number(ep.duration) || 0) >= 300).slice(0, MAX_EPISODES);
    if (eligible.length < 2) {
        return {
            ok: false,
            error: 'OP/ED自動検出には再生可能な2話以上 (各5分以上) が必要です',
            scanned: eligible.length,
            detectedOp: 0,
            detectedEd: 0,
            details: []
        };
    }

    report({
        stage: 'extracting',
        stageLabel: `音声特徴を抽出中 (0 / ${eligible.length}話)`,
        percent: 5,
        totalEpisodes: eligible.length,
        currentIndex: 0
    });

    const opEntries = [];
    const edEntries = [];
    const validTargets = [];

    for (let i = 0; i < eligible.length; i++) {
        const ep = eligible[i];
        report({
            stage: 'extracting',
            stageLabel: `音声スペクトルを抽出中 (${i + 1} / ${eligible.length}話)`,
            currentIndex: i + 1,
            totalEpisodes: eligible.length,
            currentEpisodeTitle: ep.title || `第${i + 1}話`,
            percent: Math.round(5 + (i / eligible.length) * 60)
        });

        const { mediaPath, cleanup } = await resolveEpisodeMedia(rootDir, ep.id, downloadFileFromRemote);
        if (!mediaPath) continue;

        try {
            const dur = Number(ep.duration) || 0;
            const opWin = Math.min(OP_WINDOW_SEC, Math.floor(dur * 0.48));
            const edBase = Math.max(0, Math.floor(dur - ED_WINDOW_SEC));
            const edWin = Math.min(ED_WINDOW_SEC, Math.max(60, Math.ceil(dur - edBase)));

            const opFeat = await extractSpectralFeatures(mediaPath, 0, opWin);
            const edFeat = await extractSpectralFeatures(mediaPath, edBase, edWin);

            if (opFeat.bins >= 40 || edFeat.bins >= 40) {
                validTargets.push(ep);
                opEntries.push({ ep, feat: opFeat, baseSec: 0 });
                edEntries.push({ ep, feat: edFeat, baseSec: edBase });
            }
        } finally {
            if (cleanup) cleanup();
        }
    }

    if (validTargets.length < 2) {
        return {
            ok: false,
            error: '音声データを取得できたエピソードが2話未満のため解析できませんでした',
            scanned: validTargets.length,
            detectedOp: 0,
            detectedEd: 0,
            details: []
        };
    }

    // OP コンセンサス解析 (複数クール対応)
    report({
        stage: 'analyzing_op',
        stageLabel: `${validTargets.length}話から共通OPパターンを高精度解析中...`,
        percent: 68,
        currentEpisodeTitle: ''
    });
    const opRes = detectMultiClusterSegments(opEntries, 3);

    // ED コンセンサス解析 (複数クール対応)
    report({
        stage: 'analyzing_ed',
        stageLabel: `${validTargets.length}話から共通EDパターンを高精度解析中...`,
        percent: 82
    });
    const edRes = detectMultiClusterSegments(edEntries, 3);

    report({
        stage: 'saving',
        stageLabel: '検出したOP/EDチャプターを保存中...',
        percent: 93
    });

    let detectedOp = 0;
    let detectedEd = 0;
    const details = [];

    for (let i = 0; i < validTargets.length; i++) {
        const ep = validTargets[i];
        const dur = Number(ep.duration) || 0;
        const opHit = opRes.results[i];
        const edHit = edRes.results[i];
        const chapters = [];
        let opSummary = null;
        let edSummary = null;

        if (opHit) {
            const start = Math.max(0, Math.round(opHit.off * BIN_SEC));
            const rawEnd = Math.round((opHit.off + opHit.len) * BIN_SEC);
            const end = Math.min(Math.max(start + 45, rawEnd), Math.floor(dur - 2));
            if (end - start >= 40 && end - start <= 130) {
                chapters.push({ title: 'オープニング (OP)', start_sec: start, end_sec: end, kind: 'op' });
                opSummary = {
                    start_sec: start,
                    end_sec: end,
                    label: `${formatSecShort(start)}〜${formatSecShort(end)}`,
                    confidence: opHit.confidence,
                    cluster: opHit.cluster
                };
                detectedOp++;
            }
        }

        if (edHit) {
            const start = Math.max(0, Math.round(edEntries[i].baseSec + edHit.off * BIN_SEC));
            const rawEnd = Math.round(edEntries[i].baseSec + (edHit.off + edHit.len) * BIN_SEC);
            const end = Math.min(Math.max(start + 45, rawEnd), Math.floor(dur - 0.5));
            const overlapsOp = opSummary && start < opSummary.end_sec + 30;
            if (!overlapsOp && end - start >= 40 && end - start <= 130) {
                chapters.push({ title: 'エンディング (ED)', start_sec: start, end_sec: end, kind: 'ed' });
                edSummary = {
                    start_sec: start,
                    end_sec: end,
                    label: `${formatSecShort(start)}〜${formatSecShort(end)}`,
                    confidence: edHit.confidence,
                    cluster: edHit.cluster
                };
                detectedEd++;
            }
        }

        // DBへ反映 (既存OP/EDは新しい高精度結果で置換、未検出話数の誤登録もクリーンアップ)
        await new Promise(resolve => {
            db.serialize(() => {
                db.run("DELETE FROM video_chapters WHERE video_id = ? AND kind IN ('op', 'ed')", [ep.id]);
                if (chapters.length > 0) {
                    const stmt = db.prepare("INSERT INTO video_chapters (video_id, title, start_sec, end_sec, kind) VALUES (?, ?, ?, ?, ?)");
                    chapters.forEach(c => stmt.run([ep.id, c.title, c.start_sec, c.end_sec, c.kind]));
                    stmt.finalize(() => resolve());
                } else {
                    resolve();
                }
            });
        });

        details.push({
            videoId: ep.id,
            title: ep.title,
            position: ep.position,
            op: opSummary,
            ed: edSummary,
            chapters
        });
    }

    const message = `シーズン${sNum}の ${validTargets.length}話 を解析完了 — OP ${detectedOp}話` +
        (opRes.clusterCount > 1 ? ` (${opRes.clusterCount}曲)` : '') +
        ` / ED ${detectedEd}話` +
        (edRes.clusterCount > 1 ? ` (${edRes.clusterCount}曲)` : '') +
        ' を自動検出しました';

    return {
        ok: true,
        scanned: validTargets.length,
        detectedOp,
        detectedEd,
        opClusters: opRes.clusterCount,
        edClusters: edRes.clusterCount,
        message,
        details
    };
}

// 非同期バックグラウンドジョブ起動 (タイムアウト回避 + リアルタイム進捗取得対応)
function startIntroDetectJob({ db, rootDir, playlistId, seasonNumber = 1, downloadFileFromRemote = null }) {
    const sNum = Math.max(1, Number(seasonNumber) || 1);
    const key = getJobKey(playlistId, sNum);
    const existing = introJobs.get(key);
    if (existing && existing.status === 'running') {
        return { started: false, alreadyRunning: true, job: { ...existing } };
    }

    const nowIso = new Date().toISOString();
    const job = {
        key,
        playlistId,
        seasonNumber: sNum,
        status: 'running',
        stage: 'init',
        stageLabel: '解析ジョブを初期化しています...',
        percent: 1,
        currentIndex: 0,
        totalEpisodes: 0,
        currentEpisodeTitle: '',
        scanned: 0,
        detectedOp: 0,
        detectedEd: 0,
        opClusters: 0,
        edClusters: 0,
        details: [],
        message: '',
        error: null,
        startedAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null
    };
    introJobs.set(key, job);

    // バックグラウンド実行
    (async () => {
        try {
            const result = await detectSeasonIntros({
                db,
                rootDir,
                playlistId,
                seasonNumber: sNum,
                downloadFileFromRemote,
                onProgress: (patch) => {
                    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
                }
            });
            const endIso = new Date().toISOString();
            if (!result.ok) {
                Object.assign(job, {
                    status: 'error',
                    stage: 'error',
                    stageLabel: '解析できませんでした',
                    error: result.error || 'OP/ED検出に失敗しました',
                    updatedAt: endIso,
                    finishedAt: endIso
                });
            } else {
                Object.assign(job, {
                    status: 'done',
                    stage: 'done',
                    stageLabel: '解析完了',
                    percent: 100,
                    currentIndex: result.scanned,
                    totalEpisodes: result.scanned,
                    currentEpisodeTitle: '',
                    scanned: result.scanned,
                    detectedOp: result.detectedOp,
                    detectedEd: result.detectedEd,
                    opClusters: result.opClusters || 0,
                    edClusters: result.edClusters || 0,
                    details: result.details || [],
                    message: result.message || 'OP/ED検出が完了しました',
                    error: null,
                    updatedAt: endIso,
                    finishedAt: endIso
                });
            }
        } catch (e) {
            const endIso = new Date().toISOString();
            Object.assign(job, {
                status: 'error',
                stage: 'error',
                stageLabel: '解析エラー',
                error: e && e.message ? e.message : String(e),
                updatedAt: endIso,
                finishedAt: endIso
            });
        }
    })();

    return { started: true, alreadyRunning: false, job: { ...job } };
}

function getIntroDetectStatus(playlistId, seasonNumber = 1) {
    const sNum = Math.max(1, Number(seasonNumber) || 1);
    const key = getJobKey(playlistId, sNum);
    const job = introJobs.get(key);
    if (!job) {
        return {
            status: 'idle',
            playlistId,
            seasonNumber: sNum,
            stage: 'idle',
            stageLabel: '',
            percent: 0,
            currentIndex: 0,
            totalEpisodes: 0,
            currentEpisodeTitle: '',
            scanned: 0,
            detectedOp: 0,
            detectedEd: 0,
            details: []
        };
    }
    return { ...job };
}

function listIntroDetectJobs() {
    return Array.from(introJobs.values())
        .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
        .slice(0, 20)
        .map(j => ({
            key: j.key,
            playlistId: j.playlistId,
            seasonNumber: j.seasonNumber,
            status: j.status,
            stage: j.stage,
            stageLabel: j.stageLabel,
            percent: j.percent || 0,
            currentIndex: j.currentIndex || 0,
            totalEpisodes: j.totalEpisodes || 0,
            currentEpisodeTitle: j.currentEpisodeTitle || '',
            detectedOp: j.detectedOp || 0,
            detectedEd: j.detectedEd || 0,
            error: j.error || null,
            startedAt: j.startedAt,
            finishedAt: j.finishedAt
        }));
}

module.exports = {
    detectSeasonIntros,
    startIntroDetectJob,
    getIntroDetectStatus,
    listIntroDetectJobs,
    killActiveIntroProcs
};
