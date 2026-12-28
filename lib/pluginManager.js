// StreamCast 統合プラグインマネージャ
// 6つの外部・診断プラグイン（Gemini API / Cloudflare / Firebase / GitHub / Web Perf Monitor / Android 診断）を
// 個別に ON / OFF 切り替え・暗号化シークレット保存・安全フェイルオフで一元管理します。
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const visualChapters = require('./visualChapters');

// Node.js の fetch (undici) は IPv6 経路が不安定な Linux / Tailscale 環境で 20 秒タイムアウトしやすいため、
// IPv4 (family: 4) 優先のネイティブ https.request で高速・安定に外部 API を呼び出し、IPv4不可環境では自動デュアルスタックへフォールバック。
function httpRequestOnce(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 45000, family = 4 } = {}) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(urlStr); } catch (e) { return reject(new Error('無効なURLです')); }
        const mod = u.protocol === 'https:' ? https : http;
        const payload = body === null || body === undefined
            ? null
            : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'));
        const reqHeaders = { ...headers };
        if (payload !== null && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
            reqHeaders['Content-Length'] = String(payload.length);
        }
        const opts = {
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method,
            headers: reqHeaders,
            timeout: timeoutMs
        };
        if (family) opts.family = family;
        else opts.autoSelectFamily = true;
        const req = mod.request(opts, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(raw); } catch {}
                resolve({
                    ok: res.statusCode >= 200 && res.statusCode < 300,
                    status: res.statusCode || 0,
                    headers: res.headers,
                    text: raw,
                    json
                });
            });
        });
        req.on('timeout', () => {
            req.destroy(new Error(`接続がタイムアウトしました (${Math.round(timeoutMs / 1000)}秒)`));
        });
        req.on('error', (err) => reject(err));
        if (payload !== null) req.write(payload);
        req.end();
    });
}

async function httpRequestJson(urlStr, opts = {}) {
    try {
        return await httpRequestOnce(urlStr, { ...opts, family: 4 });
    } catch (err) {
        const code = err && err.code;
        if (code === 'ENETUNREACH' || code === 'EAI_AGAIN' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ECONNREFUSED') {
            return await httpRequestOnce(urlStr, { ...opts, family: 0 });
        }
        throw err;
    }
}

function httpUploadMultipartOnce(urlStr, { headers = {}, fields = {}, fileField = 'file', filePath, fileName, timeoutMs = 900000, family = 4 }) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(urlStr); } catch (e) { return reject(new Error('無効なURLです')); }
        const mod = u.protocol === 'https:' ? https : http;
        const boundary = '----SCBoundary' + crypto.randomBytes(12).toString('hex');
        const parts = [];
        for (const [k, v] of Object.entries(fields || {})) {
            parts.push(Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v ?? '')}\r\n`,
                'utf8'
            ));
        }
        const safeName = String(fileName || path.basename(filePath || 'audio.m4a')).replace(/["\r\n]/g, '_');
        parts.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${safeName}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
            'utf8'
        ));
        const headBuf = Buffer.concat(parts);
        const tailBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
        let fileSize = 0;
        try { fileSize = fs.statSync(filePath).size; } catch (e) { return reject(new Error('送信ファイルが見つかりません')); }
        const totalLen = headBuf.length + fileSize + tailBuf.length;

        const reqHeaders = {
            ...headers,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(totalLen)
        };
        const opts = {
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'POST',
            headers: reqHeaders,
            timeout: timeoutMs
        };
        if (family) opts.family = family;
        else opts.autoSelectFamily = true;

        const req = mod.request(opts, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(raw); } catch {}
                resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, text: raw, json });
            });
        });
        req.on('timeout', () => req.destroy(new Error(`アップロード処理がタイムアウトしました (${Math.round(timeoutMs / 1000)}秒)`)));
        req.on('error', reject);
        req.write(headBuf);
        const rs = fs.createReadStream(filePath);
        rs.on('error', (err) => req.destroy(err));
        rs.on('end', () => {
            req.write(tailBuf);
            req.end();
        });
        rs.pipe(req, { end: false });
    });
}

async function httpUploadMultipart(urlStr, opts) {
    try {
        return await httpUploadMultipartOnce(urlStr, { ...opts, family: 4 });
    } catch (err) {
        const code = err && err.code;
        if (code === 'ENETUNREACH' || code === 'EAI_AGAIN' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ECONNREFUSED') {
            return await httpUploadMultipartOnce(urlStr, { ...opts, family: 0 });
        }
        throw err;
    }
}

const ALLOWED_GEMINI_MODELS = new Set([
    'gemini-helium',
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite'
]);

const DEFAULT_PLUGIN_CONFIG = {
    // 1. Gemini API
    plugin_gemini_enabled: 0,
    plugin_gemini_api_key: '',
    plugin_gemini_model: 'gemini-helium',
    plugin_gemini_watch_qa: 1,
    plugin_gemini_auto_analyze: 1,
    plugin_gemini_sub_translate: 1,
    plugin_gemini_highlights: 1,
    plugin_gemini_comment_summary: 1,
    plugin_gemini_smart_search: 1,
    plugin_gemini_moderation: 0,
    plugin_gemini_allowed_roles: 'admin',
    plugin_gemini_user_overrides: '{}',

    // 2. Cloudflare (Turnstile Bot対策 & R2 CDN)
    plugin_cf_turnstile_enabled: 0,
    plugin_cf_turnstile_site_key: '',
    plugin_cf_turnstile_secret: '',
    plugin_cf_turnstile_hostnames: 'marumaru.tailbef534.ts.net',
    plugin_cf_r2_enabled: 0,
    plugin_cf_r2_public_url: '',
    plugin_cf_r2_bucket: '',

    // 3. Firebase (Analytics / Crashlytics / Remote Config)
    plugin_firebase_enabled: 0,
    plugin_firebase_project_id: '',
    plugin_firebase_api_key: '',
    plugin_firebase_auth_domain: '',
    plugin_firebase_app_id: '',
    plugin_firebase_measurement_id: '',
    plugin_firebase_analytics: 1,
    plugin_firebase_crashlytics: 1,
    plugin_firebase_remote_config: 0,

    // 4. GitHub (リポジトリ・Releases 連携)
    plugin_github_enabled: 0,
    plugin_github_repo: 'tatsu6153622/streamcast',
    plugin_github_token: '',
    plugin_github_release_updates: 0,

    // 5. Chrome DevTools / Web パフォーマンス監視 (Core Web Vitals)
    plugin_perf_monitor_enabled: 0,
    plugin_perf_sample_rate: 100,

    // 6. Android / クライアント診断・クラッシュレポート
    plugin_android_diag_enabled: 0,
    plugin_android_min_version_code: 0
};

const SECRET_KEYS = new Set([
    'plugin_gemini_api_key',
    'plugin_cf_turnstile_secret',
    'plugin_github_token'
]);

const BOOL_KEYS = new Set([
    'plugin_gemini_enabled',
    'plugin_gemini_watch_qa',
    'plugin_gemini_auto_analyze',
    'plugin_gemini_sub_translate',
    'plugin_gemini_highlights',
    'plugin_gemini_comment_summary',
    'plugin_gemini_smart_search',
    'plugin_gemini_moderation',
    'plugin_cf_turnstile_enabled',
    'plugin_cf_r2_enabled',
    'plugin_firebase_enabled',
    'plugin_firebase_analytics',
    'plugin_firebase_crashlytics',
    'plugin_firebase_remote_config',
    'plugin_github_enabled',
    'plugin_github_release_updates',
    'plugin_perf_monitor_enabled',
    'plugin_android_diag_enabled'
]);

const INT_KEYS = new Set([
    'plugin_perf_sample_rate',
    'plugin_android_min_version_code'
]);

function extractInteractionText(json) {
    if (!json || typeof json !== 'object') return '';
    if (typeof json.output_text === 'string' && json.output_text.trim()) {
        return json.output_text.trim();
    }
    // Interactions API v1 / v1beta REST スキーマ: steps[].type === 'model_output' -> content[].text
    const steps = Array.isArray(json.steps) ? json.steps : [];
    const stepParts = [];
    for (const st of steps) {
        if (!st || (st.type && st.type !== 'model_output')) continue;
        if (Array.isArray(st.content)) {
            for (const c of st.content) {
                if (c && c.type !== 'thought' && typeof c.text === 'string' && c.text.trim()) {
                    stepParts.push(c.text);
                }
            }
        }
    }
    if (stepParts.length > 0) return stepParts.join('\n').trim();

    const outputs = Array.isArray(json.outputs) ? json.outputs : [];
    const parts = [];
    for (const item of outputs) {
        if (!item) continue;
        if (typeof item.text === 'string' && item.text.trim()) parts.push(item.text);
        if (Array.isArray(item.content)) {
            for (const c of item.content) {
                if (c && typeof c.text === 'string') parts.push(c.text);
            }
        }
    }
    if (parts.length > 0) return parts.join('\n').trim();
    const cand = json.candidates && json.candidates[0];
    const cParts = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
    return cParts.map(p => (p && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n').trim();
}

function parseVttToPlainLines(vttText, maxChars = 16000) {
    const lines = String(vttText || '').replace(/\r/g, '').split('\n');
    const out = [];
    let curTime = '';
    for (const raw of lines) {
        const l = raw.trim();
        if (!l || l === 'WEBVTT' || /^\d+$/.test(l)) continue;
        const tm = l.match(/^(\d{2}:)?(\d{2}:\d{2})[.,]\d+\s*-->/);
        if (tm) {
            curTime = (tm[1] && tm[1] !== '00:' ? tm[1] : '') + tm[2];
            continue;
        }
        const cleaned = l.replace(/<[^>]+>/g, '').trim();
        if (cleaned) {
            out.push(curTime ? `[${curTime}] ${cleaned}` : cleaned);
        }
        if (out.join('\n').length >= maxChars) break;
    }
    return out.join('\n').slice(0, maxChars);
}

function parseVttCues(vttText) {
    const normalized = String(vttText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const blocks = normalized.split(/\n{2,}/);
    const cues = [];
    for (const block of blocks) {
        const lines = block.split('\n').map(l => l.trimEnd());
        const arrowIdx = lines.findIndex(l => l.includes('-->'));
        if (arrowIdx === -1) continue;
        const timeLine = lines[arrowIdx].trim();
        const m = timeLine.match(/^((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})(.*)$/);
        if (!m) continue;
        const start = m[1].replace(',', '.');
        const end = m[2].replace(',', '.');
        const settings = (m[3] || '').trim();
        const text = lines
            .slice(arrowIdx + 1)
            .map(l => l.replace(/<[^>]+>/g, '').trim())
            .filter(Boolean)
            .join('\n')
            .trim();
        if (!text) continue;
        cues.push({ start, end, settings, text });
    }
    return cues;
}

function buildVttFromCues(cues) {
    const out = ['WEBVTT', ''];
    let idx = 1;
    for (const c of (Array.isArray(cues) ? cues : [])) {
        if (!c || !c.start || !c.end || !c.text) continue;
        const suffix = c.settings ? ` ${c.settings}` : '';
        out.push(String(idx++));
        out.push(`${c.start} --> ${c.end}${suffix}`);
        out.push(String(c.text).trim());
        out.push('');
    }
    return out.join('\n');
}

function parseJsonFromAi(rawText) {
    const cleaned = String(rawText || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    if (!cleaned) return null;
    try { return JSON.parse(cleaned); } catch {}
    const objMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objMatch) {
        try { return JSON.parse(objMatch[0]); } catch {}
    }
    const arrMatch = cleaned.match(/\[[\s\S]*\]/);
    if (arrMatch) {
        try { return JSON.parse(arrMatch[0]); } catch {}
    }
    return null;
}

function parseTimestampToSec(ts) {
    const s = String(ts || '').trim();
    const parts = s.split(':').map(x => parseInt(x, 10));
    if (parts.some(n => !Number.isFinite(n) || n < 0)) return -1;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return -1;
}

function formatSecToLabel(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

const TRANSLATE_LANG_MAP = {
    ja: '日本語',
    en: '英語 (English)',
    ko: '韓国語 (한국어)',
    zh: '中国語簡体字 (简体中文)',
    es: 'スペイン語 (Español)',
    fr: 'フランス語 (Français)'
};

const AI_SUMMARY_START = '--- AI による自動要約 ---';
const AI_SUMMARY_FOOTER_WITH_CH = '※この要約・チャプターは AI によって自動生成されました。';
const AI_SUMMARY_FOOTER_ONLY_SUM = '※この要約は AI によって自動生成されました。';

function stripExistingAiSummaryBlock(existingDesc) {
    let raw = String(existingDesc || '');
    const idx = raw.indexOf(AI_SUMMARY_START);
    if (idx !== -1) {
        raw = raw.slice(0, idx);
    }
    raw = raw
        .replace(/^\s*---\s*AI\s*による自動要約\s*---\s*$/gm, '')
        .replace(/^\s*※この要約(?:・チャプター)?は\s*AI\s*によって自動生成されました。\s*$/gm, '')
        .replace(/\n{3,}/g, '\n\n');
    return raw.trim();
}

function buildAppendedAiDescription(existingDesc, { summary = '', chapters = [] } = {}) {
    const base = stripExistingAiSummaryBlock(existingDesc);
    const cleanSummary = String(summary || '').trim();
    const cleanChaps = Array.isArray(chapters) ? chapters.map(c => String(c || '').trim()).filter(Boolean) : [];
    if (!cleanSummary && cleanChaps.length === 0) return base;

    // 既存概要欄から既存のタイムスタンプ行を分離し、新チャプターがある場合は差し替え重複を防ぐ
    const baseLines = base ? base.split('\n') : [];
    const chapLineRe = /^\s*\d{1,2}:\d{2}(?::\d{2})?\s+\S/;
    const filteredBaseLines = cleanChaps.length >= 2
        ? baseLines.filter(l => !chapLineRe.test(l) && l.trim() !== 'チャプター:')
        : baseLines;
    const cleanBase = filteredBaseLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

    const parts = [];
    if (cleanBase) parts.push(cleanBase);
    if (cleanSummary && !cleanBase.includes(cleanSummary)) parts.push(cleanSummary);
    if (cleanChaps.length >= 2) parts.push(cleanChaps.join('\n'));
    return parts.join('\n\n').trim();
}

function mergeTagsList(existingTagsStr, newTagsArr) {
    const seen = new Set();
    const out = [];
    const push = (t) => {
        const s = String(t || '').trim();
        if (!s) return;
        const key = s.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        out.push(s);
    };
    String(existingTagsStr || '').split(',').forEach(push);
    (Array.isArray(newTagsArr) ? newTagsArr : []).forEach(push);
    return out.slice(0, 15).join(', ');
}

function isOpEdTitle(title, kind = '') {
    const k = String(kind || '').trim().toLowerCase();
    if (k === 'op' || k === 'ed' || k === 'intro' || k === 'outro') return true;
    const t = String(title || '').trim();
    if (!t) return false;
    if (/^(?:オープニング|エンディング|イントロ|アウトロ|主題歌|opテーマ|edテーマ|次回予告)(?:[\s・\-:：(（\[【].*)?$/i.test(t)) return true;
    if (/(?:オープニング|エンディング)(?:テーマ|曲|映像)?\s*(?:[\(（\[【]?(?:op|ed)[\)）\]】]?)?$/i.test(t)) return true;
    if (/^(?:[\(（\[【]?(?:op|ed|opening|ending|intro|outro)[\)）\]】]?)(?:[\s\-–—:：・]+(?:theme|song|credits?|sequence|title|オープニング|エンディング)?)?$/i.test(t)) return true;
    return false;
}

function percentile(sortedNums, p) {
    if (!sortedNums.length) return 0;
    const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
    return Math.round(sortedNums[idx] * 100) / 100;
}

function createPluginManager({
    db,
    rootDir,
    encryptSecret,
    decryptSecret,
    safeJoin,
    stripHtmlAndCss,
    requireAdmin,
    requireAuth,
    requireUploaderOrAdmin,
    sanitizeClientIp,
    onSubtitleSaved,
    onVideoUpdated,
    downloadFileFromRemote
}) {
    const config = { ...DEFAULT_PLUGIN_CONFIG };
    const perfSamples = []; // max 500
    const androidReports = []; // max 200
    const highlightsCache = new Map(); // videoId -> { ts, data }
    const commentSummaryCache = new Map(); // videoId -> { ts, data }
    let loaded = false;

    function loadFromDb(cb) {
        db.all("SELECT `key`, value FROM system_settings WHERE `key` LIKE 'plugin_%'", [], (err, rows) => {
            if (!err && Array.isArray(rows)) {
                for (const r of rows) {
                    const k = r && r.key;
                    if (!Object.prototype.hasOwnProperty.call(DEFAULT_PLUGIN_CONFIG, k)) continue;
                    const rawVal = String(r.value ?? '');
                    if (SECRET_KEYS.has(k)) {
                        config[k] = rawVal ? decryptSecret(rawVal) : '';
                    } else if (BOOL_KEYS.has(k)) {
                        config[k] = Number(rawVal) ? 1 : 0;
                    } else if (INT_KEYS.has(k)) {
                        const n = parseInt(rawVal, 10);
                        config[k] = Number.isFinite(n) ? n : DEFAULT_PLUGIN_CONFIG[k];
                    } else {
                        config[k] = rawVal;
                    }
                }
            }
            if (!ALLOWED_GEMINI_MODELS.has(config.plugin_gemini_model)) {
                config.plugin_gemini_model = 'gemini-helium';
            }
            loaded = true;
            if (typeof cb === 'function') cb(config);
        });
    }

    function saveUpdates(body, cb) {
        const src = body && typeof body === 'object' ? body : {};
        const stmt = db.prepare("INSERT OR REPLACE INTO system_settings (`key`, value) VALUES (?, ?)");
        db.serialize(() => {
            for (const k of Object.keys(DEFAULT_PLUGIN_CONFIG)) {
                if (src[k] === undefined) continue;
                if (SECRET_KEYS.has(k)) {
                    const raw = String(src[k] || '').trim();
                    // 空文字で上書き指定された場合のみクリア（'__KEEP__' は維持）
                    if (raw === '__KEEP__') continue;
                    config[k] = raw;
                    stmt.run([k, raw ? encryptSecret(raw) : '']);
                } else if (BOOL_KEYS.has(k)) {
                    const v = (src[k] === true || src[k] === '1' || Number(src[k]) === 1) ? 1 : 0;
                    config[k] = v;
                    stmt.run([k, String(v)]);
                } else if (INT_KEYS.has(k)) {
                    let n = parseInt(src[k], 10);
                    if (!Number.isFinite(n)) n = DEFAULT_PLUGIN_CONFIG[k];
                    if (k === 'plugin_perf_sample_rate') n = Math.max(1, Math.min(100, n));
                    if (k === 'plugin_android_min_version_code') n = Math.max(0, Math.min(99999, n));
                    config[k] = n;
                    stmt.run([k, String(n)]);
                } else {
                    let s = String(src[k] || '').trim();
                    if (k === 'plugin_gemini_model' && !ALLOWED_GEMINI_MODELS.has(s)) s = 'gemini-helium';
                    if (k === 'plugin_gemini_allowed_roles') {
                        const valid = new Set(['admin', 'uploader', 'viewer', 'guest']);
                        const list = Array.isArray(src[k])
                            ? src[k]
                            : s.split(',');
                        const cleaned = Array.from(new Set(list.map(x => String(x || '').trim().toLowerCase()).filter(x => valid.has(x))));
                        s = cleaned.join(',');
                    }
                    if (k === 'plugin_gemini_user_overrides') {
                        let parsed = {};
                        try {
                            const obj = (typeof src[k] === 'object' && src[k] !== null) ? src[k] : JSON.parse(s || '{}');
                            if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                                for (const [uid, mode] of Object.entries(obj)) {
                                    if (/^\d+$/.test(String(uid)) && (mode === 'allow' || mode === 'deny')) {
                                        parsed[String(uid)] = mode;
                                    }
                                }
                            }
                        } catch {}
                        s = JSON.stringify(parsed);
                    }
                    if (k === 'plugin_cf_r2_public_url') s = s.replace(/\/+$/, '');
                    if (k === 'plugin_github_repo') {
                        s = s.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
                    }
                    config[k] = s;
                    stmt.run([k, s]);
                }
            }
            stmt.finalize(() => {
                if (typeof cb === 'function') cb(getAdminConfigView());
            });
        });
    }

    function getAdminConfigView() {
        const out = { ...config };
        out.plugin_gemini_has_key = Boolean(config.plugin_gemini_api_key);
        out.plugin_cf_turnstile_has_secret = Boolean(config.plugin_cf_turnstile_secret);
        out.plugin_github_has_token = Boolean(config.plugin_github_token);
        // シークレット本体は決してフロントへ返さない
        out.plugin_gemini_api_key = '';
        out.plugin_cf_turnstile_secret = '';
        out.plugin_github_token = '';
        return out;
    }

    function parseGeminiAllowedRoles() {
        const raw = String(config.plugin_gemini_allowed_roles ?? 'admin');
        return new Set(raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
    }

    function parseGeminiUserOverrides() {
        try {
            const parsed = JSON.parse(String(config.plugin_gemini_user_overrides || '{}'));
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch {
            return {};
        }
    }

    function isUserAllowedGemini(user) {
        if (config.plugin_gemini_enabled !== 1 || !config.plugin_gemini_api_key) return false;
        const overrides = parseGeminiUserOverrides();
        if (user && user.id !== undefined && user.id !== null) {
            const ov = overrides[String(user.id)];
            if (ov === 'allow') return true;
            if (ov === 'deny') return false;
        }
        const role = user ? String(user.role || 'viewer').toLowerCase() : 'guest';
        return parseGeminiAllowedRoles().has(role);
    }

    function requireGeminiAccess(req, res, next) {
        if (config.plugin_gemini_enabled !== 1 || !config.plugin_gemini_api_key) {
            return res.status(403).json({ error: 'Gemini AI 機能は現在オフです' });
        }
        if (!isUserAllowedGemini(req.user)) {
            return res.status(403).json({ error: 'このアカウントでは AI 機能の利用が許可されていません' });
        }
        next();
    }

    function getPublicConfig(userOrIsAdmin = false) {
        const user = (userOrIsAdmin && typeof userOrIsAdmin === 'object') ? userOrIsAdmin : null;
        const admin = user ? (user.role === 'admin') : Boolean(userOrIsAdmin);
        const turnstileReady = Boolean(
            config.plugin_cf_turnstile_enabled === 1 &&
            config.plugin_cf_turnstile_site_key &&
            config.plugin_cf_turnstile_secret
        );
        const firebaseReady = Boolean(
            config.plugin_firebase_enabled === 1 &&
            config.plugin_firebase_project_id &&
            config.plugin_firebase_api_key
        );
        const geminiReady = user
            ? isUserAllowedGemini(user)
            : Boolean(admin && config.plugin_gemini_enabled === 1 && config.plugin_gemini_api_key);
        return {
            isAdmin: admin,
            aiAllowed: geminiReady,
            gemini: {
                enabled: geminiReady,
                watchQa: geminiReady && config.plugin_gemini_watch_qa === 1,
                autoAnalyze: geminiReady && admin && config.plugin_gemini_auto_analyze === 1,
                subTranslate: geminiReady && config.plugin_gemini_sub_translate === 1,
                highlights: geminiReady && config.plugin_gemini_highlights === 1,
                commentSummary: geminiReady && config.plugin_gemini_comment_summary === 1,
                smartSearch: geminiReady && config.plugin_gemini_smart_search === 1,
                moderation: geminiReady && admin && config.plugin_gemini_moderation === 1,
                model: geminiReady ? config.plugin_gemini_model : ''
            },
            cloudflare: {
                turnstileEnabled: turnstileReady,
                turnstileSiteKey: turnstileReady ? config.plugin_cf_turnstile_site_key : '',
                r2Enabled: admin && config.plugin_cf_r2_enabled === 1 && Boolean(config.plugin_cf_r2_public_url),
                r2PublicUrl: (admin && config.plugin_cf_r2_enabled === 1 && config.plugin_cf_r2_public_url) ? config.plugin_cf_r2_public_url : ''
            },
            firebase: firebaseReady ? {
                enabled: true,
                projectId: config.plugin_firebase_project_id,
                apiKey: config.plugin_firebase_api_key,
                authDomain: config.plugin_firebase_auth_domain || `${config.plugin_firebase_project_id}.firebaseapp.com`,
                appId: config.plugin_firebase_app_id || '',
                measurementId: config.plugin_firebase_measurement_id || '',
                analytics: config.plugin_firebase_analytics === 1,
                crashlytics: config.plugin_firebase_crashlytics === 1,
                remoteConfig: config.plugin_firebase_remote_config === 1
            } : { enabled: false },
            github: {
                enabled: admin && config.plugin_github_enabled === 1 && Boolean(config.plugin_github_repo),
                repo: (admin && config.plugin_github_enabled === 1) ? config.plugin_github_repo : ''
            },
            perfMonitor: {
                enabled: config.plugin_perf_monitor_enabled === 1,
                sampleRate: config.plugin_perf_sample_rate || 100
            },
            androidDiag: {
                enabled: admin && config.plugin_android_diag_enabled === 1,
                minVersionCode: admin ? (config.plugin_android_min_version_code || 0) : 0
            }
        };
    }

    // ─── Cloudflare Turnstile Canonical Server-Side Siteverify ───
    async function verifyTurnstileIfEnabled(req, expectedAction) {
        if (config.plugin_cf_turnstile_enabled !== 1) return { ok: true, bypassed: true };
        if (!config.plugin_cf_turnstile_site_key || !config.plugin_cf_turnstile_secret) {
            return { ok: true, bypassed: true };
        }
        // ネイティブアプリ (Android / Windows) からの直接ログインはバイパス
        if (String(req.headers['x-sc-client'] || '').trim().toLowerCase() === 'native_app') {
            return { ok: true, bypassed: true };
        }
        const token = String((req.body && (req.body.turnstileToken || req.body['cf-turnstile-response'])) || '').trim();
        const allowedHosts = new Set(
            String(config.plugin_cf_turnstile_hostnames || '')
                .split(',')
                .map(s => s.trim().toLowerCase())
                .filter(Boolean)
        );
        if (!token || token.length > 2048 || allowedHosts.size === 0) {
            return { ok: false, error: 'Bot 確認（Cloudflare Turnstile）を完了してから再度お試しください' };
        }
        try {
            const clientIp = typeof sanitizeClientIp === 'function' ? sanitizeClientIp(req) : '';
            const form = new URLSearchParams({
                secret: config.plugin_cf_turnstile_secret,
                response: token
            });
            if (clientIp) form.set('remoteip', clientIp);
            const r = await httpRequestJson('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                timeoutMs: 12000,
                body: form.toString()
            });
            if (!r.ok || !r.json) throw new Error(`siteverify HTTP ${r.status}`);
            const result = r.json;
            const hostOk = result.hostname && allowedHosts.has(String(result.hostname).toLowerCase());
            const actionOk = !expectedAction || !result.action || result.action === expectedAction;
            if (!result.success || !hostOk || !actionOk) {
                return { ok: false, error: 'Bot 検証に失敗しました。ページを再読み込みしてもう一度お試しください。' };
            }
            return { ok: true, verified: true };
        } catch (err) {
            // Fail closed on network/verification error
            return { ok: false, error: 'Bot 検証サーバーとの通信に失敗しました。少し時間をおいて再度お試しください。' };
        }
    }

    // ─── Official Gemini Interactions API REST Client (テキスト / マルチモーダル画像対応・v1 優先 + v1beta フォールバック) ───
    async function callGeminiInteraction(promptInput, systemInstruction = '', opts = {}) {
        const apiKey = String(opts.apiKey || config.plugin_gemini_api_key || '').trim();
        if (!opts.bypassEnabled && config.plugin_gemini_enabled !== 1) {
            throw new Error('Gemini API プラグインが OFF です（プラグイン設定で ON にして保存してください）');
        }
        if (!apiKey) {
            throw new Error('Gemini API キーが未設定です（Google AI Studio の API キーを入力してください）');
        }
        const model = ALLOWED_GEMINI_MODELS.has(opts.model) ? opts.model : (config.plugin_gemini_model || 'gemini-helium');
        const normalizeInput = (val, stripResolution = false) => {
            if (!Array.isArray(val)) return String(val || '');
            return val.map(part => {
                if (part && part.type === 'image' && stripResolution) {
                    const { resolution, ...rest } = part;
                    return rest;
                }
                return part;
            });
        };
        const buildPayload = (includeThinking, stripResolution = false) => {
            const p = {
                model,
                input: normalizeInput(promptInput, stripResolution),
                store: false
            };
            if (includeThinking) {
                p.generation_config = { thinking_level: opts.thinkingLevel || 'minimal' };
            }
            if (systemInstruction) p.system_instruction = String(systemInstruction);
            return p;
        };

        const started = Date.now();
        const timeoutMs = opts.timeoutMs || 90000;
        const reqHeaders = {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
        };

        const sendToEndpoint = async (payload) => {
            let res = await httpRequestJson('https://generativelanguage.googleapis.com/v1/interactions', {
                method: 'POST',
                headers: reqHeaders,
                body: payload,
                timeoutMs
            });
            if (res.status === 404) {
                res = await httpRequestJson('https://generativelanguage.googleapis.com/v1beta/interactions', {
                    method: 'POST',
                    headers: reqHeaders,
                    body: payload,
                    timeoutMs
                });
            }
            return res;
        };

        let includeThinking = true;
        let stripResolution = false;
        let r = await sendToEndpoint(buildPayload(includeThinking, stripResolution));
        // 一部モデルが thinking_level 非対応で HTTP 400 を返した場合は generation_config なしで1回だけリトライ
        if (!r.ok && r.status === 400 && /thinking|generation_config/i.test(r.text || '')) {
            includeThinking = false;
            r = await sendToEndpoint(buildPayload(includeThinking, stripResolution));
        }
        if (!r.ok && r.status === 400 && Array.isArray(promptInput) && /resolution/i.test(r.text || '')) {
            stripResolution = true;
            r = await sendToEndpoint(buildPayload(includeThinking, stripResolution));
        }

        const data = r.json || {};
        if (!r.ok) {
            const rawMsg = (data && data.error && data.error.message) || r.text.slice(0, 200) || `HTTP ${r.status}`;
            if (r.status === 401 || r.status === 403 || /API_KEY_INVALID|API key not valid/i.test(rawMsg)) {
                throw new Error(`Gemini API キーが無効または権限不足です (${rawMsg})`);
            }
            if (r.status === 429) {
                throw new Error(`Gemini API のレート制限・利用枠上限に達しました (${rawMsg})`);
            }
            throw new Error(`Gemini API エラー (HTTP ${r.status}): ${rawMsg}`);
        }
        return {
            text: extractInteractionText(data),
            model,
            latencyMs: Date.now() - started,
            usage: data.usage || null
        };
    }

    // ─── AI コメント自動モデレーション (ON のときのみ動作・障害時は fail-open で投稿を妨げない) ───
    async function moderateCommentIfEnabled(text) {
        if (config.plugin_gemini_enabled !== 1 || config.plugin_gemini_moderation !== 1 || !config.plugin_gemini_api_key) {
            return { blocked: false, bypassed: true };
        }
        const cleaned = String(text || '').trim();
        if (!cleaned || cleaned.length < 3) return { blocked: false, bypassed: true };
        try {
            const prompt =
                `以下の動画コメントが「明確なスパム・フィッシング詐欺URL・悪質な誹謗中傷・ヘイトスピーチ」に該当するか判定し、JSONのみで返答してください。\n` +
                `通常の感想・軽い批判・ツッコミ・絵文字は絶対にブロックしないでください。\n` +
                `形式: {"block":false,"reason":""}\n` +
                `コメント: ${cleaned.slice(0, 600)}`;
            const out = await callGeminiInteraction(prompt, 'JSONオブジェクトのみを出力すること。厳しすぎないこと。', {
                timeoutMs: 8000,
                thinkingLevel: 'minimal'
            });
            const parsed = parseJsonFromAi(out.text);
            if (parsed && parsed.block === true) {
                return {
                    blocked: true,
                    reason: stripHtmlAndCss(String(parsed.reason || '不適切な表現が検出されたため投稿できませんでした'), 120)
                };
            }
            return { blocked: false };
        } catch (err) {
            return { blocked: false, error: err.message };
        }
    }

    function isAutoAnalyzeReady() {
        return Boolean(
            config.plugin_gemini_enabled === 1 &&
            config.plugin_gemini_auto_analyze === 1 &&
            config.plugin_gemini_api_key
        );
    }

    async function analyzeAndSaveVideo(videoId, { save = true } = {}) {
        if (config.plugin_gemini_enabled !== 1 || config.plugin_gemini_auto_analyze !== 1) {
            throw new Error('AI 動画解析機能は現在オフです（プラグイン設定で ON にしてください）');
        }
        const vid = String(videoId || '').trim();
        const video = await new Promise(r => db.get('SELECT * FROM videos WHERE id = ?', [vid], (_e, row) => r(row || null)));
        if (!video) throw new Error('動画が見つかりません');

        const started = Date.now();
        const sub = readFirstVttForVideo(vid);
        const transcript = sub.content ? parseVttToPlainLines(sub.content, 12000) : '';
        const cleanExistingDesc = stripExistingAiSummaryBlock(video.description || '');
        let durSec = Math.max(0, Math.floor(Number(video.duration) || 0));

        let summary = '';
        let tags = [];
        let chapters = [];
        let usedModel = config.plugin_gemini_model || 'gemini-helium';
        let chapterSource = 'metadata_only';
        let framesAnalyzed = 0;

        if (transcript) {
            // 経路1: 字幕あり -> タイムスタンプ付き字幕から高精度抽出
            const durHint = durSec > 0 ? `動画の長さ: ${formatSecToLabel(durSec)} (${durSec}秒)\n` : '';
            const prompt =
                `以下の動画情報から、日本語でJSONのみを返してください。\n` +
                `形式: {"summary":"150文字以内の自然な要約","tags":["タグ1","タグ2","タグ3","タグ4","タグ5"],"chapters":["00:00 導入","02:30 ..."]}\n` +
                `ルール: 字幕のタイムスタンプに基づいて正確なチャプターを3〜10個作成すること。オープニング(OP)・エンディング(ED)・イントロ・アウトロはチャプターに含めないこと。\n` +
                `タイトル: ${video.title || ''}\n` +
                durHint +
                `元の概要: ${cleanExistingDesc.slice(0, 1500)}\n` +
                `字幕抜粋:\n${transcript}`;
            const out = await callGeminiInteraction(prompt, 'JSONオブジェクトのみを出力すること。Markdownのコードフェンスは不要。');
            usedModel = out.model || usedModel;
            const parsed = parseJsonFromAi(out.text);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                summary = stripHtmlAndCss(String(parsed.summary || ''), 600).trim();
                tags = Array.isArray(parsed.tags) ? parsed.tags.map(t => stripHtmlAndCss(String(t || ''), 40).trim()).filter(Boolean).slice(0, 10) : [];
                chapters = visualChapters.normalizeAndSortChapters(parsed.chapters, durSec).filter(c => !isOpEdTitle(c.replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '')));
                chapterSource = 'subtitle';
            } else {
                summary = stripHtmlAndCss(out.text, 500).trim();
            }
        } else {
            // 経路2: 字幕なし -> MP4埋め込みチャプター確認 + 実映像フレーム 2段階マルチモーダル精密解析
            const vSource = await visualChapters.findBestVisualSource({
                rootDir,
                videoId: vid,
                safeJoin,
                downloadFileFromRemote
            });
            try {
                if (vSource && vSource.durationSec > durSec) durSec = vSource.durationSec;

                if (vSource && Array.isArray(vSource.embeddedChapters) && vSource.embeddedChapters.length >= 2) {
                    const embList = vSource.embeddedChapters.map(c => `${c.timeLabel} ${c.title}`).join('\n');
                    const prompt =
                        `以下の動画情報とMP4埋め込みチャプター一覧から、日本語でJSONのみを返してください。\n` +
                        `形式: {"summary":"150文字以内の自然な要約","tags":["タグ1","タグ2","タグ3","タグ4","タグ5"],"chapters":["00:00 ..."]}\n` +
                        `ルール: 埋め込みチャプターの時刻はそのまま維持し、見出しだけ自然な日本語に整えること。オープニング(OP)・エンディング(ED)は除外すること。\n` +
                        `タイトル: ${video.title || ''}\n` +
                        `元の概要: ${cleanExistingDesc.slice(0, 1200)}\n` +
                        `埋め込みチャプター:\n${embList}`;
                    const out = await callGeminiInteraction(prompt, 'JSONオブジェクトのみを出力すること。');
                    usedModel = out.model || usedModel;
                    const parsed = parseJsonFromAi(out.text) || {};
                    summary = stripHtmlAndCss(String(parsed.summary || ''), 600).trim();
                    tags = Array.isArray(parsed.tags) ? parsed.tags.map(t => stripHtmlAndCss(String(t || ''), 40).trim()).filter(Boolean).slice(0, 10) : [];
                    chapters = visualChapters.normalizeAndSortChapters(
                        Array.isArray(parsed.chapters) && parsed.chapters.length ? parsed.chapters : vSource.embeddedChapters.map(c => `${c.timeLabel} ${c.title}`),
                        durSec
                    ).filter(c => !isOpEdTitle(c.replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '')));
                    chapterSource = 'embedded';
                } else if (vSource && durSec >= 20) {
                    // ── Stage 1: 全編から16フレームを均等抽出し、画面内のテロップ・コーナー名・場面転換を視覚解析 ──
                    const coarseTimes = visualChapters.buildCoarseTimestamps(durSec, 16);
                    const coarseFrames = await visualChapters.extractFramesAtTimestamps(vSource, coarseTimes, {
                        width: 480,
                        quality: 6,
                        concurrency: 4
                    });
                    framesAnalyzed += coarseFrames.length;

                    if (coarseFrames.length >= 3) {
                        const stage1Intro =
                            `字幕のない動画の実際のフレーム画像（時刻付き・全${coarseFrames.length}枚）を渡します。\n` +
                            `画面内の日本語テロップ・コーナータイトル・スタジオ/ロケ地の切り替わり・場面転換を正確に読み取り、JSONのみで返してください。\n` +
                            `形式:\n` +
                            `{"summary":"150文字以内の自然な要約","tags":["タグ1","タグ2","タグ3","タグ4","タグ5"],` +
                            `"segments":[{"title":"18文字以内のチャプター見出し","prevFrameTime":"直前の別シーンのフレーム時刻","firstSeenTime":"このシーンが最初に確認できたフレーム時刻"}]}\n` +
                            `厳守ルール:\n` +
                            `- 必ず渡されたフレーム時刻だけを使い、存在しない時刻を創作しないこと。\n` +
                            `- 最初のチャプターは prevFrameTime:"00:00", firstSeenTime:"00:00" にすること。\n` +
                            `- 明確にコーナーや場面が切り替わった箇所だけを3〜8個選ぶこと（同じ企画の連続フレームは1つにまとめる）。\n` +
                            `- オープニング(OP)・エンディング(ED)・イントロ・アウトロはチャプターに含めないこと。\n` +
                            `動画タイトル: ${video.title || ''}\n` +
                            `動画の長さ: ${formatSecToLabel(durSec)}\n` +
                            `元の概要: ${cleanExistingDesc.slice(0, 1000)}`;

                        const stage1Input = [{ type: 'text', text: stage1Intro }];
                        for (let i = 0; i < coarseFrames.length; i++) {
                            const f = coarseFrames[i];
                            stage1Input.push({ type: 'text', text: `[フレーム #${i + 1} 時刻 ${f.timeLabel}]` });
                            stage1Input.push({ type: 'image', data: f.base64, mime_type: f.mimeType, resolution: 'medium' });
                        }

                        const out1 = await callGeminiInteraction(
                            stage1Input,
                            'JSONオブジェクトのみを出力すること。画面テロップと視覚的な場面転換に基づいて正確に回答すること。',
                            { timeoutMs: 90000 }
                        );
                        usedModel = out1.model || usedModel;
                        const p1 = parseJsonFromAi(out1.text) || {};
                        summary = stripHtmlAndCss(String(p1.summary || ''), 600).trim();
                        tags = Array.isArray(p1.tags) ? p1.tags.map(t => stripHtmlAndCss(String(t || ''), 40).trim()).filter(Boolean).slice(0, 10) : [];
                        const rawSegs = Array.isArray(p1.segments) ? p1.segments : [];

                        // Stage 1 の粗いチャプター配列を構築しつつ、境界ズーム対象（ギャップ >= 30秒）を抽出
                        const coarseSegs = rawSegs.map((seg, idx) => {
                            const firstSec = visualChapters.parseTimeLabelToSec(seg && (seg.firstSeenTime || seg.approxTime || seg.time));
                            let prevSec = visualChapters.parseTimeLabelToSec(seg && seg.prevFrameTime);
                            if (prevSec < 0 || prevSec >= firstSec) {
                                const prevFrame = [...coarseFrames].reverse().find(cf => cf.timeSec < firstSec);
                                prevSec = prevFrame ? prevFrame.timeSec : 0;
                            }
                            const title = stripHtmlAndCss(String((seg && seg.title) || ''), 60).trim();
                            return (firstSec >= 0 && title) ? { idx, title, prevSec, firstSeenSec: firstSec, finalSec: firstSec } : null;
                        }).filter(Boolean).sort((a, b) => a.firstSeenSec - b.firstSeenSec);

                        const refineTargets = coarseSegs.filter(s => s.firstSeenSec > 0 && (s.firstSeenSec - s.prevSec) >= 30);
                        const plan = visualChapters.buildRefinementPlan(refineTargets, durSec, 5, 5);
                        chapterSource = 'visual_1stage';

                        // ── Stage 2: シーン境界ギャップ内を5分割ズーム抽出して正確な開始時刻をピンポイント特定 ──
                        if (plan.length > 0) {
                            const allProbeTimes = plan.flatMap(g => g.probes);
                            const fineFrames = await visualChapters.extractFramesAtTimestamps(vSource, allProbeTimes, {
                                width: 384,
                                quality: 7,
                                concurrency: 4
                            });
                            framesAnalyzed += fineFrames.length;
                            const frameBySec = new Map(fineFrames.map(f => [f.timeSec, f]));

                            if (fineFrames.length >= 2) {
                                const stage2Input = [{
                                    type: 'text',
                                    text:
                                        `各チャプターの正確な開始時刻を特定してください。境界IDごとに候補フレームを時系列で並べます。\n` +
                                        `新しい企画・コーナー・タイトルカード・場面が「最初に始まったフレーム時刻」を1つ選び、JSONのみで返してください。\n` +
                                        `形式: {"refined":[{"id":0,"startTime":"MM:SS"}]}`
                                }];
                                for (const g of plan) {
                                    stage2Input.push({
                                        type: 'text',
                                        text: `\n=== 境界 id:${g.id} 「${g.title}」 (候補範囲 ${formatSecToLabel(g.prevSec)} 〜 ${formatSecToLabel(g.firstSeenSec)}) ===`
                                    });
                                    for (const sec of g.probes) {
                                        const fr = frameBySec.get(sec);
                                        if (!fr) continue;
                                        stage2Input.push({ type: 'text', text: `[id:${g.id} 時刻 ${fr.timeLabel}]` });
                                        stage2Input.push({ type: 'image', data: fr.base64, mime_type: fr.mimeType, resolution: 'low' });
                                    }
                                }
                                try {
                                    const out2 = await callGeminiInteraction(
                                        stage2Input,
                                        'JSONオブジェクトのみを出力すること。各境界の候補時刻の中から最も正確な開始時刻を選ぶこと。',
                                        { timeoutMs: 90000 }
                                    );
                                    const p2 = parseJsonFromAi(out2.text) || {};
                                    const refinedList = Array.isArray(p2.refined) ? p2.refined : [];
                                    for (const r of refinedList) {
                                        const g = plan.find(x => x.id === Number(r && r.id));
                                        const chosenSec = visualChapters.parseTimeLabelToSec(r && r.startTime);
                                        if (!g || chosenSec < g.prevSec || chosenSec > g.firstSeenSec) continue;
                                        const targetSeg = coarseSegs.find(s => s.title === g.title && s.firstSeenSec === g.firstSeenSec);
                                        if (targetSeg) targetSeg.finalSec = chosenSec;
                                    }
                                    chapterSource = 'visual_2stage';
                                } catch (refErr) {
                                    // Stage 2 失敗時も Stage 1 の視覚チャプターを安全に採用
                                }
                            }
                        }

                        chapters = visualChapters.normalizeAndSortChapters(
                            coarseSegs.map(s => ({ timeSec: s.finalSec, title: s.title })),
                            durSec
                        ).filter(c => !isOpEdTitle(c.replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '')));
                    }
                }

                // フォールバック: 映像ソースも字幕も無い場合はメタデータから要約・タグのみ生成（偽タイムスタンプは作らない）
                if (!summary && chapters.length === 0) {
                    const prompt =
                        `以下の動画タイトルと概要から、日本語でJSONのみを返してください。\n` +
                        `形式: {"summary":"150文字以内の自然な要約","tags":["タグ1","タグ2","タグ3","タグ4","タグ5"]}\n` +
                        `タイトル: ${video.title || ''}\n` +
                        `元の概要: ${cleanExistingDesc.slice(0, 1500)}`;
                    const out = await callGeminiInteraction(prompt, 'JSONオブジェクトのみを出力すること。');
                    usedModel = out.model || usedModel;
                    const parsed = parseJsonFromAi(out.text) || {};
                    summary = stripHtmlAndCss(String(parsed.summary || out.text || ''), 600).trim();
                    tags = Array.isArray(parsed.tags) ? parsed.tags.map(t => stripHtmlAndCss(String(t || ''), 40).trim()).filter(Boolean).slice(0, 10) : [];
                    chapterSource = 'metadata_only';
                }
            } finally {
                if (vSource && typeof vSource.cleanup === 'function') vSource.cleanup();
            }
        }

        const appendedDescription = buildAppendedAiDescription(video.description || '', { summary, chapters });
        const mergedTags = mergeTagsList(video.tags || '', tags);
        const shouldSave = save !== false;

        if (shouldSave && (summary || tags.length > 0 || chapters.length > 0)) {
            await new Promise(r => db.run(
                'UPDATE videos SET description = CASE WHEN ? != "" THEN ? ELSE description END, tags = CASE WHEN ? != "" THEN ? ELSE tags END, ai_generated = 1 WHERE id = ?',
                [appendedDescription, appendedDescription, mergedTags, mergedTags, vid],
                (err) => {
                    if (!err) return r();
                    db.run(
                        'UPDATE videos SET description = CASE WHEN ? != "" THEN ? ELSE description END, tags = CASE WHEN ? != "" THEN ? ELSE tags END WHERE id = ?',
                        [appendedDescription, appendedDescription, mergedTags, mergedTags, vid],
                        () => r()
                    );
                }
            ));
            if (typeof onVideoUpdated === 'function') {
                try { onVideoUpdated(vid); } catch {}
            }
        }
        return {
            ok: true,
            model: usedModel,
            latencyMs: Date.now() - started,
            chapterSource,
            framesAnalyzed,
            summary,
            tags,
            chapters,
            appendedDescription,
            mergedTags,
            applied: shouldSave
        };
    }

    function readFirstVttForVideo(videoId) {
        try {
            const subDir = safeJoin(rootDir, 'uploads', videoId, 'subtitles');
            if (!fs.existsSync(subDir)) return { filename: '', content: '' };
            const files = fs.readdirSync(subDir).filter(f => f.endsWith('.vtt')).sort();
            if (!files.length) return { filename: '', content: '' };
            const ja = files.find(f => /^ja/i.test(f)) || files[0];
            return { filename: ja, content: fs.readFileSync(safeJoin(subDir, ja), 'utf8') };
        } catch (e) {
            return { filename: '', content: '' };
        }
    }

    function mountRoutes(router) {
        // 公開プラグイン設定 (ロール別・ユーザー別 AI 権限を反映。管理系は管理者のみ)
        router.get('/api/plugins/public-config', (req, res) => {
            res.setHeader('Cache-Control', 'no-store, private');
            res.json(getPublicConfig(req.user || null));
        });

        // 管理者用: AI 利用権限設定用のユーザー一覧
        router.get('/api/admin/plugins/ai-users', requireAdmin, (_req, res) => {
            db.all(
                'SELECT id, username, display_name, role FROM users ORDER BY CASE role WHEN \'admin\' THEN 0 WHEN \'uploader\' THEN 1 ELSE 2 END, id ASC',
                [],
                (err, rows) => {
                    if (err) return res.status(500).json({ error: 'ユーザー一覧を取得できませんでした' });
                    res.json({ users: rows || [] });
                }
            );
        });

        // 管理者用: 全6プラグイン設定の取得・更新
        router.get('/api/admin/plugins', requireAdmin, (_req, res) => {
            loadFromDb(() => res.json(getAdminConfigView()));
        });

        router.put('/api/admin/plugins', requireAdmin, (req, res) => {
            saveUpdates(req.body || {}, (updated) => {
                res.json({ ok: true, config: updated });
            });
        });

        // ─── 1. Gemini API エンドポイント (すべて管理者限定) ───
        router.post('/api/plugins/gemini/test', requireAdmin, async (req, res) => {
            try {
                const body = req.body && typeof req.body === 'object' ? req.body : {};
                const testKey = String(body.apiKey || '').trim();
                const testModel = ALLOWED_GEMINI_MODELS.has(body.model) ? body.model : (config.plugin_gemini_model || 'gemini-helium');
                const out = await callGeminiInteraction(
                    '「接続成功」と短く日本語で返答してください。',
                    '簡潔に1行で返答すること。',
                    {
                        timeoutMs: 35000,
                        thinkingLevel: 'minimal',
                        apiKey: testKey || config.plugin_gemini_api_key,
                        model: testModel,
                        bypassEnabled: true
                    }
                );
                res.json({ ok: true, model: out.model, latencyMs: out.latencyMs, reply: out.text.slice(0, 120) });
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        router.post('/api/plugins/gemini/analyze-video/:id', requireAdmin, async (req, res) => {
            try {
                const vid = String(req.params.id || '').trim();
                // デフォルトで概要欄下部へ追記保存 (applyToVideo: false が明示された場合のみプレビュー)
                const shouldSave = !(req.body && req.body.applyToVideo === false);
                const result = await analyzeAndSaveVideo(vid, { save: shouldSave });
                res.json(result);
            } catch (e) {
                res.status(e.message === '動画が見つかりません' ? 404 : 400).json({ ok: false, error: e.message });
            }
        });

        router.post('/api/plugins/gemini/ask-video/:id', requireGeminiAccess, async (req, res) => {
            try {
                if (config.plugin_gemini_enabled !== 1 || config.plugin_gemini_watch_qa !== 1) {
                    return res.status(403).json({ error: '視聴ページ AI 質問機能は現在オフです' });
                }
                const vid = String(req.params.id || '').trim();
                const question = stripHtmlAndCss(String((req.body && req.body.question) || ''), 400);
                if (!question) return res.status(400).json({ error: '質問を入力してください' });
                const video = await new Promise(r => db.get('SELECT id, title, description FROM videos WHERE id = ?', [vid], (_e, row) => r(row || null)));
                if (!video) return res.status(404).json({ error: '動画が見つかりません' });
                const sub = readFirstVttForVideo(vid);
                const transcript = sub.content ? parseVttToPlainLines(sub.content, 14000) : '';
                const prompt =
                    `動画タイトル: ${video.title || ''}\n` +
                    `概要: ${(video.description || '').slice(0, 1200)}\n` +
                    (transcript ? `タイムスタンプ付き字幕:\n${transcript}\n` : '字幕データなし\n') +
                    `\nユーザーからの質問: ${question}`;
                const out = await callGeminiInteraction(prompt, '動画の内容に基づいて日本語で簡潔・的確に回答すること。該当箇所のタイムスタンプ(MM:SS)が分かれば併記すること。');
                res.json({ ok: true, model: out.model, answer: stripHtmlAndCss(out.text, 2000) });
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        // 1-B. AI タイトル・キャッチコピー・タグ提案 (管理者限定)
        router.post('/api/plugins/gemini/suggest-titles/:id', requireAdmin, async (req, res) => {
            try {
                if (config.plugin_gemini_enabled !== 1 || config.plugin_gemini_auto_analyze !== 1) {
                    return res.status(403).json({ error: 'AI タイトル提案機能は現在オフです' });
                }
                const vid = String(req.params.id || '').trim();
                const video = await new Promise(r => db.get('SELECT * FROM videos WHERE id = ?', [vid], (_e, row) => r(row || null)));
                if (!video) return res.status(404).json({ error: '動画が見つかりません' });
                const sub = readFirstVttForVideo(vid);
                const transcript = sub.content ? parseVttToPlainLines(sub.content, 10000) : '';
                const prompt =
                    `以下の動画の内容に合う、自然で見たくなる日本語タイトル案を5個、サムネイル用の短いキャッチコピー(12文字以内)を3個、検索用タグを6個JSONのみで返してください。\n` +
                    `形式: {"titles":["案1","案2","案3","案4","案5"],"catchphrases":["コピー1","コピー2","コピー3"],"tags":["タグ1","タグ2"]}\n` +
                    `現在のタイトル: ${video.title || ''}\n` +
                    `概要: ${(video.description || '').slice(0, 1200)}\n` +
                    (transcript ? `字幕抜粋:\n${transcript}` : '字幕なし');
                const out = await callGeminiInteraction(prompt, 'JSONオブジェクトのみを出力すること。過剰な絵文字は使わないこと。');
                const parsed = parseJsonFromAi(out.text) || {};
                const titles = Array.isArray(parsed.titles) ? parsed.titles.map(t => stripHtmlAndCss(String(t || ''), 100).trim()).filter(Boolean).slice(0, 5) : [];
                const catchphrases = Array.isArray(parsed.catchphrases) ? parsed.catchphrases.map(t => stripHtmlAndCss(String(t || ''), 40).trim()).filter(Boolean).slice(0, 4) : [];
                const tags = Array.isArray(parsed.tags) ? parsed.tags.map(t => stripHtmlAndCss(String(t || ''), 40).trim()).filter(Boolean).slice(0, 10) : [];
                res.json({ ok: true, model: out.model, latencyMs: out.latencyMs, titles, catchphrases, tags });
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        // 1-C. AI 字幕多言語翻訳 (AI権限ユーザー限定・タイムスタンプ完全維持で <lang>_gemini.vtt を生成)
        router.post('/api/plugins/gemini/translate-subtitle/:id', requireGeminiAccess, async (req, res) => {
            try {
                if (config.plugin_gemini_enabled !== 1 || config.plugin_gemini_sub_translate !== 1) {
                    return res.status(403).json({ error: 'AI 字幕翻訳機能は現在オフです' });
                }
                const vid = String(req.params.id || '').trim();
                const targetLang = String((req.body && req.body.targetLang) || 'en').trim().toLowerCase();
                if (!TRANSLATE_LANG_MAP[targetLang]) {
                    return res.status(400).json({ error: '対応言語は ja / en / ko / zh / es / fr です' });
                }
                const video = await new Promise(r => db.get('SELECT id, uploader_id, title FROM videos WHERE id = ?', [vid], (_e, row) => r(row || null)));
                if (!video) return res.status(404).json({ error: '動画が見つかりません' });
                const subDir = safeJoin(rootDir, 'uploads', vid, 'subtitles');
                let sourceContent = '';
                let sourceName = '';
                const requestedSource = String((req.body && req.body.sourceFile) || '').trim();
                if (requestedSource && /^[a-zA-Z0-9._-]+\.vtt$/.test(requestedSource)) {
                    const p = safeJoin(subDir, requestedSource);
                    if (fs.existsSync(p)) {
                        sourceName = requestedSource;
                        sourceContent = fs.readFileSync(p, 'utf8');
                    }
                }
                if (!sourceContent && fs.existsSync(subDir)) {
                    const allVtts = fs.readdirSync(subDir).filter(f => f.toLowerCase().endsWith('.vtt'));
                    const isSameTarget = (f) => {
                        const lf = f.toLowerCase();
                        return lf === `${targetLang}.vtt` || lf.startsWith(`${targetLang}_`) || lf.startsWith(`${targetLang}-`);
                    };
                    const nonTargetVtts = allVtts.filter(f => !isSameTarget(f));
                    let picked = '';
                    if (targetLang === 'ja') {
                        picked = nonTargetVtts.find(f => /^en([._-]|$)/i.test(f)) || nonTargetVtts[0] || '';
                    } else {
                        picked = nonTargetVtts.find(f => /^ja([._-]|$)/i.test(f)) || nonTargetVtts[0] || '';
                    }
                    if (picked) {
                        const p = safeJoin(subDir, picked);
                        if (fs.existsSync(p)) {
                            sourceName = picked;
                            sourceContent = fs.readFileSync(p, 'utf8');
                        }
                    }
                }
                if (!sourceContent) {
                    const first = readFirstVttForVideo(vid);
                    sourceName = first.filename;
                    sourceContent = first.content;
                }
                if (!sourceContent) {
                    return res.status(400).json({ error: '翻訳元の字幕ファイル(.vtt)が見つかりません。先に Whisper 字幕生成または字幕アップロードを行ってください。' });
                }
                const cues = parseVttCues(sourceContent);
                if (!cues.length) return res.status(400).json({ error: '翻訳対象の字幕テキストが見つかりません' });

                const started = Date.now();
                const limited = cues.slice(0, 1000);
                const BATCH = 50;
                const translatedCues = [];
                let usedModel = config.plugin_gemini_model || 'gemini-helium';

                for (let i = 0; i < limited.length; i += BATCH) {
                    const slice = limited.slice(i, i + BATCH);
                    const numbered = slice.map((c, idx) => `${idx}: ${c.text.replace(/\n/g, ' ')}`).join('\n');
                    const prompt =
                        `以下の動画字幕を自然な${TRANSLATE_LANG_MAP[targetLang]}に翻訳し、入力と同じ件数のJSON文字列配列のみを返してください。\n` +
                        `形式: ["翻訳0","翻訳1",...]\n` +
                        `動画タイトル: ${video.title || ''}\n` +
                        `字幕一覧(${slice.length}行):\n${numbered}`;
                    const out = await callGeminiInteraction(prompt, 'JSON配列のみを出力すること。行数を厳密に維持し、余計な説明は書かないこと。', {
                        timeoutMs: 60000,
                        thinkingLevel: 'minimal'
                    });
                    usedModel = out.model || usedModel;
                    const parsed = parseJsonFromAi(out.text);
                    const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.lines) ? parsed.lines : null);
                    for (let j = 0; j < slice.length; j++) {
                        const tr = arr && typeof arr[j] === 'string' && arr[j].trim()
                            ? stripHtmlAndCss(arr[j], 300).trim()
                            : slice[j].text;
                        translatedCues.push({
                            start: slice[j].start,
                            end: slice[j].end,
                            settings: slice[j].settings,
                            text: tr
                        });
                    }
                }

                fs.mkdirSync(subDir, { recursive: true });
                const filename = `${targetLang}_gemini.vtt`;
                const destPath = safeJoin(subDir, filename);
                fs.writeFileSync(destPath, buildVttFromCues(translatedCues), 'utf8');
                if (typeof onSubtitleSaved === 'function') {
                    try { onSubtitleSaved(vid, destPath); } catch {}
                }
                res.json({
                    ok: true,
                    model: usedModel,
                    sourceFile: sourceName,
                    targetLang,
                    filename,
                    cueCount: translatedCues.length,
                    truncated: cues.length > limited.length,
                    latencyMs: Date.now() - started
                });
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        // 1-D. AI 見どころ・ハイライト抽出 (AI権限ユーザー限定・タイムスタンプジャンプ対応 + 10分キャッシュ)
        router.post('/api/plugins/gemini/highlights/:id', requireGeminiAccess, async (req, res) => {
            try {
                if (config.plugin_gemini_enabled !== 1 || config.plugin_gemini_highlights !== 1) {
                    return res.status(403).json({ error: 'AI ハイライト抽出機能は現在オフです' });
                }
                const vid = String(req.params.id || '').trim();
                const force = Boolean(req.body && req.body.force);
                const cached = highlightsCache.get(vid);
                if (!force && cached && (Date.now() - cached.ts) < 10 * 60 * 1000) {
                    return res.json({ ...cached.data, cached: true });
                }
                const video = await new Promise(r => db.get('SELECT id, title, description, duration FROM videos WHERE id = ?', [vid], (_e, row) => r(row || null)));
                if (!video) return res.status(404).json({ error: '動画が見つかりません' });
                const sub = readFirstVttForVideo(vid);
                const transcript = sub.content ? parseVttToPlainLines(sub.content, 16000) : '';
                let durSec = Math.max(0, Math.floor(Number(video.duration) || 0));
                let out;
                if (transcript) {
                    const prompt =
                        `以下の動画から視聴者が飛びたくなる見どころ・重要シーンを3〜6箇所選び、JSONのみで返してください。\n` +
                        `形式: {"highlights":[{"time":"01:23","title":"18文字以内の見出し","reason":"45文字以内の見どころ説明"}]}\n` +
                        `ルール: オープニング(OP)・エンディング(ED)・イントロ・アウトロは除外し、本編の見どころだけを選ぶこと。\n` +
                        `動画タイトル: ${video.title || ''}\n` +
                        (durSec > 0 ? `動画の長さ: ${formatSecToLabel(durSec)} (${durSec}秒)\n` : '') +
                        `概要: ${(video.description || '').slice(0, 1200)}\n` +
                        `タイムスタンプ付き字幕:\n${transcript}`;
                    out = await callGeminiInteraction(prompt, 'JSONオブジェクトのみを出力すること。字幕のタイムスタンプを正確に使うこと。');
                } else {
                    // 字幕なし動画も実映像フレームから見どころを視覚抽出
                    const vSource = await visualChapters.findBestVisualSource({
                        rootDir,
                        videoId: vid,
                        safeJoin,
                        downloadFileFromRemote
                    });
                    try {
                        if (vSource && vSource.durationSec > durSec) durSec = vSource.durationSec;
                        const times = vSource && durSec >= 20 ? visualChapters.buildCoarseTimestamps(durSec, 12) : [];
                        const frames = times.length ? await visualChapters.extractFramesAtTimestamps(vSource, times, { width: 420, quality: 7, concurrency: 4 }) : [];
                        if (!frames.length) {
                            return res.status(400).json({ error: '字幕も映像フレームも取得できないためハイライトを抽出できません' });
                        }
                        const mmInput = [{
                            type: 'text',
                            text:
                                `字幕のない動画の時刻付きフレーム画像から、視聴者が飛びたくなる見どころシーンを3〜5箇所選びJSONのみで返してください。\n` +
                                `形式: {"highlights":[{"time":"01:23","title":"18文字以内の見出し","reason":"45文字以内の見どころ説明"}]}\n` +
                                `必ず渡されたフレーム時刻だけを使い、オープニング(OP)・エンディング(ED)は除外して本編の見どころのみ選ぶこと。動画タイトル: ${video.title || ''}`
                        }];
                        for (const f of frames) {
                            mmInput.push({ type: 'text', text: `[時刻 ${f.timeLabel}]` });
                            mmInput.push({ type: 'image', data: f.base64, mime_type: f.mimeType, resolution: 'low' });
                        }
                        out = await callGeminiInteraction(mmInput, 'JSONオブジェクトのみを出力すること。', { timeoutMs: 90000 });
                    } finally {
                        if (vSource && typeof vSource.cleanup === 'function') vSource.cleanup();
                    }
                }
                const parsed = parseJsonFromAi(out.text) || {};
                const rawList = Array.isArray(parsed.highlights) ? parsed.highlights : [];
                const highlights = rawList.map(h => {
                    const sec = parseTimestampToSec(h && h.time);
                    if (sec < 0) return null;
                    if (durSec > 0 && sec > durSec) return null;
                    const title = stripHtmlAndCss(String((h && h.title) || '見どころ'), 40).trim();
                    if (isOpEdTitle(title)) return null;
                    return {
                        timeSec: sec,
                        timeLabel: formatSecToLabel(sec),
                        title,
                        reason: stripHtmlAndCss(String((h && h.reason) || ''), 100).trim()
                    };
                }).filter(Boolean).sort((a, b) => a.timeSec - b.timeSec).slice(0, 8);

                const payload = { ok: true, model: out.model, latencyMs: out.latencyMs, highlights, cached: false };
                highlightsCache.set(vid, { ts: Date.now(), data: payload });
                if (highlightsCache.size > 200) highlightsCache.delete(highlightsCache.keys().next().value);
                res.json(payload);
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        // 1-E. AI コメント欄要約 (AI権限ユーザー限定・視聴者の反応まとめ + 5分キャッシュ)
        router.post('/api/plugins/gemini/summarize-comments/:id', requireGeminiAccess, async (req, res) => {
            try {
                if (config.plugin_gemini_enabled !== 1 || config.plugin_gemini_comment_summary !== 1) {
                    return res.status(403).json({ error: 'AI コメント要約機能は現在オフです' });
                }
                const vid = String(req.params.id || '').trim();
                const force = Boolean(req.body && req.body.force);
                const cached = commentSummaryCache.get(vid);
                if (!force && cached && (Date.now() - cached.ts) < 5 * 60 * 1000) {
                    return res.json({ ...cached.data, cached: true });
                }
                const rows = await new Promise(r => db.all(
                    'SELECT username, content, COALESCE(likes_count, 0) as likes_count FROM comments WHERE video_id = ? ORDER BY COALESCE(likes_count, 0) DESC, id DESC LIMIT 60',
                    [vid],
                    (err, list) => {
                        if (!err) return r(list || []);
                        db.all('SELECT username, content, 0 as likes_count FROM comments WHERE video_id = ? ORDER BY id DESC LIMIT 60', [vid], (_e2, list2) => r(list2 || []));
                    }
                ));
                if (!rows.length) {
                    return res.json({ ok: true, commentCount: 0, summary: 'まだコメントが投稿されていません。', topics: [], sentiment: 'neutral', cached: false });
                }
                const listText = rows.map(c => `- ${String(c.content || '').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n');
                const prompt =
                    `以下の動画コメント欄(${rows.length}件)の視聴者の反応を日本語で分かりやすく要約し、JSONのみで返してください。\n` +
                    `形式: {"summary":"120文字以内の全体の反応まとめ","sentiment":"positive|mixed|negative|neutral","topics":["話題1(15字以内)","話題2","話題3"]}\n` +
                    `コメント一覧:\n${listText}`;
                const out = await callGeminiInteraction(prompt, 'JSONオブジェクトのみを出力すること。客観的かつ簡潔にまとめること。');
                const parsed = parseJsonFromAi(out.text) || {};
                const summary = stripHtmlAndCss(String(parsed.summary || out.text || ''), 400).trim();
                const sentiment = ['positive', 'mixed', 'negative', 'neutral'].includes(parsed.sentiment) ? parsed.sentiment : 'neutral';
                const topics = Array.isArray(parsed.topics) ? parsed.topics.map(t => stripHtmlAndCss(String(t || ''), 30).trim()).filter(Boolean).slice(0, 5) : [];
                const payload = { ok: true, model: out.model, latencyMs: out.latencyMs, commentCount: rows.length, summary, sentiment, topics, cached: false };
                commentSummaryCache.set(vid, { ts: Date.now(), data: payload });
                if (commentSummaryCache.size > 200) commentSummaryCache.delete(commentSummaryCache.keys().next().value);
                res.json(payload);
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        // 1-F. AI 自然言語スマート検索 (AI権限ユーザー限定・あいまいな日本語クエリから公開動画カタログを推薦)
        router.post('/api/plugins/gemini/smart-search', requireGeminiAccess, async (req, res) => {
            try {
                if (config.plugin_gemini_enabled !== 1 || config.plugin_gemini_smart_search !== 1) {
                    return res.status(403).json({ error: 'AI スマート検索は現在オフです' });
                }
                const query = stripHtmlAndCss(String((req.body && req.body.query) || ''), 200).trim();
                if (!query) return res.status(400).json({ error: '検索したい内容を入力してください' });
                const catalog = await new Promise(r => db.all(
                    `SELECT v.id, v.title, v.description, v.category, v.tags, v.duration, v.views, v.thumbnail, v.created_at,
                            v.uploader_id, u.username as uploader_name, u.display_name as uploader_display_name
                     FROM videos v
                     LEFT JOIN users u ON v.uploader_id = u.id
                     WHERE v.status = 'ready' AND COALESCE(v.visibility, 'public') = 'public'
                     ORDER BY v.created_at DESC
                     LIMIT 80`,
                    [],
                    (_e, rows) => r(rows || [])
                ));
                if (!catalog.length) return res.json({ ok: true, query, results: [] });

                const lines = catalog.map(v => {
                    const desc = String(v.description || '').replace(/\s+/g, ' ').slice(0, 70);
                    return `${v.id} | ${v.title || ''} | ${v.category || ''} | ${v.tags || ''} | ${desc}`;
                }).join('\n');
                const prompt =
                    `ユーザーの検索意図に最も合う動画を以下のカタログから最大8本選び、関連度順にJSONのみで返してください。該当なしなら空配列にしてください。\n` +
                    `形式: {"matches":[{"id":"動画ID","reason":"28文字以内の一致理由"}]}\n` +
                    `ユーザーの検索: ${query}\n` +
                    `動画カタログ (id | タイトル | 種別 | タグ | 概要):\n${lines}`;
                const out = await callGeminiInteraction(prompt, 'JSONオブジェクトのみを出力すること。カタログに実在するidのみを使うこと。');
                const parsed = parseJsonFromAi(out.text) || {};
                const matches = Array.isArray(parsed.matches) ? parsed.matches : [];
                const byId = new Map(catalog.map(v => [String(v.id), v]));
                const seen = new Set();
                const results = [];
                for (const m of matches) {
                    const id = String((m && m.id) || '').trim();
                    if (!id || seen.has(id) || !byId.has(id)) continue;
                    seen.add(id);
                    const v = byId.get(id);
                    results.push({
                        ...v,
                        aiReason: stripHtmlAndCss(String((m && m.reason) || ''), 60).trim()
                    });
                    if (results.length >= 8) break;
                }
                res.json({ ok: true, model: out.model, latencyMs: out.latencyMs, query, results });
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        // ─── 2. Cloudflare 実通信テスト (Secret Key 実検証 & R2 到達確認) ───
        router.post('/api/plugins/cloudflare/test', requireAdmin, async (req, res) => {
            const b = req.body && typeof req.body === 'object' ? req.body : {};
            const siteKey = String(b.siteKey || config.plugin_cf_turnstile_site_key || '').trim();
            const secret = String(b.secret || config.plugin_cf_turnstile_secret || '').trim();
            const hosts = String(b.hostnames || config.plugin_cf_turnstile_hostnames || '').trim();
            const r2Url = String(b.r2PublicUrl || config.plugin_cf_r2_public_url || '').trim().replace(/\/+$/, '');
            const checks = [];

            if (siteKey || secret || config.plugin_cf_turnstile_enabled === 1) {
                if (!siteKey || !secret) {
                    checks.push({ name: 'Turnstile', ok: false, detail: 'Site Key と Secret Key の両方を入力してください' });
                } else {
                    try {
                        const form = new URLSearchParams({ secret, response: 'streamcast-healthcheck-probe' });
                        const r = await httpRequestJson('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                            body: form.toString(),
                            timeoutMs: 12000
                        });
                        const errs = Array.isArray(r.json && r.json['error-codes']) ? r.json['error-codes'] : [];
                        if (errs.includes('invalid-input-secret')) {
                            checks.push({ name: 'Turnstile', ok: false, detail: 'Secret Key が無効です（Cloudflare ダッシュボードで確認してください）' });
                        } else if (r.ok && r.json) {
                            checks.push({ name: 'Turnstile', ok: true, detail: `Siteverify API 接続・Secret 検証 OK（許可ホスト: ${hosts || '未設定'}）` });
                        } else {
                            checks.push({ name: 'Turnstile', ok: false, detail: `Siteverify 応答異常 (HTTP ${r.status})` });
                        }
                    } catch (e) {
                        checks.push({ name: 'Turnstile', ok: false, detail: `接続エラー: ${e.message}` });
                    }
                }
            } else {
                checks.push({ name: 'Turnstile', ok: true, detail: '未設定 / OFF' });
            }

            if (r2Url || config.plugin_cf_r2_enabled === 1) {
                if (!/^https?:\/\//i.test(r2Url)) {
                    checks.push({ name: 'Cloudflare R2', ok: false, detail: '公開URLは https:// から入力してください' });
                } else {
                    try {
                        const r = await httpRequestJson(r2Url, { method: 'HEAD', timeoutMs: 10000 });
                        const ok = r.status > 0 && r.status < 500;
                        checks.push({ name: 'Cloudflare R2', ok, detail: ok ? `疎通 OK (HTTP ${r.status} / ${r2Url})` : `サーバーエラー (HTTP ${r.status})` });
                    } catch (e) {
                        checks.push({ name: 'Cloudflare R2', ok: false, detail: `接続エラー: ${e.message}` });
                    }
                }
            } else {
                checks.push({ name: 'Cloudflare R2', ok: true, detail: '未設定 / OFF' });
            }
            res.json({ ok: checks.every(c => c.ok), checks });
        });

        // ─── 3. Firebase 実 API Key 検証テスト ───
        router.post('/api/plugins/firebase/test', requireAdmin, async (req, res) => {
            const b = req.body && typeof req.body === 'object' ? req.body : {};
            const pid = String(b.projectId || config.plugin_firebase_project_id || '').trim();
            const apiKey = String(b.apiKey || config.plugin_firebase_api_key || '').trim();
            if (!pid || !apiKey) {
                return res.status(400).json({ ok: false, error: 'Project ID と Web API Key を入力してください' });
            }
            try {
                const r = await httpRequestJson(`https://identitytoolkit.googleapis.com/v1/accounts:createAuthUri?key=${encodeURIComponent(apiKey)}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: { identifier: 'probe@example.com', continueUri: 'https://localhost' },
                    timeoutMs: 12000
                });
                const errMsg = String((r.json && r.json.error && r.json.error.message) || '');
                if (/API_KEY_INVALID|API key not valid/i.test(errMsg)) {
                    return res.status(400).json({ ok: false, error: 'Firebase Web API Key が無効です' });
                }
                res.json({
                    ok: true,
                    detail: `Firebase (${pid}) API キー実通信検証 OK (HTTP ${r.status})`
                });
            } catch (e) {
                res.status(400).json({ ok: false, error: `Firebase 通信エラー: ${e.message}` });
            }
        });

        // ─── 4. GitHub Releases / Repo 連携 (管理者限定・Releases未作成時は直近コミットも表示) ───
        router.get('/api/plugins/github/releases', requireAdmin, async (req, res) => {
            const repo = String((req.query && req.query.repo) || config.plugin_github_repo || '').trim()
                .replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
            if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
                return res.status(400).json({ ok: false, error: 'リポジトリ名は owner/repo 形式で入力してください' });
            }
            try {
                const headers = {
                    'Accept': 'application/vnd.github+json',
                    'User-Agent': 'StreamCast-Server/1.0'
                };
                if (config.plugin_github_token) headers['Authorization'] = `Bearer ${config.plugin_github_token}`;
                const r = await httpRequestJson(`https://api.github.com/repos/${repo}/releases?per_page=8`, {
                    headers,
                    timeoutMs: 12000
                });
                const data = r.json || [];
                if (!r.ok) {
                    const hint = r.status === 404 ? '（Private リポジトリの場合は Personal Access Token を入力して保存してください）'
                        : (r.status === 401 ? '（GitHub Token が無効または期限切れです）' : '');
                    return res.status(r.status).json({ ok: false, error: `${(data && data.message) || `GitHub API HTTP ${r.status}`}${hint}` });
                }
                const releases = (Array.isArray(data) ? data : []).map(rel => ({
                    tag: rel.tag_name,
                    name: rel.name || rel.tag_name,
                    publishedAt: rel.published_at,
                    url: rel.html_url,
                    draft: Boolean(rel.draft),
                    assets: (rel.assets || []).map(a => ({
                        name: a.name,
                        size: a.size,
                        downloads: a.download_count,
                        url: a.browser_download_url
                    }))
                }));
                let commits = [];
                if (!releases.length) {
                    const cr = await httpRequestJson(`https://api.github.com/repos/${repo}/commits?per_page=5`, { headers, timeoutMs: 10000 });
                    if (cr.ok && Array.isArray(cr.json)) {
                        commits = cr.json.map(c => ({
                            sha: String(c.sha || '').slice(0, 7),
                            message: String((c.commit && c.commit.message) || '').split('\n')[0].slice(0, 80),
                            date: c.commit && c.commit.author && c.commit.author.date,
                            url: c.html_url
                        }));
                    }
                }
                res.json({ ok: true, enabled: config.plugin_github_enabled === 1, repo, releases, commits });
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        router.post('/api/plugins/github/test', requireAdmin, async (req, res) => {
            const b = req.body && typeof req.body === 'object' ? req.body : {};
            const repo = String(b.repo || config.plugin_github_repo || '').trim()
                .replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
            const token = String(b.token || config.plugin_github_token || '').trim();
            if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
                return res.status(400).json({ ok: false, error: 'リポジトリ名は owner/repo 形式で入力してください' });
            }
            try {
                const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'StreamCast-Server/1.0' };
                if (token) headers['Authorization'] = `Bearer ${token}`;
                const r = await httpRequestJson(`https://api.github.com/repos/${repo}`, { headers, timeoutMs: 12000 });
                const d = r.json || {};
                if (!r.ok) {
                    const hint = r.status === 404 ? '（プライベートリポジトリの場合は Personal Access Token を入力してください）'
                        : (r.status === 401 ? '（GitHub Token が無効または期限切れです）' : '');
                    return res.status(r.status).json({ ok: false, error: `${d.message || 'HTTP ' + r.status}${hint}` });
                }
                res.json({
                    ok: true,
                    detail: `${d.full_name} (${d.private ? 'Private' : 'Public'} / branch: ${d.default_branch} / 更新: ${(d.pushed_at || '').slice(0, 10)})`
                });
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        // ─── 4b. Web からのワンクリック GitHub Push (開発元リポジトリ専用・自動インストーラー導入環境では自動無効) ───
        let gitPushInFlight = false;
        const SENSITIVE_STAGED_RE = /(^|\/)(\.env(\..*)?|.*\.sqlite.*|.*\.db|cookies\/.*|uploads\/.*|logs\/.*|whisper_venv\/.*|runtime\/.*|config\/init-admin\.json|.*\.keystore|.*\.jks|.*\.pem|.*\.key|builds\/.*\.(exe|apk|zip|blockmap))$/i;

        function isGitPushAvailable() {
            if (process.env.SC_DISABLE_WEB_GIT_PUSH === '1') return false;
            try {
                if (!fs.existsSync(path.join(rootDir, '.git'))) return false;
                const siteCfgPath = path.join(rootDir, 'config', 'site-config.json');
                if (fs.existsSync(siteCfgPath)) {
                    const sc = JSON.parse(fs.readFileSync(siteCfgPath, 'utf8'));
                    if (sc && sc.installedViaWizard === true) return false;
                }
                return true;
            } catch {
                return false;
            }
        }

        function maskSecrets(text, token) {
            let out = String(text || '');
            if (token && token.length >= 6) {
                out = out.split(token).join('***');
            }
            out = out.replace(/gh[pousr]_[A-Za-z0-9_]{12,}/g, 'gh*_***');
            out = out.replace(/github_pat_[A-Za-z0-9_]{12,}/g, 'github_pat_***');
            return out;
        }

        function runGit(args, { token = '', timeoutMs = 120000 } = {}) {
            return new Promise((resolve) => {
                const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
                if (token) {
                    const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
                    env.GIT_CONFIG_COUNT = '1';
                    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
                    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
                }
                const fullArgs = ['-c', `safe.directory=${rootDir}`, '-C', rootDir, ...args];
                const child = spawn('git', fullArgs, { cwd: rootDir, env });
                let stdout = '';
                let stderr = '';
                let finished = false;
                const timer = setTimeout(() => {
                    if (!finished) {
                        try { child.kill('SIGKILL'); } catch {}
                    }
                }, timeoutMs);
                child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
                child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
                child.on('error', (err) => {
                    clearTimeout(timer);
                    finished = true;
                    resolve({ code: -1, stdout: '', stderr: maskSecrets(err.message, token) });
                });
                child.on('close', (code) => {
                    clearTimeout(timer);
                    finished = true;
                    resolve({
                        code: typeof code === 'number' ? code : 1,
                        stdout: maskSecrets(stdout, token),
                        stderr: maskSecrets(stderr, token)
                    });
                });
            });
        }

        router.get('/api/plugins/github/git-status', requireAdmin, async (_req, res) => {
            if (!isGitPushAvailable()) {
                return res.json({ ok: true, available: false });
            }
            const [brRes, stRes, logRes, remRes] = await Promise.all([
                runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 10000 }),
                runGit(['status', '--porcelain=v1'], { timeoutMs: 15000 }),
                runGit(['log', '-1', '--format=%h|%ci|%s'], { timeoutMs: 10000 }),
                runGit(['remote', 'get-url', 'origin'], { timeoutMs: 10000 })
            ]);
            if (brRes.code !== 0) {
                return res.json({ ok: true, available: false, reason: brRes.stderr.trim() || 'git コマンドが利用できません' });
            }
            const branch = brRes.stdout.trim() || 'main';
            const lines = stRes.stdout.split(/\r?\n/).filter(Boolean);
            const changedFiles = lines.slice(0, 80).map((l) => ({
                status: l.slice(0, 2).trim() || 'M',
                path: l.slice(3).trim()
            }));
            const [hash = '', date = '', message = ''] = (logRes.stdout.trim() || '').split('|');
            let ahead = 0;
            const abRes = await runGit(['rev-list', '--count', `origin/${branch}..HEAD`], { timeoutMs: 8000 });
            if (abRes.code === 0) ahead = parseInt(abRes.stdout.trim(), 10) || 0;

            res.json({
                ok: true,
                available: true,
                branch,
                remoteUrl: remRes.code === 0 ? remRes.stdout.trim().replace(/https:\/\/[^@]+@/i, 'https://') : '',
                repo: config.plugin_github_repo || '',
                hasToken: Boolean(config.plugin_github_token),
                ahead,
                totalChanged: lines.length,
                changedFiles,
                lastCommit: { hash, date, message }
            });
        });

        router.post('/api/plugins/github/git-push', requireAdmin, async (req, res) => {
            if (!isGitPushAvailable()) {
                return res.status(403).json({ ok: false, error: 'この環境では Web Git Push 機能は無効です' });
            }
            if (gitPushInFlight) {
                return res.status(409).json({ ok: false, error: 'すでに GitHub への Push を実行中です。完了までお待ちください。' });
            }
            gitPushInFlight = true;
            const logs = [];
            try {
                const b = req.body && typeof req.body === 'object' ? req.body : {};
                const repo = String(b.repo || config.plugin_github_repo || '').trim()
                    .replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
                const token = String((b.token && b.token !== '__KEEP__') ? b.token : (config.plugin_github_token || '')).trim();
                const brRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 10000 });
                const curBranch = (brRes.code === 0 && brRes.stdout.trim() && brRes.stdout.trim() !== 'HEAD') ? brRes.stdout.trim() : 'main';
                const targetBranch = String(b.branch || curBranch).trim().replace(/[^A-Za-z0-9._\/-]/g, '') || curBranch;
                const nowStr = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false });
                const commitMsg = String(b.message || '').trim().replace(/[\r\n]+/g, ' ').slice(0, 180) || `StreamCast update (${nowStr})`;

                // 1. 全変更をステージ (.gitignore 適用)
                const addRes = await runGit(['add', '-A'], { timeoutMs: 30000 });
                if (addRes.code !== 0) {
                    throw new Error(`git add 失敗: ${addRes.stderr || addRes.stdout}`);
                }

                // 2. 機密ファイル・50MB超バイナリの誤ステージを自動除外
                const stagedRes = await runGit(['diff', '--cached', '--name-only'], { timeoutMs: 15000 });
                const stagedFiles = stagedRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                const excluded = [];
                for (const rel of stagedFiles) {
                    const abs = safeJoin(rootDir, rel);
                    let tooBig = false;
                    try {
                        if (abs && fs.existsSync(abs) && fs.statSync(abs).size > 50 * 1024 * 1024) tooBig = true;
                    } catch {}
                    if (SENSITIVE_STAGED_RE.test(rel) || tooBig) {
                        await runGit(['reset', 'HEAD', '--', rel], { timeoutMs: 10000 });
                        excluded.push(rel + (tooBig ? ' (>50MB)' : ' (機密保護)'));
                    }
                }
                if (excluded.length) {
                    logs.push(`除外されたファイル (${excluded.length}件): ${excluded.slice(0, 10).join(', ')}`);
                }

                // 3. コミット（変更がある場合のみ）
                const afterStaged = await runGit(['diff', '--cached', '--name-only'], { timeoutMs: 15000 });
                const finalStaged = afterStaged.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                let committed = false;
                if (finalStaged.length > 0) {
                    const nameRes = await runGit(['config', 'user.name'], { timeoutMs: 5000 });
                    const mailRes = await runGit(['config', 'user.email'], { timeoutMs: 5000 });
                    const commitArgs = [];
                    if (!nameRes.stdout.trim()) commitArgs.push('-c', 'user.name=StreamCast');
                    if (!mailRes.stdout.trim()) commitArgs.push('-c', 'user.email=streamcast@local');
                    commitArgs.push('commit', '-m', commitMsg);
                    const cRes = await runGit(commitArgs, { timeoutMs: 30000 });
                    if (cRes.code !== 0) {
                        throw new Error(`git commit 失敗: ${cRes.stderr || cRes.stdout}`);
                    }
                    committed = true;
                    logs.push(`コミット完了 (${finalStaged.length}ファイル): ${commitMsg}`);
                } else {
                    logs.push('新規のファイル変更なし（未プッシュコミットの送信を試行します）');
                }

                // 4. GitHub へ Push
                const pushTarget = (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && token)
                    ? `https://github.com/${repo}.git`
                    : 'origin';
                const pRes = await runGit(['push', pushTarget, `HEAD:${targetBranch}`], { token, timeoutMs: 120000 });
                if (pRes.code !== 0) {
                    const errTxt = (pRes.stderr || pRes.stdout || '').trim();
                    const hint = /401|403|Authentication failed|could not read Username/i.test(errTxt)
                        ? '\n※ GitHub Token（repo 権限付き Personal Access Token）を設定して「保存」してから再試行してください。'
                        : '';
                    throw new Error(`git push 失敗: ${errTxt}${hint}`);
                }
                const headRes = await runGit(['rev-parse', '--short', 'HEAD'], { timeoutMs: 5000 });
                const commitHash = headRes.stdout.trim();
                if (pRes.stderr.trim()) logs.push(pRes.stderr.trim());
                if (pRes.stdout.trim()) logs.push(pRes.stdout.trim());

                res.json({
                    ok: true,
                    committed,
                    pushed: true,
                    branch: targetBranch,
                    commitHash,
                    changedCount: finalStaged.length,
                    log: logs.join('\n')
                });
            } catch (e) {
                res.status(400).json({
                    ok: false,
                    error: e && e.message ? e.message : String(e),
                    log: logs.join('\n')
                });
            } finally {
                gitPushInFlight = false;
            }
        });

        // ─── 5. Web パフォーマンス監視 (Core Web Vitals / Chrome DevTools 連携) ───
        router.post('/api/plugins/perf/beacon', (req, res) => {
            if (config.plugin_perf_monitor_enabled !== 1) return res.status(204).end();
            const b = req.body && typeof req.body === 'object' ? req.body : {};
            const sample = {
                ts: Date.now(),
                page: String(b.page || '/').slice(0, 80),
                lcp: Number.isFinite(Number(b.lcp)) ? Math.max(0, Math.min(60000, Number(b.lcp))) : null,
                ttfb: Number.isFinite(Number(b.ttfb)) ? Math.max(0, Math.min(30000, Number(b.ttfb))) : null,
                cls: Number.isFinite(Number(b.cls)) ? Math.max(0, Math.min(10, Number(b.cls))) : null,
                inp: Number.isFinite(Number(b.inp)) ? Math.max(0, Math.min(30000, Number(b.inp))) : null,
                heapMb: Number.isFinite(Number(b.heapMb)) ? Math.max(0, Math.min(8192, Number(b.heapMb))) : null
            };
            perfSamples.push(sample);
            if (perfSamples.length > 500) perfSamples.shift();
            res.status(204).end();
        });

        router.get('/api/plugins/perf/summary', requireAdmin, (_req, res) => {
            const lcps = perfSamples.map(s => s.lcp).filter(v => v !== null).sort((a, b) => a - b);
            const ttfbs = perfSamples.map(s => s.ttfb).filter(v => v !== null).sort((a, b) => a - b);
            const clss = perfSamples.map(s => s.cls).filter(v => v !== null).sort((a, b) => a - b);
            const heaps = perfSamples.map(s => s.heapMb).filter(v => v !== null).sort((a, b) => a - b);
            const byPage = {};
            for (const s of perfSamples) {
                if (!byPage[s.page]) byPage[s.page] = { count: 0, lcpSum: 0, lcpCnt: 0, ttfbSum: 0, ttfbCnt: 0 };
                const p = byPage[s.page];
                p.count++;
                if (s.lcp !== null) { p.lcpSum += s.lcp; p.lcpCnt++; }
                if (s.ttfb !== null) { p.ttfbSum += s.ttfb; p.ttfbCnt++; }
            }
            const pages = Object.entries(byPage).map(([page, v]) => ({
                page,
                count: v.count,
                avgLcpMs: v.lcpCnt ? Math.round(v.lcpSum / v.lcpCnt) : null,
                avgTtfbMs: v.ttfbCnt ? Math.round(v.ttfbSum / v.ttfbCnt) : null
            })).sort((a, b) => b.count - a.count).slice(0, 12);
            res.json({
                enabled: config.plugin_perf_monitor_enabled === 1,
                totalSamples: perfSamples.length,
                lcpP50: percentile(lcps, 50),
                lcpP95: percentile(lcps, 95),
                ttfbP50: percentile(ttfbs, 50),
                clsP75: percentile(clss, 75),
                heapP95Mb: percentile(heaps, 95),
                pages
            });
        });

        router.delete('/api/plugins/perf/summary', requireAdmin, (_req, res) => {
            perfSamples.length = 0;
            res.json({ ok: true });
        });

        // ─── 6. Android / アプリ診断・クラッシュレポート ───
        router.post('/api/plugins/android/report', (req, res) => {
            if (config.plugin_android_diag_enabled !== 1) return res.status(204).end();
            const b = req.body && typeof req.body === 'object' ? req.body : {};
            androidReports.unshift({
                ts: new Date().toISOString(),
                platform: String(b.platform || 'android').slice(0, 32),
                appVersion: String(b.appVersion || '').slice(0, 32),
                device: String(b.device || '').slice(0, 120),
                level: String(b.level || 'info').slice(0, 16),
                message: stripHtmlAndCss(String(b.message || ''), 2400)
            });
            if (androidReports.length > 200) androidReports.pop();
            res.json({ ok: true });
        });

        router.get('/api/plugins/android/reports', requireAdmin, (_req, res) => {
            let latestBuild = null;
            try {
                const p = safeJoin(rootDir, 'builds', 'latest.json');
                if (fs.existsSync(p)) latestBuild = JSON.parse(fs.readFileSync(p, 'utf8'));
            } catch {}
            res.json({
                enabled: config.plugin_android_diag_enabled === 1,
                minVersionCode: config.plugin_android_min_version_code || 0,
                reports: androidReports.slice(0, 50),
                latestBuild
            });
        });

        router.delete('/api/plugins/android/reports', requireAdmin, (_req, res) => {
            androidReports.length = 0;
            res.json({ ok: true });
        });

        // 管理者テスト用: 診断レポートの受信パイプラインを1クリック検証
        router.post('/api/plugins/android/test-report', requireAdmin, (_req, res) => {
            androidReports.unshift({
                ts: new Date().toISOString(),
                platform: 'admin-test',
                appVersion: 'diagnostics',
                device: 'StreamCast Studio',
                level: 'info',
                message: '診断レポート受信テスト OK（管理画面から送信）'
            });
            if (androidReports.length > 200) androidReports.pop();
            res.json({ ok: true, count: androidReports.length });
        });
    }

    return {
        config,
        isLoaded: () => loaded,
        loadFromDb,
        saveUpdates,
        getAdminConfigView,
        getPublicConfig,
        verifyTurnstileIfEnabled,
        callGeminiInteraction,
        moderateCommentIfEnabled,
        isAutoAnalyzeReady,
        analyzeAndSaveVideo,
        mountRoutes
    };
}

module.exports = {
    createPluginManager,
    DEFAULT_PLUGIN_CONFIG,
    ALLOWED_GEMINI_MODELS,
    extractInteractionText,
    parseVttToPlainLines,
    parseVttCues,
    buildVttFromCues,
    parseJsonFromAi,
    parseTimestampToSec,
    buildAppendedAiDescription,
    mergeTagsList,
    AI_SUMMARY_START,
    AI_SUMMARY_FOOTER_WITH_CH,
    AI_SUMMARY_FOOTER_ONLY_SUM
};
