import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRoot = path.resolve(__dirname, '..');
const resourcesDir = path.join(appRoot, 'resources');
const srcAssetsDir = path.join(appRoot, 'src', 'assets');
const sourcePath = path.join(resourcesDir, 'spotibai-source.jpg');

fs.mkdirSync(resourcesDir, { recursive: true });
fs.mkdirSync(srcAssetsDir, { recursive: true });

if (!fs.existsSync(sourcePath)) {
  throw new Error(`Missing source portrait image at ${sourcePath}`);
}

/**
 * Wraps multiple PNG images into a valid Windows multi-resolution .ico file.
 * Modern Windows (Vista+) & electron-builder natively support PNG-compressed ICO entries.
 */
function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;

  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0; // palette
    dir[3] = 0; // reserved
    dir.writeUInt16LE(1, 4); // color planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirEntries.push(dir);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)]);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotibai-icons-'));

try {
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$srcPath = '${sourcePath.replace(/'/g, "''")}'
$outDir = '${tmpDir.replace(/'/g, "''")}'
$srcAssetsOut = '${path.join(srcAssetsDir, 'spotibai-logo.png').replace(/'/g, "''")}'

$src = [System.Drawing.Image]::FromFile($srcPath)
try {
  $w = $src.Width
  $h = $src.Height
  $side = [Math]::Min($w, $h)
  $cropX = [int][Math]::Round(($w - $side) * 0.5)
  $cropY = [int][Math]::Round(($h - $side) * 0.35)
  $cropRect = New-Object System.Drawing.Rectangle($cropX, $cropY, $side, $side)

  function Save-SquareIcon([int]$size, [string]$destPath, [bool]$rounded) {
    # Render at 2x supersampling for razor-sharp anti-aliased edges, especially at 16/32px
    $ss = if ($size -le 64) { $size * 2 } else { $size }
    $bmp = New-Object System.Drawing.Bitmap($ss, $ss, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.Clear([System.Drawing.Color]::Transparent)
      $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

      if ($rounded) {
        $pad = [float]([Math]::Max(0.5, $ss * 0.02))
        $boxW = [float]($ss - $pad * 2)
        $boxH = [float]($ss - $pad * 2)
        $radius = [float]($boxW * 0.22)
        $diam = $radius * 2
        $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
        $gp.AddArc($pad, $pad, $diam, $diam, 180, 90)
        $gp.AddArc($pad + $boxW - $diam, $pad, $diam, $diam, 270, 90)
        $gp.AddArc($pad + $boxW - $diam, $pad + $boxH - $diam, $diam, $diam, 0, 90)
        $gp.AddArc($pad, $pad + $boxH - $diam, $diam, $diam, 90, 90)
        $gp.CloseFigure()
        $g.SetClip($gp)
      }

      $destRect = New-Object System.Drawing.Rectangle(0, 0, $ss, $ss)
      $ia = New-Object System.Drawing.Imaging.ImageAttributes
      $ia.SetWrapMode([System.Drawing.Drawing2D.WrapMode]::TileFlipXY)
      $g.DrawImage($src, $destRect, $cropRect.X, $cropRect.Y, $cropRect.Width, $cropRect.Height, [System.Drawing.GraphicsUnit]::Pixel, $ia)

      if ($rounded) {
        # Subtle inset hairline ring for crisp separation on both dark & light taskbars
        $g.ResetClip()
        $pad = [float]([Math]::Max(0.5, $ss * 0.02))
        $boxW = [float]($ss - $pad * 2)
        $boxH = [float]($ss - $pad * 2)
        $radius = [float]($boxW * 0.22)
        $diam = $radius * 2
        $gp2 = New-Object System.Drawing.Drawing2D.GraphicsPath
        $gp2.AddArc($pad, $pad, $diam, $diam, 180, 90)
        $gp2.AddArc($pad + $boxW - $diam, $pad, $diam, $diam, 270, 90)
        $gp2.AddArc($pad + $boxW - $diam, $pad + $boxH - $diam, $diam, $diam, 0, 90)
        $gp2.AddArc($pad, $pad + $boxH - $diam, $diam, $diam, 90, 90)
        $gp2.CloseFigure()
        $penWidth = [float][Math]::Max(1.0, $ss * 0.012)
        $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(46, 255, 255, 255), $penWidth)
        $g.DrawPath($pen, $gp2)
        $pen.Dispose()
        $gp2.Dispose()
      }
      $ia.Dispose()
    } finally {
      $g.Dispose()
    }

    if ($ss -ne $size) {
      $finalBmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $fg = [System.Drawing.Graphics]::FromImage($finalBmp)
      try {
        $fg.Clear([System.Drawing.Color]::Transparent)
        $fg.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $fg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $fg.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $fg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $fg.DrawImage($bmp, 0, 0, $size, $size)
      } finally {
        $fg.Dispose()
        $bmp.Dispose()
      }
      $finalBmp.Save($destPath, [System.Drawing.Imaging.ImageFormat]::Png)
      $finalBmp.Dispose()
    } else {
      $bmp.Save($destPath, [System.Drawing.Imaging.ImageFormat]::Png)
      $bmp.Dispose()
    }
  }

  foreach ($sz in 16, 32, 48, 64, 128, 256, 512) {
    Save-SquareIcon $sz (Join-Path $outDir "icon-$sz.png") $true
  }

  # Full-bleed 256x256 square for in-app BrandMark (CSS rounded-xl handles crisp clip)
  Save-SquareIcon 256 $srcAssetsOut $false
} finally {
  $src.Dispose()
}
`;

  const psFile = path.join(tmpDir, 'render.ps1');
  fs.writeFileSync(psFile, psScript, 'utf8');
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile],
    { stdio: 'inherit', windowsHide: true },
  );

  const icoSizes = [16, 32, 48, 64, 128, 256];
  const entries = icoSizes.map((size) => ({
    size,
    png: fs.readFileSync(path.join(tmpDir, `icon-${size}.png`)),
  }));

  const png512 = fs.readFileSync(path.join(tmpDir, 'icon-512.png'));
  const png32 = fs.readFileSync(path.join(tmpDir, 'icon-32.png'));
  const icoBuf = encodeIco(entries);

  fs.writeFileSync(path.join(resourcesDir, 'spotibai-logo.png'), png512);
  fs.writeFileSync(path.join(resourcesDir, 'icon.png'), png512);
  fs.writeFileSync(path.join(resourcesDir, 'tray-icon.png'), png32);
  fs.writeFileSync(path.join(resourcesDir, 'icon.ico'), icoBuf);

  console.log('Generated Spotibai brand assets from portrait:');
  console.log(`  resources/spotibai-logo.png (${png512.length} bytes, 512x512 rounded)`);
  console.log(`  resources/icon.png          (${png512.length} bytes, 512x512 rounded)`);
  console.log(`  resources/tray-icon.png     (${png32.length} bytes, 32x32 rounded)`);
  console.log(`  resources/icon.ico          (${icoBuf.length} bytes, 16/32/48/64/128/256 multi-res)`);
  console.log(`  src/assets/spotibai-logo.png (${fs.statSync(path.join(srcAssetsDir, 'spotibai-logo.png')).size} bytes, 256x256 square)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
