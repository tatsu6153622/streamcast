<?php
/**
 * StreamCast ワンファイル自動インストーラー & 初期セットアップウィザード (v2.1)
 *
 * 3つの環境すべてに対応:
 *  1) Node.js 導入済みサーバー -> フル機能版 StreamCast をそのまま導入・起動
 *  2) Node.js 未導入サーバー (sudo 不可含む) -> 公式ポータブル Node.js v22 LTS を自動ダウンロード＆導入してフル機能版を起動
 *  3) Node.js / exec() 不可の PHP 共用レンタルサーバー -> Node.js 不要の「PHP 単体版 StreamCast」を自動生成して即稼働
 *
 * 使い方: このファイル (streamcast-installer.php) をサーバーに 1 つだけ置いてブラウザで開くだけ。
 * 完了後は画面上の「インストーラーを削除」ボタンで必ず削除してください。
 */
declare(strict_types=1);

@ini_set('display_errors', '0');
@set_time_limit(600);

session_set_cookie_params([
    'httponly' => true,
    'samesite' => 'Strict',
    'secure' => (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off'),
]);
session_start();

if (empty($_SESSION['sc_csrf'])) {
    $_SESSION['sc_csrf'] = bin2hex(random_bytes(24));
}
$CSRF = $_SESSION['sc_csrf'];
$LOCK_FILE = __DIR__ . '/.streamcast-installer.lock';
$IS_LOCKED = is_file($LOCK_FILE);

function sc_json(array $data, int $code = 200): void {
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function sc_require_csrf(): void {
    $tok = (string)($_SERVER['HTTP_X_CSRF_TOKEN'] ?? $_POST['csrf'] ?? '');
    if (!hash_equals((string)($_SESSION['sc_csrf'] ?? ''), $tok)) {
        sc_json(['ok' => false, 'error' => 'セッション検証 (CSRF) に失敗しました。ページを再読み込みしてください。'], 403);
    }
}

function sc_exec_available(): bool {
    if (!function_exists('exec')) return false;
    $disabled = array_map('trim', explode(',', (string)ini_get('disable_functions')));
    return !in_array('exec', $disabled, true);
}

function sc_is_win(): bool {
    return DIRECTORY_SEPARATOR === '\\';
}

function sc_build_env_path(string $extraBinDir = ''): string {
    $sep = sc_is_win() ? ';' : ':';
    $cur = (string)(getenv('PATH') ?: (sc_is_win() ? '' : '/usr/local/bin:/usr/bin:/bin'));
    $parts = [];
    if ($extraBinDir !== '' && is_dir($extraBinDir)) $parts[] = $extraBinDir;
    if (!sc_is_win()) {
        foreach (['/usr/local/bin', '/opt/homebrew/bin', '/opt/node/bin'] as $d) {
            if (is_dir($d)) $parts[] = $d;
        }
        $home = (string)(getenv('HOME') ?: '');
        if ($home !== '') {
            if (is_dir($home . '/.volta/bin')) $parts[] = $home . '/.volta/bin';
            if (is_dir($home . '/node/bin')) $parts[] = $home . '/node/bin';
            $nvmBins = @glob($home . '/.nvm/versions/node/v*/bin');
            if (is_array($nvmBins) && !empty($nvmBins)) {
                rsort($nvmBins);
                $parts[] = $nvmBins[0];
            }
        }
    }
    if ($cur !== '') $parts[] = $cur;
    return implode($sep, array_unique(array_filter($parts)));
}

function sc_proc_open_available(): bool {
    if (!function_exists('proc_open')) return false;
    $disabled = array_map('trim', explode(',', (string)ini_get('disable_functions')));
    return !in_array('proc_open', $disabled, true);
}

function sc_spawn_detached(string $nodeBin, string $installDir, string $logPath, string $pidFile, string $extraBinDir = '', int $port = 3000): string {
    @mkdir(dirname($logPath), 0755, true);
    if (sc_is_win()) {
        @pclose(@popen('start /B "" ' . escapeshellarg($nodeBin) . ' ' . escapeshellarg($installDir . '/server.js'), 'r'));
        return 'Windows バックグラウンドプロセスとして起動しました。';
    }
    // 既存プロセスがあれば停止（ポート競合防止）
    if (is_file($pidFile)) {
        $oldPid = (int)trim((string)@file_get_contents($pidFile));
        if ($oldPid > 1) {
            @exec('kill ' . $oldPid . ' >/dev/null 2>&1 || true');
            usleep(300000);
        }
    }
    $pathVal = sc_build_env_path($extraBinDir);
    $shCmd = 'export PATH=' . escapeshellarg($pathVal)
        . '; export HOME=' . escapeshellarg($installDir)
        . '; export PORT=' . $port
        . '; cd ' . escapeshellarg($installDir)
        . ' && ( if command -v setsid >/dev/null 2>&1; then setsid ' . escapeshellarg($nodeBin) . ' server.js >> ' . escapeshellarg($logPath) . ' 2>&1 < /dev/null & else nohup ' . escapeshellarg($nodeBin) . ' server.js >> ' . escapeshellarg($logPath) . ' 2>&1 < /dev/null & fi; echo $! > ' . escapeshellarg($pidFile) . ' ) >/dev/null 2>&1 </dev/null';

    if (sc_proc_open_available()) {
        $spec = [
            0 => ['file', '/dev/null', 'r'],
            1 => ['file', '/dev/null', 'w'],
            2 => ['file', '/dev/null', 'w'],
        ];
        $proc = @proc_open('/bin/sh -c ' . escapeshellarg($shCmd), $spec, $pipes, $installDir);
        if (is_resource($proc)) {
            @proc_close($proc);
            return 'バックグラウンド起動完了 (proc_open + detached / Node: ' . $nodeBin . ')';
        }
    }
    @exec('/bin/sh -c ' . escapeshellarg($shCmd) . ' >/dev/null 2>&1 </dev/null');
    return 'バックグラウンド起動完了 (detached shell / Node: ' . $nodeBin . ')';
}

function sc_install_apache_proxy_bridge(string $installDir, int $port): array {
    $docRootRaw = (string)($_SERVER['DOCUMENT_ROOT'] ?? '');
    if ($docRootRaw === '' || !is_dir($docRootRaw)) {
        return ['installed' => false, 'note' => 'DOCUMENT_ROOT 未検出のため Apache PHP ブリッジをスキップしました。'];
    }
    $docRoot = rtrim(str_replace('\\', '/', realpath($docRootRaw) ?: $docRootRaw), '/');
    $normInstall = rtrim(str_replace('\\', '/', realpath($installDir) ?: $installDir), '/');
    if (strpos($normInstall, $docRoot . '/') !== 0 && $normInstall !== $docRoot) {
        return ['installed' => false, 'note' => 'Web ルート外への配置のため Nginx 等のリバースプロキシ設定を使用してください。'];
    }

    // 1. インストール先ディレクトリの機密ファイル保護 (.htaccess)
    $protectHtaccess = "# StreamCast Security Protection\nOptions -Indexes\n<FilesMatch \"^(\\.env|server\\.js|package(-lock)?\\.json|start-streamcast\\.sh|.*\\.sqlite.*)$\">\n    Require all denied\n</FilesMatch>\n<IfModule mod_rewrite.c>\n    RewriteEngine On\n    RewriteRule ^(config|logs|lib|runtime|node_modules|uploads/temp|\\.npm-cache)(/|$) - [F,L]\n</IfModule>\n";

    $videoDir = $docRoot . '/video';
    $sameAsVideo = ($normInstall === $videoDir);

    // 2. /video/ へ PHP リバースプロキシブリッジを配置（共用レンタルサーバーで Nginx 設定なしにそのままアクセス可能にする）
    $proxyMarker = '// StreamCast Auto-Proxy Bridge';
    $canWriteVideoBridge = false;
    if ($sameAsVideo) {
        $canWriteVideoBridge = true;
    } elseif (!is_dir($videoDir)) {
        $canWriteVideoBridge = @mkdir($videoDir, 0755, true);
    } elseif (!is_file($videoDir . '/index.php') || strpos((string)@file_get_contents($videoDir . '/index.php'), $proxyMarker) !== false) {
        $canWriteVideoBridge = true;
    }

    if (!$canWriteVideoBridge) {
        @file_put_contents($installDir . '/.htaccess', $protectHtaccess);
        return ['installed' => false, 'note' => $videoDir . ' が既に存在するため /video/ ブリッジ生成をスキップしました。'];
    }

    $proxyPhp = <<<'PHP_BRIDGE'
<?php
// StreamCast Auto-Proxy Bridge (Apache/Shared-Host -> Local Node.js)
declare(strict_types=1);
@ini_set('display_errors', '0');
@set_time_limit(0);

$INSTALL_DIR = __INSTALL_DIR__;
$NODE_PORT = __NODE_PORT__;

function sc_bridge_port_open(int $port): bool {
    $fp = @fsockopen('127.0.0.1', $port, $e1, $e2, 0.4);
    if ($fp) { fclose($fp); return true; }
    return false;
}

function sc_bridge_wake_node(string $installDir, int $port): bool {
    if (sc_bridge_port_open($port)) return true;
    $sh = $installDir . '/start-streamcast.sh';
    $log = $installDir . '/logs/server.log';
    $pidFile = $installDir . '/logs/server.pid';
    $lockPath = $installDir . '/logs/autowake.lock';
    @mkdir($installDir . '/logs', 0755, true);
    $lock = @fopen($lockPath, 'c+');
    if ($lock && @flock($lock, LOCK_EX | LOCK_NB)) {
        if (!sc_bridge_port_open($port) && is_file($sh)) {
            $cmd = 'cd ' . escapeshellarg($installDir)
                . ' && ( if command -v setsid >/dev/null 2>&1; then setsid /bin/sh ' . escapeshellarg($sh) . ' >> ' . escapeshellarg($log) . ' 2>&1 < /dev/null & else nohup /bin/sh ' . escapeshellarg($sh) . ' >> ' . escapeshellarg($log) . ' 2>&1 < /dev/null & fi; echo $! > ' . escapeshellarg($pidFile) . ' ) >/dev/null 2>&1 </dev/null';
            if (function_exists('proc_open')) {
                $p = @proc_open('/bin/sh -c ' . escapeshellarg($cmd), [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes, $installDir);
                if (is_resource($p)) @proc_close($p);
            } elseif (function_exists('exec')) {
                @exec('/bin/sh -c ' . escapeshellarg($cmd) . ' >/dev/null 2>&1 </dev/null');
            }
        }
        @flock($lock, LOCK_UN);
    }
    if ($lock) @fclose($lock);
    for ($i = 0; $i < 24; $i++) {
        usleep(250000);
        if (sc_bridge_port_open($port)) return true;
    }
    return false;
}

if (!function_exists('curl_init')) {
    http_response_code(503);
    header('Content-Type: text/plain; charset=utf-8');
    echo 'PHP cURL 拡張が有効になっていません。';
    exit;
}

if (!sc_bridge_port_open($NODE_PORT)) {
    if (!sc_bridge_wake_node($INSTALL_DIR, $NODE_PORT)) {
        http_response_code(503);
        header('Content-Type: text/html; charset=utf-8');
        echo '<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="3"><body style="background:#070b13;color:#e2e8f0;font-family:sans-serif;padding:40px;text-align:center;"><h2>StreamCast サーバーを起動中です...</h2><p>数秒後に自動で再読み込みします。</p></body>';
        exit;
    }
}

$reqUri = (string)($_SERVER['REQUEST_URI'] ?? '/video/');
if (strpos($reqUri, '/video') !== 0) {
    $reqUri = '/video/' . ltrim($reqUri, '/');
}
$targetUrl = 'http://127.0.0.1:' . $NODE_PORT . $reqUri;
$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));

$fwdHeaders = [];
$skipReq = ['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding'];
foreach ($_SERVER as $k => $v) {
    if (strpos($k, 'HTTP_') === 0) {
        $name = str_replace('_', '-', strtolower(substr($k, 5)));
        if (in_array($name, $skipReq, true)) continue;
        $fwdHeaders[] = ucwords($name, '-') . ': ' . $v;
    }
}
if (!empty($_SERVER['CONTENT_TYPE'])) $fwdHeaders[] = 'Content-Type: ' . $_SERVER['CONTENT_TYPE'];
$fwdHeaders[] = 'Accept-Encoding: identity';
$fwdHeaders[] = 'Expect:';
$fwdHeaders[] = 'Host: ' . ($_SERVER['HTTP_HOST'] ?? ('127.0.0.1:' . $NODE_PORT));
$fwdHeaders[] = 'X-Forwarded-Host: ' . ($_SERVER['HTTP_HOST'] ?? 'localhost');
$fwdHeaders[] = 'X-Forwarded-Proto: ' . ((!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') ? 'https' : 'http');
if (!empty($_SERVER['REMOTE_ADDR'])) $fwdHeaders[] = 'X-Forwarded-For: ' . $_SERVER['REMOTE_ADDR'];

$ch = curl_init($targetUrl);
curl_setopt($ch, CURLOPT_CUSTOMREQUEST, $method);
curl_setopt($ch, CURLOPT_HTTPHEADER, $fwdHeaders);
curl_setopt($ch, CURLOPT_FOLLOWLOCATION, false);
curl_setopt($ch, CURLOPT_RETURNTRANSFER, false);
curl_setopt($ch, CURLOPT_CONNECTTIMEOUT, 10);
curl_setopt($ch, CURLOPT_TIMEOUT, 0);

$inFp = null;
if (!in_array($method, ['GET', 'HEAD', 'OPTIONS'], true)) {
    $cLen = (isset($_SERVER['CONTENT_LENGTH']) && is_numeric($_SERVER['CONTENT_LENGTH'])) ? (int)$_SERVER['CONTENT_LENGTH'] : -1;
    if ($cLen > 8 * 1024 * 1024) {
        $inFp = fopen('php://input', 'rb');
        if ($inFp) {
            curl_setopt($ch, CURLOPT_UPLOAD, true);
            curl_setopt($ch, CURLOPT_INFILESIZE, $cLen);
            curl_setopt($ch, CURLOPT_READFUNCTION, static function ($ch, $fp, int $len) use ($inFp) {
                $chunk = fread($inFp, $len);
                return $chunk === false ? '' : $chunk;
            });
        }
    } elseif ($cLen !== 0) {
        $rawBody = file_get_contents('php://input');
        if ($rawBody !== false && $rawBody !== '') {
            curl_setopt($ch, CURLOPT_POSTFIELDS, $rawBody);
        }
    }
}
if ($method === 'HEAD') {
    curl_setopt($ch, CURLOPT_NOBODY, true);
}

$statusSent = false;
$skipResp = ['transfer-encoding', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'upgrade'];
curl_setopt($ch, CURLOPT_HEADERFUNCTION, static function ($ch, string $line) use (&$statusSent, $skipResp, $NODE_PORT): int {
    $len = strlen($line);
    $trimmed = trim($line);
    if ($trimmed === '') return $len;
    if (stripos($trimmed, 'HTTP/') === 0) {
        if (preg_match('#^HTTP/\S+\s+(\d{3})#', $trimmed, $m)) {
            http_response_code((int)$m[1]);
            $statusSent = true;
        }
        return $len;
    }
    $pos = strpos($trimmed, ':');
    if ($pos !== false) {
        $hName = strtolower(trim(substr($trimmed, 0, $pos)));
        if (in_array($hName, $skipResp, true)) return $len;
        $hVal = trim(substr($trimmed, $pos + 1));
        if ($hName === 'location') {
            $hVal = str_replace('http://127.0.0.1:' . $NODE_PORT, '', $hVal);
        }
        header($hName === 'set-cookie' ? ('Set-Cookie: ' . $hVal) : (substr($trimmed, 0, $pos) . ': ' . $hVal), $hName !== 'set-cookie');
    }
    return $len;
});

while (ob_get_level() > 0) @ob_end_clean();
curl_setopt($ch, CURLOPT_WRITEFUNCTION, static function ($ch, string $chunk): int {
    echo $chunk;
    flush();
    return strlen($chunk);
});

$ok = curl_exec($ch);
$err = curl_error($ch);
curl_close($ch);
if ($inFp) fclose($inFp);

if (!$ok && !$statusSent) {
    http_response_code(502);
    header('Content-Type: text/plain; charset=utf-8');
    echo 'StreamCast バックエンド接続エラー: ' . $err;
}
PHP_BRIDGE;

    $proxyPhp = str_replace(
        ['__INSTALL_DIR__', '__NODE_PORT__'],
        [var_export($normInstall, true), (string)$port],
        $proxyPhp
    );
    @file_put_contents($videoDir . '/index.php', $proxyPhp);

    $videoHtaccess = ($sameAsVideo ? $protectHtaccess : "Options -Indexes\n")
        . "<IfModule mod_rewrite.c>\n"
        . "    RewriteEngine On\n"
        . "    RewriteCond %{REQUEST_URI} !streamcast-installer\\.php$\n"
        . "    RewriteRule ^ index.php [QSA,L]\n"
        . "</IfModule>\n";
    @file_put_contents($videoDir . '/.htaccess', $videoHtaccess);

    if (!$sameAsVideo) {
        @file_put_contents($installDir . '/.htaccess', $protectHtaccess);
        @file_put_contents($installDir . '/index.php', "<?php\n// StreamCast Redirect to /video/\nheader('Location: /video/', true, 302);\nexit;\n");
    }

    return ['installed' => true, 'note' => 'Apache 共用サーバー用 PHP リバースプロキシブリッジを ' . $videoDir . ' に自動配置しました（自動起動・Range 再生・機密保護対応）。'];
}

function sc_run_shell(string $cmd, ?string $cwd = null, string $extraBinDir = ''): array {
    if (!sc_exec_available()) {
        return ['code' => 1, 'output' => 'PHP の exec() が無効化されています。'];
    }
    $pathVal = sc_build_env_path($extraBinDir);
    if (sc_is_win()) {
        $prefix = 'set "PATH=' . str_replace('"', '', $pathVal) . '" && ';
        $full = $cwd ? ($prefix . 'cd /d ' . escapeshellarg($cwd) . ' && ' . $cmd . ' 2>&1') : ($prefix . $cmd . ' 2>&1');
    } else {
        $prefix = 'export PATH=' . escapeshellarg($pathVal) . '; ';
        $full = $cwd ? ($prefix . 'cd ' . escapeshellarg($cwd) . ' && ' . $cmd . ' 2>&1') : ($prefix . $cmd . ' 2>&1');
    }
    $lines = [];
    $code = 0;
    @exec($full, $lines, $code);
    return ['code' => $code, 'output' => implode("\n", $lines)];
}

function sc_cmd_exists(string $cmd, string $extraBinDir = ''): bool {
    if (!sc_exec_available()) return false;
    $checker = sc_is_win() ? ('where ' . escapeshellarg($cmd)) : ('command -v ' . escapeshellarg($cmd));
    $r = sc_run_shell($checker, null, $extraBinDir);
    return $r['code'] === 0 && trim($r['output']) !== '';
}

function sc_cmd_version(string $cmd, string $arg = '--version', string $extraBinDir = ''): string {
    if (!sc_cmd_exists($cmd, $extraBinDir)) return '';
    $r = sc_run_shell(escapeshellcmd($cmd) . ' ' . $arg, null, $extraBinDir);
    if ($r['code'] !== 0) return '';
    $lines = preg_split('/\r?\n/', trim($r['output']));
    return trim((string)($lines[0] ?? ''));
}

function sc_portable_node_bin_dir(string $baseDir): string {
    $base = rtrim(str_replace('\\', '/', $baseDir), '/');
    return sc_is_win() ? ($base . '/runtime/node') : ($base . '/runtime/node/bin');
}

function sc_probe_node_dir(string $binDir): array {
    $nodeBin = $binDir !== ''
        ? ($binDir . '/' . (sc_is_win() ? 'node.exe' : 'node'))
        : 'node';
    if ($binDir !== '' && !is_file($nodeBin)) {
        return ['found' => false, 'err' => 'node binary missing: ' . $nodeBin];
    }
    $nr = sc_run_shell(escapeshellarg($nodeBin) . ' -v', null, $binDir);
    $nodeVer = '';
    if ($nr['code'] === 0) {
        $lines = preg_split('/\r?\n/', trim($nr['output']));
        $nodeVer = trim((string)($lines[0] ?? ''));
    }
    if ($nodeVer === '' || !preg_match('/^v(\d+)\./', $nodeVer, $m) || (int)$m[1] < 18) {
        return ['found' => false, 'err' => trim($nr['output']) ?: ('exit=' . $nr['code'])];
    }

    // npm はポータブル版の場合 node + npm-cli.js 直呼びを最優先（シンボリックリンク・env PATH 問題を完全回避）
    $nodeRoot = ($binDir !== '') ? (sc_is_win() ? $binDir : dirname($binDir)) : '';
    $npmCliCandidates = $nodeRoot !== '' ? [
        $nodeRoot . '/lib/node_modules/npm/bin/npm-cli.js',
        $nodeRoot . '/node_modules/npm/bin/npm-cli.js',
    ] : [];
    $npmCmd = '';
    $npmVer = '';
    foreach ($npmCliCandidates as $cli) {
        if (is_file($cli)) {
            $cmd = escapeshellarg($nodeBin) . ' ' . escapeshellarg($cli);
            $vr = sc_run_shell($cmd . ' -v', null, $binDir);
            if ($vr['code'] === 0 && trim($vr['output']) !== '') {
                $npmCmd = $cmd;
                $npmVer = trim((string)(preg_split('/\r?\n/', trim($vr['output']))[0] ?? ''));
                break;
            }
        }
    }
    if ($npmVer === '') {
        $npmBin = ($binDir !== '' && is_file($binDir . '/' . (sc_is_win() ? 'npm.cmd' : 'npm')))
            ? ($binDir . '/' . (sc_is_win() ? 'npm.cmd' : 'npm'))
            : 'npm';
        $vr = sc_run_shell(escapeshellarg($npmBin) . ' -v', null, $binDir);
        if ($vr['code'] === 0 && trim($vr['output']) !== '') {
            $npmCmd = escapeshellarg($npmBin);
            $npmVer = trim((string)(preg_split('/\r?\n/', trim($vr['output']))[0] ?? ''));
        }
    }
    if ($npmVer === '') {
        return ['found' => false, 'err' => 'node ' . $nodeVer . ' は起動しましたが npm の実行に失敗しました'];
    }
    return [
        'found' => true,
        'binDir' => $binDir,
        'nodeBin' => $nodeBin,
        'npmCmd' => $npmCmd,
        'nodeVersion' => $nodeVer,
        'npmVersion' => $npmVer,
        'portable' => ($binDir !== ''),
        'err' => '',
    ];
}

function sc_find_node_runtime(string $installDir = ''): array {
    $candidates = [];
    if ($installDir !== '') $candidates[] = sc_portable_node_bin_dir($installDir);
    $candidates[] = sc_portable_node_bin_dir(__DIR__);
    $home = (string)(getenv('HOME') ?: '');
    if (!sc_is_win()) {
        if ($home !== '') {
            $h = rtrim($home, '/');
            $candidates[] = $h . '/.streamcast-node/bin';
            $candidates[] = $h . '/.volta/bin';
            $candidates[] = $h . '/.nodebrew/current/bin';
            $candidates[] = $h . '/.nodenv/shims';
            $candidates[] = $h . '/.fnm/current/bin';
            $candidates[] = $h . '/.asdf/shims';
            $candidates[] = $h . '/node/bin';
            $candidates[] = $h . '/local/bin';
            $nvmBins = @glob($h . '/.nvm/versions/node/v*/bin');
            if (is_array($nvmBins) && !empty($nvmBins)) {
                rsort($nvmBins);
                foreach ($nvmBins as $nb) $candidates[] = $nb;
            }
        }
        // 共用サーバー・VPS でよく使われる標準 Node.js 配置パス (cPanel / Plesk / CloudLinux / Homebrew)
        foreach (['/usr/local/bin', '/opt/homebrew/bin', '/opt/node/bin', '/usr/local/nodejs/bin'] as $d) {
            $candidates[] = $d;
        }
        foreach (['/opt/cpanel/ea-nodejs*/bin', '/opt/plesk/node/*/bin', '/opt/alt/alt-nodejs*/root/usr/bin'] as $pat) {
            $globs = @glob($pat);
            if (is_array($globs) && !empty($globs)) {
                rsort($globs);
                foreach ($globs as $gb) $candidates[] = $gb;
            }
        }
    }
    $candidates[] = '';
    foreach (array_unique($candidates) as $binDir) {
        if ($binDir !== '' && !is_dir($binDir)) continue;
        $res = sc_probe_node_dir($binDir);
        if (!empty($res['found'])) return $res;
    }
    return ['found' => false, 'binDir' => '', 'nodeBin' => 'node', 'npmCmd' => 'npm', 'nodeVersion' => '', 'npmVersion' => '', 'portable' => false, 'err' => ''];
}

function sc_portable_node_candidates(): array {
    $arch = strtolower(php_uname('m'));
    $os = PHP_OS_FAMILY;
    if ($os === 'Windows') {
        return [
            ['url' => 'https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-x64.zip', 'ext' => '.zip', 'label' => 'Node.js v22.14.0 (win-x64)'],
        ];
    }
    if ($os === 'Darwin') {
        $a = (strpos($arch, 'arm') !== false || strpos($arch, 'aarch64') !== false) ? 'arm64' : 'x64';
        return [
            ['url' => "https://nodejs.org/dist/v22.14.0/node-v22.14.0-darwin-{$a}.tar.gz", 'ext' => '.tar.gz', 'label' => "Node.js v22.14.0 (darwin-{$a})"],
        ];
    }
    $isArm = (strpos($arch, 'aarch64') !== false || strpos($arch, 'arm64') !== false);
    if ($isArm) {
        return [
            ['url' => 'https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-arm64.tar.gz', 'ext' => '.tar.gz', 'label' => 'Node.js v22.14.0 (linux-arm64)'],
            ['url' => 'https://nodejs.org/dist/v20.18.3/node-v20.18.3-linux-arm64.tar.gz', 'ext' => '.tar.gz', 'label' => 'Node.js v20.18.3 (linux-arm64)'],
        ];
    }
    // Linux x64: 公式 v22 -> 旧 GLIBC (CentOS 7 / CloudLinux / 共用サーバー向け glibc-217) -> Alpine musl の順で自動フォールバック
    return [
        ['url' => 'https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.gz', 'ext' => '.tar.gz', 'label' => 'Node.js v22.14.0 (linux-x64)'],
        ['url' => 'https://unofficial-builds.nodejs.org/download/release/v20.18.3/node-v20.18.3-linux-x64-glibc-217.tar.gz', 'ext' => '.tar.gz', 'label' => 'Node.js v20.18.3 (linux-x64 glibc-2.17 互換)'],
        ['url' => 'https://unofficial-builds.nodejs.org/download/release/v22.14.0/node-v22.14.0-linux-x64-musl.tar.gz', 'ext' => '.tar.gz', 'label' => 'Node.js v22.14.0 (linux-x64 musl / Alpine)'],
    ];
}

function sc_safe_install_dir(string $raw): string {
    $raw = trim($raw);
    if ($raw === '') $raw = __DIR__ . '/streamcast';
    $raw = rtrim(str_replace('\\', '/', $raw), '/');
    if (strpos($raw, '..') !== false) {
        throw new RuntimeException('インストール先パスに ".." は指定できません');
    }
    if (!preg_match('#^(/|[A-Za-z]:/)#', $raw)) {
        $raw = str_replace('\\', '/', __DIR__) . '/' . ltrim($raw, '/');
    }
    if (in_array($raw, ['/', '/etc', '/usr', '/bin', '/var', '/root', '/home'], true)) {
        throw new RuntimeException('システムディレクトリ直下はインストール先に指定できません');
    }
    return $raw;
}

function sc_download_url(string $url, string $destPath): void {
    if (!preg_match('#^https://#i', $url)) {
        throw new RuntimeException('ダウンロード URL は https:// で始まる必要があります');
    }
    if (function_exists('curl_init')) {
        $fp = fopen($destPath, 'wb');
        if (!$fp) throw new RuntimeException('一時ファイルを作成できませんでした');
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_FILE => $fp,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_MAXREDIRS => 6,
            CURLOPT_TIMEOUT => 300,
            CURLOPT_CONNECTTIMEOUT => 20,
            CURLOPT_USERAGENT => 'StreamCast-Installer/2.1',
            CURLOPT_FAILONERROR => true,
        ]);
        $ok = curl_exec($ch);
        $err = curl_error($ch);
        $httpCode = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        fclose($fp);
        if (!$ok || $httpCode >= 400) {
            @unlink($destPath);
            throw new RuntimeException('ダウンロードに失敗しました (HTTP ' . $httpCode . '): ' . $err);
        }
        return;
    }
    $ctx = stream_context_create([
        'http' => ['timeout' => 240, 'header' => "User-Agent: StreamCast-Installer/2.1\r\n"]
    ]);
    $data = @file_get_contents($url, false, $ctx);
    if ($data === false || strlen($data) < 1024) {
        throw new RuntimeException('アーカイブを取得できませんでした (cURL 拡張または allow_url_fopen を確認してください)');
    }
    file_put_contents($destPath, $data);
}

function sc_copy_recursive(string $src, string $dst): void {
    if (!is_dir($dst)) @mkdir($dst, 0755, true);
    $it = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($src, FilesystemIterator::SKIP_DOTS),
        RecursiveIteratorIterator::SELF_FIRST
    );
    foreach ($it as $item) {
        $srcPath = $item->getPathname();
        $target = $dst . '/' . $it->getSubPathName();
        if (is_link($srcPath)) {
            $linkTarget = @readlink($srcPath);
            if ($linkTarget !== false) {
                if (file_exists($target) || is_link($target)) @unlink($target);
                if (@symlink($linkTarget, $target)) continue;
            }
        }
        if ($item->isDir()) {
            if (!is_dir($target)) @mkdir($target, 0755, true);
        } else {
            @copy($srcPath, $target);
            if (!sc_is_win()) {
                $perms = @fileperms($srcPath);
                if ($perms !== false) @chmod($target, $perms & 0777);
            }
        }
    }
}

function sc_rmdir_recursive(string $dir): void {
    if (!is_dir($dir)) return;
    $it = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS),
        RecursiveIteratorIterator::CHILD_FIRST
    );
    foreach ($it as $item) {
        $p = $item->getPathname();
        if (is_link($p) || !$item->isDir()) @unlink($p);
        else @rmdir($p);
    }
    @rmdir($dir);
}

function sc_extract_to_dir(string $archivePath, string $urlOrExt, string $destDir, bool $requirePackageJson = false): string {
    $isZip = (bool)preg_match('/\.zip(\?.*)?$/i', $urlOrExt);
    if (!is_dir($destDir)) {
        if (!@mkdir($destDir, 0755, true)) {
            throw new RuntimeException('ディレクトリを作成できません: ' . $destDir);
        }
    }

    // tar.gz かつ tar コマンドが使える場合は --strip-components=1 で直接展開（シンボリックリンクと実行権限を完全保持・高速）
    if (!$isZip && sc_cmd_exists('tar')) {
        $r = sc_run_shell('tar -xzf ' . escapeshellarg($archivePath) . ' --strip-components=1 -C ' . escapeshellarg($destDir));
        if ($r['code'] === 0) {
            if ($requirePackageJson && (!is_file($destDir . '/package.json') || !is_file($destDir . '/server.js'))) {
                throw new RuntimeException('展開されたアーカイブに StreamCast (package.json / server.js) が見つかりません');
            }
            return 'tar (--strip-components=1) で直接展開完了';
        }
    }

    $tmpDir = sys_get_temp_dir() . '/sc_ext_' . bin2hex(random_bytes(6));
    @mkdir($tmpDir, 0755, true);
    $log = '';

    try {
        if ($isZip) {
            if (class_exists('ZipArchive')) {
                $zip = new ZipArchive();
                if ($zip->open($archivePath) !== true) throw new RuntimeException('ZIP アーカイブを開けませんでした');
                $zip->extractTo($tmpDir);
                $zip->close();
                $log = 'ZipArchive で展開完了';
            } elseif (sc_cmd_exists('unzip')) {
                $r = sc_run_shell('unzip -q -o ' . escapeshellarg($archivePath) . ' -d ' . escapeshellarg($tmpDir));
                if ($r['code'] !== 0) throw new RuntimeException('unzip 失敗: ' . $r['output']);
                $log = 'unzip で展開完了';
            } else {
                throw new RuntimeException('ZIP 展開ツールが見つかりません');
            }
        } else {
            if (sc_cmd_exists('tar')) {
                $r = sc_run_shell('tar -xzf ' . escapeshellarg($archivePath) . ' -C ' . escapeshellarg($tmpDir));
                if ($r['code'] !== 0) throw new RuntimeException('tar 展開失敗: ' . $r['output']);
                $log = 'tar で展開完了';
            } elseif (class_exists('PharData')) {
                $phar = new PharData($archivePath);
                $phar->extractTo($tmpDir, null, true);
                $log = 'PharData で展開完了';
            } else {
                throw new RuntimeException('tar.gz 展開ツールが見つかりません');
            }
        }

        $entries = array_values(array_filter(scandir($tmpDir) ?: [], fn($e) => $e !== '.' && $e !== '..'));
        $sourceRoot = $tmpDir;
        if (count($entries) === 1 && is_dir($tmpDir . '/' . $entries[0])) {
            $sourceRoot = $tmpDir . '/' . $entries[0];
        }
        if ($requirePackageJson && (!is_file($sourceRoot . '/package.json') || !is_file($sourceRoot . '/server.js'))) {
            throw new RuntimeException('展開されたアーカイブに StreamCast (package.json / server.js) が見つかりません');
        }
        sc_copy_recursive($sourceRoot, $destDir);
        return $log;
    } finally {
        sc_rmdir_recursive($tmpDir);
    }
}

function sc_install_portable_node(string $baseDir): array {
    if (!sc_exec_available()) {
        throw new RuntimeException('このサーバーでは PHP の exec() が無効なため Node.js を起動できません。「PHP 単体モード」を選択してください。');
    }
    $existing = sc_find_node_runtime($baseDir);
    if ($existing['found']) {
        return ['log' => "既存の Node.js を使用します: {$existing['nodeVersion']} / npm {$existing['npmVersion']}", 'runtime' => $existing];
    }

    $candidates = sc_portable_node_candidates();
    $destLocations = [rtrim(str_replace('\\', '/', $baseDir), '/') . '/runtime/node'];
    $home = (string)(getenv('HOME') ?: '');
    if ($home !== '' && !sc_is_win() && is_writable($home)) {
        $destLocations[] = rtrim($home, '/') . '/.streamcast-node';
    }

    $attempts = [];
    foreach ($candidates as $idx => $info) {
        $tmp = sys_get_temp_dir() . '/sc_node_' . bin2hex(random_bytes(5)) . $info['ext'];
        try {
            sc_download_url($info['url'], $tmp);
            $mb = round((@filesize($tmp) ?: 0) / (1024 * 1024), 2);
            foreach ($destLocations as $nodeDest) {
                sc_rmdir_recursive($nodeDest);
                $extLog = sc_extract_to_dir($tmp, $info['url'], $nodeDest, false);
                $binDir = sc_is_win() ? $nodeDest : ($nodeDest . '/bin');
                if (!sc_is_win()) {
                    @chmod($binDir . '/node', 0755);
                    if (is_file($binDir . '/npm')) @chmod($binDir . '/npm', 0755);
                }
                $probe = sc_probe_node_dir($binDir);
                if (!empty($probe['found'])) {
                    return [
                        'log' => "{$info['label']} ({$mb} MB) を自動導入しました ({$extLog})\n配置先: {$nodeDest}\n検出: {$probe['nodeVersion']} / npm {$probe['npmVersion']}",
                        'runtime' => $probe,
                    ];
                }
                $errDetail = (string)($probe['err'] ?? 'unknown');
                $attempts[] = "{$info['label']} @ {$nodeDest}: {$errDetail}";
                // GLIBC / musl 不一致なら別ディレクトリを試さず次の互換バイナリへ進む
                if (preg_match('/GLIBC|GLIBCXX|not found|No such file/i', $errDetail)) {
                    break;
                }
            }
        } catch (Throwable $e) {
            $attempts[] = "{$info['label']}: " . $e->getMessage();
        } finally {
            @unlink($tmp);
        }
    }

    throw new RuntimeException(
        "ポータブル Node.js の起動に失敗しました。\n詳細:\n- " . implode("\n- ", $attempts) .
        "\n\n※ サーバー側でバイナリ実行が禁止されている場合は「PHP 単体モード」を選択してください。"
    );
}

function sc_write_env(string $envPath, array $kv): void {
    $lines = [];
    foreach ($kv as $k => $v) {
        $lines[] = $k . '=' . str_replace(["\r", "\n"], '', (string)$v);
    }
    file_put_contents($envPath, implode("\n", $lines) . "\n");
    @chmod($envPath, 0600);
}

// ──────────────────────────────────────────────────────────────
// PHP 単体モード（Node.js・exec() 不要 / 共用レンタルサーバー完全対応）ジェネレーター
// ──────────────────────────────────────────────────────────────
function sc_deploy_php_standalone(string $installDir, array $cfg): array {
    $siteName = trim((string)($cfg['siteName'] ?? 'StreamCast')) ?: 'StreamCast';
    $accent = preg_match('/^#[0-9a-fA-F]{6}$/', (string)($cfg['accentColor'] ?? '')) ? (string)$cfg['accentColor'] : '#00a8e1';
    $adminUser = trim((string)($cfg['adminUser'] ?? 'admin'));
    $adminDisplay = trim((string)($cfg['adminDisplay'] ?? $adminUser)) ?: $adminUser;
    $adminPass = (string)($cfg['adminPass'] ?? '');
    if (!preg_match('/^[A-Za-z0-9_.-]{3,32}$/', $adminUser)) {
        throw new RuntimeException('管理者ユーザー名は半角英数字・記号 (_ . -) 3〜32文字で指定してください');
    }
    if (strlen($adminPass) < 8) {
        throw new RuntimeException('管理者パスワードは 8 文字以上にしてください');
    }

    foreach ([$installDir, $installDir . '/data', $installDir . '/uploads', $installDir . '/uploads/videos', $installDir . '/uploads/thumbs', $installDir . '/uploads/subs', $installDir . '/assets'] as $d) {
        if (!is_dir($d) && !@mkdir($d, 0755, true)) {
            throw new RuntimeException('ディレクトリ作成失敗: ' . $d);
        }
    }

    // デフォルト SVG アイコン & カスタムアイコン保存
    $defaultSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="2" y="2" width="60" height="60" rx="14" fill="#0d182e"/><circle cx="32" cy="32" r="20" fill="' . htmlspecialchars($accent, ENT_QUOTES) . '"/><polygon points="26,22 44,32 26,42" fill="#060c18"/></svg>';
    file_put_contents($installDir . '/assets/icon.svg', $defaultSvg);
    $iconUrl = 'assets/icon.svg';
    $iconDataUrl = trim((string)($cfg['iconDataUrl'] ?? ''));
    if ($iconDataUrl !== '' && preg_match('#^data:image/(png|jpeg|jpg|webp|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$#i', $iconDataUrl, $im)) {
        $ext = strtolower($im[1]) === 'svg+xml' ? 'svg' : (strtolower($im[1]) === 'jpeg' ? 'jpg' : strtolower($im[1]));
        $bin = base64_decode(preg_replace('/\s+/', '', $im[2]), true);
        if ($bin !== false && strlen($bin) <= 5 * 1024 * 1024) {
            if ($ext !== 'svg' || !preg_match('/<script|on\w+\s*=/i', $bin)) {
                file_put_contents($installDir . '/assets/icon.' . $ext, $bin);
                $iconUrl = 'assets/icon.' . $ext;
            }
        }
    }

    // データベース接続 & 初期テーブル作成 + 管理者アカウント作成
    $dbClient = strtolower((string)($cfg['dbClient'] ?? 'sqlite')) === 'mysql' ? 'mysql' : 'sqlite';
    $dbCfg = [
        'client' => $dbClient,
        'sqlite_path' => $installDir . '/data/streamcast.sqlite',
        'mysql_host' => trim((string)($cfg['mysqlHost'] ?? '127.0.0.1')),
        'mysql_port' => (int)($cfg['mysqlPort'] ?? 3306) ?: 3306,
        'mysql_db' => trim((string)($cfg['mysqlDatabase'] ?? 'streamcast')),
        'mysql_user' => trim((string)($cfg['mysqlUser'] ?? '')),
        'mysql_pass' => (string)($cfg['mysqlPassword'] ?? ''),
    ];

    if ($dbClient === 'mysql') {
        $dsn = sprintf('mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4', $dbCfg['mysql_host'], $dbCfg['mysql_port'], $dbCfg['mysql_db']);
        $pdo = new PDO($dsn, $dbCfg['mysql_user'], $dbCfg['mysql_pass'], [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    } else {
        if (!in_array('sqlite', PDO::getAvailableDrivers(), true)) {
            throw new RuntimeException('PHP の pdo_sqlite ドライバが利用できません。Step 4 で MySQL / MariaDB を選択してください。');
        }
        $pdo = new PDO('sqlite:' . $dbCfg['sqlite_path'], null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    }

    $ai = ($dbClient === 'mysql') ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    $ts = ($dbClient === 'mysql') ? 'DATETIME DEFAULT CURRENT_TIMESTAMP' : 'TEXT DEFAULT CURRENT_TIMESTAMP';
    $pdo->exec("CREATE TABLE IF NOT EXISTS users (id {$ai}, username VARCHAR(64) UNIQUE NOT NULL, password VARCHAR(255) NOT NULL, display_name VARCHAR(120) NOT NULL, role VARCHAR(24) DEFAULT 'uploader', created_at {$ts})");
    $pdo->exec("CREATE TABLE IF NOT EXISTS videos (id VARCHAR(32) PRIMARY KEY, title VARCHAR(255) NOT NULL, description TEXT, category VARCHAR(48) DEFAULT 'movie', uploader_id INT NOT NULL, uploader_name VARCHAR(120) NOT NULL, video_file VARCHAR(255) NOT NULL, thumb_file VARCHAR(255) DEFAULT '', sub_file VARCHAR(255) DEFAULT '', duration REAL DEFAULT 0, views INT DEFAULT 0, visibility VARCHAR(24) DEFAULT 'public', created_at {$ts})");
    $pdo->exec("CREATE TABLE IF NOT EXISTS comments (id {$ai}, video_id VARCHAR(32) NOT NULL, user_id INT NOT NULL, username VARCHAR(120) NOT NULL, content TEXT NOT NULL, created_at {$ts})");
    $pdo->exec("CREATE TABLE IF NOT EXISTS likes (video_id VARCHAR(32) NOT NULL, user_id INT NOT NULL, PRIMARY KEY (video_id, user_id))");
    $pdo->exec("CREATE TABLE IF NOT EXISTS watchlist (video_id VARCHAR(32) NOT NULL, user_id INT NOT NULL, created_at {$ts}, PRIMARY KEY (video_id, user_id))");
    $pdo->exec("CREATE TABLE IF NOT EXISTS progress (video_id VARCHAR(32) NOT NULL, user_id INT NOT NULL, pos_sec REAL DEFAULT 0, updated_at {$ts}, PRIMARY KEY (video_id, user_id))");

    $stmt = $pdo->prepare('SELECT id FROM users WHERE username = ? LIMIT 1');
    $stmt->execute([$adminUser]);
    if (!$stmt->fetch()) {
        $hash = password_hash($adminPass, PASSWORD_BCRYPT);
        $ins = $pdo->prepare('INSERT INTO users (username, password, display_name, role) VALUES (?, ?, ?, ?)');
        $ins->execute([$adminUser, $hash, $adminDisplay, 'admin']);
    }

    $selectedMods = is_array($cfg['modules'] ?? null) ? $cfg['modules'] : [];
    $allMods = ['gemini', 'cloudflare', 'firebase', 'android_diag', 'github'];
    $modMap = [];
    foreach ($allMods as $m) $modMap[$m] = in_array($m, $selectedMods, true);

    $configExport = [
        'site_name' => $siteName,
        'accent_color' => $accent,
        'icon_url' => $iconUrl,
        'secret' => bin2hex(random_bytes(24)),
        'db' => $dbCfg,
        'modules' => $modMap,
        'plugins' => ['gemini_api_key' => '', 'gemini_model' => 'gemini-2.5-flash'],
    ];
    file_put_contents($installDir . '/config.php', "<?php\nreturn " . var_export($configExport, true) . ";\n");
    @chmod($installDir . '/config.php', 0600);

    // .htaccess (config.php / SQLite 直接アクセス遮断)
    file_put_contents($installDir . '/.htaccess', "Options -Indexes\n<FilesMatch \"^(config\\.php|db\\.php|.*\\.sqlite)$\">\n    Require all denied\n</FilesMatch>\n");
    file_put_contents($installDir . '/data/.htaccess', "Require all denied\n");

    // manifest.json
    file_put_contents($installDir . '/manifest.json', json_encode([
        'name' => $siteName,
        'short_name' => mb_substr($siteName, 0, 20),
        'start_url' => './index.php',
        'display' => 'standalone',
        'background_color' => '#070b13',
        'theme_color' => $accent,
        'icons' => [['src' => $iconUrl, 'sizes' => '512x512', 'type' => (substr($iconUrl, -4) === '.svg' ? 'image/svg+xml' : 'image/png')]],
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));

    // db.php
    file_put_contents($installDir . '/db.php', <<<'PHP_DB'
<?php
declare(strict_types=1);
function sc_cfg(): array {
    static $c = null;
    if ($c === null) $c = require __DIR__ . '/config.php';
    return $c;
}
function sc_save_cfg(array $cfg): void {
    file_put_contents(__DIR__ . '/config.php', "<?php\nreturn " . var_export($cfg, true) . ";\n");
    @chmod(__DIR__ . '/config.php', 0600);
}
function sc_pdo(): PDO {
    static $pdo = null;
    if ($pdo !== null) return $pdo;
    $d = sc_cfg()['db'];
    if (($d['client'] ?? 'sqlite') === 'mysql') {
        $dsn = sprintf('mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4', $d['mysql_host'], (int)$d['mysql_port'], $d['mysql_db']);
        $pdo = new PDO($dsn, $d['mysql_user'], $d['mysql_pass'], [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
    } else {
        $pdo = new PDO('sqlite:' . $d['sqlite_path'], null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
    }
    return $pdo;
}
PHP_DB
    );

    // stream.php (HTTP 206 Range ストリーミング / サムネイル / WebVTT 字幕配信)
    file_put_contents($installDir . '/stream.php', <<<'PHP_STREAM'
<?php
declare(strict_types=1);
require_once __DIR__ . '/db.php';
$type = (string)($_GET['type'] ?? 'video');
$id = preg_replace('/[^A-Za-z0-9_-]/', '', (string)($_GET['id'] ?? ''));
if ($id === '') { http_response_code(400); exit; }
$stmt = sc_pdo()->prepare('SELECT * FROM videos WHERE id = ? LIMIT 1');
$stmt->execute([$id]);
$v = $stmt->fetch();
if (!$v) { http_response_code(404); exit; }

if ($type === 'thumb') {
    $f = basename((string)($v['thumb_file'] ?? ''));
    $p = __DIR__ . '/uploads/thumbs/' . $f;
    if ($f === '' || !is_file($p)) { header('Location: ' . sc_cfg()['icon_url']); exit; }
    header('Content-Type: ' . (mime_content_type($p) ?: 'image/jpeg'));
    header('Cache-Control: public, max-age=86400');
    readfile($p);
    exit;
}
if ($type === 'sub') {
    $f = basename((string)($v['sub_file'] ?? ''));
    $p = __DIR__ . '/uploads/subs/' . $f;
    if ($f === '' || !is_file($p)) { http_response_code(404); exit; }
    header('Content-Type: text/vtt; charset=utf-8');
    readfile($p);
    exit;
}
$f = basename((string)($v['video_file'] ?? ''));
$p = __DIR__ . '/uploads/videos/' . $f;
if ($f === '' || !is_file($p)) { http_response_code(404); exit; }
$size = filesize($p);
$ext = strtolower(pathinfo($p, PATHINFO_EXTENSION));
$mime = ['mp4' => 'video/mp4', 'webm' => 'video/webm', 'mov' => 'video/quicktime', 'm4v' => 'video/mp4'][$ext] ?? 'application/octet-stream';
$start = 0; $end = $size - 1;
header('Accept-Ranges: bytes');
header('Content-Type: ' . $mime);
if (isset($_SERVER['HTTP_RANGE']) && preg_match('/bytes=(\d*)-(\d*)/', $_SERVER['HTTP_RANGE'], $m)) {
    if ($m[1] !== '') $start = (int)$m[1];
    if ($m[2] !== '') $end = min($end, (int)$m[2]);
    if ($start > $end || $start >= $size) { http_response_code(416); header("Content-Range: bytes */{$size}"); exit; }
    http_response_code(206);
    header("Content-Range: bytes {$start}-{$end}/{$size}");
}
$len = $end - $start + 1;
header('Content-Length: ' . $len);
$fp = fopen($p, 'rb');
fseek($fp, $start);
$buf = 262144;
while (!feof($fp) && $len > 0) {
    $read = min($buf, $len);
    echo fread($fp, $read);
    flush();
    $len -= $read;
}
fclose($fp);
PHP_STREAM
    );

    // api.php (認証・動画管理・アップロード・コメント・チャプター・プラグイン管理・Gemini AI)
    file_put_contents($installDir . '/api.php', <<<'PHP_API'
<?php
declare(strict_types=1);
session_set_cookie_params(['httponly' => true, 'samesite' => 'Lax']);
session_start();
require_once __DIR__ . '/db.php';

function out(array $d, int $code = 200): void {
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($d, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}
function cur_user(): ?array { return isset($_SESSION['sc_user']) && is_array($_SESSION['sc_user']) ? $_SESSION['sc_user'] : null; }
function require_login(): array { $u = cur_user(); if (!$u) out(['ok' => false, 'error' => 'ログインが必要です'], 401); return $u; }
function require_admin(): array { $u = require_login(); if (($u['role'] ?? '') !== 'admin') out(['ok' => false, 'error' => '管理者権限が必要です'], 403); return $u; }

$act = (string)($_GET['action'] ?? '');
$raw = file_get_contents('php://input');
$body = json_decode($raw ?: '{}', true);
if (!is_array($body)) $body = [];
$pdo = sc_pdo();

if ($act === 'bootstrap') {
    $c = sc_cfg();
    out([
        'ok' => true,
        'mode' => 'php-standalone',
        'siteName' => $c['site_name'],
        'accentColor' => $c['accent_color'],
        'iconUrl' => $c['icon_url'],
        'user' => cur_user(),
        'modules' => $c['modules'] ?? [],
        'hasGeminiKey' => !empty($c['plugins']['gemini_api_key']),
    ]);
}
if ($act === 'login') {
    $u = trim((string)($body['username'] ?? ''));
    $p = (string)($body['password'] ?? '');
    $st = $pdo->prepare('SELECT * FROM users WHERE username = ? LIMIT 1');
    $st->execute([$u]);
    $row = $st->fetch();
    if (!$row || !password_verify($p, (string)$row['password'])) out(['ok' => false, 'error' => 'ユーザー名またはパスワードが正しくありません'], 401);
    $_SESSION['sc_user'] = ['id' => (int)$row['id'], 'username' => $row['username'], 'display_name' => $row['display_name'], 'role' => $row['role']];
    out(['ok' => true, 'user' => $_SESSION['sc_user']]);
}
if ($act === 'register') {
    $u = trim((string)($body['username'] ?? ''));
    $dn = trim((string)($body['display_name'] ?? $u)) ?: $u;
    $p = (string)($body['password'] ?? '');
    if (!preg_match('/^[A-Za-z0-9_.-]{3,32}$/', $u) || strlen($p) < 8) out(['ok' => false, 'error' => 'ユーザー名3〜32文字、パスワード8文字以上で入力してください'], 400);
    $st = $pdo->prepare('SELECT id FROM users WHERE username = ? LIMIT 1');
    $st->execute([$u]);
    if ($st->fetch()) out(['ok' => false, 'error' => 'すでに使用されているユーザー名です'], 400);
    $ins = $pdo->prepare('INSERT INTO users (username, password, display_name, role) VALUES (?, ?, ?, ?)');
    $ins->execute([$u, password_hash($p, PASSWORD_BCRYPT), $dn, 'uploader']);
    $uid = (int)$pdo->lastInsertId();
    $_SESSION['sc_user'] = ['id' => $uid, 'username' => $u, 'display_name' => $dn, 'role' => 'uploader'];
    out(['ok' => true, 'user' => $_SESSION['sc_user']]);
}
if ($act === 'logout') { unset($_SESSION['sc_user']); out(['ok' => true]); }

if ($act === 'videos') {
    $q = trim((string)($_GET['q'] ?? ''));
    $u = cur_user();
    if ($q !== '') {
        $st = $pdo->prepare("SELECT * FROM videos WHERE visibility = 'public' AND (title LIKE ? OR description LIKE ? OR uploader_name LIKE ?) ORDER BY created_at DESC LIMIT 100");
        $like = '%' . $q . '%';
        $st->execute([$like, $like, $like]);
    } else {
        $st = $pdo->query("SELECT * FROM videos WHERE visibility = 'public' ORDER BY created_at DESC LIMIT 100");
    }
    $rows = $st->fetchAll();
    $progMap = [];
    if ($u) {
        $ps = $pdo->prepare('SELECT video_id, pos_sec FROM progress WHERE user_id = ?');
        $ps->execute([(int)$u['id']]);
        foreach ($ps->fetchAll() as $pr) $progMap[$pr['video_id']] = (float)$pr['pos_sec'];
    }
    foreach ($rows as &$r) { $r['progress_sec'] = $progMap[$r['id']] ?? 0; }
    out(['ok' => true, 'videos' => $rows]);
}

if ($act === 'video_detail') {
    $id = preg_replace('/[^A-Za-z0-9_-]/', '', (string)($_GET['id'] ?? ''));
    $st = $pdo->prepare('SELECT * FROM videos WHERE id = ? LIMIT 1');
    $st->execute([$id]);
    $v = $st->fetch();
    if (!$v) out(['ok' => false, 'error' => '動画が見つかりません'], 404);
    $pdo->prepare('UPDATE videos SET views = views + 1 WHERE id = ?')->execute([$id]);
    $cs = $pdo->prepare('SELECT * FROM comments WHERE video_id = ? ORDER BY id DESC LIMIT 100');
    $cs->execute([$id]);
    $lk = $pdo->prepare('SELECT COUNT(*) FROM likes WHERE video_id = ?');
    $lk->execute([$id]);
    $u = cur_user();
    $liked = false; $wl = false; $pos = 0.0;
    if ($u) {
        $q1 = $pdo->prepare('SELECT 1 FROM likes WHERE video_id = ? AND user_id = ?'); $q1->execute([$id, (int)$u['id']]); $liked = (bool)$q1->fetch();
        $q2 = $pdo->prepare('SELECT 1 FROM watchlist WHERE video_id = ? AND user_id = ?'); $q2->execute([$id, (int)$u['id']]); $wl = (bool)$q2->fetch();
        $q3 = $pdo->prepare('SELECT pos_sec FROM progress WHERE video_id = ? AND user_id = ?'); $q3->execute([$id, (int)$u['id']]); $pos = (float)($q3->fetchColumn() ?: 0);
    }
    out(['ok' => true, 'video' => $v, 'comments' => $cs->fetchAll(), 'likes' => (int)$lk->fetchColumn(), 'liked' => $liked, 'inWatchlist' => $wl, 'resumeSec' => $pos]);
}

if ($act === 'upload') {
    $u = require_login();
    if (empty($_FILES['video']) || $_FILES['video']['error'] !== UPLOAD_ERR_OK) out(['ok' => false, 'error' => '動画ファイルを選択してください'], 400);
    $ext = strtolower(pathinfo((string)$_FILES['video']['name'], PATHINFO_EXTENSION));
    if (!in_array($ext, ['mp4', 'webm', 'mov', 'm4v'], true)) out(['ok' => false, 'error' => 'MP4 / WebM / MOV 形式のみ対応しています'], 400);
    $id = bin2hex(random_bytes(6));
    $vName = $id . '.' . $ext;
    if (!move_uploaded_file($_FILES['video']['tmp_name'], __DIR__ . '/uploads/videos/' . $vName)) out(['ok' => false, 'error' => '動画の保存に失敗しました'], 500);
    $tName = '';
    if (!empty($_FILES['thumb']) && $_FILES['thumb']['error'] === UPLOAD_ERR_OK) {
        $te = strtolower(pathinfo((string)$_FILES['thumb']['name'], PATHINFO_EXTENSION));
        if (in_array($te, ['jpg', 'jpeg', 'png', 'webp'], true)) {
            $tName = $id . '.' . $te;
            @move_uploaded_file($_FILES['thumb']['tmp_name'], __DIR__ . '/uploads/thumbs/' . $tName);
        }
    }
    $sName = '';
    if (!empty($_FILES['sub']) && $_FILES['sub']['error'] === UPLOAD_ERR_OK) {
        $se = strtolower(pathinfo((string)$_FILES['sub']['name'], PATHINFO_EXTENSION));
        if ($se === 'vtt') {
            $sName = $id . '.vtt';
            @move_uploaded_file($_FILES['sub']['tmp_name'], __DIR__ . '/uploads/subs/' . $sName);
        }
    }
    $title = trim((string)($_POST['title'] ?? '')) ?: pathinfo((string)$_FILES['video']['name'], PATHINFO_FILENAME);
    $desc = trim((string)($_POST['description'] ?? ''));
    $cat = trim((string)($_POST['category'] ?? 'movie')) ?: 'movie';
    $dur = max(0, (float)($_POST['duration'] ?? 0));
    $ins = $pdo->prepare('INSERT INTO videos (id, title, description, category, uploader_id, uploader_name, video_file, thumb_file, sub_file, duration) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    $ins->execute([$id, $title, $desc, $cat, (int)$u['id'], (string)$u['display_name'], $vName, $tName, $sName, $dur]);
    out(['ok' => true, 'id' => $id]);
}

if ($act === 'comment') {
    $u = require_login();
    $vid = preg_replace('/[^A-Za-z0-9_-]/', '', (string)($body['videoId'] ?? ''));
    $txt = trim((string)($body['content'] ?? ''));
    if ($vid === '' || $txt === '') out(['ok' => false, 'error' => 'コメントを入力してください'], 400);
    $pdo->prepare('INSERT INTO comments (video_id, user_id, username, content) VALUES (?, ?, ?, ?)')->execute([$vid, (int)$u['id'], (string)$u['display_name'], mb_substr($txt, 0, 1000)]);
    out(['ok' => true]);
}
if ($act === 'toggle_like') {
    $u = require_login();
    $vid = preg_replace('/[^A-Za-z0-9_-]/', '', (string)($body['videoId'] ?? ''));
    $q = $pdo->prepare('SELECT 1 FROM likes WHERE video_id = ? AND user_id = ?'); $q->execute([$vid, (int)$u['id']]);
    if ($q->fetch()) { $pdo->prepare('DELETE FROM likes WHERE video_id = ? AND user_id = ?')->execute([$vid, (int)$u['id']]); out(['ok' => true, 'liked' => false]); }
    $pdo->prepare('INSERT INTO likes (video_id, user_id) VALUES (?, ?)')->execute([$vid, (int)$u['id']]);
    out(['ok' => true, 'liked' => true]);
}
if ($act === 'toggle_watchlist') {
    $u = require_login();
    $vid = preg_replace('/[^A-Za-z0-9_-]/', '', (string)($body['videoId'] ?? ''));
    $q = $pdo->prepare('SELECT 1 FROM watchlist WHERE video_id = ? AND user_id = ?'); $q->execute([$vid, (int)$u['id']]);
    if ($q->fetch()) { $pdo->prepare('DELETE FROM watchlist WHERE video_id = ? AND user_id = ?')->execute([$vid, (int)$u['id']]); out(['ok' => true, 'inWatchlist' => false]); }
    $pdo->prepare('INSERT INTO watchlist (video_id, user_id) VALUES (?, ?)')->execute([$vid, (int)$u['id']]);
    out(['ok' => true, 'inWatchlist' => true]);
}
if ($act === 'progress') {
    $u = require_login();
    $vid = preg_replace('/[^A-Za-z0-9_-]/', '', (string)($body['videoId'] ?? ''));
    $sec = max(0, (float)($body['sec'] ?? 0));
    $pdo->prepare('DELETE FROM progress WHERE video_id = ? AND user_id = ?')->execute([$vid, (int)$u['id']]);
    $pdo->prepare('INSERT INTO progress (video_id, user_id, pos_sec) VALUES (?, ?, ?)')->execute([$vid, (int)$u['id'], $sec]);
    out(['ok' => true]);
}
if ($act === 'delete_video') {
    $u = require_admin();
    $vid = preg_replace('/[^A-Za-z0-9_-]/', '', (string)($body['videoId'] ?? ''));
    $st = $pdo->prepare('SELECT * FROM videos WHERE id = ?'); $st->execute([$vid]);
    if ($v = $st->fetch()) {
        if (!empty($v['video_file'])) @unlink(__DIR__ . '/uploads/videos/' . basename((string)$v['video_file']));
        if (!empty($v['thumb_file'])) @unlink(__DIR__ . '/uploads/thumbs/' . basename((string)$v['thumb_file']));
        if (!empty($v['sub_file'])) @unlink(__DIR__ . '/uploads/subs/' . basename((string)$v['sub_file']));
        $pdo->prepare('DELETE FROM videos WHERE id = ?')->execute([$vid]);
        $pdo->prepare('DELETE FROM comments WHERE video_id = ?')->execute([$vid]);
    }
    out(['ok' => true]);
}
if ($act === 'save_admin_config') {
    require_admin();
    $c = sc_cfg();
    if (isset($body['siteName'])) $c['site_name'] = trim((string)$body['siteName']) ?: 'StreamCast';
    if (isset($body['accentColor']) && preg_match('/^#[0-9a-fA-F]{6}$/', (string)$body['accentColor'])) $c['accent_color'] = (string)$body['accentColor'];
    if (isset($body['modules']) && is_array($body['modules'])) {
        foreach (['gemini', 'cloudflare', 'firebase', 'android_diag', 'github'] as $m) {
            if (array_key_exists($m, $body['modules'])) $c['modules'][$m] = (bool)$body['modules'][$m];
        }
    }
    if (isset($body['geminiApiKey']) && $body['geminiApiKey'] !== '__KEEP__') {
        $c['plugins']['gemini_api_key'] = trim((string)$body['geminiApiKey']);
    }
    if (!empty($body['iconDataUrl']) && preg_match('#^data:image/(png|jpeg|jpg|webp|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$#i', (string)$body['iconDataUrl'], $im)) {
        $ext = strtolower($im[1]) === 'svg+xml' ? 'svg' : (strtolower($im[1]) === 'jpeg' ? 'jpg' : strtolower($im[1]));
        $bin = base64_decode(preg_replace('/\s+/', '', $im[2]), true);
        if ($bin !== false && strlen($bin) <= 5 * 1024 * 1024 && ($ext !== 'svg' || !preg_match('/<script|on\w+\s*=/i', $bin))) {
            file_put_contents(__DIR__ . '/assets/icon.' . $ext, $bin);
            $c['icon_url'] = 'assets/icon.' . $ext . '?v=' . time();
        }
    }
    sc_save_cfg($c);
    out(['ok' => true]);
}
out(['ok' => false, 'error' => '不明なアクション'], 404);
PHP_API
    );

    // index.php (レスポンシブ ダーク UI + カスタムプレイヤー + チャプター + 字幕 + 投稿 + プラグイン管理)
    file_put_contents($installDir . '/index.php', <<<'PHP_INDEX'
<?php
declare(strict_types=1);
require_once __DIR__ . '/db.php';
$c = sc_cfg();
$site = htmlspecialchars((string)$c['site_name'], ENT_QUOTES, 'UTF-8');
$accent = htmlspecialchars((string)$c['accent_color'], ENT_QUOTES, 'UTF-8');
$icon = htmlspecialchars((string)$c['icon_url'], ENT_QUOTES, 'UTF-8');
?>
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title><?= $site ?></title>
<link rel="icon" href="<?= $icon ?>">
<link rel="apple-touch-icon" href="<?= $icon ?>">
<link rel="manifest" href="manifest.json">
<meta name="theme-color" content="<?= $accent ?>">
<style>
  :root { --bg:#070b13; --bar:#0b111e; --card:#111a2e; --border:rgba(255,255,255,0.09); --accent:<?= $accent ?>; --text:#f1f5f9; --dim:#8a9bb5; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Hiragino Sans",sans-serif; font-size:14px; }
  header { position:sticky; top:0; z-index:40; height:56px; padding:0 16px; background:rgba(11,17,30,0.92); backdrop-filter:blur(12px); border-bottom:1px solid var(--border); display:flex; align-items:center; gap:12px; }
  .brand { display:flex; align-items:center; gap:8px; font-weight:800; font-size:16px; cursor:pointer; white-space:nowrap; }
  .brand img { width:28px; height:28px; border-radius:8px; object-fit:cover; }
  .search { flex:1; max-width:460px; height:36px; border-radius:999px; border:1px solid var(--border); background:#070c16; color:#fff; padding:0 14px; outline:none; }
  .btn { height:36px; padding:0 13px; border-radius:10px; border:1px solid var(--border); background:#162238; color:#fff; font-size:12.5px; font-weight:700; cursor:pointer; white-space:nowrap; }
  .btn-p { background:var(--accent); color:#050a14; border-color:transparent; }
  .btn-d { background:rgba(239,68,68,0.18); border-color:rgba(239,68,68,0.4); color:#fca5a5; }
  main { max-width:1360px; margin:0 auto; padding:20px 16px 56px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(250px, 1fr)); gap:16px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; overflow:hidden; cursor:pointer; }
  .thumb { position:relative; aspect-ratio:16/9; background:#04070d; overflow:hidden; }
  .thumb img { width:100%; height:100%; object-fit:cover; display:block; }
  .card-b { padding:10px 12px 12px; }
  .card-t { font-weight:700; font-size:13.5px; line-height:1.35; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
  .card-m { font-size:11.5px; color:var(--dim); margin-top:4px; }
  .watch-grid { display:grid; grid-template-columns:minmax(0,1fr) 360px; gap:20px; align-items:start; }
  @media (max-width:960px) { .watch-grid { grid-template-columns:1fr; } }
  video { width:100%; aspect-ratio:16/9; background:#000; border-radius:14px; display:block; }
  .panel { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:16px; margin-top:12px; }
  .chips { display:flex; gap:6px; flex-wrap:wrap; margin-top:10px; }
  .chip { padding:5px 10px; border-radius:999px; border:1px solid var(--border); background:#0a1222; color:#bae6fd; font-size:12px; font-weight:700; cursor:pointer; }
  .field { width:100%; height:40px; border-radius:10px; border:1px solid var(--border); background:#070c16; color:#fff; padding:0 12px; margin:6px 0 12px; }
  textarea.field { height:88px; padding:10px 12px; font-family:inherit; }
  .modal-bg { position:fixed; inset:0; background:rgba(0,0,0,0.72); display:none; align-items:center; justify-content:center; padding:16px; z-index:80; }
  .modal-bg.open { display:flex; }
  .modal { width:min(460px,100%); background:#0f172a; border:1px solid var(--border); border-radius:16px; padding:20px; }
</style>
</head>
<body>
<header>
  <div class="brand" onclick="showHome()"><img src="<?= $icon ?>" alt=""><span><?= $site ?></span></div>
  <input id="q" class="search" type="search" placeholder="動画を検索...">
  <button class="btn" id="btn-upload" style="display:none;" onclick="showUpload()">投稿</button>
  <button class="btn" id="btn-admin" style="display:none;" onclick="showAdmin()">管理・プラグイン</button>
  <button class="btn btn-p" id="btn-auth" onclick="openAuth()">ログイン</button>
</header>
<main id="app">読み込み中...</main>

<div id="auth-modal" class="modal-bg" onclick="if(event.target===this)this.classList.remove('open')">
  <div class="modal">
    <h3 style="margin:0 0 12px;">ログイン / 新規登録</h3>
    <input id="au" class="field" placeholder="ユーザー名">
    <input id="ap" class="field" type="password" placeholder="パスワード (8文字以上)">
    <div id="a-err" style="color:#fca5a5;font-size:12px;min-height:18px;margin-bottom:8px;"></div>
    <div style="display:flex;gap:8px;">
      <button class="btn btn-p" style="flex:1;" onclick="doAuth('login')">ログイン</button>
      <button class="btn" style="flex:1;" onclick="doAuth('register')">新規登録</button>
    </div>
  </div>
</div>

<script>
const S = { boot: null, videos: [] };
const esc = (s) => String(s||'').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
const fmt = (s) => { s = Math.max(0, Math.floor(Number(s)||0)); const m = Math.floor(s/60), sc = s%60; return `${m}:${String(sc).padStart(2,'0')}`; };
async function api(action, body = null, isForm = false, extraQuery = '') {
  const opt = body ? { method:'POST', body: isForm ? body : JSON.stringify(body), headers: isForm ? {} : {'Content-Type':'application/json'} } : {};
  const r = await fetch('api.php?action=' + encodeURIComponent(action) + extraQuery, opt);
  const d = await r.json().catch(() => ({ ok:false, error:'通信エラー' }));
  if (!r.ok || !d.ok) throw new Error(d.error || 'エラー');
  return d;
}
function parseCh(desc) {
  const out = [];
  String(desc||'').split(/\r?\n/).forEach(l => {
    const m = l.trim().match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s+(.+)$/);
    if (m) out.push({ s: (Number(m[1]||0)*3600)+(Number(m[2])*60)+Number(m[3]), t: m[4].trim() });
  });
  return out.length >= 2 ? out : [];
}
async function init() {
  S.boot = await api('bootstrap');
  const u = S.boot.user;
  document.getElementById('btn-upload').style.display = u ? '' : 'none';
  document.getElementById('btn-admin').style.display = (u && u.role === 'admin') ? '' : 'none';
  document.getElementById('btn-auth').textContent = u ? `${u.display_name} (ログアウト)` : 'ログイン';
  document.getElementById('btn-auth').onclick = u ? async () => { await api('logout', {}); init(); } : openAuth;
  await showHome();
}
function openAuth() { document.getElementById('auth-modal').classList.add('open'); }
async function doAuth(kind) {
  try {
    await api(kind, { username: document.getElementById('au').value.trim(), password: document.getElementById('ap').value });
    document.getElementById('auth-modal').classList.remove('open');
    init();
  } catch (e) { document.getElementById('a-err').textContent = e.message; }
}
async function showHome(q = '') {
  const d = await api('videos', null, false, q ? '&q=' + encodeURIComponent(q) : '');
  S.videos = d.videos || [];
  document.getElementById('app').innerHTML = S.videos.length
    ? `<h2 style="margin:0 0 14px;">${q ? `「${esc(q)}」の検索結果` : '新着動画'}</h2><div class="grid">${S.videos.map(v => `
        <div class="card" onclick="showWatch('${esc(v.id)}')">
          <div class="thumb"><img src="stream.php?type=thumb&id=${encodeURIComponent(v.id)}" loading="lazy" alt=""></div>
          <div class="card-b"><div class="card-t">${esc(v.title)}</div><div class="card-m">${esc(v.uploader_name)} · ${v.views}回視聴</div></div>
        </div>`).join('')}</div>`
    : `<div class="panel" style="text-align:center;padding:36px;"><p style="color:var(--dim);">まだ動画がありません。右上の「投稿」から動画をアップロードできます。</p></div>`;
}
async function showWatch(id) {
  const d = await api('video_detail', null, false, '&id=' + encodeURIComponent(id));
  const v = d.video;
  const chs = parseCh(v.description);
  const rel = S.videos.filter(x => x.id !== v.id).slice(0, 12);
  document.getElementById('app').innerHTML = `
    <div class="watch-grid">
      <div>
        <video id="vp" controls playsinline src="stream.php?type=video&id=${encodeURIComponent(v.id)}">
          ${v.sub_file ? `<track kind="subtitles" srclang="ja" label="字幕" src="stream.php?type=sub&id=${encodeURIComponent(v.id)}" default>` : ''}
        </video>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;">
          <button class="btn" onclick="seekRel(-10)">-10秒</button>
          <button class="btn" onclick="seekRel(10)">+10秒</button>
          <select class="btn" onchange="document.getElementById('vp').playbackRate=Number(this.value)"><option value="0.75">0.75x</option><option value="1" selected>1.0x</option><option value="1.25">1.25x</option><option value="1.5">1.5x</option><option value="2">2.0x</option></select>
          <button class="btn" id="b-like" onclick="toggleLike('${esc(v.id)}')">高評価 (${d.likes})</button>
          <button class="btn" id="b-wl" onclick="toggleWl('${esc(v.id)}')">${d.inWatchlist ? 'リスト済み' : 'マイリスト'}</button>
        </div>
        <h2 style="margin:14px 0 4px;">${esc(v.title)}</h2>
        <div style="color:var(--dim);font-size:12.5px;">${esc(v.uploader_name)} · ${v.views}回視聴</div>
        ${chs.length ? `<div class="chips">${chs.map(c => `<button class="chip" onclick="document.getElementById('vp').currentTime=${c.s};document.getElementById('vp').play();">${fmt(c.s)} ${esc(c.t)}</button>`).join('')}</div>` : ''}
        ${v.description ? `<div class="panel" style="white-space:pre-wrap;font-size:13px;color:#cbd5e1;">${esc(v.description)}</div>` : ''}
        <div class="panel">
          <h3 style="margin:0 0 10px;font-size:14px;">コメント (${d.comments.length})</h3>
          <div style="display:flex;gap:8px;"><input id="c-in" class="field" style="margin:0;flex:1;" placeholder="コメントを追加..."><button class="btn btn-p" onclick="postComment('${esc(v.id)}')">送信</button></div>
          <div style="margin-top:12px;display:flex;flex-direction:column;gap:8px;">
            ${d.comments.map(c => `<div style="padding:8px 10px;border-radius:10px;background:#0a1222;"><div style="font-size:11.5px;color:var(--accent);font-weight:700;">${esc(c.username)}</div><div style="margin-top:2px;">${esc(c.content)}</div></div>`).join('')}
          </div>
        </div>
      </div>
      <div class="panel" style="margin-top:0;">
        <h3 style="margin:0 0 10px;font-size:14px;">関連動画</h3>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${rel.map(r => `<div style="display:flex;gap:10px;cursor:pointer;" onclick="showWatch('${esc(r.id)}')"><img src="stream.php?type=thumb&id=${encodeURIComponent(r.id)}" style="width:140px;height:78px;border-radius:8px;object-fit:cover;flex-shrink:0;background:#04070d;"><div><div class="card-t">${esc(r.title)}</div><div class="card-m">${esc(r.uploader_name)}</div></div></div>`).join('') || '<div style="color:var(--dim);">関連動画なし</div>'}
        </div>
      </div>
    </div>`;
  const vp = document.getElementById('vp');
  if (d.resumeSec > 3) vp.addEventListener('loadedmetadata', () => { vp.currentTime = d.resumeSec; }, { once:true });
  let lastSaved = 0;
  vp.addEventListener('timeupdate', () => {
    if (S.boot.user && Math.abs(vp.currentTime - lastSaved) >= 10) {
      lastSaved = vp.currentTime;
      api('progress', { videoId: v.id, sec: vp.currentTime }).catch(() => {});
    }
  });
}
function seekRel(d) { const vp = document.getElementById('vp'); if (vp) vp.currentTime = Math.max(0, vp.currentTime + d); }
async function toggleLike(id) { try { await api('toggle_like', { videoId:id }); showWatch(id); } catch(e){ alert(e.message); } }
async function toggleWl(id) { try { const r = await api('toggle_watchlist', { videoId:id }); document.getElementById('b-wl').textContent = r.inWatchlist ? 'リスト済み' : 'マイリスト'; } catch(e){ alert(e.message); } }
async function postComment(id) { const txt = document.getElementById('c-in').value.trim(); if (!txt) return; try { await api('comment', { videoId:id, content:txt }); showWatch(id); } catch(e){ alert(e.message); } }
function showUpload() {
  document.getElementById('app').innerHTML = `<div class="panel" style="max-width:640px;margin:0 auto;">
    <h2 style="margin:0 0 12px;">動画をアップロード</h2>
    <label>動画ファイル (MP4 / WebM / MOV)</label><input id="up-v" class="field" type="file" accept="video/mp4,video/webm,video/quicktime">
    <label>タイトル</label><input id="up-t" class="field" placeholder="動画タイトル">
    <label>概要欄（00:00 チャプター名 の形式でチャプター対応）</label><textarea id="up-d" class="field" placeholder="00:00 オープニング&#10;01:30 本編"></textarea>
    <label>サムネイル画像 (任意)</label><input id="up-th" class="field" type="file" accept="image/*">
    <label>WebVTT 字幕ファイル .vtt (任意)</label><input id="up-sub" class="field" type="file" accept=".vtt">
    <div id="up-msg" style="color:#7dd3fc;font-size:12.5px;margin-bottom:10px;"></div>
    <button class="btn btn-p" style="width:100%;" onclick="submitUpload()">アップロード開始</button>
  </div>`;
}
async function submitUpload() {
  const f = document.getElementById('up-v').files[0];
  if (!f) { alert('動画を選択してください'); return; }
  const fd = new FormData();
  fd.append('video', f);
  fd.append('title', document.getElementById('up-t').value.trim());
  fd.append('description', document.getElementById('up-d').value);
  if (document.getElementById('up-th').files[0]) fd.append('thumb', document.getElementById('up-th').files[0]);
  if (document.getElementById('up-sub').files[0]) fd.append('sub', document.getElementById('up-sub').files[0]);
  document.getElementById('up-msg').textContent = 'アップロード中...';
  try { const r = await api('upload', fd, true); showWatch(r.id); } catch (e) { document.getElementById('up-msg').textContent = e.message; }
}
function showAdmin() {
  const mods = S.boot.modules || {};
  const list = [
    ['gemini','Gemini AI 機能'], ['cloudflare','Cloudflare 連携'], ['firebase','Firebase 連携'],
    ['android_diag','Android / アプリ診断'], ['github','GitHub Releases 連携']
  ];
  document.getElementById('app').innerHTML = `<div style="max-width:780px;margin:0 auto;">
    <div class="panel">
      <h2 style="margin:0 0 12px;">サービス設定 &amp; プラグイン管理（PHP 単体モード）</h2>
      <label>配信サービス名</label><input id="ad-name" class="field" value="${esc(S.boot.siteName)}">
      <label>サービスアイコン変更 (PNG / SVG / WebP)</label><input id="ad-icon" class="field" type="file" accept="image/*">
      <label>Gemini API キー（変更時のみ入力）</label><input id="ad-gkey" class="field" type="password" placeholder="${S.boot.hasGeminiKey ? '設定済み' : 'AIza...'}">
      <h3 style="margin:14px 0 8px;font-size:14px;">機能モジュール（追加 / 削除）</h3>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px;margin-bottom:14px;">
        ${list.map(([k,n]) => `<label style="display:flex;align-items:center;gap:8px;padding:10px;border-radius:10px;background:#0a1222;border:1px solid var(--border);"><input type="checkbox" class="ad-mod" data-k="${k}" ${mods[k]?'checked':''}><span>${n}</span></label>`).join('')}
      </div>
      <button class="btn btn-p" onclick="saveAdmin()">設定を保存</button>
    </div>
    <div class="panel">
      <h3 style="margin:0 0 10px;">登録済み動画 (${S.videos.length})</h3>
      ${S.videos.map(v => `<div style="display:flex;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);"><span>${esc(v.title)}</span><button class="btn btn-d" onclick="delVid('${esc(v.id)}')">削除</button></div>`).join('') || '<div style="color:var(--dim);">動画なし</div>'}
    </div>
  </div>`;
}
async function saveAdmin() {
  const mods = {};
  document.querySelectorAll('.ad-mod').forEach(el => mods[el.dataset.k] = el.checked);
  let iconDataUrl = '';
  const f = document.getElementById('ad-icon').files[0];
  if (f) iconDataUrl = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(String(fr.result||'')); fr.readAsDataURL(f); });
  await api('save_admin_config', {
    siteName: document.getElementById('ad-name').value.trim(),
    geminiApiKey: document.getElementById('ad-gkey').value.trim() || '__KEEP__',
    modules: mods,
    iconDataUrl
  });
  alert('保存しました');
  location.reload();
}
async function delVid(id) { if (!confirm('この動画を削除しますか？')) return; await api('delete_video', { videoId:id }); await showHome(); showAdmin(); }
document.getElementById('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') showHome(e.target.value.trim()); });
init();
</script>
</body>
</html>
PHP_INDEX
    );

    // 公開 URL 推測
    $docRoot = rtrim(str_replace('\\', '/', (string)($_SERVER['DOCUMENT_ROOT'] ?? '')), '/');
    $normInstall = rtrim(str_replace('\\', '/', $installDir), '/');
    $relUrl = './streamcast/';
    if ($docRoot !== '' && strpos($normInstall, $docRoot) === 0) {
        $relUrl = '/' . ltrim(substr($normInstall, strlen($docRoot)), '/') . '/';
    }

    return [
        'log' => "PHP 単体版 StreamCast を構築しました（Node.js / exec() 不要）\n配置先: {$installDir}\nサービス名: {$siteName} / DB: {$dbClient} / 管理者: {$adminUser}\n作成ファイル: index.php, api.php, stream.php, db.php, config.php, manifest.json, .htaccess",
        'accessUrl' => $relUrl,
    ];
}

// ──────────────────────────────────────────────────────────────
// AJAX API ハンドラー
// ──────────────────────────────────────────────────────────────
if ($_SERVER['REQUEST_METHOD'] === 'POST' && isset($_GET['action'])) {
    sc_require_csrf();
    $action = (string)$_GET['action'];
    $rawBody = file_get_contents('php://input');
    $body = json_decode($rawBody ?: '{}', true);
    if (!is_array($body)) $body = [];

    if ($action === 'self_delete') {
        @unlink($LOCK_FILE);
        $deleted = @unlink(__FILE__);
        sc_json([
            'ok' => $deleted,
            'message' => $deleted
                ? 'streamcast-installer.php を完全に削除しました。'
                : '自動削除に失敗しました。FTP/SSH 等で streamcast-installer.php を手動削除してください。'
        ]);
    }

    if ($IS_LOCKED && $action !== 'preflight') {
        sc_json(['ok' => false, 'error' => 'セットアップはすでに完了しています（ロック中）。再実行する場合は .streamcast-installer.lock を削除してください。'], 403);
    }

    if ($action === 'preflight') {
        $execOk = sc_exec_available();
        $preflightDir = __DIR__ . '/streamcast';
        if (!empty($body['installDir'])) {
            try { $preflightDir = sc_safe_install_dir((string)$body['installDir']); } catch (Throwable $e) {}
        }
        $rt = $execOk ? sc_find_node_runtime($preflightDir) : ['found' => false, 'nodeVersion' => '', 'npmVersion' => '', 'portable' => false];
        $ffVer = $execOk ? sc_cmd_version('ffmpeg', '-version') : '';
        $pyBin = ($execOk && sc_cmd_exists('python3')) ? 'python3' : (($execOk && sc_cmd_exists('python')) ? 'python' : '');
        $pyVer = $pyBin ? sc_cmd_version($pyBin, '--version') : '';
        $pm2Ver = $execOk ? sc_cmd_version('pm2', '-v') : '';
        $dlOk = function_exists('curl_init') || (bool)ini_get('allow_url_fopen');
        $pdoDrivers = class_exists('PDO') ? PDO::getAvailableDrivers() : [];
        $freeGb = round((@disk_free_space(__DIR__) ?: 0) / (1024 * 1024 * 1024), 2);
        $canAutoNode = $execOk && $dlOk && (sc_cmd_exists('tar') || class_exists('ZipArchive') || class_exists('PharData'));
        $recommendedMode = ($rt['found'] || $canAutoNode) ? 'node' : 'php';

        sc_json([
            'ok' => true,
            'recommendedMode' => $recommendedMode,
            'nodeFound' => $rt['found'],
            'canAutoNode' => $canAutoNode,
            'execAvailable' => $execOk,
            'checks' => [
                ['label' => 'PHP バージョン', 'ok' => version_compare(PHP_VERSION, '7.4.0', '>='), 'detail' => 'PHP ' . PHP_VERSION . ' (PDO: ' . (implode(', ', $pdoDrivers) ?: 'なし') . ')', 'required' => true],
                ['label' => 'コマンド実行 (exec)', 'ok' => $execOk, 'detail' => $execOk ? '利用可能（フル機能版 Node.js モード可）' : '無効 → 「PHP 単体モード」でそのまま導入可能', 'required' => false],
                ['label' => 'Node.js / npm', 'ok' => $rt['found'], 'autoFixable' => (!$rt['found'] && $canAutoNode), 'detail' => $rt['found'] ? ($rt['nodeVersion'] . ' / npm ' . $rt['npmVersion'] . ($rt['portable'] ? ' (ポータブル)' : '')) : ($canAutoNode ? '未検出 → インストール時にポータブル Node.js v22 LTS を自動導入します（sudo 不要）' : '未検出 → 「PHP 単体モード」で Node.js なし稼働可能'), 'required' => false],
                ['label' => 'ダウンロード機能 (cURL / fopen)', 'ok' => $dlOk, 'detail' => function_exists('curl_init') ? 'cURL 利用可能' : ($dlOk ? 'allow_url_fopen 利用可能' : '無効（PHP 単体モードはオフライン生成可）'), 'required' => false],
                ['label' => 'FFmpeg (HLS変換)', 'ok' => $ffVer !== '', 'detail' => $ffVer ? substr($ffVer, 0, 48) : '未検出（フル機能版の HLS 変換時に推奨 / PHP 単体モードは不要）', 'required' => false],
                ['label' => 'Python 3 (Whisper 導入時に必要)', 'ok' => $pyVer !== '', 'detail' => $pyVer ?: '未検出（Whisper を使わない場合は不要）', 'required' => false],
                ['label' => 'PM2 (常駐プロセス管理)', 'ok' => $pm2Ver !== '', 'detail' => $pm2Ver ? ('PM2 ' . $pm2Ver) : '未導入（nohup 自動フォールバック）', 'required' => false],
                ['label' => 'ディスク空き容量・書き込み権限', 'ok' => ($freeGb >= 0.5 && is_writable(__DIR__)), 'detail' => $freeGb . ' GB 空き / 書き込み: ' . (is_writable(__DIR__) ? '可' : '不可'), 'required' => true],
            ],
            'defaults' => [
                'installDir' => str_replace('\\', '/', __DIR__) . '/streamcast',
                'publicUrl' => ((!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') ? 'https://' : 'http://') . ($_SERVER['HTTP_HOST'] ?? 'localhost'),
                'sourceUrl' => 'https://github.com/tatsu6153622/streamcast/archive/refs/heads/main.tar.gz',
            ],
        ]);
    }

    if ($action === 'install_portable_node') {
        try {
            $dir = sc_safe_install_dir((string)($body['installDir'] ?? (__DIR__ . '/streamcast')));
            $res = sc_install_portable_node($dir);
            sc_json(['ok' => true, 'log' => $res['log'], 'runtime' => $res['runtime']]);
        } catch (Throwable $e) {
            sc_json(['ok' => false, 'error' => $e->getMessage()], 400);
        }
    }

    if ($action === 'test_db') {
        $client = strtolower((string)($body['dbClient'] ?? 'sqlite'));
        if ($client === 'sqlite') {
            $hasSqlite = class_exists('PDO') && in_array('sqlite', PDO::getAvailableDrivers(), true);
            sc_json(['ok' => true, 'message' => $hasSqlite ? 'SQLite 利用可能（設定不要で推奨）。' : 'フル機能版 Node.js モードの SQLite は自動導入されます（PHP 単体モードで SQLite を使う場合は pdo_sqlite が必要です）。']);
        }
        if (!class_exists('PDO')) {
            sc_json(['ok' => false, 'error' => 'PHP PDO 拡張が見つかりません。'], 400);
        }
        $host = trim((string)($body['mysqlHost'] ?? '127.0.0.1'));
        $port = (int)($body['mysqlPort'] ?? 3306) ?: 3306;
        $dbName = trim((string)($body['mysqlDatabase'] ?? 'streamcast'));
        $user = trim((string)($body['mysqlUser'] ?? ''));
        $pass = (string)($body['mysqlPassword'] ?? '');
        try {
            $dsn = sprintf('mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4', $host, $port, $dbName);
            $pdo = new PDO($dsn, $user, $pass, [PDO::ATTR_TIMEOUT => 6, PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
            $ver = (string)$pdo->query('SELECT VERSION()')->fetchColumn();
            sc_json(['ok' => true, 'message' => 'MySQL / MariaDB 接続成功 (' . $ver . ')']);
        } catch (Throwable $e) {
            sc_json(['ok' => false, 'error' => 'DB 接続エラー: ' . $e->getMessage()], 400);
        }
    }

    if ($action === 'run_step') {
        $step = (string)($body['step'] ?? '');
        $cfg = is_array($body['config'] ?? null) ? $body['config'] : [];
        try {
            $installDir = sc_safe_install_dir((string)($cfg['installDir'] ?? ''));
            $runtimeMode = (string)($cfg['runtimeMode'] ?? 'node');
            $port = max(1024, min(65535, (int)($cfg['port'] ?? 3000)));
            $publicUrl = rtrim(trim((string)($cfg['publicUrl'] ?? '')), '/');

            // ─── PHP 単体モード（Node.js・exec 不要）───
            if ($step === 'deploy_php_standalone') {
                $res = sc_deploy_php_standalone($installDir, $cfg);
                @file_put_contents($LOCK_FILE, 'installed_at=' . gmdate('c') . "\nmode=php-standalone\ninstall_dir=" . $installDir . "\n");
                sc_json([
                    'ok' => true,
                    'log' => $res['log'],
                    'accessUrl' => $res['accessUrl'],
                    'nginxConf' => '# PHP 単体モードではリバースプロキシ不要です。そのままブラウザからアクセスできます。',
                ]);
            }

            // ─── フル機能版 Node.js モード: ステップ 0 (Node.js 自動ポータブル導入) ───
            if ($step === 'ensure_node') {
                $res = sc_install_portable_node($installDir);
                sc_json(['ok' => true, 'log' => $res['log']]);
            }

            $rt = sc_find_node_runtime($installDir);
            $nodeBinDir = $rt['binDir'];

            if ($step === 'download') {
                $sourceMode = (string)($cfg['sourceMode'] ?? 'archive');
                $sourceUrl = trim((string)($cfg['sourceUrl'] ?? ''));
                if ($sourceMode === 'existing') {
                    if (!is_file($installDir . '/server.js') || !is_file($installDir . '/package.json')) {
                        throw new RuntimeException('指定ディレクトリに StreamCast (server.js / package.json) が見つかりません: ' . $installDir);
                    }
                    sc_json(['ok' => true, 'log' => '既存ディレクトリを使用します: ' . $installDir]);
                }
                if ($sourceMode === 'git') {
                    if (!sc_cmd_exists('git', $nodeBinDir)) throw new RuntimeException('git コマンドが見つかりません');
                    if (!preg_match('#^https://#i', $sourceUrl)) throw new RuntimeException('Git URL は https:// で指定してください');
                    $r = is_dir($installDir . '/.git')
                        ? sc_run_shell('git pull --ff-only', $installDir, $nodeBinDir)
                        : sc_run_shell('git clone --depth 1 ' . escapeshellarg($sourceUrl) . ' ' . escapeshellarg($installDir), null, $nodeBinDir);
                    if ($r['code'] !== 0) throw new RuntimeException('git 取得に失敗しました: ' . $r['output']);
                    sc_json(['ok' => true, 'log' => "Git から取得完了:\n" . $r['output']]);
                }
                $ext = preg_match('/\.zip(\?.*)?$/i', $sourceUrl) ? '.zip' : '.tar.gz';
                $tmpArchive = sys_get_temp_dir() . '/streamcast_dl_' . bin2hex(random_bytes(5)) . $ext;
                try {
                    sc_download_url($sourceUrl, $tmpArchive);
                    $sizeMb = round((@filesize($tmpArchive) ?: 0) / (1024 * 1024), 2);
                    $extLog = sc_extract_to_dir($tmpArchive, $sourceUrl, $installDir, true);
                    sc_json(['ok' => true, 'log' => "ダウンロード完了 ({$sizeMb} MB) → {$extLog}\n配置先: {$installDir}"]);
                } finally {
                    @unlink($tmpArchive);
                }
            }

            if ($step === 'npm_install') {
                if (!is_file($installDir . '/package.json')) throw new RuntimeException('package.json が見つかりません');
                if (!$rt['found']) throw new RuntimeException('Node.js / npm が見つかりません。先に自動導入ステップを実行してください。');
                $npmCache = $installDir . '/.npm-cache';
                @mkdir($npmCache, 0755, true);
                $npmCmd = (string)($rt['npmCmd'] ?? 'npm');
                $envPrefix = sc_is_win() ? '' : ('HOME=' . escapeshellarg($installDir) . ' npm_config_cache=' . escapeshellarg($npmCache) . ' ');
                $r = sc_run_shell($envPrefix . $npmCmd . ' install --omit=dev --no-audit --no-fund --cache ' . escapeshellarg($npmCache), $installDir, $nodeBinDir);
                if ($r['code'] !== 0) throw new RuntimeException("npm install 失敗:\n" . substr($r['output'], -1500));
                sc_json(['ok' => true, 'log' => "依存パッケージ導入完了 ({$rt['nodeVersion']} / npm {$rt['npmVersion']})\n" . substr($r['output'], -700)]);
            }

            if ($step === 'configure') {
                $siteName = trim((string)($cfg['siteName'] ?? 'StreamCast')) ?: 'StreamCast';
                $tagline = trim((string)($cfg['tagline'] ?? '動画ストリーミング＆ライブ配信プラットフォーム'));
                $accentColor = preg_match('/^#[0-9a-fA-F]{6}$/', (string)($cfg['accentColor'] ?? '')) ? (string)$cfg['accentColor'] : '#00a8e1';
                $adminUser = trim((string)($cfg['adminUser'] ?? 'admin'));
                $adminDisplay = trim((string)($cfg['adminDisplay'] ?? $adminUser)) ?: $adminUser;
                $adminPass = (string)($cfg['adminPass'] ?? '');
                if (!preg_match('/^[A-Za-z0-9_.-]{3,32}$/', $adminUser)) throw new RuntimeException('管理者ユーザー名は半角英数字・記号 (_ . -) 3〜32文字で指定してください');
                if (strlen($adminPass) < 8) throw new RuntimeException('管理者パスワードは 8 文字以上にしてください');

                $configDir = $installDir . '/config';
                @mkdir($configDir, 0755, true);
                @mkdir($installDir . '/logs', 0755, true);
                @mkdir($installDir . '/uploads', 0755, true);

                $dbClient = strtolower((string)($cfg['dbClient'] ?? 'sqlite')) === 'mysql' ? 'mysql' : 'sqlite';
                $envMap = [
                    'PORT' => (string)$port,
                    'SITE_NAME' => $siteName,
                    'SECRET_KEY' => bin2hex(random_bytes(32)),
                    'RESTART_TOKEN' => bin2hex(random_bytes(24)),
                    'DB_CLIENT' => $dbClient,
                ];
                if ($publicUrl !== '') {
                    $envMap['PUBLIC_BASE_URL'] = $publicUrl;
                    $envMap['ALLOWED_ORIGINS'] = $publicUrl;
                }
                if ($dbClient === 'mysql') {
                    $envMap['MYSQL_HOST'] = trim((string)($cfg['mysqlHost'] ?? '127.0.0.1'));
                    $envMap['MYSQL_PORT'] = (string)((int)($cfg['mysqlPort'] ?? 3306) ?: 3306);
                    $envMap['MYSQL_DATABASE'] = trim((string)($cfg['mysqlDatabase'] ?? 'streamcast'));
                    $envMap['MYSQL_USER'] = trim((string)($cfg['mysqlUser'] ?? ''));
                    $envMap['MYSQL_PASSWORD'] = (string)($cfg['mysqlPassword'] ?? '');
                }
                sc_write_env($installDir . '/.env', $envMap);

                $iconVer = 0;
                $iconDataUrl = trim((string)($cfg['iconDataUrl'] ?? ''));
                if ($iconDataUrl !== '' && preg_match('#^data:image/(png|jpeg|jpg|webp|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$#i', $iconDataUrl, $im)) {
                    $ext = strtolower($im[1]);
                    $bin = base64_decode(preg_replace('/\s+/', '', $im[2]), true);
                    if ($bin !== false && strlen($bin) <= 5 * 1024 * 1024) {
                        $pubDir = $installDir . '/public';
                        if ($ext === 'svg+xml') {
                            if (!preg_match('/<script|on\w+\s*=/i', $bin)) {
                                @file_put_contents($pubDir . '/favicon.svg', $bin);
                                $iconVer = time();
                            }
                        } else {
                            foreach (['icon-512.png', 'icon-192.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'favicon-32x32.png', 'favicon-16x16.png'] as $fn) {
                                @file_put_contents($pubDir . '/' . $fn, $bin);
                            }
                            $iconVer = time();
                        }
                    }
                }

                file_put_contents($configDir . '/site-config.json', json_encode([
                    'siteName' => $siteName,
                    'tagline' => $tagline,
                    'accentColor' => $accentColor,
                    'iconVersion' => $iconVer,
                    'installedViaWizard' => true,
                ], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE));

                foreach (['manifest.json', 'manifest-ipad.json'] as $mf) {
                    $mp = $installDir . '/public/' . $mf;
                    if (is_file($mp)) {
                        $mj = json_decode((string)file_get_contents($mp), true);
                        if (is_array($mj)) {
                            $mj['name'] = ($mf === 'manifest-ipad.json') ? ($siteName . ' for iPad') : $siteName;
                            $mj['short_name'] = mb_substr($siteName, 0, 20);
                            $mj['theme_color'] = $accentColor;
                            file_put_contents($mp, json_encode($mj, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
                        }
                    }
                }

                $initAdminPath = $configDir . '/init-admin.json';
                file_put_contents($initAdminPath, json_encode([
                    'username' => $adminUser,
                    'displayName' => $adminDisplay,
                    'password' => $adminPass,
                ], JSON_UNESCAPED_UNICODE));
                @chmod($initAdminPath, 0600);

                $selectedMods = is_array($cfg['modules'] ?? null) ? $cfg['modules'] : [];
                $allModIds = ['whisper', 'gemini', 'ytdlp', 'cloudflare', 'firebase', 'android_diag', 'github'];
                $modState = [];
                foreach ($allModIds as $mid) {
                    $modState[$mid] = ['installed' => in_array($mid, $selectedMods, true), 'updatedAt' => gmdate('c')];
                }
                file_put_contents($configDir . '/installed-modules.json', json_encode($modState, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE));

                // 旧バージョンの server.js が PORT=3000 固定だった場合に環境変数 PORT を読むよう自動補正
                $srvJsPath = $installDir . '/server.js';
                if (is_file($srvJsPath)) {
                    $srvSrc = (string)@file_get_contents($srvJsPath);
                    if (strpos($srvSrc, 'const PORT = 3000;') !== false) {
                        $srvSrc = str_replace('const PORT = 3000;', 'const PORT = parseInt(process.env.PORT, 10) || 3000;', $srvSrc);
                        @file_put_contents($srvJsPath, $srvSrc);
                    }
                }

                // ポータブル Node.js 対応の起動スクリプトも自動生成
                $launchSh = "#!/bin/sh\ncd " . escapeshellarg($installDir) . "\n";
                $launchSh .= "export HOME=" . escapeshellarg($installDir) . "\n";
                $launchSh .= "export PORT=" . $port . "\n";
                if ($nodeBinDir !== '') $launchSh .= "export PATH=" . escapeshellarg($nodeBinDir) . ":\$PATH\n";
                $resolvedNode = (string)($rt['nodeBin'] ?? 'node');
                $launchSh .= "exec " . escapeshellarg($resolvedNode) . " server.js\n";
                @file_put_contents($installDir . '/start-streamcast.sh', $launchSh);
                @chmod($installDir . '/start-streamcast.sh', 0755);

                sc_json(['ok' => true, 'log' => "設定ファイルを作成しました。\nサービス名: {$siteName} / DB: {$dbClient} / 管理者: {$adminUser}"]);
            }

            if ($step === 'modules') {
                $selectedMods = is_array($cfg['modules'] ?? null) ? $cfg['modules'] : [];
                $logs = [];
                if (empty($selectedMods)) {
                    sc_json(['ok' => true, 'log' => '追加モジュール未選択（基本機能のみで軽量起動します。後からプラグイン画面で導入可能）。']);
                }
                if (in_array('whisper', $selectedMods, true)) {
                    $pyBin = sc_cmd_exists('python3') ? 'python3' : (sc_cmd_exists('python') ? 'python' : '');
                    if ($pyBin === '') {
                        $logs[] = '[Whisper] Python 3 未検出のためスキップ（後からプラグイン画面で導入可能）';
                    } else {
                        $venv = $installDir . '/whisper_venv';
                        $r1 = sc_run_shell($pyBin . ' -m venv ' . escapeshellarg($venv), $installDir);
                        $pip = sc_is_win() ? ($venv . '/Scripts/pip.exe') : ($venv . '/bin/pip');
                        $r2 = ($r1['code'] === 0) ? sc_run_shell(escapeshellarg($pip) . ' install --upgrade faster-whisper', $installDir) : $r1;
                        $logs[] = $r2['code'] === 0 ? '[Whisper] faster-whisper 仮想環境の構築完了' : ('[Whisper] 導入警告: ' . substr($r2['output'], -350));
                    }
                }
                if (in_array('ytdlp', $selectedMods, true)) {
                    $binDir = $installDir . '/bin';
                    @mkdir($binDir, 0755, true);
                    $ytUrl = sc_is_win()
                        ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
                        : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';
                    $ytDest = $binDir . '/' . (sc_is_win() ? 'yt-dlp.exe' : 'yt-dlp');
                    try {
                        sc_download_url($ytUrl, $ytDest);
                        @chmod($ytDest, 0755);
                        $logs[] = '[yt-dlp] 最新バイナリを導入完了: ' . $ytDest;
                    } catch (Throwable $e) {
                        $logs[] = '[yt-dlp] 取得警告: ' . $e->getMessage();
                    }
                }
                foreach (['gemini', 'cloudflare', 'firebase', 'android_diag', 'github'] as $pMod) {
                    if (in_array($pMod, $selectedMods, true)) $logs[] = "[{$pMod}] プラグインを登録しました";
                }
                sc_json(['ok' => true, 'log' => implode("\n", $logs)]);
            }

            if ($step === 'start') {
                if (!$rt['found']) {
                    throw new RuntimeException('Node.js が見つかりません。Step 1 で環境を再確認してください。');
                }
                $nodeBin = (string)($rt['nodeBin'] ?? 'node');
                $logPath = $installDir . '/logs/server.log';
                $pidFile = $installDir . '/logs/server.pid';
                @mkdir($installDir . '/logs', 0755, true);
                $startLog = '';
                if (sc_cmd_exists('pm2', $nodeBinDir)) {
                    sc_run_shell('pm2 delete streamcast >/dev/null 2>&1 || true', $installDir, $nodeBinDir);
                    $nodeExec = $nodeBinDir !== '' ? ('--interpreter ' . escapeshellarg($nodeBin) . ' ') : '';
                    $r = sc_run_shell('PORT=' . $port . ' pm2 start server.js --name streamcast ' . $nodeExec . '&& pm2 save', $installDir, $nodeBinDir);
                    $startLog = "PM2 で常駐起動を実行しました:\n" . $r['output'];
                } else {
                    $startLog = sc_spawn_detached($nodeBin, $installDir, $logPath, $pidFile, $nodeBinDir, $port);
                }

                $alive = false;
                for ($i = 0; $i < 10; $i++) {
                    usleep(500000);
                    $fp = @fsockopen('127.0.0.1', $port, $errno, $errstr, 0.8);
                    if ($fp) { fclose($fp); $alive = true; break; }
                }
                if (!$alive && is_file($logPath)) {
                    $tail = trim((string)@file_get_contents($logPath));
                    if ($tail !== '') {
                        $startLog .= "\n--- server.log ---\n" . substr($tail, -1200);
                    }
                }

                $bridge = sc_install_apache_proxy_bridge($installDir, $port);
                if (!empty($bridge['note'])) {
                    $startLog .= "\n" . $bridge['note'];
                }

                @file_put_contents($LOCK_FILE, 'installed_at=' . gmdate('c') . "\nmode=node\ninstall_dir=" . $installDir . "\nport=" . $port . "\n");
                $nginxConf = !empty($bridge['installed'])
                    ? "# Apache PHP リバースプロキシブリッジを /video/ に自動配置済みのため、設定不要ですぐにアクセスできます。\n# Nginx を別途使う場合のみ以下の設定を利用してください:\nlocation /video/ {\n    proxy_pass http://127.0.0.1:{$port}/video/;\n    proxy_http_version 1.1;\n    proxy_set_header Upgrade \$http_upgrade;\n    proxy_set_header Connection \"upgrade\";\n    proxy_set_header Host \$host;\n    client_max_body_size 20G;\n}"
                    : "location /video/ {\n    proxy_pass http://127.0.0.1:{$port}/video/;\n    proxy_http_version 1.1;\n    proxy_set_header Upgrade \$http_upgrade;\n    proxy_set_header Connection \"upgrade\";\n    proxy_set_header Host \$host;\n    proxy_set_header X-Real-IP \$remote_addr;\n    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;\n    proxy_set_header X-Forwarded-Proto \$scheme;\n    client_max_body_size 20G;\n    proxy_read_timeout 3600s;\n}";
                sc_json([
                    'ok' => true,
                    'alive' => $alive,
                    'log' => $startLog . "\nヘルスチェック (127.0.0.1:{$port}): " . ($alive ? '稼働確認 OK' : '起動確認待ち（ログを確認してください）'),
                    'accessUrl' => ($publicUrl !== '' ? $publicUrl : ("http://127.0.0.1:{$port}")) . '/video/',
                    'nginxConf' => $nginxConf,
                ]);
            }

            sc_json(['ok' => false, 'error' => '不明なステップです'], 400);
        } catch (Throwable $e) {
            sc_json(['ok' => false, 'error' => $e->getMessage()], 400);
        }
    }

    sc_json(['ok' => false, 'error' => '不明なアクションです'], 404);
}
?>
<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>StreamCast セットアップウィザード</title>
<style>
  :root {
    --bg: #070b13; --surface: #0f172a; --card: #131f36; --border: rgba(255,255,255,0.1);
    --accent: #00a8e1; --text: #f1f5f9; --dim: #94a3b8; --ok: #10b981; --warn: #f59e0b; --err: #ef4444;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; background: radial-gradient(circle at 20% 0%, #0d1d38 0%, var(--bg) 55%);
    color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", sans-serif;
    font-size: 14px; line-height: 1.55; padding: 28px 16px 60px;
  }
  .wrap { max-width: 860px; margin: 0 auto; }
  .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 20px; }
  .brand-mark {
    width: 40px; height: 40px; border-radius: 11px; background: linear-gradient(135deg, #26d0ff, #0080d6);
    display: grid; place-items: center; color: #050a14; font-weight: 900; font-size: 18px;
  }
  .brand h1 { margin: 0; font-size: 21px; font-weight: 800; letter-spacing: -0.02em; }
  .brand h1 span { color: var(--accent); }
  .brand p { margin: 2px 0 0; font-size: 12px; color: var(--dim); }

  .stepper { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; margin-bottom: 18px; }
  @media (max-width: 680px) { .stepper { grid-template-columns: repeat(3, 1fr); } }
  .step-pill {
    padding: 8px 10px; border-radius: 10px; background: rgba(255,255,255,0.04); border: 1px solid var(--border);
    font-size: 11.5px; font-weight: 700; color: var(--dim); text-align: center;
  }
  .step-pill.active { background: rgba(0,168,225,0.18); border-color: var(--accent); color: #7dd3fc; }
  .step-pill.done { background: rgba(16,185,129,0.14); border-color: rgba(16,185,129,0.4); color: #6ee7b7; }

  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 16px;
    padding: 22px; box-shadow: 0 20px 50px rgba(0,0,0,0.4);
  }
  .step-pane { display: none; }
  .step-pane.active { display: block; }
  h2 { margin: 0 0 6px; font-size: 17px; }
  .sub { margin: 0 0 18px; font-size: 12.5px; color: var(--dim); }

  .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  @media (max-width: 640px) { .grid-2 { grid-template-columns: 1fr; } }
  .field { margin-bottom: 14px; }
  label { display: block; font-size: 12px; font-weight: 700; color: #cbd5e1; margin-bottom: 5px; }
  input[type="text"], input[type="password"], input[type="url"], input[type="number"], select {
    width: 100%; height: 40px; padding: 0 12px; border-radius: 10px; border: 1px solid var(--border);
    background: #09101f; color: #fff; font-size: 13.5px; outline: none;
  }
  input:focus, select:focus { border-color: var(--accent); }
  .hint { font-size: 11.5px; color: var(--dim); margin-top: 4px; }

  .mode-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin: 14px 0; }
  @media (max-width: 640px) { .mode-grid { grid-template-columns: 1fr; } }
  .mode-card {
    padding: 13px; border-radius: 12px; background: rgba(0,0,0,0.24); border: 1.5px solid var(--border);
    cursor: pointer; text-align: left; color: var(--text);
  }
  .mode-card.active { border-color: var(--accent); background: rgba(0,168,225,0.14); }
  .mode-card strong { display: block; font-size: 13.5px; margin-bottom: 4px; }
  .mode-card span { font-size: 11.5px; color: var(--dim); }

  .check-row {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 9px 12px; border-radius: 10px; background: rgba(0,0,0,0.22); border: 1px solid rgba(255,255,255,0.06);
    margin-bottom: 7px; font-size: 12.5px;
  }
  .badge { padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 700; white-space: nowrap; }
  .badge.ok { background: rgba(16,185,129,0.18); color: #6ee7b7; }
  .badge.auto { background: rgba(0,168,225,0.2); color: #7dd3fc; }
  .badge.warn { background: rgba(245,158,11,0.18); color: #fcd34d; }
  .badge.err { background: rgba(239,68,68,0.2); color: #fca5a5; }

  .mod-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  @media (max-width: 640px) { .mod-grid { grid-template-columns: 1fr; } }
  .mod-card {
    display: flex; align-items: flex-start; gap: 10px; padding: 12px; border-radius: 12px;
    background: rgba(0,0,0,0.25); border: 1px solid var(--border); cursor: pointer;
  }
  .mod-card:hover { border-color: rgba(0,168,225,0.5); }
  .mod-card input { margin-top: 3px; width: 16px; height: 16px; accent-color: var(--accent); flex-shrink: 0; }
  .mod-title { font-weight: 700; font-size: 13px; color: #fff; }
  .mod-desc { font-size: 11.5px; color: var(--dim); margin-top: 2px; }

  .icon-preview-row { display: flex; align-items: center; gap: 14px; }
  .icon-preview {
    width: 56px; height: 56px; border-radius: 14px; background: #09101f; border: 1px solid var(--border);
    object-fit: cover; display: block; flex-shrink: 0;
  }

  .actions { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--border); flex-wrap: wrap; }
  .btn {
    height: 40px; padding: 0 18px; border-radius: 10px; border: 1px solid var(--border);
    background: #1b2842; color: #fff; font-size: 13px; font-weight: 700; cursor: pointer;
  }
  .btn:hover { background: #233455; }
  .btn-primary { background: var(--accent); color: #050a14; border-color: transparent; }
  .btn-primary:hover { background: #26bfff; }
  .btn-danger { background: rgba(239,68,68,0.18); border-color: rgba(239,68,68,0.45); color: #fca5a5; }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }

  pre.log {
    background: #05080f; border: 1px solid var(--border); border-radius: 12px;
    padding: 14px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px; color: #cbd5e1; white-space: pre-wrap; max-height: 280px; overflow-y: auto;
  }
  .alert { padding: 11px 14px; border-radius: 10px; font-size: 12.5px; margin-bottom: 14px; }
  .alert-ok { background: rgba(16,185,129,0.15); border: 1px solid rgba(16,185,129,0.35); color: #a7f3d0; }
  .alert-err { background: rgba(239,68,68,0.15); border: 1px solid rgba(239,68,68,0.4); color: #fecaca; }
  .alert-warn { background: rgba(245,158,11,0.15); border: 1px solid rgba(245,158,11,0.35); color: #fde68a; }
</style>
</head>
<body>
<div class="wrap">
  <div class="brand">
    <div class="brand-mark">▶</div>
    <div>
      <h1>Stream<span>Cast</span> ワンファイルインストーラー</h1>
      <p>Node.js 未導入環境（自動ポータブル導入）＆ PHP のみの共用レンタルサーバーにも対応</p>
    </div>
  </div>

  <?php if ($IS_LOCKED): ?>
  <div class="alert alert-warn">
    このサーバーではセットアップがすでに完了しています（ロック済み）。セキュリティのため、不要になった <code>streamcast-installer.php</code> を削除してください。
    <div style="margin-top:10px;">
      <button class="btn btn-danger" onclick="deleteInstaller()">このインストーラーを削除する</button>
    </div>
  </div>
  <?php endif; ?>

  <div class="stepper" id="stepper">
    <div class="step-pill active" data-s="1">1. 環境・方式</div>
    <div class="step-pill" data-s="2">2. 取得・配置</div>
    <div class="step-pill" data-s="3">3. サービス・管理者</div>
    <div class="step-pill" data-s="4">4. データベース</div>
    <div class="step-pill" data-s="5">5. 機能選択</div>
    <div class="step-pill" data-s="6">6. 導入・起動</div>
  </div>

  <div class="card">
    <div id="global-err" class="alert alert-err" style="display:none;"></div>

    <!-- Step 1: 環境確認 & 実行モード選択 -->
    <div class="step-pane active" id="pane-1">
      <h2>1. サーバー環境チェック &amp; 実行方式の選択</h2>
      <p class="sub">Node.js が未導入のサーバーでも、sudo 不要の自動ポータブル導入または PHP 単体モードで構築できます。</p>
      <div id="preflight-list">確認中...</div>

      <div id="auto-node-bar" style="display:none;margin:12px 0;padding:12px;border-radius:12px;background:rgba(0,168,225,0.12);border:1px solid rgba(0,168,225,0.35);">
        <div style="font-size:12.5px;color:#bae6fd;margin-bottom:8px;">Node.js が未検出ですが、公式ポータブル版 Node.js v22 LTS を自動導入できます（sudo 不要・旧 GLIBC / Alpine 自動フォールバック対応）。</div>
        <button class="btn btn-primary" id="btn-pre-node" type="button" onclick="installPortableNodeNow()">今すぐポータブル Node.js v22 を導入テスト</button>
        <div id="pre-node-msg" style="margin-top:8px;font-size:12px;color:#a7f3d0;white-space:pre-wrap;line-height:1.5;"></div>
      </div>

      <label style="margin-top:14px;">インストール方式</label>
      <div class="mode-grid">
        <button type="button" class="mode-card active" id="mode-node" onclick="selectRuntimeMode('node')">
          <strong>フル機能版（Node.js 自動ポータブル対応）</strong>
          <span>HLS アダプティブ配信・ライブ配信・ショート・Watch Party・TVリモコン・Whisper など全機能。Node.js 未導入時は自動でローカル導入します。</span>
        </button>
        <button type="button" class="mode-card" id="mode-php" onclick="selectRuntimeMode('php')">
          <strong>PHP 単体モード（Node.js・exec 不要）</strong>
          <span>Node.js や shell 実行が使えない共用レンタルサーバーでも動作。動画投稿・Range 再生・チャプター・字幕・コメント・管理画面・プラグイン設定を PHP のみで構築します。</span>
        </button>
      </div>

      <div class="actions">
        <button class="btn" onclick="runPreflight()">再チェック</button>
        <button class="btn btn-primary" onclick="goStep(2)">次へ：取得・配置設定</button>
      </div>
    </div>

    <!-- Step 2: ダウンロード・配置設定 -->
    <div class="step-pane" id="pane-2">
      <h2>2. 配置先設定</h2>
      <p class="sub" id="step2-sub">StreamCast のソースを取得し、起動ポートと公開 URL を設定します。</p>
      <div id="node-only-step2">
        <div class="field">
          <label>取得方法</label>
          <select id="cfg-source-mode" onchange="toggleSourceUrl()">
            <option value="archive" selected>アーカイブ URL から自動ダウンロード (.tar.gz / .zip)</option>
            <option value="git">Git リポジトリからクローン (https://...)</option>
            <option value="existing">すでに配置済みのディレクトリを使用</option>
          </select>
        </div>
        <div class="field" id="wrap-source-url">
          <label>ダウンロード URL / Git リポジトリ URL</label>
          <input type="url" id="cfg-source-url" placeholder="https://github.com/tatsu6153622/streamcast/archive/refs/heads/main.tar.gz">
        </div>
      </div>
      <div class="grid-2">
        <div class="field">
          <label>インストール先ディレクトリ</label>
          <input type="text" id="cfg-install-dir">
        </div>
        <div class="field" id="wrap-port">
          <label>Node.js 待受ポート</label>
          <input type="number" id="cfg-port" value="3000" min="1024" max="65535">
        </div>
      </div>
      <div class="field" id="wrap-public-url">
        <label>公開ベース URL（リバースプロキシ経由のドメイン）</label>
        <input type="url" id="cfg-public-url" placeholder="https://example.com">
      </div>
      <div class="actions">
        <button class="btn" onclick="goStep(1)">戻る</button>
        <button class="btn btn-primary" onclick="goStep(3)">次へ：サービス名・管理者作成</button>
      </div>
    </div>

    <!-- Step 3: 配信サービス名・アイコン・管理者 -->
    <div class="step-pane" id="pane-3">
      <h2>3. 配信サービス設定・初期管理者アカウント</h2>
      <p class="sub">サービス名、アイコン、最初の管理者アカウントを設定します。</p>
      <div class="grid-2">
        <div class="field">
          <label>配信サービス名</label>
          <input type="text" id="cfg-site-name" value="StreamCast" maxlength="60">
        </div>
        <div class="field">
          <label>テーマカラー</label>
          <input type="text" id="cfg-accent" value="#00a8e1" maxlength="7">
        </div>
      </div>
      <div class="field">
        <label>サービスアイコン（任意・PNG / SVG / WebP）</label>
        <div class="icon-preview-row">
          <img id="icon-preview" class="icon-preview" alt="icon" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%230d182e'/%3E%3Ccircle cx='32' cy='32' r='20' fill='%2300a8e1'/%3E%3Cpolygon points='26,22 44,32 26,42' fill='%23060c18'/%3E%3C/svg%3E">
          <div style="flex:1;">
            <input type="file" id="cfg-icon-file" accept="image/png,image/svg+xml,image/jpeg,image/webp" onchange="handleIconPick(this)">
            <div class="hint">未指定の場合はデフォルトの StreamCast アイコンが使用されます。</div>
          </div>
        </div>
      </div>
      <hr style="border:0;border-top:1px solid var(--border);margin:18px 0;">
      <div class="grid-2">
        <div class="field">
          <label>管理者ユーザー名（ログインID）</label>
          <input type="text" id="cfg-admin-user" value="admin" maxlength="32">
        </div>
        <div class="field">
          <label>管理者表示名</label>
          <input type="text" id="cfg-admin-display" value="管理者" maxlength="60">
        </div>
      </div>
      <div class="grid-2">
        <div class="field">
          <label>管理者パスワード（8文字以上）</label>
          <input type="password" id="cfg-admin-pass" autocomplete="new-password" placeholder="8文字以上の安全なパスワード">
        </div>
        <div class="field">
          <label>パスワード確認</label>
          <input type="password" id="cfg-admin-pass2" autocomplete="new-password" placeholder="もう一度入力">
        </div>
      </div>
      <div class="actions">
        <button class="btn" onclick="goStep(2)">戻る</button>
        <button class="btn btn-primary" onclick="validateStep3AndNext()">次へ：データベース設定</button>
      </div>
    </div>

    <!-- Step 4: データベース設定 -->
    <div class="step-pane" id="pane-4">
      <h2>4. データベース設定</h2>
      <p class="sub">小〜中規模なら設定不要の SQLite が推奨です。MySQL / MariaDB も選択できます。</p>
      <div class="field">
        <label>データベース種別</label>
        <select id="cfg-db-client" onchange="toggleDbFields()">
          <option value="sqlite" selected>SQLite（推奨・設定不要）</option>
          <option value="mysql">MySQL / MariaDB</option>
        </select>
      </div>
      <div id="mysql-fields" style="display:none;">
        <div class="grid-2">
          <div class="field"><label>ホスト</label><input type="text" id="cfg-mysql-host" value="127.0.0.1"></div>
          <div class="field"><label>ポート</label><input type="number" id="cfg-mysql-port" value="3306"></div>
        </div>
        <div class="grid-2">
          <div class="field"><label>データベース名</label><input type="text" id="cfg-mysql-db" value="streamcast"></div>
          <div class="field"><label>ユーザー名</label><input type="text" id="cfg-mysql-user" value="streamcast"></div>
        </div>
        <div class="field"><label>パスワード</label><input type="password" id="cfg-mysql-pass"></div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;margin-top:6px;">
        <button class="btn" type="button" onclick="testDbConnection()">DB 接続テスト</button>
        <span id="db-test-msg" style="font-size:12.5px;color:#7dd3fc;"></span>
      </div>
      <div class="actions">
        <button class="btn" onclick="goStep(3)">戻る</button>
        <button class="btn btn-primary" onclick="goStep(5)">次へ：追加機能の選択</button>
      </div>
    </div>

    <!-- Step 5: オプション機能・プラグイン選択 -->
    <div class="step-pane" id="pane-5">
      <h2>5. 追加機能・プラグインの選択</h2>
      <p class="sub">ここで選ばなかった機能も、後から管理画面の「プラグイン」ページからいつでも追加・削除できます。</p>
      <div class="mod-grid">
        <label class="mod-card node-only-mod"><input type="checkbox" class="cfg-mod" value="whisper"><div><div class="mod-title">Whisper AI 文字起こし</div><div class="mod-desc">Python 仮想環境に faster-whisper を導入し自動字幕生成を行います（フル機能版のみ）。</div></div></label>
        <label class="mod-card"><input type="checkbox" class="cfg-mod" value="gemini"><div><div class="mod-title">Gemini AI 機能</div><div class="mod-desc">自動要約・チャプター生成・字幕翻訳・Q&amp;A（APIキー別途設定）。</div></div></label>
        <label class="mod-card node-only-mod"><input type="checkbox" class="cfg-mod" value="ytdlp" checked><div><div class="mod-title">YouTube / Web動画取り込み (yt-dlp)</div><div class="mod-desc">URL やプレイリストからサーバーへ動画を取り込みます（フル機能版のみ）。</div></div></label>
        <label class="mod-card"><input type="checkbox" class="cfg-mod" value="cloudflare"><div><div class="mod-title">Cloudflare 連携 (Turnstile / R2)</div><div class="mod-desc">Bot 対策 Turnstile や R2 ストレージ配信連携を有効化します。</div></div></label>
        <label class="mod-card"><input type="checkbox" class="cfg-mod" value="firebase"><div><div class="mod-title">Firebase 連携</div><div class="mod-desc">Google ログイン・Analytics・Crashlytics 連携を有効化します。</div></div></label>
        <label class="mod-card"><input type="checkbox" class="cfg-mod" value="android_diag"><div><div class="mod-title">Android / アプリ診断・クラッシュ収集</div><div class="mod-desc">専用アプリからのクラッシュ自動報告と診断ログ受信を有効化します。</div></div></label>
        <label class="mod-card"><input type="checkbox" class="cfg-mod" value="github"><div><div class="mod-title">GitHub Releases 連携</div><div class="mod-desc">リポジトリの最新リリース確認や配布リンク連携を有効化します。</div></div></label>
      </div>
      <div class="actions">
        <button class="btn" onclick="goStep(4)">戻る</button>
        <button class="btn btn-primary" onclick="startInstallation()">この内容でインストール開始</button>
      </div>
    </div>

    <!-- Step 6: インストール実行 & 完了 -->
    <div class="step-pane" id="pane-6">
      <h2>6. インストール実行中</h2>
      <p class="sub" id="install-status-text">準備しています...</p>
      <pre class="log" id="install-log"></pre>
      <div id="done-panel" style="display:none;margin-top:16px;">
        <div class="alert alert-ok">
          <strong>StreamCast のセットアップが完了しました。</strong><br>
          セキュリティのため、下のボタンからこのインストーラーファイルを削除してからご利用ください。
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
          <a id="open-app-link" href="./streamcast/" target="_blank" class="btn btn-primary" style="display:inline-flex;align-items:center;text-decoration:none;">StreamCast を開く</a>
          <button class="btn btn-danger" onclick="deleteInstaller()">このインストーラーを削除する（推奨）</button>
        </div>
        <div class="field" id="wrap-nginx-conf">
          <label>Nginx リバースプロキシ設定例</label>
          <pre class="log" id="nginx-conf-pre" style="max-height:170px;"></pre>
        </div>
      </div>
      <div class="actions" id="step6-retry-row" style="display:none;">
        <button class="btn" onclick="goStep(1)">方式選択へ戻る</button>
        <button class="btn" onclick="selectRuntimeMode('php'); startInstallation();">PHP 単体モードで導入する</button>
        <button class="btn btn-primary" onclick="startInstallation()">再実行</button>
      </div>
    </div>
  </div>
</div>

<script>
const CSRF = <?= json_encode($CSRF) ?>;
let iconDataUrl = '';
let runtimeMode = 'node';

function showErr(msg) {
  const el = document.getElementById('global-err');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = 'block';
  el.textContent = msg;
}

function selectRuntimeMode(mode) {
  runtimeMode = mode === 'php' ? 'php' : 'node';
  document.getElementById('mode-node').classList.toggle('active', runtimeMode === 'node');
  document.getElementById('mode-php').classList.toggle('active', runtimeMode === 'php');
  const isPhp = runtimeMode === 'php';
  document.getElementById('node-only-step2').style.display = isPhp ? 'none' : 'block';
  document.getElementById('wrap-port').style.display = isPhp ? 'none' : 'block';
  document.getElementById('wrap-public-url').style.display = isPhp ? 'none' : 'block';
  document.getElementById('step2-sub').textContent = isPhp
    ? 'PHP 単体モード: 指定ディレクトリに PHP アプリを自動展開します（Node.js・ポート開放・プロキシ不要）。'
    : 'StreamCast のソースを取得し、起動ポートと公開 URL を設定します。';
  document.querySelectorAll('.node-only-mod').forEach((el) => {
    el.style.display = isPhp ? 'none' : 'flex';
    if (isPhp) { const chk = el.querySelector('input'); if (chk) chk.checked = false; }
  });
}

function goStep(n) {
  showErr('');
  document.querySelectorAll('.step-pane').forEach((p, idx) => p.classList.toggle('active', idx + 1 === n));
  document.querySelectorAll('.step-pill').forEach((p) => {
    const s = Number(p.dataset.s);
    p.classList.toggle('active', s === n);
    p.classList.toggle('done', s < n);
  });
}

async function apiPost(action, payload = {}) {
  const r = await fetch('?action=' + encodeURIComponent(action), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': CSRF },
    body: JSON.stringify(payload)
  });
  const d = await r.json().catch(() => ({ ok: false, error: 'サーバー応答エラー (HTTP ' + r.status + ')' }));
  if (!r.ok || !d.ok) throw new Error(d.error || 'リクエストに失敗しました');
  return d;
}

async function runPreflight() {
  const list = document.getElementById('preflight-list');
  list.innerHTML = 'チェック中...';
  try {
    const curDir = document.getElementById('cfg-install-dir').value.trim();
    const d = await apiPost('preflight', curDir ? { installDir: curDir } : {});
    list.innerHTML = (d.checks || []).map((c) => {
      const cls = c.ok ? 'ok' : (c.autoFixable ? 'auto' : (c.required ? 'err' : 'warn'));
      const txt = c.ok ? 'OK' : (c.autoFixable ? '自動導入可' : (c.required ? '要対応' : '任意'));
      return `<div class="check-row"><div><strong>${c.label}</strong><div style="font-size:11.5px;color:#94a3b8;">${c.detail}</div></div><span class="badge ${cls}">${txt}</span></div>`;
    }).join('');
    document.getElementById('auto-node-bar').style.display = (!d.nodeFound && d.canAutoNode) ? 'block' : 'none';
    if (d.recommendedMode) selectRuntimeMode(d.recommendedMode);
    if (d.defaults) {
      if (!document.getElementById('cfg-install-dir').value) document.getElementById('cfg-install-dir').value = d.defaults.installDir;
      if (!document.getElementById('cfg-public-url').value) document.getElementById('cfg-public-url').value = d.defaults.publicUrl;
      if (!document.getElementById('cfg-source-url').value) document.getElementById('cfg-source-url').value = d.defaults.sourceUrl;
    }
  } catch (e) {
    showErr(e.message);
  }
}

async function installPortableNodeNow() {
  const btn = document.getElementById('btn-pre-node');
  const msg = document.getElementById('pre-node-msg');
  btn.disabled = true;
  msg.style.color = '#a7f3d0';
  msg.textContent = 'Node.js v22 LTS をダウンロード＆展開中（30秒ほどかかります）...';
  try {
    const d = await apiPost('install_portable_node', { installDir: document.getElementById('cfg-install-dir').value.trim() });
    msg.textContent = (d.log ? d.log + '\n' : '') + '導入完了！環境チェックを更新します...';
    await runPreflight();
  } catch (e) {
    msg.style.color = '#fca5a5';
    msg.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

function toggleSourceUrl() {
  const mode = document.getElementById('cfg-source-mode').value;
  document.getElementById('wrap-source-url').style.display = mode === 'existing' ? 'none' : 'block';
}
function toggleDbFields() {
  document.getElementById('mysql-fields').style.display = document.getElementById('cfg-db-client').value === 'mysql' ? 'block' : 'none';
}
function handleIconPick(inp) {
  const f = inp.files && inp.files[0];
  if (!f) { iconDataUrl = ''; return; }
  const fr = new FileReader();
  fr.onload = () => { iconDataUrl = String(fr.result || ''); document.getElementById('icon-preview').src = iconDataUrl; };
  fr.readAsDataURL(f);
}
function validateStep3AndNext() {
  const u = document.getElementById('cfg-admin-user').value.trim();
  const p1 = document.getElementById('cfg-admin-pass').value;
  const p2 = document.getElementById('cfg-admin-pass2').value;
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(u)) { showErr('管理者ユーザー名は半角英数字・記号 (_ . -) 3〜32文字で入力してください'); return; }
  if (p1.length < 8) { showErr('管理者パスワードは 8 文字以上にしてください'); return; }
  if (p1 !== p2) { showErr('確認用パスワードが一致しません'); return; }
  goStep(4);
}
async function testDbConnection() {
  const msg = document.getElementById('db-test-msg');
  msg.textContent = '接続確認中...';
  try {
    const d = await apiPost('test_db', {
      dbClient: document.getElementById('cfg-db-client').value,
      mysqlHost: document.getElementById('cfg-mysql-host').value,
      mysqlPort: document.getElementById('cfg-mysql-port').value,
      mysqlDatabase: document.getElementById('cfg-mysql-db').value,
      mysqlUser: document.getElementById('cfg-mysql-user').value,
      mysqlPassword: document.getElementById('cfg-mysql-pass').value
    });
    msg.style.color = '#6ee7b7';
    msg.textContent = d.message;
  } catch (e) {
    msg.style.color = '#fca5a5';
    msg.textContent = e.message;
  }
}
function collectConfig() {
  return {
    runtimeMode,
    sourceMode: document.getElementById('cfg-source-mode').value,
    sourceUrl: document.getElementById('cfg-source-url').value.trim(),
    installDir: document.getElementById('cfg-install-dir').value.trim(),
    port: Number(document.getElementById('cfg-port').value || 3000),
    publicUrl: document.getElementById('cfg-public-url').value.trim(),
    siteName: document.getElementById('cfg-site-name').value.trim() || 'StreamCast',
    accentColor: document.getElementById('cfg-accent').value.trim() || '#00a8e1',
    iconDataUrl,
    adminUser: document.getElementById('cfg-admin-user').value.trim(),
    adminDisplay: document.getElementById('cfg-admin-display').value.trim(),
    adminPass: document.getElementById('cfg-admin-pass').value,
    dbClient: document.getElementById('cfg-db-client').value,
    mysqlHost: document.getElementById('cfg-mysql-host').value.trim(),
    mysqlPort: Number(document.getElementById('cfg-mysql-port').value || 3306),
    mysqlDatabase: document.getElementById('cfg-mysql-db').value.trim(),
    mysqlUser: document.getElementById('cfg-mysql-user').value.trim(),
    mysqlPassword: document.getElementById('cfg-mysql-pass').value,
    modules: Array.from(document.querySelectorAll('.cfg-mod:checked')).map((el) => el.value)
  };
}
function appendLog(txt) {
  const pre = document.getElementById('install-log');
  pre.textContent += (pre.textContent ? '\n' : '') + txt;
  pre.scrollTop = pre.scrollHeight;
}
async function startInstallation() {
  goStep(6);
  document.getElementById('install-log').textContent = '';
  document.getElementById('done-panel').style.display = 'none';
  document.getElementById('step6-retry-row').style.display = 'none';
  const cfg = collectConfig();
  const phases = cfg.runtimeMode === 'php'
    ? [['deploy_php_standalone', '1/1 PHP 単体版 StreamCast を構築・DB初期化しています...']]
    : [
        ['ensure_node', '1/6 Node.js / npm 実行環境を確認・自動導入しています...'],
        ['download', '2/6 ソースコードを取得・展開しています...'],
        ['npm_install', '3/6 依存パッケージ (npm install) を導入しています...'],
        ['configure', '4/6 環境設定・管理者アカウント・アイコンを反映しています...'],
        ['modules', '5/6 選択された追加モジュールを導入しています...'],
        ['start', '6/6 StreamCast サーバーを起動しています...']
      ];
  try {
    let lastRes = null;
    for (const [step, label] of phases) {
      document.getElementById('install-status-text').textContent = label;
      appendLog('>>> ' + label);
      lastRes = await apiPost('run_step', { step, config: cfg });
      if (lastRes.log) appendLog(lastRes.log);
    }
    document.getElementById('install-status-text').textContent = 'すべてのセットアップ工程が完了しました。';
    document.getElementById('done-panel').style.display = 'block';
    if (lastRes && lastRes.accessUrl) document.getElementById('open-app-link').href = lastRes.accessUrl;
    document.getElementById('wrap-nginx-conf').style.display = cfg.runtimeMode === 'php' ? 'none' : 'block';
    if (lastRes && lastRes.nginxConf) document.getElementById('nginx-conf-pre').textContent = lastRes.nginxConf;
  } catch (e) {
    document.getElementById('install-status-text').textContent = 'インストール中にエラーが発生しました。';
    appendLog('ERROR: ' + e.message);
    showErr(e.message);
    document.getElementById('step6-retry-row').style.display = 'flex';
  }
}
async function deleteInstaller() {
  if (!confirm('streamcast-installer.php をサーバーから削除しますか？')) return;
  try { const d = await apiPost('self_delete'); alert(d.message); } catch (e) { alert(e.message); }
}
runPreflight();
</script>
</body>
</html>
