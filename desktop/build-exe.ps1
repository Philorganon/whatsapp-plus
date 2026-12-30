$ErrorActionPreference = 'Stop'

$RootDir = Split-Path -Parent $PSScriptRoot
$DesktopDir = $PSScriptRoot
$LibDir = Join-Path $DesktopDir 'lib'
$OutExe = Join-Path $RootDir 'WhatsAppLite.exe'
$IcoPath = Join-Path $DesktopDir 'app.ico'
$SourceCs = Join-Path $DesktopDir 'Program.cs'

New-Item -ItemType Directory -Force -Path $LibDir | Out-Null

# 1. Download official Microsoft.Web.WebView2 NuGet package (~500 KB DLLs) if missing
$CoreDll = Join-Path $LibDir 'Microsoft.Web.WebView2.Core.dll'
$WinFormsDll = Join-Path $LibDir 'Microsoft.Web.WebView2.WinForms.dll'
$LoaderDll = Join-Path $LibDir 'WebView2Loader.dll'

if (-not ((Test-Path $CoreDll) -and (Test-Path $WinFormsDll) -and (Test-Path $LoaderDll))) {
    Write-Host '[1/3] Mengunduh Microsoft.Web.WebView2 DLL minimal dari NuGet...'
    $NupkgZip = Join-Path $LibDir 'webview2.zip'
    $ExtractDir = Join-Path $LibDir '_extract'
    if (Test-Path $ExtractDir) { Remove-Item -Recurse -Force $ExtractDir }

    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri 'https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/1.0.2903.40' -OutFile $NupkgZip
    Expand-Archive -Path $NupkgZip -DestinationPath $ExtractDir -Force

    Copy-Item (Join-Path $ExtractDir 'lib\net462\Microsoft.Web.WebView2.Core.dll') $CoreDll -Force
    Copy-Item (Join-Path $ExtractDir 'lib\net462\Microsoft.Web.WebView2.WinForms.dll') $WinFormsDll -Force
    Copy-Item (Join-Path $ExtractDir 'runtimes\win-x64\native\WebView2Loader.dll') $LoaderDll -Force

    Remove-Item -Force $NupkgZip
    Remove-Item -Recurse -Force $ExtractDir
    Write-Host '      DLL WebView2 berhasil disiapkan.'
} else {
    Write-Host '[1/3] DLL WebView2 sudah tersedia.'
}

# 2. Generate crisp custom multi-size app.ico (chat bubble + lightning bolt mark)
if (-not (Test-Path $IcoPath)) {
    Write-Host '[2/3] Membuat ikon aplikasi desktop\app.ico...'
    Add-Type -AssemblyName System.Drawing
    $size = 64
    $bmp = New-Object System.Drawing.Bitmap($size, $size)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.Clear([System.Drawing.Color]::Transparent)

    # Rounded squircle background with emerald gradient
    $pad = 4
    $rad = 16
    $w = $size - ($pad * 2)
    $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
    $gp.AddArc($pad, $pad, $rad, $rad, 180, 90)
    $gp.AddArc($pad + $w - $rad, $pad, $rad, $rad, 270, 90)
    $gp.AddArc($pad + $w - $rad, $pad + $w - $rad, $rad, $rad, 0, 90)
    $gp.AddArc($pad, $pad + $w - $rad, $rad, $rad, 90, 90)
    $gp.CloseFigure()

    $rect = New-Object System.Drawing.Rectangle($pad, $pad, $w, $w)
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        $rect,
        [System.Drawing.Color]::FromArgb(255, 46, 224, 119),
        [System.Drawing.Color]::FromArgb(255, 20, 158, 79),
        45.0
    )
    $g.FillPath($bgBrush, $gp)

    # Chat bubble outline (white)
    $bubblePen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 3.2)
    $bubblePen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $bubbleRect = New-Object System.Drawing.Rectangle(14, 15, 36, 32)
    $g.DrawEllipse($bubblePen, $bubbleRect)

    # Chat tail triangle (bottom-left)
    $tailPts = [System.Drawing.PointF[]]@(
        (New-Object System.Drawing.PointF(18, 40)),
        (New-Object System.Drawing.PointF(15, 49)),
        (New-Object System.Drawing.PointF(25, 45))
    )
    $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $g.FillPolygon($whiteBrush, $tailPts)

    # Inner emerald fill + crisp white lightning bolt (Lite symbol)
    $innerBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 28, 186, 96))
    $g.FillEllipse($innerBrush, 16, 17, 32, 28)

    $boltPts = [System.Drawing.PointF[]]@(
        (New-Object System.Drawing.PointF(34, 21)),
        (New-Object System.Drawing.PointF(25, 33)),
        (New-Object System.Drawing.PointF(31.5, 33)),
        (New-Object System.Drawing.PointF(29.5, 43)),
        (New-Object System.Drawing.PointF(39, 31)),
        (New-Object System.Drawing.PointF(32.5, 31))
    )
    $g.FillPolygon($whiteBrush, $boltPts)

    # Write 64x64 PNG-based ICO (100% compatible with .NET Framework Icon + Windows 10/11)
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngBytes = $ms.ToArray()

    $fs = [System.IO.File]::Create($IcoPath)
    $bw = New-Object System.IO.BinaryWriter($fs)
    $bw.Write([UInt16]0)   # Reserved
    $bw.Write([UInt16]1)   # Type: Icon
    $bw.Write([UInt16]1)   # Image count
    $bw.Write([Byte]64)    # Width
    $bw.Write([Byte]64)    # Height
    $bw.Write([Byte]0)     # Color count
    $bw.Write([Byte]0)     # Reserved
    $bw.Write([UInt16]1)   # Planes
    $bw.Write([UInt16]32)  # Bit count
    $bw.Write([UInt32]$pngBytes.Length)
    $bw.Write([UInt32]22)  # Offset
    $bw.Write($pngBytes)
    $bw.Close()
    $fs.Close()
    $bubblePen.Dispose()
    $bgBrush.Dispose()
    $innerBrush.Dispose()
    $whiteBrush.Dispose()
    $gp.Dispose()
    $g.Dispose()
    $bmp.Dispose()
} else {
    Write-Host '[2/3] Ikon desktop\app.ico sudah tersedia.'
}

# 3. Compile WhatsAppLite.exe with built-in Windows csc.exe
$Csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $Csc)) {
    throw 'csc.exe tidak ditemukan di .NET Framework 4.x.'
}

Write-Host '[3/3] Mengompilasi WhatsAppLite.exe...'
& $Csc `
    /nologo `
    /target:winexe `
    /platform:x64 `
    /optimize+ `
    /out:$OutExe `
    /win32icon:$IcoPath `
    /reference:System.dll `
    /reference:System.Drawing.dll `
    /reference:System.Windows.Forms.dll `
    /reference:System.Web.Extensions.dll `
    /reference:$CoreDll `
    /reference:$WinFormsDll `
    $SourceCs `
    (Join-Path $DesktopDir 'NotifPopup.cs')

if ($LASTEXITCODE -ne 0) {
    throw "Kompilasi WhatsAppLite.exe gagal dengan kode $LASTEXITCODE"
}

$sizeKb = [Math]::Round((Get-Item $OutExe).Length / 1KB, 1)
Write-Host "Berhasil! WhatsAppLite.exe siap digunakan ($sizeKb KB): $OutExe"
