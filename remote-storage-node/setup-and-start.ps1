param(
    [string]$RootDir = "C:\StreamCastROM",
    [int]$Port = 4100,
    [string]$Token = ""
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

Write-Host "=== StreamCast 拡張ROM (Tailscale Funnel) セットアップ ===" -ForegroundColor Cyan

# 1. トークン読み込み or 生成
$ConfigPath = Join-Path $ScriptDir "config.json"
if (Test-Path $ConfigPath) {
    $cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
    if (-not $Token -and $cfg.token) { $Token = $cfg.token }
    if ($cfg.rootDir -and $RootDir -eq "C:\StreamCastROM") { $RootDir = $cfg.rootDir }
}
if (-not $Token) {
    $bytes = New-Object byte[] 24
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $Token = [System.BitConverter]::ToString($bytes).Replace("-", "").ToLower()
}

New-Item -ItemType Directory -Force -Path $RootDir | Out-Null

$ConfigObj = @{
    port = $Port
    host = "127.0.0.1"
    rootDir = $RootDir
    token = $Token
    nodeName = $env:COMPUTERNAME
    computeEnabled = $true
}
if (Test-Path $ConfigPath) {
    try {
        $oldCfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json
        if ($null -ne $oldCfg.computeEnabled) { $ConfigObj.computeEnabled = $oldCfg.computeEnabled }
        if ($oldCfg.maxConcurrentTranscodes) { $ConfigObj.maxConcurrentTranscodes = $oldCfg.maxConcurrentTranscodes }
        if ($oldCfg.maxConcurrentWhisper) { $ConfigObj.maxConcurrentWhisper = $oldCfg.maxConcurrentWhisper }
        if ($oldCfg.ffmpegPath) { $ConfigObj.ffmpegPath = $oldCfg.ffmpegPath }
        if ($oldCfg.pythonPath) { $ConfigObj.pythonPath = $oldCfg.pythonPath }
    } catch {}
}
$JsonText = $ConfigObj | ConvertTo-Json
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($ConfigPath, $JsonText, $Utf8NoBom)
Write-Host "保存先SSDディレクトリ: $RootDir" -ForegroundColor Green
Write-Host "認証トークン (X-Storage-Token): $Token" -ForegroundColor Yellow

# 2. Node.js 確保 (未インストールならポータブル版を自動配置)
$NodeExe = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
$PortableNode = Join-Path $ScriptDir "runtime\node-v20.18.0-win-x64\node.exe"
if (-not $NodeExe) {
    if (Test-Path $PortableNode) {
        $NodeExe = $PortableNode
    } else {
        Write-Host "Node.jsが見つからないためポータブル版を自動ダウンロードしています..." -ForegroundColor Cyan
        $RuntimeDir = Join-Path $ScriptDir "runtime"
        New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
        $ZipPath = Join-Path $RuntimeDir "node.zip"
        $Url = "https://nodejs.org/dist/v20.18.0/node-v20.18.0-win-x64.zip"
        Invoke-WebRequest -Uri $Url -OutFile $ZipPath -UseBasicParsing
        Expand-Archive -Path $ZipPath -DestinationPath $RuntimeDir -Force
        Remove-Item $ZipPath -Force -ErrorAction SilentlyContinue
        $NodeExe = $PortableNode
    }
}
Write-Host "Node.js: $NodeExe" -ForegroundColor Green

# 3. Tailscale Funnel 設定
$TsExe = (Get-Command tailscale -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
if (-not $TsExe -and (Test-Path "C:\Program Files\Tailscale\tailscale.exe")) {
    $TsExe = "C:\Program Files\Tailscale\tailscale.exe"
}
if ($TsExe) {
    Write-Host "Tailscale Funnel をバックグラウンド有効化中 (port $Port)..." -ForegroundColor Cyan
    & $TsExe funnel --bg $Port
    Write-Host "Funnel ステータス:" -ForegroundColor Green
    & $TsExe funnel status
} else {
    Write-Warning "tailscale.exe が見つかりませんでした。手動で tailscale funnel --bg $Port を実行してください。"
}

# 4. サーバー起動
Write-Host "拡張ROMストレージサーバーを起動します (Ctrl+Cで停止)..." -ForegroundColor Cyan
& $NodeExe (Join-Path $ScriptDir "storage-node.js")
