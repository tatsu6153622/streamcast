// SQLite オンライン自動バックアップ (VACUUM INTO + 7世代ローテーション + 拡張ROM複製)
const fs = require('fs');
const path = require('path');

function createBackupManager({ db, rootDir, getRemoteConfig, uploadFileToRemote, sendWebhookNotification }) {
    const backupDir = path.join(rootDir, 'data', 'backups');
    try { fs.mkdirSync(backupDir, { recursive: true }); } catch (e) {}

    async function runBackup({ reason = 'manual', uploadRemote = true } = {}) {
        fs.mkdirSync(backupDir, { recursive: true });
        const now = new Date();
        const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const filename = `streamcast_db_${stamp}.sqlite`;
        const destPath = path.join(backupDir, filename);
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

        console.log(`[DB Backup OK] ${filename} (${size}B, reason=${reason}, remote=${remoteUploaded})`);
        if (reason === 'scheduled' && typeof sendWebhookNotification === 'function') {
            sendWebhookNotification('backup', 'DB自動バックアップ完了', `${filename} (${(size / 1024).toFixed(1)} KB)${remoteUploaded ? ' / 拡張ROMへ複製済み' : ''}`, 0x10b981);
        }
        return { filename, size, remoteUploaded, createdAt: now.toISOString() };
    }

    function listBackups() {
        if (!fs.existsSync(backupDir)) return [];
        return fs.readdirSync(backupDir)
            .filter(f => f.endsWith('.sqlite'))
            .map(f => {
                const st = fs.statSync(path.join(backupDir, f));
                return { filename: f, size: st.size, mtime: st.mtime.toISOString() };
            })
            .sort((a, b) => b.mtime.localeCompare(a.mtime));
    }

    function getBackupFilePath(filename) {
        const clean = path.basename(String(filename || ''));
        if (!clean.endsWith('.sqlite')) return null;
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
