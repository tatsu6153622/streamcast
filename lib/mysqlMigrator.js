// StreamCast 管理画面・CLI 共用 MySQL 自動セットアップ / 全データ移行 / .env 安全更新モジュール
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
    createMySQLAdapter,
    normalizeDateTimeValue,
    ALL_TABLE_NAMES
} = require('./db');

const AUTO_INC_TABLES = new Set([
    'users', 'comments', 'live_chat', 'categories',
    'admin_audit_logs', 'video_chapters', 'user_profiles', 'subtitle_cues'
]);

function parseEnvValue(rawVal) {
    const s = String(rawVal || '').trim();
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
        return s.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }
    if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
        return s.slice(1, -1);
    }
    return s;
}

function formatEnvValue(val) {
    const s = String(val === undefined || val === null ? '' : val);
    if (s === '') return '';
    if (/[\s"'#=`$]/.test(s)) {
        return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    }
    return s;
}

function updateEnvFile(rootDir, updates) {
    const envPath = path.join(rootDir, '.env');
    const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    const lines = existing ? existing.split(/\r?\n/) : [];
    const remaining = new Map(Object.entries(updates));
    const out = [];

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            out.push(line);
            continue;
        }
        const eqIdx = line.indexOf('=');
        if (eqIdx > 0) {
            const key = line.slice(0, eqIdx).trim();
            if (remaining.has(key)) {
                const nextVal = remaining.get(key);
                remaining.delete(key);
                if (nextVal !== undefined) {
                    out.push(`${key}=${formatEnvValue(nextVal)}`);
                }
                continue;
            }
        }
        out.push(line);
    }

    if (remaining.size > 0) {
        if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('');
        for (const [key, val] of remaining.entries()) {
            if (val !== undefined) {
                out.push(`${key}=${formatEnvValue(val)}`);
            }
        }
    }

    const content = out.join('\n').replace(/\n*$/, '\n');
    const tmpPath = `${envPath}.tmp_${process.pid}_${Date.now()}`;
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmpPath, 0o600); } catch (e) {}
    fs.renameSync(tmpPath, envPath);
    try { fs.chmodSync(envPath, 0o600); } catch (e) {}
}

function validateMysqlInput(raw = {}) {
    const host = String(raw.host !== undefined ? raw.host : '127.0.0.1').trim() || '127.0.0.1';
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(host)) {
        return { ok: false, error: 'ホスト名の形式が不正です（例: 127.0.0.1 または localhost）' };
    }
    const port = parseInt(raw.port !== undefined ? raw.port : '3306', 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, error: 'ポート番号は 1〜65535 の整数で指定してください' };
    }
    const socketPath = String(raw.socketPath || '').trim();
    if (socketPath) {
        if (!socketPath.startsWith('/') || socketPath.length > 200 || /[\r\n\0]/.test(socketPath)) {
            return { ok: false, error: 'Unixソケットパスが不正です' };
        }
    }
    const user = String(raw.user || '').trim();
    if (!user || user.length > 128 || /[\r\n\0]/.test(user)) {
        return { ok: false, error: 'MySQL ユーザー名を入力してください' };
    }
    const password = raw.password !== undefined && raw.password !== null ? String(raw.password) : '';
    if (password.length > 256 || /[\r\n\0]/.test(password)) {
        return { ok: false, error: 'パスワードに改行や制御文字は使用できません' };
    }
    const database = String(raw.database !== undefined ? raw.database : 'streamcast').trim();
    if (!database || !/^[a-zA-Z0-9_$-]{1,64}$/.test(database)) {
        return { ok: false, error: 'データベース名は英数字・アンダースコア・ハイフン（64文字以内）で入力してください' };
    }
    const connectionLimit = Math.max(2, Math.min(50, parseInt(raw.connectionLimit || '15', 10) || 15));

    return {
        ok: true,
        config: { host, port, socketPath, user, password, database, connectionLimit }
    };
}

function isMysql2Installed(rootDir) {
    try {
        require.resolve('mysql2/promise', { paths: [rootDir] });
        return true;
    } catch (e) {
        return false;
    }
}

function resolveNpmBinary() {
    const nodeDir = path.dirname(process.execPath);
    const localNpm = path.join(nodeDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
    if (fs.existsSync(localNpm)) return localNpm;
    return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function ensureMysql2Installed(rootDir, onProgress = () => {}) {
    if (isMysql2Installed(rootDir)) {
        return Promise.resolve({ installed: true, alreadyPresent: true });
    }
    const npmBin = resolveNpmBinary();
    const nodeDir = path.dirname(process.execPath);
    const env = {
        ...process.env,
        PATH: `${nodeDir}${path.delimiter}${process.env.PATH || ''}`
    };

    onProgress({ step: 'install_driver', percent: 8, message: 'MySQLドライバ (mysql2) を自動インストール中...' });

    return new Promise((resolve, reject) => {
        const proc = spawn(npmBin, ['install', 'mysql2', '--no-audit', '--no-fund'], {
            cwd: rootDir,
            env,
            stdio: ['ignore', 'pipe', 'pipe']
        });

        let outBuf = '';
        let errBuf = '';
        const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch (e) {}
            reject(new Error('mysql2 のインストールがタイムアウトしました (180秒)'));
        }, 180000);

        proc.stdout.on('data', (d) => {
            outBuf += d.toString('utf8');
            if (outBuf.length > 4000) outBuf = outBuf.slice(-4000);
        });
        proc.stderr.on('data', (d) => {
            errBuf += d.toString('utf8');
            if (errBuf.length > 4000) errBuf = errBuf.slice(-4000);
        });
        proc.on('error', (err) => {
            clearTimeout(timer);
            reject(new Error(`npm 実行失敗 (${npmBin}): ${err.message}`));
        });
        proc.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) {
                const tail = (errBuf || outBuf).trim().split(/\r?\n/).slice(-4).join(' / ').slice(0, 300);
                return reject(new Error(`mysql2 インストール失敗 (exit=${code}): ${tail}`));
            }
            if (!isMysql2Installed(rootDir)) {
                return reject(new Error('npm install 完了後も mysql2 モジュールが解決できませんでした'));
            }
            onProgress({ step: 'install_driver', percent: 20, message: 'MySQLドライバ (mysql2) の導入完了' });
            resolve({ installed: true, alreadyPresent: false });
        });
    });
}

function buildConnOptions(cfg, includeDatabase = true) {
    const opts = {
        user: cfg.user,
        password: cfg.password,
        charset: 'utf8mb4',
        connectTimeout: 10000
    };
    if (cfg.socketPath) {
        opts.socketPath = cfg.socketPath;
    } else {
        opts.host = cfg.host;
        opts.port = cfg.port;
        const isLoopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(String(cfg.host || '').trim().toLowerCase());
        if (isLoopbackHost || process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === '1' || process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true') {
            opts.allowPublicKeyRetrieval = true;
        }
    }
    if (includeDatabase && cfg.database) {
        opts.database = cfg.database;
    }
    return opts;
}

function cfgToEnvMap(cfg) {
    const map = {
        ...process.env,
        DB_CLIENT: 'mysql',
        MYSQL_HOST: cfg.host,
        MYSQL_PORT: String(cfg.port),
        MYSQL_USER: cfg.user,
        MYSQL_PASSWORD: cfg.password,
        MYSQL_DATABASE: cfg.database,
        MYSQL_CONNECTION_LIMIT: String(cfg.connectionLimit || 15)
    };
    if (cfg.socketPath) map.MYSQL_SOCKET = cfg.socketPath;
    else delete map.MYSQL_SOCKET;
    return map;
}

async function testMysqlConnection(rootDir, cfg, { autoInstallDriver = false, createDatabase = true, onProgress = () => {} } = {}) {
    if (autoInstallDriver) {
        await ensureMysql2Installed(rootDir, onProgress);
    } else if (!isMysql2Installed(rootDir)) {
        throw new Error('mysql2 ドライバが未導入です（「MySQLへ移行・切り替え」を実行すると自動インストールされます）');
    }

    const mysql = require(require.resolve('mysql2/promise', { paths: [rootDir] }));
    let databaseCreated = false;
    let conn = null;

    if (createDatabase) {
        // まずDB指定なしで接続してデータベースを自動作成試行。権限がDB限定の場合は直接接続へフォールバック。
        try {
            const adminConn = await mysql.createConnection(buildConnOptions(cfg, false));
            try {
                const [existingDbs] = await adminConn.query('SHOW DATABASES LIKE ?', [cfg.database]);
                if (!existingDbs || existingDbs.length === 0) {
                    await adminConn.query(
                        `CREATE DATABASE IF NOT EXISTS \`${cfg.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
                    );
                    databaseCreated = true;
                }
            } finally {
                await adminConn.end().catch(() => {});
            }
        } catch (preErr) {
            // DB作成権限がない専用ユーザーでも対象DBが既存なら次ステップで接続できるため続行
            if (preErr && (preErr.code === 'ER_ACCESS_DENIED_ERROR' || preErr.code === 'ECONNREFUSED' || preErr.code === 'ENOTFOUND' || preErr.code === 'ETIMEDOUT')) {
                throw preErr;
            }
        }
    }

    conn = await mysql.createConnection(buildConnOptions(cfg, true));
    try {
        const [verRows] = await conn.query('SELECT VERSION() AS ver, DATABASE() AS db_name');
        const [tblRows] = await conn.query('SHOW TABLES');
        return {
            ok: true,
            serverVersion: (verRows && verRows[0] && verRows[0].ver) ? String(verRows[0].ver) : 'unknown',
            database: (verRows && verRows[0] && verRows[0].db_name) ? String(verRows[0].db_name) : cfg.database,
            databaseCreated,
            existingTableCount: Array.isArray(tblRows) ? tblRows.length : 0
        };
    } finally {
        await conn.end().catch(() => {});
    }
}

function openSqliteReadOnly(filePath) {
    const sqlite3 = require('sqlite3');
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(filePath, sqlite3.OPEN_READONLY, (err) => {
            if (err) reject(err);
            else resolve(db);
        });
    });
}

function sqliteAll(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
    });
}

function coerceValueForMySQL(val, colMeta) {
    if (val === undefined || val === null) {
        if (colMeta && colMeta.IS_NULLABLE === 'NO' && colMeta.COLUMN_DEFAULT === null) {
            const dt = String(colMeta.DATA_TYPE || '').toLowerCase();
            if (['int', 'bigint', 'tinyint', 'smallint', 'mediumint', 'double', 'float', 'decimal'].includes(dt)) return 0;
            return '';
        }
        return null;
    }

    const dt = String((colMeta && colMeta.DATA_TYPE) || '').toLowerCase();
    if (dt === 'datetime' || dt === 'timestamp') {
        return normalizeDateTimeValue(val);
    }
    if (['int', 'bigint', 'tinyint', 'smallint', 'mediumint'].includes(dt)) {
        if (typeof val === 'boolean') return val ? 1 : 0;
        if (typeof val === 'string' && val.trim() === '') return (colMeta && colMeta.IS_NULLABLE === 'NO') ? 0 : null;
        const n = Number(val);
        if (!Number.isFinite(n)) return (colMeta && colMeta.IS_NULLABLE === 'NO') ? 0 : null;
        return Math.trunc(n);
    }
    if (['double', 'float', 'decimal'].includes(dt)) {
        if (typeof val === 'string' && val.trim() === '') return 0;
        const n = Number(val);
        return Number.isFinite(n) ? n : 0;
    }
    if (dt === 'varchar' || dt === 'char') {
        const s = String(val);
        const maxLen = Number((colMeta && colMeta.CHARACTER_MAXIMUM_LENGTH) || 0);
        if (maxLen > 0 && s.length > maxLen) {
            return s.slice(0, maxLen);
        }
        return s;
    }
    return typeof val === 'object' ? JSON.stringify(val) : String(val);
}

async function readSqliteTableRows(sqDb, tableName) {
    const exists = await sqliteAll(
        sqDb,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        [tableName]
    );
    if (exists.length === 0) {
        return { rows: [], recoveredFromFts: false, missing: true };
    }

    try {
        const rows = await sqliteAll(sqDb, `SELECT * FROM "${tableName}"`);
        return { rows, recoveredFromFts: false, missing: false };
    } catch (err) {
        if (tableName === 'subtitle_cues' && /malformed|corrupt/i.test(String(err.message || ''))) {
            const ftsRows = await sqliteAll(
                sqDb,
                "SELECT rowid AS id, video_id, CAST(start_sec AS INTEGER) AS start_sec, text FROM subtitle_cues_fts"
            );
            return { rows: ftsRows, recoveredFromFts: true, missing: false };
        }
        throw err;
    }
}

async function migrateSqliteToMysql({
    rootDir,
    sqlitePath = path.join(rootDir, 'database.sqlite'),
    mysqlCfg,
    truncate = false,
    dryRun = false,
    skipDataCopy = false,
    onProgress = () => {}
}) {
    let connInfo = null;
    if (!dryRun) {
        await ensureMysql2Installed(rootDir, onProgress);
        onProgress({ step: 'connect', percent: 25, message: `MySQL (${mysqlCfg.host}:${mysqlCfg.port} / ${mysqlCfg.database}) へ接続・DB確認中...` });
        connInfo = await testMysqlConnection(rootDir, mysqlCfg, { autoInstallDriver: false, createDatabase: true, onProgress });
    }

    let myDb = null;
    let sqDb = null;
    const summary = [];
    let totalSource = 0;
    let totalTarget = 0;
    let recoveredSubtitleCues = 0;

    try {
        if (!dryRun) {
            onProgress({ step: 'schema', percent: 32, message: 'MySQL 全28テーブルとインデックスを初期化中...' });
            myDb = createMySQLAdapter(cfgToEnvMap(mysqlCfg));
            await myDb.initSchema();
        }

        if (skipDataCopy || !fs.existsSync(sqlitePath)) {
            onProgress({ step: 'done', percent: 95, message: skipDataCopy ? 'スキーマ初期化完了（既存データ移行スキップ）' : 'SQLiteファイル未存在のため新規MySQLスキーマのみ初期化完了' });
            return {
                ok: true,
                serverVersion: (connInfo && connInfo.serverVersion) || (myDb && myDb.serverVersion) || '',
                databaseCreated: Boolean(connInfo && connInfo.databaseCreated),
                totalSource: 0,
                totalTarget: 0,
                recoveredSubtitleCues: 0,
                summary
            };
        }

        sqDb = await openSqliteReadOnly(sqlitePath);
        if (!dryRun) {
            await myDb.pool.query('SET FOREIGN_KEY_CHECKS = 0');
        }

        const totalTables = ALL_TABLE_NAMES.length;
        for (let tIdx = 0; tIdx < totalTables; tIdx++) {
            const table = ALL_TABLE_NAMES[tIdx];
            const pct = 35 + Math.round(((tIdx + 1) / totalTables) * 58);
            const { rows, recoveredFromFts, missing } = await readSqliteTableRows(sqDb, table);
            totalSource += rows.length;
            if (recoveredFromFts) recoveredSubtitleCues = rows.length;

            if (dryRun) {
                summary.push({ table, source: rows.length, target: rows.length, ok: true, recoveredFromFts, missing });
                onProgress({ step: 'migrate', percent: pct, table, doneTables: tIdx + 1, totalTables, migratedRows: totalSource, message: `[DRY-RUN] ${table}: ${rows.length}件` });
                continue;
            }

            const [colRows] = await myDb.pool.query(
                `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, CHARACTER_MAXIMUM_LENGTH
                 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
                 ORDER BY ORDINAL_POSITION`,
                [table]
            );
            const colMetaMap = new Map(colRows.map(c => [c.COLUMN_NAME, c]));
            const targetCols = colRows.map(c => c.COLUMN_NAME);

            if (truncate) {
                await myDb.pool.query(`TRUNCATE TABLE \`${table}\``);
            }

            if (rows.length > 0) {
                const sampleKeys = new Set();
                for (const r of rows) {
                    for (const k of Object.keys(r)) sampleKeys.add(k);
                }
                const useCols = targetCols.filter(c => sampleKeys.has(c));
                const colListSql = useCols.map(c => `\`${c}\``).join(', ');
                const tuplePlaceholder = `(${useCols.map(() => '?').join(', ')})`;
                const insertVerb = truncate ? 'INSERT INTO' : 'REPLACE INTO';

                const CHUNK = 200;
                for (let i = 0; i < rows.length; i += CHUNK) {
                    const slice = rows.slice(i, i + CHUNK);
                    const placeholders = slice.map(() => tuplePlaceholder).join(', ');
                    const flatParams = [];
                    for (const r of slice) {
                        for (const c of useCols) {
                            flatParams.push(coerceValueForMySQL(r[c], colMetaMap.get(c)));
                        }
                    }
                    await myDb.pool.query(
                        `${insertVerb} \`${table}\` (${colListSql}) VALUES ${placeholders}`,
                        flatParams
                    );
                }
            }

            if (AUTO_INC_TABLES.has(table) && rows.length > 0) {
                const [maxRows] = await myDb.pool.query(`SELECT COALESCE(MAX(id), 0) AS max_id FROM \`${table}\``);
                const nextId = Number((maxRows && maxRows[0] && maxRows[0].max_id) || 0) + 1;
                await myDb.pool.query(`ALTER TABLE \`${table}\` AUTO_INCREMENT = ${nextId}`);
            }

            const [cntRows] = await myDb.pool.query(`SELECT COUNT(*) AS c FROM \`${table}\``);
            const targetCount = Number((cntRows && cntRows[0] && cntRows[0].c) || 0);
            totalTarget += targetCount;
            const ok = truncate ? (targetCount === rows.length) : (targetCount >= rows.length);
            summary.push({ table, source: rows.length, target: targetCount, ok, recoveredFromFts, missing });

            onProgress({
                step: 'migrate',
                percent: pct,
                table,
                doneTables: tIdx + 1,
                totalTables,
                migratedRows: totalTarget,
                message: `${table}: ${rows.length}件 → MySQL ${targetCount}件${recoveredFromFts ? ' (破損字幕を自動復旧)' : ''}`
            });
        }

        if (!dryRun) {
            await myDb.pool.query('SET FOREIGN_KEY_CHECKS = 1');
        }

        const hasMismatch = summary.some(s => !s.ok);
        return {
            ok: !hasMismatch,
            serverVersion: (connInfo && connInfo.serverVersion) || (myDb && myDb.serverVersion) || '',
            databaseCreated: Boolean(connInfo && connInfo.databaseCreated),
            totalSource,
            totalTarget,
            recoveredSubtitleCues,
            summary
        };
    } finally {
        if (sqDb) await new Promise(r => sqDb.close(() => r()));
        if (myDb) await new Promise(r => myDb.close(() => r()));
    }
}

module.exports = {
    parseEnvValue,
    formatEnvValue,
    updateEnvFile,
    validateMysqlInput,
    isMysql2Installed,
    ensureMysql2Installed,
    testMysqlConnection,
    migrateSqliteToMysql
};
