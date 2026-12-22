# media.ps1
# Used by media.js: edits videos, sound and pictures with what is already built into Windows.
# The job (a JSON file) says what to do. Original files are only read; the result goes to a new file.
$ErrorActionPreference = 'Stop'
$job = [IO.File]::ReadAllText($env:AGENT_JOB, [Text.Encoding]::UTF8) | ConvertFrom-Json

# ---------- Windows media engine ----------
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
foreach ($type in 'Windows.Storage.StorageFile,Windows.Storage', 'Windows.Storage.StorageFolder,Windows.Storage',
  'Windows.Media.Editing.MediaComposition,Windows.Media.Editing', 'Windows.Media.Editing.MediaClip,Windows.Media.Editing',
  'Windows.Media.Editing.BackgroundAudioTrack,Windows.Media.Editing', 'Windows.Media.Editing.MediaOverlay,Windows.Media.Editing',
  'Windows.Media.Editing.MediaOverlayLayer,Windows.Media.Editing', 'Windows.Media.Editing.EmbeddedAudioTrack,Windows.Media.Editing', 'Windows.Media.Effects.IVideoEffectDefinition,Windows.Media.Effects',
  'Windows.Media.Transcoding.MediaTranscoder,Windows.Media.Transcoding', 'Windows.Media.MediaProperties.MediaEncodingProfile,Windows.Media.MediaProperties',
  'Windows.Media.Effects.VideoTransformEffectDefinition,Windows.Media.Effects', 'Windows.Foundation.Rect,Windows.Foundation') {
  [void][Type]::GetType("$type,ContentType=WindowsRuntime")
}
$asTask = [WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }

# Waits for a Windows media task. $types: the kind of result it gives
function Wait-Media($operation, $kind, [Type[]]$types) {
  $method = $asTask | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq $kind } | Select-Object -First 1
  $task = $method.MakeGenericMethod($types).Invoke($null, @($operation))
  try { $task.Wait() } catch { throw $_.Exception.GetBaseException() }
  if ($kind -ne 'IAsyncActionWithProgress`1') { $task.Result }
}
function Get-File($path) { Wait-Media ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) 'IAsyncOperation`1' ([Windows.Storage.StorageFile]) }
function New-File($path) {
  $folder = Wait-Media ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync([IO.Path]::GetDirectoryName($path))) 'IAsyncOperation`1' ([Windows.Storage.StorageFolder])
  Wait-Media ($folder.CreateFileAsync([IO.Path]::GetFileName($path), [Windows.Storage.CreationCollisionOption]::ReplaceExisting)) 'IAsyncOperation`1' ([Windows.Storage.StorageFile])
}
# PowerShell can't use the lists of the media engine directly, so this calls their methods by name
function Add-ToList($list, [Type]$type, $item) {
  [void][Collections.Generic.ICollection`1].MakeGenericType($type).GetMethod('Add').Invoke($list, @($item.PSObject.BaseObject))
}
function Get-Count($list, [Type]$type) {
  [Collections.Generic.IReadOnlyCollection`1].MakeGenericType($type).GetProperty('Count').GetValue($list)
}
function Get-Seconds($value) { [TimeSpan]::FromSeconds([double]$value) }

# Writes text into a picture: white letters with a dark edge, so they can be read on any background
function Write-Text($graphics, $text, $width, $height, $position) {
  $graphics.SmoothingMode = 'AntiAlias'
  $format = New-Object Drawing.StringFormat
  $format.Alignment = 'Center'
  $format.LineAlignment = @{ top = 'Near'; middle = 'Center'; bottom = 'Far' }[$position]
  $margin = [int]($height * 0.05)
  $box = New-Object Drawing.RectangleF $margin, $margin, ($width - 2 * $margin), ($height - 2 * $margin)
  $size = [float]($height * 0.075)
  $path = New-Object Drawing.Drawing2D.GraphicsPath
  $path.AddString($text, (New-Object Drawing.FontFamily 'Segoe UI'), 1, $size, $box, $format)
  $pen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(230, 0, 0, 0)), ($size * 0.16)
  $pen.LineJoin = 'Round'
  $graphics.DrawPath($pen, $path)
  $graphics.FillPath([Drawing.Brushes]::White, $path)
}

function Get-VideoInfo($path) {
  $file = Get-File $path
  $clip = Wait-Media ([Windows.Media.Editing.MediaClip]::CreateFromFileAsync($file)) 'IAsyncOperation`1' ([Windows.Media.Editing.MediaClip])
  $video = $clip.GetVideoEncodingProperties()
  @{ seconds = [Math]::Round($clip.OriginalDuration.TotalSeconds, 2); width = $video.Width; height = $video.Height; sound = ((Get-Count $clip.EmbeddedAudioTracks ([Windows.Media.Editing.EmbeddedAudioTrack])) -gt 0) }
}

try {
  switch ($job.action) {
    'info' { $result = Get-VideoInfo $job.file }

    'video' {
      $composition = New-Object Windows.Media.Editing.MediaComposition
      foreach ($part in $job.clips) {
        $file = Get-File $part.path
        if ($part.picture) {
          $clip = Wait-Media ([Windows.Media.Editing.MediaClip]::CreateFromImageFileAsync($file, (Get-Seconds $part.seconds))) 'IAsyncOperation`1' ([Windows.Media.Editing.MediaClip])
        } else {
          $clip = Wait-Media ([Windows.Media.Editing.MediaClip]::CreateFromFileAsync($file)) 'IAsyncOperation`1' ([Windows.Media.Editing.MediaClip])
          $length = $clip.OriginalDuration.TotalSeconds
          $end = $length; if ($null -ne $part.end) { $end = [Math]::Min([double]$part.end, $length) }
          if ([double]$part.start -ge $end) { throw "The start ($($part.start) s) must be before the end ($([Math]::Round($end, 1)) s). The video is $([Math]::Round($length, 1)) seconds long." }
          $clip.TrimTimeFromStart = Get-Seconds $part.start
          $clip.TrimTimeFromEnd = Get-Seconds ($length - $end)
          $clip.Volume = [double]$job.volume
        }
        Add-ToList $composition.Clips ([Windows.Media.Editing.MediaClip]) $clip
      }

      # Size of the new video: like the first video, or the height the user wants
      $first = $job.clips | Where-Object { -not $_.picture } | Select-Object -First 1
      $width = 1920; $height = 1080
      if ($first) { $size = Get-VideoInfo $first.path; $width = $size.width; $height = $size.height }
      if ($job.height) { $width = $width * $job.height / $height; $height = $job.height }
      $width = [int]([Math]::Round($width / 2) * 2); $height = [int]([Math]::Round($height / 2) * 2)

      $total = $composition.Duration
      if ($job.music) {
        $song = Get-File $job.music
        $at = [TimeSpan]::Zero
        while ($at -lt $total) { # repeat short music until the video ends
          $track = Wait-Media ([Windows.Media.Editing.BackgroundAudioTrack]::CreateFromFileAsync($song)) 'IAsyncOperation`1' ([Windows.Media.Editing.BackgroundAudioTrack])
          if ($track.OriginalDuration.TotalSeconds -lt 0.5) { throw 'The music file is empty or too short.' }
          $track.Delay = $at
          $track.Volume = [double]$job.music_volume
          $at += $track.OriginalDuration
          if ($at -gt $total) { $track.TrimTimeFromEnd = $at - $total }
          Add-ToList $composition.BackgroundAudioTracks ([Windows.Media.Editing.BackgroundAudioTrack]) $track
        }
      }
      if ($job.text) {
        $picture = Join-Path ([IO.Path]::GetDirectoryName($job.out)) 'text.png'
        $bitmap = New-Object Drawing.Bitmap $width, $height
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        Write-Text $graphics $job.text $width $height $job.text_position
        $graphics.Dispose(); $bitmap.Save($picture, [Drawing.Imaging.ImageFormat]::Png); $bitmap.Dispose()
        $from = [double]$job.text_start
        $to = $total.TotalSeconds; if ($null -ne $job.text_end) { $to = [Math]::Min([double]$job.text_end, $to) }
        if ($from -ge $to) { throw 'The text must start before it ends, and before the end of the video.' }
        $label = Wait-Media ([Windows.Media.Editing.MediaClip]::CreateFromImageFileAsync((Get-File $picture), (Get-Seconds ($to - $from)))) 'IAsyncOperation`1' ([Windows.Media.Editing.MediaClip])
        $overlay = New-Object Windows.Media.Editing.MediaOverlay $label
        $overlay.Position = New-Object Windows.Foundation.Rect 0, 0, $width, $height
        $overlay.Opacity = 1
        $overlay.Delay = Get-Seconds $from
        $layer = New-Object Windows.Media.Editing.MediaOverlayLayer
        Add-ToList $layer.Overlays ([Windows.Media.Editing.MediaOverlay]) $overlay
        Add-ToList $composition.OverlayLayers ([Windows.Media.Editing.MediaOverlayLayer]) $layer
      }

      $settings = [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateMp4('HD1080p')
      $settings.Video.Width = $width; $settings.Video.Height = $height
      $settings.Video.Bitrate = [uint32][Math]::Max(1000000, [Math]::Min(40000000, $width * $height * 3.5))
      $made = $job.out
      if ($job.rotate) { $made = Join-Path ([IO.Path]::GetDirectoryName($job.out)) 'before-turning.mp4' }
      $failure = Wait-Media ($composition.RenderToFileAsync((New-File $made), [Windows.Media.Editing.MediaTrimmingPreference]::Precise, $settings)) 'IAsyncOperationWithProgress`2' ([Windows.Media.Transcoding.TranscodeFailureReason], [double])
      if ("$failure" -ne 'None') { throw "Windows could not save the video ($failure)." }
      if ($job.rotate) { # turning is a second step
        $turn = New-Object Windows.Media.Effects.VideoTransformEffectDefinition
        $turn.Rotation = [Windows.Media.MediaProperties.MediaRotation]"Clockwise$($job.rotate)Degrees"
        if ($job.rotate -ne 180) { $settings.Video.Width = $height; $settings.Video.Height = $width }
        $tool = New-Object Windows.Media.Transcoding.MediaTranscoder
        $tool.AddVideoEffect($turn.ActivatableClassId, $true, $turn.Properties)
        $ready = Wait-Media ($tool.PrepareFileTranscodeAsync((Get-File $made), (New-File $job.out), $settings)) 'IAsyncOperation`1' ([Windows.Media.Transcoding.PrepareTranscodeResult])
        if (-not $ready.CanTranscode) { throw "Windows can't turn this video ($($ready.FailureReason))." }
        Wait-Media ($ready.TranscodeAsync()) 'IAsyncActionWithProgress`1' ([double])
      }
      $result = Get-VideoInfo $job.out
    }

    'audio' {
      $tool = New-Object Windows.Media.Transcoding.MediaTranscoder
      if ($job.start) { $tool.TrimStartTime = Get-Seconds $job.start }
      if ($null -ne $job.end) { $tool.TrimStopTime = Get-Seconds $job.end }
      $settings = switch ($job.type) {
        '.mp3' { [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateMp3('High') }
        '.wav' { [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateWav('High') }
        default { [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateM4a('High') }
      }
      $ready = Wait-Media ($tool.PrepareFileTranscodeAsync((Get-File $job.file), (New-File $job.out), $settings)) 'IAsyncOperation`1' ([Windows.Media.Transcoding.PrepareTranscodeResult])
      if (-not $ready.CanTranscode) { throw "Windows can't get the sound out of this file ($($ready.FailureReason))." }
      Wait-Media ($ready.TranscodeAsync()) 'IAsyncActionWithProgress`1' ([double])
      $result = @{ saved = $true }
    }

    'picture' {
      $source = [Drawing.Image]::FromFile($job.file)
      # Phones store the direction separately; apply it so the picture stays upright
      if ($source.PropertyIdList -contains 274) {
        $turn = @{ 3 = 'Rotate180FlipNone'; 6 = 'Rotate90FlipNone'; 8 = 'Rotate270FlipNone' }[[int]$source.GetPropertyItem(274).Value[0]]
        if ($turn) { $source.RotateFlip($turn) }
      }
      if ($job.rotate) { $source.RotateFlip("Rotate$($job.rotate)FlipNone") }
      $area = New-Object Drawing.Rectangle 0, 0, $source.Width, $source.Height
      if ($job.crop) {
        $area.Intersect((New-Object Drawing.Rectangle ([int]$job.crop.x), ([int]$job.crop.y), ([int]$job.crop.width), ([int]$job.crop.height)))
        if ($area.Width -lt 1 -or $area.Height -lt 1) { throw "The crop area is outside the picture, which is $($source.Width) x $($source.Height)." }
      }
      $width = $area.Width; $height = $area.Height
      if ($job.width -and $job.height) { $width = [int]$job.width; $height = [int]$job.height }
      elseif ($job.width) { $height = [int]($height * $job.width / $width); $width = [int]$job.width }
      elseif ($job.height) { $width = [int]($width * $job.height / $height); $height = [int]$job.height }
      $bitmap = New-Object Drawing.Bitmap ([Math]::Max(1, $width)), ([Math]::Max(1, $height))
      $graphics = [Drawing.Graphics]::FromImage($bitmap)
      $graphics.InterpolationMode = 'HighQualityBicubic'; $graphics.PixelOffsetMode = 'HighQuality'
      if ($job.type -in '.jpg', '.jpeg', '.bmp') { $graphics.Clear([Drawing.Color]::White) }
      $target = New-Object Drawing.Rectangle 0, 0, $bitmap.Width, $bitmap.Height
      $look = New-Object Drawing.Imaging.ImageAttributes
      $look.SetWrapMode('TileFlipXY')
      if ($job.black_white) {
        $matrix = New-Object Drawing.Imaging.ColorMatrix
        $matrix.Matrix00 = $matrix.Matrix01 = $matrix.Matrix02 = 0.299
        $matrix.Matrix10 = $matrix.Matrix11 = $matrix.Matrix12 = 0.587
        $matrix.Matrix20 = $matrix.Matrix21 = $matrix.Matrix22 = 0.114
        $look.SetColorMatrix($matrix)
      }
      $graphics.DrawImage($source, $target, $area.X, $area.Y, $area.Width, $area.Height, 'Pixel', $look)
      if ($job.text) { Write-Text $graphics $job.text $bitmap.Width $bitmap.Height $job.text_position }
      $graphics.Dispose(); $source.Dispose()
      if ($job.type -in '.jpg', '.jpeg') {
        $jpeg = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
        $quality = New-Object Drawing.Imaging.EncoderParameters 1
        $quality.Param[0] = New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality), ([long]92)
        $bitmap.Save($job.out, $jpeg, $quality)
      } else {
        $bitmap.Save($job.out, [Drawing.Imaging.ImageFormat]::(@{ '.png' = 'Png'; '.bmp' = 'Bmp'; '.gif' = 'Gif' }[[string]$job.type]))
      }
      $result = @{ width = $bitmap.Width; height = $bitmap.Height }
      $bitmap.Dispose()
    }
    default { throw "Unknown job $($job.action)" }
  }
  [IO.File]::WriteAllText($job.report, ($result | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
}
catch {
  [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
  exit 1
}
