// StreamCast データベース抽象化レイヤー (MySQL / MariaDB & SQLite デュアル対応)
// .env の DB_CLIENT=mysql (または mariadb) で MySQL/MariaDB へ切り替え可能。未指定時は従来の SQLite を維持。
const path = require('path');

function pad2(n) {
    return String(n).padStart(2, '0');
}

// Nodeプロセスのローカルタイムゾーン (TZ=Asia/Tokyo) で 'YYYY-MM-DD HH:MM:SS' を生成
function formatLocalDateTime(dateInput = new Date()) {
    const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (isNaN(d.getTime())) return null;
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

// Nodeプロセスのローカルタイムゾーンで 'YYYY-MM-DD' を生成
function formatLocalDate(dateInput = new Date()) {
    const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (isNaN(d.getTime())) return null;
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// 入力日時 (datetime-local '2026-12-11T13:53' / '2026-12-11 13:53' / ISO UTC / 空文字) を MySQL DATETIME 互換 'YYYY-MM-DD HH:MM:SS' に正規化
function normalizeDateTimeValue(val) {
    if (val === null || val === undefined) return null;
    if (val instanceof Date) return formatLocalDateTime(val);
    const s = String(val).trim();
    if (!s) return null;
    // ISO 8601 タイムゾーン付き (例: 2026-12-13T16:58:29.930Z, +09:00)
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
        const d = new Date(s);
        return isNaN(d.getTime()) ? null : formatLocalDateTime(d);
    }
    const norm = s.replace('T', ' ').replace(/\.\d+$/, '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(norm)) return `${norm} 00:00:00`;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(norm)) return `${norm}:00`;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(norm)) return norm;
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : formatLocalDateTime(d);
}

// Node のローカルオフセット文字列 ('+09:00' 等) を取得
function getLocalTimezoneOffsetStr() {
    const offMin = -new Date().getTimezoneOffset();
    const sign = offMin >= 0 ? '+' : '-';
    const abs = Math.abs(offMin);
    return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

// MySQL / MariaDB 用 全28テーブル定義 (InnoDB + utf8mb4_unicode_ci)
// MySQL 8.0 / MariaDB 10.x / 11.x のいずれでもエラーなく作成できるよう TEXT に DEFAULT '' を置かず、インデックス対象列は <= 191 文字に設計
const MYSQL_TABLES = [
    `CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(191) UNIQUE,
        password VARCHAR(255),
        description TEXT,
        icon VARCHAR(255),
        background VARCHAR(255),
        display_name VARCHAR(255),
        role VARCHAR(32) DEFAULT 'uploader',
        stream_key VARCHAR(191),
        token_version INT DEFAULT 1,
        must_change_password TINYINT DEFAULT 0,
        totp_secret VARCHAR(512) DEFAULT '',
        totp_enabled TINYINT DEFAULT 0,
        subtitle_settings TEXT,
        player_settings TEXT,
        history_paused TINYINT DEFAULT 0,
        channel_visibility VARCHAR(32) DEFAULT 'public',
        channel_privacy_json TEXT,
        google_sub VARCHAR(191) DEFAULT '',
        google_email VARCHAR(255) DEFAULT '',
        friend_code VARCHAR(32) DEFAULT '',
        allow_friend_watch_party TINYINT DEFAULT 1,
        show_online_status TINYINT DEFAULT 1,
        allow_friend_requests TINYINT DEFAULT 1
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS friendships (
        id INT AUTO_INCREMENT PRIMARY KEY,
        requester_id INT NOT NULL,
        addressee_id INT NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_friendships_pair (requester_id, addressee_id),
        INDEX idx_friendships_req (requester_id, status),
        INDEX idx_friendships_addr (addressee_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS client_error_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        platform VARCHAR(32) DEFAULT 'web',
        category VARCHAR(32) DEFAULT 'js_error',
        level VARCHAR(16) DEFAULT 'error',
        message TEXT,
        url TEXT,
        page_url VARCHAR(512) DEFAULT '',
        http_method VARCHAR(16) DEFAULT '',
        http_status INT DEFAULT 0,
        stack MEDIUMTEXT,
        context_json MEDIUMTEXT,
        user_id INT DEFAULT 0,
        username VARCHAR(64) DEFAULT '',
        user_agent VARCHAR(300) DEFAULT '',
        client_ip VARCHAR(64) DEFAULT '',
        app_version VARCHAR(48) DEFAULT '',
        device_info VARCHAR(191) DEFAULT '',
        session_id VARCHAR(64) DEFAULT '',
        fingerprint VARCHAR(191) DEFAULT '',
        resolved TINYINT DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_client_err_created (created_at),
        INDEX idx_client_err_plat (platform, category, resolved),
        INDEX idx_client_err_fp (fingerprint)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS user_passkeys (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        credential_id VARCHAR(191) UNIQUE NOT NULL,
        public_key TEXT NOT NULL,
        algorithm INT DEFAULT -7,
        counter BIGINT DEFAULT 0,
        kind VARCHAR(32) DEFAULT 'webauthn',
        device_name VARCHAR(128) DEFAULT '',
        transports VARCHAR(255) DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_used_at DATETIME NULL,
        INDEX idx_user_passkeys_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS user_recovery_codes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        code_hash VARCHAR(128) NOT NULL,
        used_at BIGINT DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_user_recovery_codes_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS videos (
        id VARCHAR(64) PRIMARY KEY,
        title VARCHAR(500),
        visibility VARCHAR(32),
        allowed_users TEXT,
        uploader_id INT,
        status VARCHAR(32),
        description MEDIUMTEXT,
        password VARCHAR(255),
        views INT DEFAULT 0,
        thumbnail VARCHAR(255) DEFAULT 'thumbnail.jpg',
        show_on_home TINYINT DEFAULT 1,
        scheduled_at DATETIME NULL,
        category VARCHAR(64) DEFAULT 'movie',
        tags VARCHAR(1000) DEFAULT '',
        rating VARCHAR(16) DEFAULT 'G',
        duration DOUBLE DEFAULT 0,
        is_featured TINYINT DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        orig_width INT DEFAULT 0,
        orig_height INT DEFAULT 0,
        transcode_mode VARCHAR(32) DEFAULT 'pre',
        last_viewed_at DATETIME NULL,
        storage_location VARCHAR(32) DEFAULT 'local',
        remote_size BIGINT DEFAULT 0,
        source_url VARCHAR(768) DEFAULT '',
        has_sprite TINYINT DEFAULT 0,
        archive_stream_id VARCHAR(64) DEFAULT '',
        archive_started_at DATETIME NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS comments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        video_id VARCHAR(64),
        user_id INT,
        username VARCHAR(191),
        content TEXT,
        parent_id INT DEFAULT 0,
        is_pinned TINYINT DEFAULT 0,
        is_hearted TINYINT DEFAULT 0,
        likes_count INT DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS comment_likes (
        comment_id INT NOT NULL,
        user_id INT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (comment_id, user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS user_notifications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        actor_id INT DEFAULT 0,
        type VARCHAR(32) DEFAULT 'video',
        video_id VARCHAR(64) DEFAULT '',
        title VARCHAR(300) DEFAULT '',
        body VARCHAR(500) DEFAULT '',
        url VARCHAR(500) DEFAULT '',
        is_read TINYINT DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS encoding_status (
        video_id VARCHAR(64) NOT NULL,
        quality VARCHAR(32) NOT NULL,
        status VARCHAR(32),
        progress INT DEFAULT 0,
        error_msg TEXT,
        PRIMARY KEY (video_id, quality)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS video_likes (
        video_id VARCHAR(64) NOT NULL,
        user_id INT NOT NULL,
        type VARCHAR(16),
        PRIMARY KEY (video_id, user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS subscriptions (
        subscriber_id INT NOT NULL,
        channel_id INT NOT NULL,
        PRIMARY KEY (subscriber_id, channel_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS playlists (
        id VARCHAR(64) PRIMARY KEY,
        title VARCHAR(500),
        visibility VARCHAR(32),
        user_id INT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        thumbnail VARCHAR(512),
        description MEDIUMTEXT,
        source_url VARCHAR(768) DEFAULT '',
        auto_sync_interval_hours INT DEFAULT 0,
        last_synced_at DATETIME NULL,
        metadata_json MEDIUMTEXT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS playlist_videos (
        playlist_id VARCHAR(64) NOT NULL,
        video_id VARCHAR(64) NOT NULL,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        position INT DEFAULT 0,
        season_number INT DEFAULT 1,
        PRIMARY KEY (playlist_id, video_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS playlist_seasons (
        playlist_id VARCHAR(64) NOT NULL,
        season_number INT NOT NULL,
        title VARCHAR(500),
        thumbnail VARCHAR(512),
        description TEXT,
        PRIMARY KEY (playlist_id, season_number)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS video_progress (
        user_id INT NOT NULL,
        video_id VARCHAR(64) NOT NULL,
        position DOUBLE DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, video_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS watchlist (
        user_id INT NOT NULL,
        video_id VARCHAR(64) NOT NULL,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, video_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS live_streams (
        id VARCHAR(64) PRIMARY KEY,
        title VARCHAR(500),
        description MEDIUMTEXT,
        uploader_id INT,
        stream_key VARCHAR(191) UNIQUE,
        is_live TINYINT DEFAULT 0,
        started_at DATETIME NULL,
        viewer_count INT DEFAULT 0,
        visibility VARCHAR(32) DEFAULT 'public',
        thumbnail VARCHAR(512),
        category VARCHAR(64) DEFAULT 'live',
        scheduled_at DATETIME NULL,
        save_archive TINYINT DEFAULT 1,
        password VARCHAR(255),
        slow_mode_sec INT DEFAULT 0,
        pinned_message VARCHAR(500) DEFAULT '',
        ng_words VARCHAR(1000) DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS live_chat (
        id INT AUTO_INCREMENT PRIMARY KEY,
        stream_id VARCHAR(64),
        user_id INT,
        username VARCHAR(191),
        display_name VARCHAR(255),
        message TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS daily_views (
        date VARCHAR(16) NOT NULL,
        video_id VARCHAR(64) NOT NULL,
        views INT DEFAULT 0,
        PRIMARY KEY (date, video_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS transcode_settings (
        name VARCHAR(32) PRIMARY KEY,
        height INT,
        bitrate VARCHAR(32),
        crf INT DEFAULT 23,
        preset VARCHAR(32) DEFAULT 'fast',
        maxrate VARCHAR(32),
        bufsize VARCHAR(32),
        enabled TINYINT DEFAULT 1
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS categories (
        id INT AUTO_INCREMENT PRIMARY KEY,
        slug VARCHAR(128) UNIQUE,
        name VARCHAR(255),
        sort_order INT DEFAULT 0
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS system_settings (
        \`key\` VARCHAR(128) PRIMARY KEY,
        value TEXT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        actor_id INT,
        actor_username VARCHAR(191),
        action VARCHAR(128),
        target VARCHAR(255),
        detail TEXT,
        ip VARCHAR(80),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS video_chapters (
        id INT AUTO_INCREMENT PRIMARY KEY,
        video_id VARCHAR(64),
        title VARCHAR(255),
        start_sec DOUBLE,
        end_sec DOUBLE DEFAULT 0,
        kind VARCHAR(32) DEFAULT 'chapter'
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS video_heatmap (
        video_id VARCHAR(64) NOT NULL,
        bucket INT NOT NULL,
        hits INT DEFAULT 0,
        PRIMARY KEY (video_id, bucket)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS share_links (
        token VARCHAR(128) PRIMARY KEY,
        video_id VARCHAR(64),
        created_by INT,
        expires_at VARCHAR(40),
        max_views INT DEFAULT 0,
        views_used INT DEFAULT 0,
        note VARCHAR(500) DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS user_profiles (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT,
        name VARCHAR(128),
        avatar_color VARCHAR(32) DEFAULT '#0ea5e9',
        is_kids TINYINT DEFAULT 0,
        max_rating VARCHAR(16) DEFAULT 'all',
        pin_hash VARCHAR(255) DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS profile_video_progress (
        user_id INT NOT NULL,
        profile_id INT NOT NULL,
        video_id VARCHAR(64) NOT NULL,
        position DOUBLE DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, profile_id, video_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS device_video_progress (
        user_id INT NOT NULL,
        profile_id INT NOT NULL,
        device_id VARCHAR(64) NOT NULL,
        video_id VARCHAR(64) NOT NULL,
        position DOUBLE DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, profile_id, device_id, video_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS profile_watchlist (
        user_id INT NOT NULL,
        profile_id INT NOT NULL,
        video_id VARCHAR(64) NOT NULL,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, profile_id, video_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS subtitle_cues (
        id INT AUTO_INCREMENT PRIMARY KEY,
        video_id VARCHAR(64),
        start_sec INT,
        text VARCHAR(500)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS live_chat_bans (
        stream_id VARCHAR(64) NOT NULL,
        user_id INT NOT NULL,
        banned_until VARCHAR(40),
        PRIMARY KEY (stream_id, user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS revoked_tokens (
        jti VARCHAR(128) PRIMARY KEY,
        expires_at BIGINT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS security_bans (
        ip VARCHAR(64) PRIMARY KEY,
        reason VARCHAR(255),
        banned_at BIGINT,
        expires_at BIGINT,
        strikes INT DEFAULT 1,
        manual TINYINT DEFAULT 0
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS user_devices (
        id VARCHAR(64) PRIMARY KEY,
        user_id INT NOT NULL,
        name VARCHAR(128) NOT NULL,
        device_type VARCHAR(32) DEFAULT 'android_tv',
        platform VARCHAR(32) DEFAULT 'android',
        app_version VARCHAR(32) DEFAULT '',
        capabilities TEXT,
        last_ip VARCHAR(80) DEFAULT '',
        last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS tv_auth_codes (
        device_code VARCHAR(128) PRIMARY KEY,
        user_code VARCHAR(16) UNIQUE NOT NULL,
        device_id VARCHAR(64) DEFAULT '',
        device_name VARCHAR(128) DEFAULT 'Android TV',
        device_type VARCHAR(32) DEFAULT 'android_tv',
        status VARCHAR(24) DEFAULT 'pending',
        approved_user_id INT NULL,
        approved_profile_id INT DEFAULT 0,
        issued_token TEXT,
        client_ip VARCHAR(80) DEFAULT '',
        expires_at BIGINT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
];

const MYSQL_INDEXES = [
    ['videos', 'idx_videos_status_created', 'status, created_at'],
    ['videos', 'idx_videos_status_vis_created', 'status, visibility, created_at'],
    ['videos', 'idx_videos_uploader', 'uploader_id, created_at'],
    ['videos', 'idx_videos_source_url', 'source_url(191)'],
    ['videos', 'idx_videos_category', 'category'],
    ['videos', 'idx_videos_scheduled_at', 'scheduled_at'],
    ['playlist_videos', 'idx_playlist_videos_pl_season_pos', 'playlist_id, season_number, position'],
    ['playlist_videos', 'idx_playlist_videos_vid', 'video_id'],
    ['video_progress', 'idx_video_progress_user_updated', 'user_id, updated_at'],
    ['profile_video_progress', 'idx_prof_progress_user_prof_updated', 'user_id, profile_id, updated_at'],
    ['device_video_progress', 'idx_dev_progress_user_prof_dev', 'user_id, profile_id, device_id, updated_at'],
    ['profile_watchlist', 'idx_prof_watchlist_user_prof_added', 'user_id, profile_id, added_at'],
    ['comments', 'idx_comments_video', 'video_id, id'],
    ['daily_views', 'idx_daily_views_vid_date', 'video_id, date'],
    ['encoding_status', 'idx_encoding_status_vid', 'video_id'],
    ['admin_audit_logs', 'idx_audit_logs_created', 'created_at'],
    ['video_chapters', 'idx_video_chapters_vid', 'video_id, start_sec'],
    ['subtitle_cues', 'idx_subtitle_cues_vid', 'video_id'],
    ['share_links', 'idx_share_links_vid', 'video_id'],
    ['live_chat', 'idx_live_chat_stream_id', 'stream_id, id'],
    ['user_devices', 'idx_user_devices_user', 'user_id, last_seen_at'],
    ['tv_auth_codes', 'idx_tv_auth_expires', 'expires_at'],
    ['user_recovery_codes', 'idx_user_recovery_codes_user', 'user_id'],
    ['user_notifications', 'idx_user_notif_user_read_id', 'user_id, is_read, id'],
    ['user_profiles', 'idx_user_profiles_user', 'user_id, id'],
    ['playlist_seasons', 'idx_playlist_seasons_pl', 'playlist_id, season_number'],
    ['friendships', 'idx_friendships_status_updated', 'status, updated_at']
];

const ALL_TABLE_NAMES = [
    'users', 'videos', 'comments', 'encoding_status', 'video_likes', 'subscriptions',
    'playlists', 'playlist_videos', 'playlist_seasons', 'video_progress', 'watchlist',
    'live_streams', 'live_chat', 'daily_views', 'transcode_settings', 'categories',
    'system_settings', 'admin_audit_logs', 'video_chapters', 'video_heatmap',
    'share_links', 'user_profiles', 'profile_video_progress', 'profile_watchlist',
    'subtitle_cues', 'live_chat_bans', 'revoked_tokens', 'security_bans',
    'user_devices', 'tv_auth_codes', 'user_recovery_codes'
];

// SQLite風の構文が残っていても MySQL/MariaDB で安全に解釈できるよう最小変換
function translateSqlForMySQL(sql) {
    let s = String(sql || '').trim();
    if (!s) return s;
    s = s.replace(/\bINSERT\s+OR\s+REPLACE\s+INTO\b/gi, 'REPLACE INTO');
    s = s.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, 'INSERT IGNORE INTO');
    s = s.replace(/datetime\s*\(\s*'now'\s*,\s*'localtime'\s*\)/gi, 'NOW()');
    s = s.replace(/datetime\s*\(\s*'now'\s*\)/gi, 'NOW()');
    // system_settings の予約語カラム key を保護
    if (/\bsystem_settings\b/i.test(s)) {
        s = s.replace(/\(\s*key\s*,/gi, '(`key`,');
        s = s.replace(/\bSELECT\s+key\s*,/gi, 'SELECT `key`,');
        s = s.replace(/\bWHERE\s+key\s*=/gi, 'WHERE `key` =');
    }
    return s;
}

function sanitizeParams(params) {
    if (!Array.isArray(params)) return [];
    return params.map(v => {
        if (v === undefined) return null;
        if (typeof v === 'number' && !Number.isFinite(v)) return null;
        return v;
    });
}

function parseCallbackArgs(...args) {
    let cb = null;
    while (args.length > 0 && args[args.length - 1] === undefined) {
        args.pop();
    }
    if (args.length > 0 && typeof args[args.length - 1] === 'function') {
        cb = args.pop();
    }
    while (args.length > 0 && args[args.length - 1] === undefined) {
        args.pop();
    }
    let params = [];
    if (args.length === 1 && Array.isArray(args[0])) {
        params = args[0];
    } else if (args.length === 1 && (args[0] === undefined || args[0] === null)) {
        params = [];
    } else if (args.length > 0) {
        params = args;
    }
    return { params, cb };
}

function getMysqlConfigFromEnv(env = process.env) {
    const cfg = {
        host: env.MYSQL_HOST || '127.0.0.1',
        port: parseInt(env.MYSQL_PORT || '3306', 10) || 3306,
        user: env.MYSQL_USER || 'streamcast',
        password: env.MYSQL_PASSWORD !== undefined ? env.MYSQL_PASSWORD : '',
        database: env.MYSQL_DATABASE || 'streamcast',
        connectionLimit: Math.max(2, Math.min(50, parseInt(env.MYSQL_CONNECTION_LIMIT || '25', 10) || 25)),
        waitForConnections: true,
        queueLimit: 0,
        charset: 'utf8mb4',
        dateStrings: true,
        decimalNumbers: true,
        enableKeepAlive: true,
        keepAliveInitialDelay: 10000,
        timezone: env.MYSQL_TIMEZONE || getLocalTimezoneOffsetStr()
    };
    if (env.MYSQL_SOCKET && String(env.MYSQL_SOCKET).trim()) {
        cfg.socketPath = String(env.MYSQL_SOCKET).trim();
        delete cfg.host;
        delete cfg.port;
    }
    if (env.MYSQL_SSL === '1' || env.MYSQL_SSL === 'true') {
        cfg.ssl = { rejectUnauthorized: env.MYSQL_SSL_REJECT_UNAUTHORIZED !== '0' };
    }
    const isLoopbackHost = !cfg.socketPath && ['127.0.0.1', 'localhost', '::1'].includes(String(cfg.host || '').trim().toLowerCase());
    if (isLoopbackHost || env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === '1' || env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true') {
        cfg.allowPublicKeyRetrieval = true;
    }
    return cfg;
}

function createMySQLAdapter(env = process.env) {
    let mysql;
    try {
        mysql = require('mysql2/promise');
    } catch (e) {
        console.error('[DB] DB_CLIENT=mysql が指定されていますが、mysql2 パッケージが見つかりません。');
        console.error('[DB] サーバー上で `npm install mysql2` を実行してから再起動してください。');
        throw e;
    }

    const cfg = getMysqlConfigFromEnv(env);
    const tzOffset = cfg.timezone || getLocalTimezoneOffsetStr();
    const pool = mysql.createPool(cfg);

    // 接続ごとに Node のローカルタイムゾーン (例: +09:00) を合わせ、NOW() / CURRENT_TIMESTAMP のズレを防ぐ
    if (pool.pool && typeof pool.pool.on === 'function') {
        pool.pool.on('connection', (conn) => {
            try {
                conn.query(`SET time_zone = '${tzOffset.replace(/'/g, '')}'`, () => {});
            } catch (e) {}
        });
    }

    let serializeDepth = 0;
    let serializeChain = Promise.resolve();
    let schemaResolve = null;
    const schemaReadyPromise = new Promise((res) => { schemaResolve = res; });
    let schemaInitialized = false;
    let closed = false;

    const adapter = {
        dialect: 'mysql',
        isMySQL: true,
        isSQLite: false,
        pool,
        mysqlConfig: {
            host: cfg.host || null,
            port: cfg.port || null,
            socketPath: cfg.socketPath || null,
            user: cfg.user,
            database: cfg.database,
            connectionLimit: cfg.connectionLimit
        },
        serverVersion: '',
        fulltextNgramAvailable: false,
        readyPromise: schemaReadyPromise,
        formatLocalDateTime,
        formatLocalDate,
        normalizeDateTimeValue,

        configure() {},

        // 内部スキーマ初期化 (MySQL 起動待ちリトライ + 全28テーブル + 全インデックス + 日本語ngram全文検索インデックス試行)
        async initSchema() {
            if (schemaInitialized) return;
            schemaInitialized = true;
            try {
                // サーバー再起動直後に PM2 が MySQL より先に起動した場合でも ECONNREFUSED で空読みせず待機する
                const MAX_CONNECT_RETRIES = 60;
                let verRows = null;
                for (let attempt = 1; attempt <= MAX_CONNECT_RETRIES; attempt++) {
                    try {
                        const [rows] = await pool.query('SELECT VERSION() AS ver');
                        verRows = rows;
                        break;
                    } catch (connErr) {
                        const code = String((connErr && connErr.code) || '');
                        const isTransient = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'EPIPE'].includes(code)
                            || /ECONNREFUSED|starting up|Can't connect/i.test(String((connErr && connErr.message) || ''));
                        if (!isTransient || attempt >= MAX_CONNECT_RETRIES) {
                            throw connErr;
                        }
                        if (attempt === 1 || attempt % 5 === 0) {
                            console.warn(`[DB] MySQL 起動待機中 (${attempt}/${MAX_CONNECT_RETRIES}): ${code || connErr.message}`);
                        }
                        await new Promise(r => setTimeout(r, 1500));
                    }
                }
                adapter.serverVersion = (verRows && verRows[0] && verRows[0].ver) ? String(verRows[0].ver) : 'unknown';

                for (const ddl of MYSQL_TABLES) {
                    await pool.query(ddl);
                }

                // 既存MySQLテーブルへの不足カラム自動マイグレーション (comments.parent_id 等が抜けて投稿500になる不具合を防止)
                const MYSQL_COLUMN_MIGRATIONS = [
                    ['comments', 'user_id', 'INT'],
                    ['comments', 'parent_id', 'INT DEFAULT 0'],
                    ['comments', 'is_pinned', 'TINYINT DEFAULT 0'],
                    ['comments', 'is_hearted', 'TINYINT DEFAULT 0'],
                    ['comments', 'likes_count', 'INT DEFAULT 0'],
                    ['users', 'history_paused', 'TINYINT DEFAULT 0'],
                    ['users', 'token_version', 'INT DEFAULT 1'],
                    ['users', 'must_change_password', 'TINYINT DEFAULT 0'],
                    ['users', 'totp_secret', "VARCHAR(512) DEFAULT ''"],
                    ['users', 'totp_enabled', 'TINYINT DEFAULT 0'],
                    ['users', 'subtitle_settings', 'TEXT'],
                    ['users', 'player_settings', 'TEXT'],
                    ['users', 'channel_visibility', "VARCHAR(32) DEFAULT 'public'"],
                    ['users', 'channel_privacy_json', 'TEXT'],
                    ['users', 'google_sub', "VARCHAR(191) DEFAULT ''"],
                    ['users', 'google_email', "VARCHAR(255) DEFAULT ''"],
                    ['users', 'friend_code', "VARCHAR(32) DEFAULT ''"],
                    ['users', 'allow_friend_watch_party', 'TINYINT DEFAULT 1'],
                    ['users', 'show_online_status', 'TINYINT DEFAULT 1'],
                    ['users', 'allow_friend_requests', 'TINYINT DEFAULT 1'],
                    ['playlists', 'auto_sync_interval_hours', 'INT DEFAULT 0'],
                    ['playlists', 'last_synced_at', 'DATETIME'],
                    ['playlists', 'metadata_json', 'MEDIUMTEXT'],
                    ['playlists', 'source_url', 'TEXT'],
                    ['playlists', 'description', 'TEXT'],
                    ['playlist_videos', 'season_number', 'INT DEFAULT 1'],
                    ['live_streams', 'save_archive', 'TINYINT DEFAULT 1'],
                    ['live_streams', 'slow_mode_sec', 'INT DEFAULT 0'],
                    ['live_streams', 'pinned_message', 'TEXT'],
                    ['live_streams', 'ng_words', 'TEXT'],
                    ['live_streams', 'password', 'VARCHAR(255)'],
                    ['videos', 'archive_stream_id', "VARCHAR(64) DEFAULT ''"],
                    ['videos', 'archive_started_at', 'DATETIME'],
                    ['videos', 'orig_width', 'INT DEFAULT 0'],
                    ['videos', 'orig_height', 'INT DEFAULT 0'],
                    ['videos', 'transcode_mode', "VARCHAR(32) DEFAULT 'pre'"],
                    ['videos', 'last_viewed_at', 'DATETIME'],
                    ['videos', 'storage_location', "VARCHAR(32) DEFAULT 'local'"],
                    ['videos', 'remote_size', 'BIGINT DEFAULT 0'],
                    ['videos', 'source_url', 'TEXT'],
                    ['videos', 'has_sprite', 'TINYINT DEFAULT 0'],
                    ['transcode_settings', 'enabled', 'TINYINT DEFAULT 1'],
                    ['encoding_status', 'error_msg', 'TEXT']
                ];
                try {
                    const [colRows] = await pool.query(
                        'SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()'
                    );
                    const colSet = new Set(
                        (colRows || []).map(r => `${String(r.TABLE_NAME).toLowerCase()}:${String(r.COLUMN_NAME).toLowerCase()}`)
                    );
                    for (const [tbl, col, colDef] of MYSQL_COLUMN_MIGRATIONS) {
                        const key = `${tbl.toLowerCase()}:${col.toLowerCase()}`;
                        if (colSet.has(key)) continue;
                        try {
                            await pool.query(`ALTER TABLE \`${tbl}\` ADD COLUMN \`${col}\` ${colDef}`);
                            colSet.add(key);
                            console.log(`[DB] Added missing MySQL column ${tbl}.${col}`);
                        } catch (colErr) {
                            if (colErr && colErr.errno !== 1060) {
                                console.warn(`[MySQL Column Warn] ${tbl}.${col}:`, colErr.message);
                            }
                        }
                    }
                } catch (migErr) {
                    console.warn('[MySQL Column Migration Warn]:', migErr.message);
                }

                // 既存インデックス確認しつつ安全に作成 (MySQL 8 は CREATE INDEX IF NOT EXISTS 非対応のため)
                const [existingIdxRows] = await pool.query(
                    'SELECT TABLE_NAME, INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()'
                );
                const existingIdxSet = new Set(
                    (existingIdxRows || []).map(r => `${String(r.TABLE_NAME).toLowerCase()}:${String(r.INDEX_NAME).toLowerCase()}`)
                );

                for (const [tbl, idxName, cols] of MYSQL_INDEXES) {
                    const key = `${tbl.toLowerCase()}:${idxName.toLowerCase()}`;
                    if (existingIdxSet.has(key)) continue;
                    try {
                        await pool.query(`CREATE INDEX \`${idxName}\` ON \`${tbl}\` (${cols})`);
                        existingIdxSet.add(key);
                    } catch (idxErr) {
                        if (idxErr && idxErr.errno !== 1061) {
                            console.warn(`[MySQL Index Warn] ${idxName}:`, idxErr.message);
                        }
                    }
                }

                // MySQL 8 日本語 ngram FULLTEXT インデックス (MariaDB等で ngram 非搭載ならスキップし LIKE 検索を使用)
                const ftKey = 'videos:idx_videos_ft_ngram';
                if (existingIdxSet.has(ftKey)) {
                    adapter.fulltextNgramAvailable = true;
                } else {
                    try {
                        await pool.query('CREATE FULLTEXT INDEX idx_videos_ft_ngram ON videos (title, tags, description) WITH PARSER ngram');
                        adapter.fulltextNgramAvailable = true;
                    } catch (ftErr) {
                        adapter.fulltextNgramAvailable = false;
                    }
                }

                console.log(`[DB] MySQL/MariaDB connected (${adapter.serverVersion}, db=${cfg.database}, ngramFT=${adapter.fulltextNgramAvailable})`);
            } catch (e) {
                console.error('[DB] MySQL スキーマ初期化エラー:', e.message);
                throw e;
            } finally {
                if (schemaResolve) schemaResolve();
            }
        },

        _schedule(taskFn) {
            if (serializeDepth > 0) {
                const runAfter = serializeChain.then(() => schemaReadyPromise).then(taskFn);
                serializeChain = runAfter.catch(() => {});
                return runAfter;
            }
            return schemaReadyPromise.then(taskFn);
        },

        serialize(fn) {
            serializeDepth++;
            try {
                if (typeof fn === 'function') fn();
            } finally {
                serializeDepth--;
            }
        },

        run(sql, ...args) {
            const { params, cb } = parseCallbackArgs(...args);
            const rawSql = String(sql || '').trim();
            if (/^PRAGMA\b/i.test(rawSql) || /^CREATE\s+VIRTUAL\s+TABLE\b/i.test(rawSql)) {
                if (cb) setImmediate(() => cb.call({ lastID: 0, changes: 0 }, null));
                return adapter;
            }
            const mysqlSql = translateSqlForMySQL(rawSql);
            const cleanParams = sanitizeParams(params);
            adapter._schedule(async () => {
                try {
                    const [res] = await pool.query(mysqlSql, cleanParams);
                    const ctx = {
                        lastID: (res && typeof res.insertId === 'number') ? res.insertId : 0,
                        changes: (res && typeof res.affectedRows === 'number') ? res.affectedRows : 0
                    };
                    if (cb) cb.call(ctx, null);
                } catch (err) {
                    if (cb) {
                        cb.call({ lastID: 0, changes: 0 }, err);
                    } else {
                        console.error('[MySQL run error]:', err.message, '| SQL:', mysqlSql.slice(0, 140));
                    }
                }
            });
            return adapter;
        },

        get(sql, ...args) {
            const { params, cb } = parseCallbackArgs(...args);
            const mysqlSql = translateSqlForMySQL(sql);
            const cleanParams = sanitizeParams(params);
            adapter._schedule(async () => {
                try {
                    const [rows] = await pool.query(mysqlSql, cleanParams);
                    if (cb) cb(null, Array.isArray(rows) && rows.length > 0 ? rows[0] : undefined);
                } catch (err) {
                    if (cb) cb(err, undefined);
                    else console.error('[MySQL get error]:', err.message, '| SQL:', mysqlSql.slice(0, 140));
                }
            });
            return adapter;
        },

        all(sql, ...args) {
            const { params, cb } = parseCallbackArgs(...args);
            const mysqlSql = translateSqlForMySQL(sql);
            const cleanParams = sanitizeParams(params);
            adapter._schedule(async () => {
                try {
                    const [rows] = await pool.query(mysqlSql, cleanParams);
                    if (cb) cb(null, Array.isArray(rows) ? rows : []);
                } catch (err) {
                    if (cb) cb(err, []);
                    else console.error('[MySQL all error]:', err.message, '| SQL:', mysqlSql.slice(0, 140));
                }
            });
            return adapter;
        },

        exec(sql, cb) {
            const rawSql = String(sql || '').trim();
            if (!rawSql || /^PRAGMA\b/i.test(rawSql)) {
                if (typeof cb === 'function') setImmediate(() => cb(null));
                return adapter;
            }
            const stmts = rawSql.split(';').map(s => s.trim()).filter(Boolean).filter(s => !/^PRAGMA\b/i.test(s));
            adapter._schedule(async () => {
                try {
                    for (const st of stmts) {
                        await pool.query(translateSqlForMySQL(st));
                    }
                    if (typeof cb === 'function') cb(null);
                } catch (err) {
                    if (typeof cb === 'function') cb(err);
                    else console.error('[MySQL exec error]:', err.message);
                }
            });
            return adapter;
        },

        prepare(sql) {
            const mysqlSql = translateSqlForMySQL(sql);
            const pendingCalls = [];
            const inSer = serializeDepth > 0;

            // 単純な単一行 INSERT / REPLACE は finalize 時に 200件ずつのバルクINSERTへ自動最適化
            const insertMatch = mysqlSql.match(/^((?:INSERT(?:\s+IGNORE)?|REPLACE)\s+INTO\s+[\s\S]+?\bVALUES)\s*\(([^()]+)\)\s*$/i);
            const placeholderCount = insertMatch ? (insertMatch[2].match(/\?/g) || []).length : 0;
            const canBatch = Boolean(insertMatch && placeholderCount > 0 && insertMatch[2].split(',').every(tok => tok.trim() === '?' || /^'[^']*'$|^\d+$|^NULL$/i.test(tok.trim())));

            const stmt = {
                run(...args) {
                    const { params, cb } = parseCallbackArgs(...args);
                    pendingCalls.push({ params: sanitizeParams(params), cb });
                    return stmt;
                },
                finalize(cb) {
                    const calls = pendingCalls.splice(0, pendingCalls.length);
                    const execTask = async () => {
                        let firstErr = null;
                        const hasCallbacks = calls.some(c => typeof c.cb === 'function');
                        if (canBatch && !hasCallbacks && calls.length > 1) {
                            const prefix = insertMatch[1];
                            const tupleTpl = `(${insertMatch[2]})`;
                            const CHUNK = 200;
                            for (let i = 0; i < calls.length; i += CHUNK) {
                                const slice = calls.slice(i, i + CHUNK);
                                const placeholders = slice.map(() => tupleTpl).join(', ');
                                const flatParams = [];
                                for (const item of slice) flatParams.push(...item.params);
                                try {
                                    await pool.query(`${prefix} ${placeholders}`, flatParams);
                                } catch (err) {
                                    if (!firstErr) firstErr = err;
                                    console.error('[MySQL batch prepare error]:', err.message);
                                }
                            }
                        } else {
                            for (const item of calls) {
                                try {
                                    const [res] = await pool.query(mysqlSql, item.params);
                                    if (item.cb) {
                                        item.cb.call({
                                            lastID: (res && typeof res.insertId === 'number') ? res.insertId : 0,
                                            changes: (res && typeof res.affectedRows === 'number') ? res.affectedRows : 0
                                        }, null);
                                    }
                                } catch (err) {
                                    if (!firstErr) firstErr = err;
                                    if (item.cb) item.cb.call({ lastID: 0, changes: 0 }, err);
                                    else console.error('[MySQL prepare run error]:', err.message);
                                }
                            }
                        }
                        if (typeof cb === 'function') cb(firstErr);
                    };

                    if (inSer || serializeDepth > 0) {
                        const p = serializeChain.then(() => schemaReadyPromise).then(execTask);
                        serializeChain = p.catch(() => {});
                    } else {
                        schemaReadyPromise.then(execTask);
                    }
                    return stmt;
                }
            };
            return stmt;
        },

        // 単一コネクション上でトランザクションを安全に実行
        async runInTransaction(fn) {
            await schemaReadyPromise;
            const conn = await pool.getConnection();
            try {
                await conn.beginTransaction();
                const tx = {
                    async run(sql, params = []) {
                        const [res] = await conn.query(translateSqlForMySQL(sql), sanitizeParams(params));
                        return { lastID: res.insertId || 0, changes: res.affectedRows || 0 };
                    },
                    async get(sql, params = []) {
                        const [rows] = await conn.query(translateSqlForMySQL(sql), sanitizeParams(params));
                        return Array.isArray(rows) && rows.length > 0 ? rows[0] : undefined;
                    },
                    async all(sql, params = []) {
                        const [rows] = await conn.query(translateSqlForMySQL(sql), sanitizeParams(params));
                        return Array.isArray(rows) ? rows : [];
                    }
                };
                const result = await fn(tx);
                await conn.commit();
                return result;
            } catch (err) {
                try { await conn.rollback(); } catch (e) {}
                throw err;
            } finally {
                conn.release();
            }
        },

        // 共通 Upsert ヘルパー (SQLite / MySQL 差分吸収)
        incrementDailyView(dateStr, videoId, cb) {
            const sql = 'INSERT INTO daily_views (date, video_id, views) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE views = views + 1';
            if (typeof cb === 'function') adapter.run(sql, [dateStr, videoId], cb);
            else adapter.run(sql, [dateStr, videoId]);
        },

        incrementHeatmapHit(videoId, bucket, cb) {
            const sql = 'INSERT INTO video_heatmap (video_id, bucket, hits) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE hits = hits + 1';
            if (typeof cb === 'function') adapter.run(sql, [videoId, bucket], cb);
            else adapter.run(sql, [videoId, bucket]);
        },

        upsertPlaylistSeasonPreservingThumb(playlistId, seasonNumber, title, thumbnail, cb) {
            const sql = 'INSERT INTO playlist_seasons (playlist_id, season_number, title, thumbnail) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE title = VALUES(title), thumbnail = COALESCE(VALUES(thumbnail), thumbnail)';
            if (typeof cb === 'function') adapter.run(sql, [playlistId, seasonNumber, title, thumbnail], cb);
            else adapter.run(sql, [playlistId, seasonNumber, title, thumbnail]);
        },

        close(cb) {
            if (closed) {
                if (typeof cb === 'function') setImmediate(() => cb(null));
                return;
            }
            closed = true;
            pool.end().then(() => {
                if (typeof cb === 'function') cb(null);
            }).catch((err) => {
                if (typeof cb === 'function') cb(err);
            });
        },

        gracefulClose(cb) {
            adapter.close(cb);
        }
    };

    return adapter;
}

function createSQLiteAdapter(rootDir) {
    const sqlite3 = require('sqlite3').verbose();
    const dbPath = path.join(rootDir, 'database.sqlite');
    const db = new sqlite3.Database(dbPath);
    db.configure('busyTimeout', 10000);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;', (err) => {
        if (err) console.warn('[SQLite PRAGMA warn]:', err.message);
    });

    db.dialect = 'sqlite';
    db.isMySQL = false;
    db.isSQLite = true;
    db.mysqlConfig = null;
    db.serverVersion = 'sqlite3';
    db.fulltextNgramAvailable = false;
    db.readyPromise = Promise.resolve();
    db.formatLocalDateTime = formatLocalDateTime;
    db.formatLocalDate = formatLocalDate;
    db.normalizeDateTimeValue = normalizeDateTimeValue;

    db.initSchema = async () => {};

    db.runInTransaction = (fn) => new Promise((resolve, reject) => {
        db.serialize(async () => {
            const runP = (sql, params = []) => new Promise((res, rej) => {
                db.run(sql, params, function (err) {
                    if (err) rej(err);
                    else res({ lastID: this.lastID || 0, changes: this.changes || 0 });
                });
            });
            const getP = (sql, params = []) => new Promise((res, rej) => {
                db.get(sql, params, (err, row) => err ? rej(err) : res(row));
            });
            const allP = (sql, params = []) => new Promise((res, rej) => {
                db.all(sql, params, (err, rows) => err ? rej(err) : res(rows || []));
            });
            try {
                await runP('BEGIN TRANSACTION');
                const out = await fn({ run: runP, get: getP, all: allP });
                await runP('COMMIT');
                resolve(out);
            } catch (err) {
                try { await runP('ROLLBACK'); } catch (e) {}
                reject(err);
            }
        });
    });

    db.incrementDailyView = (dateStr, videoId, cb) => {
        db.run(
            'INSERT INTO daily_views (date, video_id, views) VALUES (?, ?, 1) ON CONFLICT(date, video_id) DO UPDATE SET views = views + 1',
            [dateStr, videoId],
            cb
        );
    };

    db.incrementHeatmapHit = (videoId, bucket, cb) => {
        db.run(
            'INSERT INTO video_heatmap (video_id, bucket, hits) VALUES (?, ?, 1) ON CONFLICT(video_id, bucket) DO UPDATE SET hits = hits + 1',
            [videoId, bucket],
            cb
        );
    };

    db.upsertPlaylistSeasonPreservingThumb = (playlistId, seasonNumber, title, thumbnail, cb) => {
        db.run(
            'INSERT OR REPLACE INTO playlist_seasons (playlist_id, season_number, title, thumbnail) VALUES (?, ?, ?, COALESCE(?, (SELECT thumbnail FROM playlist_seasons WHERE playlist_id = ? AND season_number = ?)))',
            [playlistId, seasonNumber, title, thumbnail, playlistId, seasonNumber],
            cb
        );
    };

    db.gracefulClose = (cb) => {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);', () => {
            db.close((err) => {
                if (typeof cb === 'function') cb(err);
            });
        });
    };

    return db;
}

function createDatabase({ rootDir = process.cwd(), env = process.env } = {}) {
    const client = String(env.DB_CLIENT || 'sqlite').trim().toLowerCase();
    if (client === 'mysql' || client === 'mariadb') {
        const adapter = createMySQLAdapter(env);
        // 起動直後に自動で全スキーマ初期化を開始 (以降の全クエリは readyPromise 完了を待機)
        adapter.initSchema().catch((err) => {
            console.error('[DB] MySQL 接続・初期化に失敗しました:', err && err.message ? err.message : err);
        });
        return adapter;
    }
    return createSQLiteAdapter(rootDir);
}

module.exports = {
    createDatabase,
    createMySQLAdapter,
    createSQLiteAdapter,
    getMysqlConfigFromEnv,
    formatLocalDateTime,
    formatLocalDate,
    normalizeDateTimeValue,
    MYSQL_TABLES,
    MYSQL_INDEXES,
    ALL_TABLE_NAMES
};
