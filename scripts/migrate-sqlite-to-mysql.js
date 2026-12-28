#!/usr/bin/env node
// StreamCast SQLite -> MySQL / MariaDB 全データ移行・整合性検証 CLI
// 使い方:
//   node scripts/migrate-sqlite-to-mysql.js             (.env の MYSQL_* へ全テーブル移行)
//   node scripts/migrate-sqlite-to-mysql.js --truncate  (移行先の既存データを空にしてから再移行)
//   node scripts/migrate-sqlite-to-mysql.js --dry-run   (MySQLへ書き込まず SQLite 読込・変換チェックのみ)
const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const { parseEnvValue, validateMysqlInput, migrateSqliteToMysql } = require('../lib/mysqlMigrator');

(function loadDotEnv() {
    const envPath = path.join(ROOT_DIR, '.env');
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
            const k = trimmed.slice(0, eqIdx).trim();
            const v = parseEnvValue(trimmed.slice(eqIdx + 1));
            if (!process.env[k]) process.env[k] = v;
        }
    }
})();

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const TRUNCATE = args.includes('--truncate');
const sqliteIdx = args.indexOf('--sqlite');
const SQLITE_PATH = (sqliteIdx >= 0 && args[sqliteIdx + 1])
    ? path.resolve(args[sqliteIdx + 1])
    : path.join(ROOT_DIR, 'database.sqlite');

async function main() {
    console.log('===============================================');
    console.log(' StreamCast SQLite -> MySQL/MariaDB 移行ツール');
    console.log('===============================================');

    const valid = validateMysqlInput({
        host: process.env.MYSQL_HOST || '127.0.0.1',
        port: process.env.MYSQL_PORT || '3306',
        socketPath: process.env.MYSQL_SOCKET || '',
        user: process.env.MYSQL_USER || 'streamcast',
        password: process.env.MYSQL_PASSWORD || '',
        database: process.env.MYSQL_DATABASE || 'streamcast',
        connectionLimit: process.env.MYSQL_CONNECTION_LIMIT || '15'
    });
    if (!DRY_RUN && !valid.ok) {
        console.error('[ERROR]', valid.error);
        process.exit(1);
    }

    const res = await migrateSqliteToMysql({
        rootDir: ROOT_DIR,
        sqlitePath: SQLITE_PATH,
        mysqlCfg: valid.config,
        truncate: TRUNCATE,
        dryRun: DRY_RUN,
        onProgress: (ev) => {
            if (ev && ev.message) console.log(' ', ev.message);
        }
    });

    console.log('-----------------------------------------------');
    console.log(`Total Rows: SQLite=${res.totalSource} / MySQL=${res.totalTarget}`);
    if (res.recoveredSubtitleCues > 0) {
        console.log(`[Recovery] 破損していた subtitle_cues を subtitle_cues_fts から ${res.recoveredSubtitleCues}件 自動復旧しました`);
    }
    if (!res.ok) {
        console.error('[WARN] 一部テーブルで件数不一致が検出されました。');
        process.exit(1);
    }
    console.log(DRY_RUN
        ? '[OK] DRY-RUN 完了'
        : '[OK] 全28テーブルの MySQL 移行と整合性検証が完了しました！');
}

main().catch((err) => {
    console.error('[Migration Failed]:', err && err.message ? err.message : err);
    process.exit(1);
});
