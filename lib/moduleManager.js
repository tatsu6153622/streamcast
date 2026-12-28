// StreamCast オプション機能モジュール管理（インストール / アンインストール）＆ サイトブランディング管理
// 初期セットアップ (streamcast-installer.php) および 管理画面「プラグイン」ページから共通利用されます。
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bcrypt = require('bcrypt');

const MODULE_CATALOG = [
    {
        id: 'whisper',
        name: 'Whisper AI 文字起こし',
        category: 'ai',
        description: 'ローカル Python 環境 (whisper_venv) に faster-whisper を導入し、動画音声から高精度な字幕を自動生成します。',
        diskHint: '約 800MB〜1.5GB (モデル別途)',
        pluginKey: null
    },
    {
        id: 'gemini',
        name: 'Gemini AI 機能',
        category: 'ai',
        description: '動画の自動要約・チャプター生成・タグ提案・英語字幕の日本語翻訳・視聴画面 Q&A を提供します。',
        diskHint: '軽量 (API 連携)',
        pluginKey: 'plugin_gemini_enabled',
        clearKeys: ['plugin_gemini_api_key']
    },
    {
        id: 'ytdlp',
        name: 'YouTube / Web 動画取り込み (yt-dlp)',
        category: 'media',
        description: 'YouTube・TVer・ABEMA 等の URL やプレイリストからサーバーへ動画を取り込む機能を有効化します。',
        diskHint: '約 35MB',
        pluginKey: null
    },
    {
        id: 'cloudflare',
        name: 'Cloudflare 連携 (Turnstile / R2)',
        category: 'infra',
        description: 'Cloudflare Turnstile による Bot 対策および R2 オブジェクトストレージ配信連携を提供します。',
        diskHint: '軽量 (API 連携)',
        pluginKey: 'plugin_cf_turnstile_enabled',
        extraDisableKeys: ['plugin_cf_r2_enabled'],
        clearKeys: ['plugin_cf_turnstile_secret']
    },
    {
        id: 'firebase',
        name: 'Firebase 連携 (Auth / Analytics)',
        category: 'infra',
        description: 'Google アカウントログイン、Firebase Analytics / Crashlytics / Remote Config 連携を提供します。',
        diskHint: '軽量 (SDK 連携)',
        pluginKey: 'plugin_firebase_enabled'
    },
    {
        id: 'android_diag',
        name: 'Android / アプリ診断・クラッシュ収集',
        category: 'ops',
        description: 'Android スマホ・タブレット・TV アプリからのクラッシュログ自動収集と診断レポート表示を有効化します。',
        diskHint: '軽量 (内蔵)',
        pluginKey: 'plugin_android_diag_enabled'
    },
    {
        id: 'github',
        name: 'GitHub Releases 連携',
        category: 'ops',
        description: 'GitHub リポジトリの最新リリース確認や配布リンク連携を有効化します。',
        diskHint: '軽量 (API 連携)',
        pluginKey: 'plugin_github_enabled',
        clearKeys: ['plugin_github_token']
    }
];

function commandExists(cmd) {
    try {
        const checker = process.platform === 'win32' ? 'where' : 'which';
        const r = spawnSync(checker, [cmd], { stdio: 'ignore', timeout: 3000 });
        return r && r.status === 0;
    } catch {
        return false;
    }
}

function downloadFileHttps(urlStr, destPath, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
        if (maxRedirects < 0) return reject(new Error('リダイレクト回数が上限を超えました'));
        https.get(urlStr, { headers: { 'User-Agent': 'StreamCast-ModuleManager/2.0' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                return downloadFileHttps(res.headers.location, destPath, maxRedirects - 1).then(resolve, reject);
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`ダウンロード失敗 (HTTP ${res.statusCode})`));
            }
            fs.mkdirSync(path.dirname(destPath), { recursive: true });
            const ws = fs.createWriteStream(destPath);
            res.pipe(ws);
            ws.on('finish', () => ws.close(() => resolve(destPath)));
            ws.on('error', (err) => {
                try { fs.unlinkSync(destPath); } catch {}
                reject(err);
            });
        }).on('error', reject);
    });
}

function createModuleManager({ rootDir, db, pluginManager, requireAdmin, generateStreamKey }) {
    const configDir = path.join(rootDir, 'config');
    const modulesFile = path.join(configDir, 'installed-modules.json');
    const siteConfigFile = path.join(configDir, 'site-config.json');
    const initAdminFile = path.join(configDir, 'init-admin.json');
    const whisperVenvDir = path.join(rootDir, 'whisper_venv');
    const localYtdlpPath = path.join(rootDir, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');

    const jobs = new Map();

    function ensureConfigDir() {
        try { fs.mkdirSync(configDir, { recursive: true }); } catch {}
    }

    function readJsonSafe(filePath, fallback) {
        try {
            if (fs.existsSync(filePath)) {
                return JSON.parse(fs.readFileSync(filePath, 'utf8'));
            }
        } catch {}
        return fallback;
    }

    function writeJsonSafe(filePath, data) {
        ensureConfigDir();
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    }

    // ─── サイトブランディング設定 (サービス名 / アクセントカラー / カスタムアイコン) ───
    function getSiteConfig() {
        const raw = readJsonSafe(siteConfigFile, {});
        const siteName = String(raw.siteName || process.env.SITE_NAME || 'StreamCast').trim().slice(0, 60) || 'StreamCast';
        const tagline = String(raw.tagline || '動画ストリーミング＆ライブ配信プラットフォーム').trim().slice(0, 140);
        const accentColor = /^#[0-9a-fA-F]{6}$/.test(String(raw.accentColor || '')) ? String(raw.accentColor) : '#00a8e1';
        const iconVersion = Number(raw.iconVersion || 0) || 0;
        const vq = iconVersion > 0 ? `?v=${iconVersion}` : '';
        return {
            siteName,
            tagline,
            accentColor,
            iconVersion,
            iconUrl: `/video/icon-512.png${vq}`,
            faviconUrl: `/video/favicon-32x32.png${vq}`
        };
    }

    function saveSiteConfig(patch = {}) {
        const cur = getSiteConfig();
        const next = {
            siteName: patch.siteName !== undefined ? (String(patch.siteName || '').trim().slice(0, 60) || 'StreamCast') : cur.siteName,
            tagline: patch.tagline !== undefined ? String(patch.tagline || '').trim().slice(0, 140) : cur.tagline,
            accentColor: (patch.accentColor && /^#[0-9a-fA-F]{6}$/.test(String(patch.accentColor))) ? String(patch.accentColor) : cur.accentColor,
            iconVersion: patch.iconVersion !== undefined ? Number(patch.iconVersion || 0) : cur.iconVersion
        };
        writeJsonSafe(siteConfigFile, next);
        // PWA manifest.json / manifest-ipad.json のアプリ名・テーマカラーも自動同期
        for (const mf of ['manifest.json', 'manifest-ipad.json']) {
            try {
                const mp = path.join(rootDir, 'public', mf);
                if (!fs.existsSync(mp)) continue;
                const json = JSON.parse(fs.readFileSync(mp, 'utf8'));
                json.name = mf === 'manifest-ipad.json' ? `${next.siteName} for iPad` : next.siteName;
                json.short_name = next.siteName.slice(0, 20);
                json.theme_color = next.accentColor;
                fs.writeFileSync(mp, JSON.stringify(json, null, 2), 'utf8');
            } catch {}
        }
        return getSiteConfig();
    }

    // ─── 初期セットアップからの管理者アカウント自動シード (1回限り実行して即削除) ───
    async function applyInitAdminIfNeeded() {
        if (!fs.existsSync(initAdminFile)) return;
        let data = null;
        try {
            data = JSON.parse(fs.readFileSync(initAdminFile, 'utf8'));
        } catch {
            try { fs.unlinkSync(initAdminFile); } catch {}
            return;
        }
        const username = String(data && data.username || '').trim();
        const password = String(data && data.password || '');
        const displayName = String(data && data.displayName || username).trim().slice(0, 60);
        if (!username || password.length < 8) {
            try { fs.unlinkSync(initAdminFile); } catch {}
            return;
        }
        try {
            const exists = await new Promise((resolve) => {
                db.get('SELECT id FROM users WHERE username = ? LIMIT 1', [username], (_e, row) => resolve(row || null));
            });
            if (!exists) {
                const hashed = (password.startsWith('$2a$') || password.startsWith('$2b$'))
                    ? password
                    : await bcrypt.hash(password, 10);
                const streamKey = typeof generateStreamKey === 'function'
                    ? generateStreamKey()
                    : crypto.randomBytes(16).toString('hex');
                await new Promise((resolve, reject) => {
                    db.run(
                        "INSERT INTO users (username, password, display_name, description, role, stream_key, token_version) VALUES (?, ?, ?, '', 'admin', ?, 1)",
                        [username, hashed, displayName, streamKey],
                        (err) => (err ? reject(err) : resolve())
                    );
                });
                console.log(`[Setup] 初期管理者アカウントを作成しました: ${username}`);
            }
        } catch (err) {
            console.error('[Setup] 初期管理者アカウント作成エラー:', err && err.message ? err.message : err);
        } finally {
            try { fs.unlinkSync(initAdminFile); } catch {}
        }
    }

    // ─── モジュール状態管理 ───
    function readInstalledState() {
        return readJsonSafe(modulesFile, {});
    }

    function writeInstalledState(map) {
        writeJsonSafe(modulesFile, map);
    }

    function detectModuleInstalled(modDef, stateMap) {
        const explicit = stateMap[modDef.id];
        if (modDef.id === 'whisper') {
            const venvPy = process.platform === 'win32'
                ? path.join(whisperVenvDir, 'Scripts', 'python.exe')
                : path.join(whisperVenvDir, 'bin', 'python');
            if (fs.existsSync(venvPy)) return true;
            if (explicit && explicit.installed === false) return false;
            return commandExists('whisper');
        }
        if (modDef.id === 'ytdlp') {
            if (fs.existsSync(localYtdlpPath)) return true;
            if (explicit && explicit.installed === false) return false;
            return commandExists('yt-dlp');
        }
        if (explicit && typeof explicit.installed === 'boolean') {
            return explicit.installed;
        }
        if (modDef.pluginKey && pluginManager && pluginManager.config) {
            return Number(pluginManager.config[modDef.pluginKey]) === 1;
        }
        return false;
    }

    function listModules() {
        const stateMap = readInstalledState();
        const plgCfg = (pluginManager && pluginManager.config) || {};
        return MODULE_CATALOG.map((m) => {
            const installed = detectModuleInstalled(m, stateMap);
            const enabled = m.pluginKey ? (Number(plgCfg[m.pluginKey]) === 1) : installed;
            const job = jobs.get(m.id) || { status: 'idle', action: '', logs: [], updatedAt: null, error: '' };
            return {
                id: m.id,
                name: m.name,
                category: m.category,
                description: m.description,
                diskHint: m.diskHint,
                installed,
                enabled,
                job: {
                    status: job.status,
                    action: job.action,
                    logs: (job.logs || []).slice(-40),
                    updatedAt: job.updatedAt,
                    error: job.error || ''
                }
            };
        });
    }

    function pushJobLog(id, line) {
        const j = jobs.get(id);
        if (!j) return;
        const clean = String(line || '').replace(/\r/g, '').trim();
        if (!clean) return;
        j.logs.push(`[${new Date().toLocaleTimeString('ja-JP')}] ${clean.slice(0, 300)}`);
        if (j.logs.length > 120) j.logs.splice(0, j.logs.length - 120);
        j.updatedAt = new Date().toISOString();
    }

    function runCmdStreaming(id, cmd, args, cwd) {
        return new Promise((resolve, reject) => {
            pushJobLog(id, `$ ${cmd} ${args.join(' ')}`);
            const child = spawn(cmd, args, { cwd, env: process.env });
            child.stdout.on('data', (buf) => {
                buf.toString('utf8').split('\n').forEach((l) => pushJobLog(id, l));
            });
            child.stderr.on('data', (buf) => {
                buf.toString('utf8').split('\n').forEach((l) => pushJobLog(id, l));
            });
            child.on('error', (err) => reject(err));
            child.on('close', (code) => {
                if (code === 0) resolve();
                else reject(new Error(`コマンドが終了コード ${code} で失敗しました`));
            });
        });
    }

    function startModuleInstall(modId) {
        const modDef = MODULE_CATALOG.find((m) => m.id === modId);
        if (!modDef) throw new Error('指定されたモジュールが見つかりません');
        const curJob = jobs.get(modId);
        if (curJob && (curJob.status === 'installing' || curJob.status === 'uninstalling')) {
            return curJob;
        }
        const job = { status: 'installing', action: 'install', logs: [], updatedAt: new Date().toISOString(), error: '' };
        jobs.set(modId, job);

        (async () => {
            try {
                pushJobLog(modId, `${modDef.name} のインストールを開始します...`);
                if (modId === 'whisper') {
                    const pyBin = commandExists('python3') ? 'python3' : (commandExists('python') ? 'python' : '');
                    if (!pyBin) throw new Error('Python 3 がサーバーに見つかりません。先に python3 / python3-venv を導入してください。');
                    if (!fs.existsSync(whisperVenvDir)) {
                        await runCmdStreaming(modId, pyBin, ['-m', 'venv', whisperVenvDir], rootDir);
                    }
                    const pipBin = process.platform === 'win32'
                        ? path.join(whisperVenvDir, 'Scripts', 'pip.exe')
                        : path.join(whisperVenvDir, 'bin', 'pip');
                    await runCmdStreaming(modId, pipBin, ['install', '--upgrade', 'pip'], rootDir);
                    await runCmdStreaming(modId, pipBin, ['install', '--upgrade', 'faster-whisper'], rootDir);
                } else if (modId === 'ytdlp') {
                    const url = process.platform === 'win32'
                        ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
                        : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';
                    pushJobLog(modId, `最新の yt-dlp を取得中: ${url}`);
                    await downloadFileHttps(url, localYtdlpPath);
                    if (process.platform !== 'win32') {
                        try { fs.chmodSync(localYtdlpPath, 0o755); } catch {}
                    }
                    pushJobLog(modId, `保存完了: ${localYtdlpPath}`);
                } else if (modDef.pluginKey && pluginManager) {
                    const patch = {};
                    patch[modDef.pluginKey] = 1;
                    await pluginManager.saveUpdates(patch);
                    pushJobLog(modId, 'プラグインモジュールを有効化しました。下の設定カードからキー等を設定できます。');
                }
                const st = readInstalledState();
                st[modId] = { installed: true, installedAt: new Date().toISOString() };
                writeInstalledState(st);
                job.status = 'done';
                job.updatedAt = new Date().toISOString();
                pushJobLog(modId, `${modDef.name} のインストールが完了しました。`);
            } catch (err) {
                job.status = 'error';
                job.error = err && err.message ? err.message : String(err);
                job.updatedAt = new Date().toISOString();
                pushJobLog(modId, `エラー: ${job.error}`);
            }
        })();

        return job;
    }

    function startModuleUninstall(modId) {
        const modDef = MODULE_CATALOG.find((m) => m.id === modId);
        if (!modDef) throw new Error('指定されたモジュールが見つかりません');
        const curJob = jobs.get(modId);
        if (curJob && (curJob.status === 'installing' || curJob.status === 'uninstalling')) {
            return curJob;
        }
        const job = { status: 'uninstalling', action: 'uninstall', logs: [], updatedAt: new Date().toISOString(), error: '' };
        jobs.set(modId, job);

        (async () => {
            try {
                pushJobLog(modId, `${modDef.name} のアンインストールを開始します...`);
                if (modId === 'whisper') {
                    if (fs.existsSync(whisperVenvDir)) {
                        fs.rmSync(whisperVenvDir, { recursive: true, force: true });
                        pushJobLog(modId, `仮想環境を削除しました: ${whisperVenvDir}`);
                    } else {
                        pushJobLog(modId, 'ローカル whisper_venv は存在しません（状態のみ未インストールへ変更）。');
                    }
                } else if (modId === 'ytdlp') {
                    if (fs.existsSync(localYtdlpPath)) {
                        fs.unlinkSync(localYtdlpPath);
                        pushJobLog(modId, `バイナリを削除しました: ${localYtdlpPath}`);
                    } else {
                        pushJobLog(modId, 'ローカル yt-dlp バイナリは存在しません（状態のみ未インストールへ変更）。');
                    }
                }
                if (pluginManager) {
                    const patch = {};
                    if (modDef.pluginKey) patch[modDef.pluginKey] = 0;
                    (modDef.extraDisableKeys || []).forEach((k) => { patch[k] = 0; });
                    (modDef.clearKeys || []).forEach((k) => { patch[k] = ''; });
                    if (Object.keys(patch).length > 0) {
                        await pluginManager.saveUpdates(patch);
                        pushJobLog(modId, '関連プラグイン設定を無効化・シークレットを消去しました。');
                    }
                }
                const st = readInstalledState();
                st[modId] = { installed: false, uninstalledAt: new Date().toISOString() };
                writeInstalledState(st);
                job.status = 'done';
                job.updatedAt = new Date().toISOString();
                pushJobLog(modId, `${modDef.name} を削除しました。`);
            } catch (err) {
                job.status = 'error';
                job.error = err && err.message ? err.message : String(err);
                job.updatedAt = new Date().toISOString();
                pushJobLog(modId, `エラー: ${job.error}`);
            }
        })();

        return job;
    }

    function mountRoutes(router) {
        // 公開サイトブランディング情報 (サービス名・アイコン)
        router.get('/api/site-config', (_req, res) => {
            res.json(getSiteConfig());
        });

        // 管理者: サイト名・テーマカラー更新
        router.put('/api/admin/site-config', requireAdmin, (req, res) => {
            const b = req.body && typeof req.body === 'object' ? req.body : {};
            const cfg = saveSiteConfig({
                siteName: b.siteName,
                tagline: b.tagline,
                accentColor: b.accentColor
            });
            res.json({ ok: true, config: cfg });
        });

        // 管理者: サービスアイコン変更 (DataURL Base64 PNG/SVG/JPG/WebP)
        router.post('/api/admin/site-icon', requireAdmin, (req, res) => {
            try {
                const raw = String((req.body && req.body.dataUrl) || '').trim();
                const m = raw.match(/^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$/i);
                if (!m) return res.status(400).json({ ok: false, error: 'PNG / SVG / JPEG / WebP 画像を指定してください' });
                const ext = m[1].toLowerCase();
                const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
                if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ ok: false, error: '画像サイズは 5MB 以下にしてください' });
                const pubDir = path.join(rootDir, 'public');
                if (ext === 'svg+xml') {
                    const txt = buf.toString('utf8');
                    if (/<script|on\w+\s*=/i.test(txt)) return res.status(400).json({ ok: false, error: '安全でない SVG は登録できません' });
                    fs.writeFileSync(path.join(pubDir, 'favicon.svg'), buf);
                } else {
                    for (const name of ['icon-512.png', 'icon-192.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'favicon-32x32.png', 'favicon-16x16.png']) {
                        fs.writeFileSync(path.join(pubDir, name), buf);
                    }
                }
                const cfg = saveSiteConfig({ iconVersion: Date.now() });
                res.json({ ok: true, config: cfg });
            } catch (e) {
                res.status(500).json({ ok: false, error: e.message });
            }
        });

        // 管理者: 機能モジュール一覧・インストール・削除
        router.get('/api/plugins/modules', requireAdmin, (_req, res) => {
            res.json({
                ok: true,
                modules: listModules(),
                siteConfig: getSiteConfig()
            });
        });

        router.post('/api/plugins/modules/:id/install', requireAdmin, (req, res) => {
            try {
                const job = startModuleInstall(String(req.params.id || '').trim());
                res.json({ ok: true, job });
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        router.post('/api/plugins/modules/:id/uninstall', requireAdmin, (req, res) => {
            try {
                const job = startModuleUninstall(String(req.params.id || '').trim());
                res.json({ ok: true, job });
            } catch (e) {
                res.status(400).json({ ok: false, error: e.message });
            }
        });

        router.get('/api/plugins/modules/:id/status', requireAdmin, (req, res) => {
            const id = String(req.params.id || '').trim();
            const found = listModules().find((m) => m.id === id);
            if (!found) return res.status(404).json({ ok: false, error: 'モジュールが見つかりません' });
            res.json({ ok: true, module: found });
        });

        // 管理者: 単一 PHP インストーラーをダウンロード
        router.get('/api/admin/installer-download', requireAdmin, (_req, res) => {
            const p = path.join(rootDir, 'installer', 'streamcast-installer.php');
            if (!fs.existsSync(p)) return res.status(404).json({ error: 'インストーラーが見つかりません' });
            res.download(p, 'streamcast-installer.php');
        });
    }

    return {
        MODULE_CATALOG,
        getSiteConfig,
        saveSiteConfig,
        applyInitAdminIfNeeded,
        listModules,
        startModuleInstall,
        startModuleUninstall,
        mountRoutes
    };
}

module.exports = { createModuleManager, MODULE_CATALOG };
