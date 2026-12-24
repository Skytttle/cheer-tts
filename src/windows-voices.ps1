# Turns text into WAV audio with the voices built into Windows. Started and fed by windows-voices.js.
# In:  one request per line, as base64 JSON: { id, engine, voice, text, rate, pitch }
# Out: "J <base64 JSON>" for the voice list and errors, "A <id> <base64 WAV>" for audio.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Send-Json($value) {
  $json = ConvertTo-Json $value -Compress -Depth 4
  [Console]::Out.WriteLine('J ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
}

$voices = @()
$modern = $null
$classic = $null
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime]
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  } | Select-Object -First 1
  $asTask = $asTask.MakeGenericMethod([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
  $modern = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
  foreach ($v in [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices) {
    $voices += @{ engine = 'modern'; name = $v.DisplayName; language = $v.Language; default = ($v.Id -eq [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::DefaultVoice.Id) }
  }
} catch { $modern = $null }
try {
  Add-Type -AssemblyName System.Speech
  $classic = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $known = @($voices | ForEach-Object { $_.name })
  foreach ($v in $classic.GetInstalledVoices()) {
    $info = $v.VoiceInfo
    # "Microsoft David Desktop" is the older copy of "Microsoft David".
    if ($v.Enabled -and $known -notcontains ($info.Name -replace ' Desktop$', '')) {
      $voices += @{ engine = 'classic'; name = $info.Name; language = $info.Culture.Name; default = $false }
    }
  }
} catch { $classic = $null }

$fonts = @()
try {
  Add-Type -AssemblyName System.Drawing
  $fonts = @((New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name })
} catch { }
Send-Json @{ voices = @($voices); fonts = @($fonts) }

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $request = $null
  try {
    $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
    $memory = New-Object IO.MemoryStream
    if ($request.engine -eq 'classic') {
      $classic.SelectVoice($request.voice)
      $classic.Rate = [int][Math]::Max(-10, [Math]::Min(10, [Math]::Round(10 * [Math]::Log($request.rate) / [Math]::Log(3))))
      $classic.SetOutputToWaveStream($memory)
      $classic.Speak($request.text)
      $classic.SetOutputToNull()
    } else {
      $voice = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices | Where-Object { $_.DisplayName -eq $request.voice } | Select-Object -First 1
      if (-not $voice) { $voice = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::DefaultVoice }
      $modern.Voice = $voice
      $modern.Options.SpeakingRate = [Math]::Max(0.5, [Math]::Min(6, $request.rate))
      $modern.Options.AudioPitch = [Math]::Max(0, [Math]::Min(2, $request.pitch))
      $task = $asTask.Invoke($null, @($modern.SynthesizeTextToStreamAsync($request.text)))
      $task.Wait()
      $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($task.Result)
      $stream.CopyTo($memory)
      $stream.Dispose()
    }
    [Console]::Out.WriteLine('A ' + $request.id + ' ' + [Convert]::ToBase64String($memory.ToArray()))
  } catch {
    Send-Json @{ id = $request.id; error = $_.Exception.GetBaseException().Message }
  }
}
