<?php
header('Content-Type: application/json');

function loadEnvMap($path) {
    $env = [];
    if (!file_exists($path)) return $env;
    foreach (file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
        $line = trim($line);
        if ($line === '' || $line[0] === '#') continue;
        $pos = strpos($line, '=');
        if ($pos !== false) {
            $k = trim(substr($line, 0, $pos));
            $v = trim(substr($line, $pos + 1), " \t\n\r\0\x0B\"'");
            $env[$k] = $v;
        }
    }
    return $env;
}

$env = loadEnvMap(__DIR__ . '/.env');
$expectedToken = $env['RESTART_TOKEN'] ?? '';
$providedToken = $_SERVER['HTTP_X_RESTART_TOKEN'] ?? '';

if ($expectedToken === '' || $providedToken === '' || !hash_equals($expectedToken, $providedToken)) {
    http_response_code(403);
    echo json_encode(['error' => 'Forbidden']);
    exit;
}

$ch = curl_init('http://127.0.0.1:3000/video/api/admin/system/restart');
curl_setopt($ch, CURLOPT_POST, 1);
curl_setopt($ch, CURLOPT_HTTPHEADER, [
    'X-Restart-Token: ' . $expectedToken,
    'Content-Type: application/json'
]);
curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
curl_setopt($ch, CURLOPT_TIMEOUT, 30);
$response = curl_exec($ch);
$httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);

http_response_code($httpCode === 200 ? 200 : 502);
echo json_encode([
    'ok' => ($httpCode === 200),
    'http_code' => $httpCode
], JSON_UNESCAPED_UNICODE);
