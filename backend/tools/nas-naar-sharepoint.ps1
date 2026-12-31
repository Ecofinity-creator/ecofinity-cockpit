<#
  Ecofinity - NAS naar SharePoint
  --------------------------------
  Kopieert de projectmappen van de NAS (W:\ = Projecten, Y:\ = Offertes) naar de projectdossiers in SharePoint,
  volgens het kopieerplan uit de cockpit (Documenten -> NAS-verhuis -> "Kopieerplan downloaden").

  - De NAS blijft ONGEWIJZIGD: er wordt enkel gelezen.
  - In SharePoint wordt NOOIT iets overschreven of verwijderd. Staat er al een bestand met dezelfde naam en grootte,
    dan wordt het overgeslagen. Is de inhoud anders, dan komt de versie van de NAS ernaast als "naam (NAS).pdf".
  - Opnieuw starten mag.
  - Grote bestanden gaan in stukken van 10 MB.
  - Aanmelden gebeurt met je eigen Microsoft 365-account (beheerder).

  Gebruik (PowerShell):
    powershell -ExecutionPolicy Bypass -File "$HOME\Downloads\nas-naar-sharepoint.ps1"
  Opties:
    -Plan "pad\naar\nas-plan.json"    (standaard: Downloads\nas-plan.json)
    -ZonderArchief                    (Afgewerkte projecten nu nog niet kopieren)
    -EnkelArchief                     (enkel Afgewerkte projecten kopieren)
    -W "W:\"  -Y "Y:\"                (andere schijfletters)
    -Aantal 3                         (proef: enkel de eerste 3 mappen, zonder archief)
#>
param(
  [string]$Plan = (Join-Path $HOME 'Downloads\nas-plan.json'),
  [string]$W = 'W:\',
  [string]$Y = 'Y:\',
  [switch]$ZonderArchief,
  [switch]$EnkelArchief,
  [int]$Aantal = 0
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$SMALL = 4MB
$CHUNK = 10485760                       # 10 MB, veelvoud van 320 KiB (vereist door Microsoft)
$SKIP_NAMES = @('thumbs.db', 'desktop.ini', '.ds_store')
$SKIP_DIRS = '\\(@eaDir|#recycle|#snapshot|\.SynologyWorkingDirectory)(\\|$)'
$log = Join-Path $HOME ("Downloads\nas-verhuis-{0:yyyyMMdd-HHmm}.log" -f (Get-Date))
$doneFile = Join-Path $HOME 'Downloads\nas-gekopieerd.txt'

function Log($msg, $color = 'Gray') {
  $line = '{0:HH:mm:ss} {1}' -f (Get-Date), $msg
  Write-Host $line -ForegroundColor $color
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

# ---------- voorbereiding ----------
if (-not (Test-Path -LiteralPath $Plan)) { throw "Kopieerplan niet gevonden: $Plan. Download het eerst in de cockpit (Documenten -> NAS-verhuis)." }
$planData = Get-Content -LiteralPath $Plan -Raw -Encoding UTF8 | ConvertFrom-Json
$driveId = $planData.driveId
if (-not $driveId) { throw 'Het kopieerplan bevat geen SharePoint-bibliotheek (driveId).' }

if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication)) {
  Write-Host 'Microsoft Graph-module installeren (eenmalig)...' -ForegroundColor Cyan
  Install-Module Microsoft.Graph.Authentication -Scope CurrentUser -Force -AllowClobber
}
Import-Module Microsoft.Graph.Authentication
Connect-MgGraph -Scopes 'Files.ReadWrite.All', 'Sites.ReadWrite.All' -NoWelcome | Out-Null

function Esc([string]$s) { [uri]::EscapeDataString($s) }
# SharePoint aanvaardt deze tekens niet in namen
function SafeName([string]$n) {
  $n = ($n -replace '["*:<>?/\\|]', '-').Trim()
  $n = $n.TrimEnd('.', ' ')
  if (-not $n) { $n = 'Zonder naam' }
  return $n
}

function Graph($method, $uri, $body = $null, $tries = 5) {
  for ($i = 1; $i -le $tries; $i++) {
    try {
      if ($null -ne $body) { return Invoke-MgGraphRequest -Method $method -Uri $uri -Body ($body | ConvertTo-Json -Depth 6 -Compress) -ContentType 'application/json' }
      return Invoke-MgGraphRequest -Method $method -Uri $uri
    } catch {
      $code = 0
      try { $code = [int]$_.Exception.Response.StatusCode } catch {}
      if ($code -eq 404 -or $code -eq 409 -or $i -eq $tries -or ($code -ge 400 -and $code -lt 429)) { throw }
      Start-Sleep -Seconds ([math]::Min(60, [math]::Pow(2, $i)))
    }
  }
}

$folderCache = @{}
function EnsureFolder([string]$parentId, [string]$name) {
  $key = "$parentId/$name"
  if ($folderCache.ContainsKey($key)) { return $folderCache[$key] }
  try {
    $f = Graph POST "https://graph.microsoft.com/v1.0/drives/$driveId/items/$parentId/children" @{ name = $name; folder = @{}; '@microsoft.graph.conflictBehavior' = 'fail' }
  } catch {
    $f = Graph GET "https://graph.microsoft.com/v1.0/drives/$driveId/items/${parentId}:/$(Esc $name)?`$select=id,name"
  }
  $folderCache[$key] = $f.id
  return $f.id
}

# -1 = bestaat niet. Bij een andere fout (netwerk, te druk) stoppen we voor dit bestand: nooit gokken dat het vrij is.
function ExistingSize([string]$parentId, [string]$name) {
  try { return [int64](Graph GET "https://graph.microsoft.com/v1.0/drives/$driveId/items/${parentId}:/$(Esc $name)?`$select=size").size }
  catch {
    $code = 0
    try { $code = [int]$_.Exception.Response.StatusCode } catch {}
    if ($code -eq 404 -or $_.Exception.Message -match 'itemNotFound|NotFound') { return -1 }
    throw
  }
}

# Naam die nog vrij is. Leeg = hetzelfde bestand (naam en grootte) staat er al.
function FreeName([string]$parentId, [string]$name, [int64]$size) {
  $base = [System.IO.Path]::GetFileNameWithoutExtension($name)
  $ext = [System.IO.Path]::GetExtension($name)
  for ($k = 0; $k -le 20; $k++) {
    $try = if ($k -eq 0) { $name } elseif ($k -eq 1) { "$base (NAS)$ext" } else { "$base (NAS $k)$ext" }
    $there = ExistingSize $parentId $try
    if ($there -eq $size) { return '' }
    if ($there -lt 0) { return $try }
  }
  throw "Geen vrije naam gevonden voor $name"
}

function UploadFile([System.IO.FileInfo]$file, [string]$parentId, [string]$name) {
  $modified = $file.LastWriteTimeUtc.ToString('yyyy-MM-ddTHH:mm:ssZ')
  if ($file.Length -le $SMALL) {
    $uri = "https://graph.microsoft.com/v1.0/drives/$driveId/items/${parentId}:/$(Esc $name):/content?@microsoft.graph.conflictBehavior=fail"
    for ($i = 1; $i -le 5; $i++) {
      try { $item = Invoke-MgGraphRequest -Method PUT -Uri $uri -InputFilePath $file.FullName -ContentType 'application/octet-stream'; break }
      catch {
        # vorige poging toch gelukt (antwoord verloren gegaan)? dan staat het bestand er al volledig
        if ($i -gt 1 -and (ExistingSize $parentId $name) -eq $file.Length) { return }
        if ($i -eq 5) { throw }
        Start-Sleep -Seconds ([math]::Pow(2, $i))
      }
    }
    try { Graph PATCH "https://graph.microsoft.com/v1.0/drives/$driveId/items/$($item.id)" @{ fileSystemInfo = @{ lastModifiedDateTime = $modified } } | Out-Null } catch {}
    return
  }
  $session = Graph POST "https://graph.microsoft.com/v1.0/drives/$driveId/items/${parentId}:/$(Esc $name):/createUploadSession" @{ item = @{ '@microsoft.graph.conflictBehavior' = 'fail'; fileSystemInfo = @{ lastModifiedDateTime = $modified } } }
  $url = $session.uploadUrl
  $stream = [System.IO.File]::OpenRead($file.FullName)
  try {
    $buffer = New-Object byte[] $CHUNK
    $pos = 0L; $total = $file.Length
    while ($pos -lt $total) {
      $read = $stream.Read($buffer, 0, $CHUNK)
      if ($read -eq $CHUNK) { $chunk = $buffer } else { $chunk = New-Object byte[] $read; [Array]::Copy($buffer, $chunk, $read) }
      $range = "bytes $pos-$($pos + $read - 1)/$total"
      for ($i = 1; $i -le 6; $i++) {
        try { Invoke-RestMethod -Method Put -Uri $url -Body $chunk -Headers @{ 'Content-Range' = $range } -ContentType 'application/octet-stream' | Out-Null; break }
        catch { if ($i -eq 6) { throw }; Start-Sleep -Seconds ([math]::Pow(2, $i)) }
      }
      $pos += $read
    }
  } finally { $stream.Dispose() }
}

# ---------- kopieren ----------
$jobs = @($planData.jobs)
if ($EnkelArchief) { $jobs = @($jobs | Where-Object { $_.archive }) }
elseif ($ZonderArchief) { $jobs = @($jobs | Where-Object { -not $_.archive }) }
# archief als laatste
$jobs = @($jobs | Where-Object { -not $_.archive }) + @($jobs | Where-Object { $_.archive })
if ($Aantal -gt 0) { $jobs = @($jobs | Where-Object { -not $_.archive } | Select-Object -First $Aantal) }

Log ("Start: {0} map(pen) uit het kopieerplan van {1}. Logboek: {2}" -f $jobs.Count, $planData.createdAt, $log) 'Cyan'
$totBeside = 0; $totFiles = 0; $totSkipped = 0; $totErrors = 0; $totBytes = 0L
$n = 0
foreach ($job in $jobs) {
  $n++
  $root = if ($job.drive -eq 'Y') { $Y } else { $W }
  $src = Join-Path $root $job.source
  if (-not (Test-Path -LiteralPath $src)) { Log ("[{0}/{1}] NIET GEVONDEN: {2}" -f $n, $jobs.Count, $src) 'Yellow'; continue }
  Log ("[{0}/{1}] {2}  ->  {3}" -f $n, $jobs.Count, $src, $job.target) 'White'
  $files = @(Get-ChildItem -LiteralPath $src -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object {
      $_.FullName -notmatch $SKIP_DIRS -and ($SKIP_NAMES -notcontains $_.Name.ToLower()) -and -not $_.Name.StartsWith('~$')
    })
  $copied = 0; $skipped = 0; $errors = 0; $beside = 0
  if (-not $files.Count) { Log '   leeg, niets te doen'; Add-Content -LiteralPath $doneFile -Value $job.id -Encoding UTF8; continue }
  # doelmap in SharePoint: bestaande mappen worden gebruikt, ontbrekende aangemaakt
  $base = $job.targetId
  try { foreach ($part in @($job.sub)) { if ($part) { $base = EnsureFolder $base (SafeName $part) } } }
  catch { $totErrors++; Log ("   FOUT doelmap {0}: {1}" -f $job.target, $_.Exception.Message) 'Red'; continue }
  foreach ($f in $files) {
    try {
      $rel = $f.DirectoryName.Substring($src.TrimEnd('\').Length).Trim('\')
      $parent = $base
      if ($rel) { foreach ($part in $rel.Split('\')) { if ($part) { $parent = EnsureFolder $parent (SafeName $part) } } }
      $name = SafeName $f.Name
      $free = FreeName $parent $name $f.Length
      if (-not $free) { $skipped++; continue }
      if ($free -ne $name) { $beside++; Log ("   Bestaat al met andere inhoud, NAS-versie komt ernaast: {0}" -f $free) 'Yellow' }
      UploadFile $f $parent $free
      $copied++; $totBytes += $f.Length
    } catch {
      $errors++
      Log ("   FOUT {0}: {1}" -f $f.FullName, $_.Exception.Message) 'Red'
    }
  }
  $totFiles += $copied; $totSkipped += $skipped; $totErrors += $errors; $totBeside += $beside
  Log ("   {0} gekopieerd, {1} stonden er al, {2} fout(en)" -f $copied, $skipped, $errors) $(if ($errors) { 'Yellow' } else { 'Green' })
  if (-not $errors) { Add-Content -LiteralPath $doneFile -Value $job.id -Encoding UTF8 }
}
Log ("KLAAR: {0} bestanden gekopieerd ({1:N1} GB), {2} overgeslagen, {3} fout(en)." -f $totFiles, ($totBytes / 1GB), $totSkipped, $totErrors) 'Cyan'
if ($totBeside) { Log ("{0} bestand(en) bestonden al met andere inhoud: de NAS-versie staat ernaast als 'naam (NAS)'." -f $totBeside) 'Yellow' }
if ($totErrors) { Log 'Start het script gerust opnieuw: wat al gekopieerd is, wordt overgeslagen.' 'Yellow' }
Log 'Ga daarna in de cockpit naar Documenten -> NAS-verhuis en kies bij stap 4 het bestand nas-gekopieerd.txt (in Downloads).' 'Cyan'
