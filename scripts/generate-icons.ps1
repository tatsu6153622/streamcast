$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    if ($r -le 0) {
        $path.AddRectangle((New-Object System.Drawing.RectangleF($x, $y, $w, $h)))
        return $path
    }
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Draw-StreamCastMark([System.Drawing.Graphics]$g, [float]$cx, [float]$cy, [float]$radius) {
    $rect = New-Object System.Drawing.RectangleF(($cx - $radius), ($cy - $radius), ($radius * 2), ($radius * 2))
    $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(($cx - $radius), ($cy - $radius))),
        (New-Object System.Drawing.PointF(($cx + $radius), ($cy + $radius))),
        [System.Drawing.Color]::FromArgb(255, 38, 208, 255),
        [System.Drawing.Color]::FromArgb(255, 0, 128, 214)
    )
    $g.FillEllipse($grad, $rect)
    $grad.Dispose()

    # Subtle inner highlight ring
    $ringPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(55, 255, 255, 255), [Math]::Max(1.0, $radius * 0.045))
    $ringInset = $radius * 0.04
    $g.DrawEllipse($ringPen, ($cx - $radius + $ringInset), ($cy - $radius + $ringInset), (($radius - $ringInset) * 2), (($radius - $ringInset) * 2))
    $ringPen.Dispose()

    # Crisp centered play triangle (optically shifted right by 6%)
    $triH = $radius * 0.86
    $triW = $radius * 0.78
    $ox = $cx + ($radius * 0.07)
    $pts = @(
        (New-Object System.Drawing.PointF(($ox - $triW * 0.48), ($cy - $triH * 0.50))),
        (New-Object System.Drawing.PointF(($ox + $triW * 0.56), $cy)),
        (New-Object System.Drawing.PointF(($ox - $triW * 0.48), ($cy + $triH * 0.50)))
    )
    $triBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 6, 12, 24))
    $g.FillPolygon($triBrush, $pts)
    $triBrush.Dispose()
}

function Save-AppIconPng([string]$outPath, [int]$size, [string]$shape = 'squircle', [float]$markScale = 0.34) {
    $dir = Split-Path -Parent $outPath
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, 0)),
        (New-Object System.Drawing.PointF($size, $size)),
        [System.Drawing.Color]::FromArgb(255, 13, 24, 46),
        [System.Drawing.Color]::FromArgb(255, 6, 10, 20)
    )

    if ($shape -eq 'full') {
        $g.FillRectangle($bgBrush, 0, 0, $size, $size)
    } elseif ($shape -eq 'circle') {
        $pad = $size * 0.03
        $g.FillEllipse($bgBrush, $pad, $pad, ($size - $pad * 2), ($size - $pad * 2))
        $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(45, 56, 189, 248), [Math]::Max(1.0, $size * 0.015))
        $g.DrawEllipse($borderPen, $pad, $pad, ($size - $pad * 2), ($size - $pad * 2))
        $borderPen.Dispose()
    } else {
        $pad = $size * 0.04
        $r = $size * 0.22
        $path = New-RoundedRectPath $pad $pad ($size - $pad * 2) ($size - $pad * 2) $r
        $g.FillPath($bgBrush, $path)
        $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(45, 56, 189, 248), [Math]::Max(1.0, $size * 0.014))
        $g.DrawPath($borderPen, $path)
        $borderPen.Dispose()
        $path.Dispose()
    }
    $bgBrush.Dispose()

    Draw-StreamCastMark $g ($size / 2.0) ($size / 2.0) ($size * $markScale)

    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $bmp.Dispose()
}

function Save-TvBannerPng([string]$outPath, [int]$w, [int]$h) {
    $dir = Split-Path -Parent $outPath
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

    # Render at 2x supersampling then downsample for ultra-crisp 16:9 Fire TV / Android TV banner
    $sw = $w * 2
    $sh = $h * 2
    $hi = New-Object System.Drawing.Bitmap($sw, $sh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($hi)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

    # Rich dark background gradient
    $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, 0)),
        (New-Object System.Drawing.PointF($sw, $sh)),
        [System.Drawing.Color]::FromArgb(255, 12, 24, 48),
        [System.Drawing.Color]::FromArgb(255, 5, 10, 20)
    )
    $g.FillRectangle($bg, 0, 0, $sw, $sh)
    $bg.Dispose()

    # Soft cyan ambient glow behind emblem
    $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
    $glowPath.AddEllipse(($sw * 0.06), ($sh * 0.05), ($sh * 0.90), ($sh * 0.90))
    $pgb = New-Object System.Drawing.Drawing2D.PathGradientBrush($glowPath)
    $pgb.CenterColor = [System.Drawing.Color]::FromArgb(50, 0, 168, 225)
    $pgb.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 0, 168, 225))
    $g.FillPath($pgb, $glowPath)
    $pgb.Dispose()
    $glowPath.Dispose()

    # Bottom cyan accent bar
    $barH = [Math]::Max(4, [int]($sh * 0.025))
    $barY = [float]($sh - $barH)
    $barBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, $barY)),
        (New-Object System.Drawing.PointF($sw, $barY)),
        [System.Drawing.Color]::FromArgb(255, 0, 168, 225),
        [System.Drawing.Color]::FromArgb(255, 56, 189, 248)
    )
    $g.FillRectangle($barBrush, 0, $barY, $sw, $barH)
    $barBrush.Dispose()

    # Measure wordmark so emblem + "StreamCast" are centered with generous 14%+ horizontal safe margins
    $fontSize = [float]($sh * 0.215)
    $font = New-Object System.Drawing.Font('Segoe UI', $fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $sf = [System.Drawing.StringFormat]::GenericTypographic
    $sf.FormatFlags = [System.Drawing.StringFormatFlags]::MeasureTrailingSpaces

    $szStream = $g.MeasureString('Stream', $font, 10000, $sf)
    $szCast = $g.MeasureString('Cast', $font, 10000, $sf)
    $markR = [float]($sh * 0.175)
    $gap = [float]($sw * 0.035)
    $totalW = ($markR * 2) + $gap + $szStream.Width + $szCast.Width
    $startX = ($sw - $totalW) / 2.0
    $centerY = $sh * 0.49

    Draw-StreamCastMark $g ($startX + $markR) $centerY $markR

    $textX = $startX + ($markR * 2) + $gap
    $textY = $centerY - ($szStream.Height * 0.52)

    $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 248, 250, 252))
    $cyanBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 14, 185, 245))
    $g.DrawString('Stream', $font, $whiteBrush, $textX, $textY, $sf)
    $g.DrawString('Cast', $font, $cyanBrush, ($textX + $szStream.Width), $textY, $sf)
    $whiteBrush.Dispose()
    $cyanBrush.Dispose()
    $font.Dispose()
    $g.Dispose()

    # Downsample to target 16:9 dimensions
    $outBmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $og = [System.Drawing.Graphics]::FromImage($outBmp)
    $og.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $og.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $og.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $og.DrawImage($hi, 0, 0, $w, $h)
    $outBmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $og.Dispose()
    $outBmp.Dispose()
    $hi.Dispose()
}

function Save-MultiSizeIco([string]$outPath, [int[]]$sizes) {
    $pngBlobs = New-Object System.Collections.Generic.List[byte[]]
    foreach ($sz in $sizes) {
        $tmp = [System.IO.Path]::GetTempFileName()
        Save-AppIconPng $tmp $sz 'squircle' 0.35
        $pngBlobs.Add([System.IO.File]::ReadAllBytes($tmp))
        Remove-Item -Force $tmp
    }
    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    # ICONDIR header
    $bw.Write([UInt16]0)
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]$sizes.Length)
    $offset = 6 + (16 * $sizes.Length)
    for ($i = 0; $i -lt $sizes.Length; $i++) {
        $sz = $sizes[$i]
        $blob = $pngBlobs[$i]
        $dimByte = 0
        if ($sz -lt 256) { $dimByte = $sz }
        $bw.Write([byte]$dimByte)
        $bw.Write([byte]$dimByte)
        $bw.Write([byte]0)
        $bw.Write([byte]0)
        $bw.Write([UInt16]1)
        $bw.Write([UInt16]32)
        $bw.Write([UInt32]$blob.Length)
        $bw.Write([UInt32]$offset)
        $offset += $blob.Length
    }
    foreach ($blob in $pngBlobs) { $bw.Write($blob) }
    $bw.Flush()
    [System.IO.File]::WriteAllBytes($outPath, $ms.ToArray())
    $bw.Dispose()
    $ms.Dispose()
}

$root = 'z:\var\www\html\video'

# 1. Web & PWA Icons
Save-AppIconPng "$root\public\favicon-16x16.png" 16 'squircle' 0.36
Save-AppIconPng "$root\public\favicon-32x32.png" 32 'squircle' 0.36
Save-MultiSizeIco "$root\public\favicon.ico" @(16, 32, 48)
Save-AppIconPng "$root\public\apple-touch-icon.png" 180 'full' 0.33
Save-AppIconPng "$root\public\icon-192.png" 192 'squircle' 0.34
Save-AppIconPng "$root\public\icon-512.png" 512 'squircle' 0.34
Save-AppIconPng "$root\public\icon-maskable-192.png" 192 'full' 0.28
Save-AppIconPng "$root\public\icon-maskable-512.png" 512 'full' 0.28

# 2. Windows App Icons (multi-res ICO + 512 PNG)
Save-AppIconPng "$root\windows-app\assets\icon.png" 512 'squircle' 0.35
Save-MultiSizeIco "$root\windows-app\assets\icon.ico" @(16, 24, 32, 48, 64, 128, 256)

# 3. Android Launcher Icons (mipmap-mdpi..xxxhdpi)
$mipmaps = @{ 'mipmap-mdpi'=48; 'mipmap-hdpi'=72; 'mipmap-xhdpi'=96; 'mipmap-xxhdpi'=144; 'mipmap-xxxhdpi'=192 }
foreach ($k in $mipmaps.Keys) {
    $sz = $mipmaps[$k]
    Save-AppIconPng "$root\android-app\app\src\main\res\$k\ic_launcher.png" $sz 'squircle' 0.34
    Save-AppIconPng "$root\android-app\app\src\main\res\$k\ic_launcher_round.png" $sz 'circle' 0.34
}

# 4. Fire TV / Android TV 16:9 Banners (with safe margins so nothing clips)
Save-TvBannerPng "$root\android-app\app\src\main\res\drawable\tv_banner.png" 640 360
Save-TvBannerPng "$root\android-app\app\src\main\res\drawable-xhdpi\tv_banner.png" 320 180
Save-TvBannerPng "$root\android-app\app\src\main\res\drawable-xxhdpi\tv_banner.png" 480 270
Save-TvBannerPng "$root\android-app\app\src\main\res\drawable-xxxhdpi\tv_banner.png" 640 360

Write-Host 'ALL PLATFORM ICONS GENERATED SUCCESSFULLY'
