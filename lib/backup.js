// DB オンライン自動バックアップ (MySQL/MariaDB mysqldump+gzip / 純JSダンプ & SQLite VACUUM INTO + 7世代ローテーション + 拡張ROM複製)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { ALL_TABLE_NAMES, getMysqlConfigFromEnv } = require('./db');

function escapeSqlLiteral(val) {
    if (val === null || val === undefined) return 'NULL';
    if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
    if (typeof val === 'boolean') return val ? '1' : '0';
    if (Buffer.isBuffer(val)) return `0x${val.toString('hex')}`;
    const s = String(val)
        .replace(/\\/g, '\\\\')
        .replace(/\0/g, '\\0')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\x1a/g, '\\Z')
        .replace(/'/g, "\\'");
    return `'${s}'`;
}

async function runMysqldumpToGzip(destPath) {
    const cfg = getMysqlConfigFromEnv(process.env);
    const args = [
        '--single-transaction',
        '--quick',
        '--default-character-set=utf8mb4',
        '--skip-lock-tables',
        '-u', cfg.user
    ];
    if (cfg.socketPath) {
        args.push('-S', cfg.socketPath);
    } else {
        args.push('-h', cfg.host, '-P', String(cfg.port));
    }
    args.push(cfg.database);

    const env = { ...process.env };
    if (cfg.password) env.MYSQL_PWD = cfg.password;

    return new Promise((resolve, reject) => {
        const proc = spawn('mysqldump', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
        const gz = zlib.createGzip({ level: 6 });
        const out = fs.createWriteStream(destPath, { mode: 0o600 });
        let stderr = '';
        let failed = false;
        const fail = (err) => {
            if (failed) return;
            failed = true;
            try { proc.kill('SIGKILL'); } catch (e) {}
            try { out.destroy(); } catch (e) {}
            try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (e) {}
            reject(err);
        };
        proc.stderr.on('data', d => { stderr += d.toString('utf8'); });
        proc.on('error', fail);
        gz.on('error', fail);
        out.on('error', fail);
        proc.stdout.pipe(gz).pipe(out);

        let procCode = null;
        let outDone = false;
        const maybeFinish = () => {
            if (failed || procCode === null || !outDone) return;
            if (procCode !== 0) {
                return fail(new Error(`mysqldump exited with code ${procCode}: ${stderr.trim().slice(0, 200)}`));
            }
            resolve();
        };
        proc.on('close', (code) => { procCode = code; maybeFinish(); });
        out.on('finish', () => { outDone = true; maybeFinish(); });
    });
}

async function runJsMysqlDumpToGzip(db, destPath) {
    const gz = zlib.createGzip({ level: 6 });
    const out = fs.createWriteStream(destPath, { mode: 0o600 });
    gz.pipe(out);
    const writeLine = (line) => new Promise((resolve, reject) => {
        if (!gz.write(line + '\n')) gz.once('drain', resolve);
        else resolve();
    });

    await writeLine('-- StreamCast Logical MySQL Dump (JS Fallback)');
    await writeLine(`-- Generated at ${new Date().toISOString()}`);
    await writeLine('SET NAMES utf8mb4;');
    await writeLine('SET FOREIGN_KEY_CHECKS = 0;');

    for (const tbl of ALL_TABLE_NAMES) {
        try {
            const [createRows] = await db.pool.query(`SHOW CREATE TABLE \`${tbl}\``);
            if (createRows && createRows[0] && createRows[0]['Create Table']) {
                await writeLine(`\nDROP TABLE IF EXISTS \`${tbl}\`;`);
                await writeLine(createRows[0]['Create Table'] + ';');
            }
            const [rows] = await db.pool.query(`SELECT * FROM \`${tbl}\``);
            if (!rows || rows.length === 0) continue;
            const cols = Object.keys(rows[0]);
            const colList = cols.map(c => `\`${c}\``).join(', ');
            const CHUNK = 100;
            for (let i = 0; i < rows.length; i += CHUNK) {
                const slice = rows.slice(i, i + CHUNK);
                const vals = slice.map(r => '(' + cols.map(c => escapeSqlLiteral(r[c])).join(', ') + ')').join(',\n  ');
                await writeLine(`INSERT INTO \`${tbl}\` (${colList}) VALUES\n  ${vals};`);
            }
        } catch (e) {
            await writeLine(`-- Skipped table ${tbl}: ${e.message}`);
        }
    }
    await writeLine('\nSET FOREIGN_KEY_CHECKS = 1;');

    await new Promise((resolve, reject) => {
        out.on('error', reject);
        out.on('finish', resolve);
        gz.end();
    });
}

function createBackupManager({ db, rootDir, getRemoteConfig, uploadFileToRemote, sendWebhookNotification }) {
    const backupDir = path.join(rootDir, 'data', 'backups');
    try { fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 }); } catch (e) {}

    async function runBackup({ reason = 'manual', uploadRemote = true } = {}) {
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        const now = new Date();
        const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const isMySQL = Boolean(db && db.isMySQL);
        const filename = isMySQL ? `streamcast_mysql_${stamp}.sql.gz` : `streamcast_db_${stamp}.sqlite`;
        const destPath = path.join(backupDir, filename);

        if (isMySQL) {
            try {
                await runMysqldumpToGzip(destPath);
            } catch (dumpErr) {
                console.warn('[MySQL mysqldump fallback]:', dumpErr.message);
                await runJsMysqlDumpToGzip(db, destPath);
            }
        } else {
            const escapedDest = destPath.replace(/'/g, "''");
            // VACUUM INTO は WAL 稼働中でもロックを最小限にして整合性のある単一DBファイルを生成する
            await new Promise((resolve, reject) => {
                db.run(`VACUUM INTO '${escapedDest}'`, [], (err) => {
                    if (err) {
                        // 古い SQLite 等で VACUUM INTO が使えない場合は WAL checkpoint 後にコピー
                        db.exec('PRAGMA wal_checkpoint(PASSIVE);', () => {
                            try {
                                fs.copyFileSync(path.join(rootDir, 'database.sqlite'), destPath);
                                resolve();
                            } catch (cpErr) {
                                reject(cpErr);
                            }
                        });
                    } else {
                        resolve();
                    }
                });
            });
        }

        try { fs.chmodSync(destPath, 0o600); } catch (e) {}
        const size = fs.existsSync(destPath) ? fs.statSync(destPath).size : 0;
        let remoteUploaded = false;
        if (uploadRemote && typeof getRemoteConfig === 'function' && typeof uploadFileToRemote === 'function') {
            const cfg = getRemoteConfig();
            if (cfg && cfg.enabled) {
                try {
                    await uploadFileToRemote('_db_backups', filename, destPath);
                    remoteUploaded = true;
                } catch (e) {
                    console.warn('[DB Backup Remote Warn]:', e.message);
                }
            }
        }

        // 直近7世代のみローカル保持
        const all = listBackups();
        if (all.length > 7) {
            for (const old of all.slice(7)) {
                try { fs.unlinkSync(path.join(backupDir, old.filename)); } catch (e) {}
            }
        }

        console.log(`[DB Backup OK] ${filename} (${size}B, engine=${isMySQL ? 'mysql' : 'sqlite'}, reason=${reason}, remote=${remoteUploaded})`);
        if (reason === 'scheduled' && typeof sendWebhookNotification === 'function') {
            sendWebhookNotification('backup', 'DB自動バックアップ完了', `${filename} (${(size / 1024).toFixed(1)} KB)${remoteUploaded ? ' / 拡張ROMへ複製済み' : ''}`, 0x10b981);
        }
        return { filename, size, remoteUploaded, engine: isMySQL ? 'mysql' : 'sqlite', createdAt: now.toISOString() };
    }

    function isAllowedBackupFile(name) {
        return name.endsWith('.sqlite') || name.endsWith('.sql.gz') || name.endsWith('.sql');
    }

    function listBackups() {
        if (!fs.existsSync(backupDir)) return [];
        return fs.readdirSync(backupDir)
            .filter(isAllowedBackupFile)
            .map(f => {
                const st = fs.statSync(path.join(backupDir, f));
                return { filename: f, size: st.size, mtime: st.mtime.toISOString(), mtimeMs: st.mtimeMs };
            })
            .sort((a, b) => b.mtime.localeCompare(a.mtime));
    }

    function getBackupFilePath(filename) {
        const clean = path.basename(String(filename || ''));
        if (!isAllowedBackupFile(clean)) return null;
        const p = path.join(backupDir, clean);
        return fs.existsSync(p) ? p : null;
    }

    // 24時間ごとの自動バックアップチェック (最終バックアップから23時間以上経過していれば実行)
    function startScheduler() {
        const checkAndRun = () => {
            const existing = listBackups();
            const latestMs = existing.length > 0 ? new Date(existing[0].mtime).getTime() : 0;
            if ((Date.now() - latestMs) >= 23 * 3600 * 1000) {
                runBackup({ reason: 'scheduled', uploadRemote: true }).catch(err => {
                    console.warn('[Scheduled DB Backup Warn]:', err.message);
                });
            }
        };
        setTimeout(checkAndRun, 45000);
        setInterval(checkAndRun, 6 * 3600 * 1000);
    }

    return { runBackup, listBackups, getBackupFilePath, startScheduler };
}

module.exports = { createBackupManager };
