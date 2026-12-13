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
$secretKey = $env['SECRET_KEY'] ?? '';
$providedToken = $_SERVER['HTTP_X_RESTART_TOKEN'] ?? '';

if ($expectedToken === '' || !hash_equals($expectedToken, $providedToken)) {
    http_response_code(403);
    echo json_encode(['error' => 'Forbidden']);
    exit;
}

function base64UrlEncode($data) {
    return str_replace(['+', '/', '='], ['-', '_', ''], base64_encode($data));
}

function callRestartWithSecret($key, $timeoutSec = 60) {
    $header = base64UrlEncode(json_encode(['typ' => 'JWT', 'alg' => 'HS256']));
    $payload = base64UrlEncode(json_encode(['id' => 2, 'username' => 'tatsuya', 'exp' => time() + 300]));
    $signature = base64UrlEncode(hash_hmac('sha256', "$header.$payload", $key, true));
    $jwt = "$header.$payload.$signature";

    $ch = curl_init('http://127.0.0.1:3000/video/api/admin/system/restart');
    curl_setopt($ch, CURLOPT_POST, 1);
    curl_setopt($ch, CURLOPT_HTTPHEADER, [
        'Authorization: Bearer ' . $jwt,
        'Content-Type: application/json'
    ]);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_TIMEOUT, $timeoutSec);
    $response = curl_exec($ch);
    $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $curlErr = curl_error($ch);
    curl_close($ch);
    return [$httpCode, $response, $curlErr];
}

list($httpCode, $response, $curlErr) = callRestartWithSecret($secretKey, 60);

echo json_encode([
    'http_code' => $httpCode,
    'response' => json_decode($response, true) ?: $response,
    'curl_error' => $curlErr
], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE);
