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
    -Opnieuw                          (ook mappen die volgens nas-gekopieerd.txt al klaar zijn opnieuw nakijken)
    -Aantal 3                         (proef: enkel de eerste 3 mappen, zonder archief)
#>
param(
  [string]$Plan = (Join-Path $HOME 'Downloads\nas-plan.json'),
  [string]$W = 'W:\',
  [string]$Y = 'Y:\',
  [switch]$ZonderArchief,
  [switch]$EnkelArchief,
  [switch]$Opnieuw,
  [int]$Aantal = 0
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$SMALL = 60MB                           # tot 60 MB in een keer; groter in stukken
$PUTMAX = 240MB                         # Microsoft: hoogstens 250 MB in een keer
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

# Leesbare foutmelding van Microsoft (niet enkel "Bad Request")
function ErrText($e) {
  $m = $e.Exception.Message
  if ($e.ErrorDetails -and $e.ErrorDetails.Message -match '"message"\s*:\s*"([^"]+)"') { $m = "$m [$($Matches[1])]" }
  return $m
}
function ErrCode($e) { try { return [int]$e.Exception.Response.StatusCode } catch { return 0 } }

# Inhoud van een SharePoint-map, een keer opgehaald: naam -> @{ id; size; folder }
$listings = @{}
function Listing([string]$parentId) {
  if ($listings.ContainsKey($parentId)) { return $listings[$parentId] }
  $l = @{}
  $uri = "https://graph.microsoft.com/v1.0/drives/$driveId/items/$parentId/children?`$select=id,name,size,folder,fileSystemInfo&`$top=500"
  while ($uri) {
    $page = Graph GET $uri
    foreach ($it in @($page.value)) { if ($it) { $l[[string]$it.name] = @{ id = $it.id; size = [int64]$it.size; folder = [bool]$it.folder; at = $(if ($it.fileSystemInfo) { $it.fileSystemInfo.lastModifiedDateTime }) } } }
    $uri = $page.'@odata.nextLink'
  }
  $listings[$parentId] = $l
  return $l
}

$folderCache = @{}
function EnsureFolder([string]$parentId, [string]$name) {
  $key = "$parentId/$name"
  if ($folderCache.ContainsKey($key)) { return $folderCache[$key] }
  $l = Listing $parentId
  if ($l.ContainsKey($name) -and $l[$name].folder) { $folderCache[$key] = $l[$name].id; return $l[$name].id }
  $new = $true
  try {
    $f = Graph POST "https://graph.microsoft.com/v1.0/drives/$driveId/items/$parentId/children" @{ name = $name; folder = @{}; '@microsoft.graph.conflictBehavior' = 'fail' }
  } catch {
    $new = $false
    $f = Graph GET "https://graph.microsoft.com/v1.0/drives/$driveId/items/${parentId}:/$(Esc $name)?`$select=id,name"
  }
  $folderCache[$key] = $f.id
  if ($new) { $listings[$f.id] = @{} }   # net gemaakt = leeg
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

# SharePoint past Office-bestanden na het kopieren zelf lichtjes aan (andere grootte). Zelfde naam en zelfde
# wijzigingsdatum als op de NAS = onze eigen kopie van een vorige keer.
$OFFICE = @('.xlsx', '.xlsm', '.xls', '.docx', '.docm', '.doc', '.pptx', '.pptm', '.ppt', '.dotx', '.xltx')
function SameOffice($there, [string]$ext, $modifiedUtc) {
  if (-not $there.at -or $null -eq $modifiedUtc -or $OFFICE -notcontains $ext.ToLower()) { return $false }
  try {
    $at = $there.at
    if ($at -isnot [datetime]) { $at = [datetime]::Parse([string]$at, [cultureinfo]::InvariantCulture, [System.Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal') }
    return [math]::Abs(($at.ToUniversalTime() - $modifiedUtc).TotalSeconds) -le 2
  } catch { return $false }
}

# Naam die nog vrij is. Leeg = hetzelfde bestand (naam en grootte) staat er al.
function FreeName([string]$parentId, [string]$name, [int64]$size, $modifiedUtc = $null) {
  $base = [System.IO.Path]::GetFileNameWithoutExtension($name)
  $ext = [System.IO.Path]::GetExtension($name)
  $l = Listing $parentId
  for ($k = 0; $k -le 20; $k++) {
    $try = if ($k -eq 0) { $name } elseif ($k -eq 1) { "$base (NAS)$ext" } else { "$base (NAS $k)$ext" }
    if (-not $l.ContainsKey($try)) { return $try }
    if (-not $l[$try].folder -and ($l[$try].size -eq $size -or (SameOffice $l[$try] $ext $modifiedUtc))) { return '' }
  }
  throw "Geen vrije naam gevonden voor $name"
}

# Oorspronkelijke wijzigingsdatum zetten, per 20 samen (veel sneller dan een oproep per bestand)
$dates = New-Object System.Collections.ArrayList
function FlushDates {
  if (-not $dates.Count) { return }
  $todo = @($dates.ToArray()); $dates.Clear()
  try {
    $reqs = @(); $i = 0
    foreach ($d in $todo) { $reqs += @{ id = "$i"; method = 'PATCH'; url = "/drives/$driveId/items/$($d.id)"; headers = @{ 'Content-Type' = 'application/json' }; body = @{ fileSystemInfo = @{ lastModifiedDateTime = $d.at } } }; $i++ }
    $res = Graph POST 'https://graph.microsoft.com/v1.0/$batch' @{ requests = $reqs }
    foreach ($x in @($res.responses)) {
      if ([int]$x.status -ge 400) { $d = $todo[[int]$x.id]; try { Graph PATCH "https://graph.microsoft.com/v1.0/drives/$driveId/items/$($d.id)" @{ fileSystemInfo = @{ lastModifiedDateTime = $d.at } } | Out-Null } catch {} }
    }
  } catch {}   # enkel de datum: het bestand zelf staat er al
}
function QueueDate($id, [System.IO.FileInfo]$file) {
  if (-not $id) { return }
  [void]$dates.Add(@{ id = $id; at = $file.LastWriteTimeUtc.ToString('yyyy-MM-ddTHH:mm:ssZ') })
  if ($dates.Count -ge 20) { FlushDates }
}

# Windows PowerShell struikelt over [ ] in een naam (jokertekens) en over paden langer dan 260 tekens.
# Zulke bestanden eerst naar een korte tijdelijke plaats; robocopy kan lange paden wel aan.
$MAXPATH = 250
function LocalPath([System.IO.FileInfo]$file) {
  if ($file.FullName -notmatch '[\[\]]' -and $file.FullName.Length -lt $MAXPATH) { return $null }
  $dir = Join-Path ([System.IO.Path]::GetTempPath()) ("nas-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  [void][System.IO.Directory]::CreateDirectory($dir)
  $i = $file.FullName.Length - $file.Name.Length
  & robocopy $file.FullName.Substring(0, $i).TrimEnd('\') $dir $file.Name /R:2 /W:2 /NP /NJH /NJS /NDL /NFL | Out-Null
  $copy = @([System.IO.Directory]::GetFiles($dir))
  if ($copy.Count -ne 1) { [System.IO.Directory]::Delete($dir, $true); throw "Tijdelijke kopie mislukt (pad van $($file.FullName.Length) tekens)" }
  $short = Join-Path $dir 'bestand.tmp'; [System.IO.File]::Move($copy[0], $short)
  return $short
}

function PutFile([string]$path, [System.IO.FileInfo]$file, [string]$parentId, [string]$name) {
  $uri = "https://graph.microsoft.com/v1.0/drives/$driveId/items/${parentId}:/$(Esc $name):/content?@microsoft.graph.conflictBehavior=fail"
  for ($i = 1; $i -le 5; $i++) {
    try { $item = Invoke-MgGraphRequest -Method PUT -Uri $uri -InputFilePath $path -ContentType 'application/octet-stream'; QueueDate $item.id $file; return }
    catch {
      $err = $_; $code = ErrCode $err
      # vorige poging toch gelukt (antwoord verloren gegaan)? dan staat het bestand er al volledig
      if ($i -gt 1 -and (ExistingSize $parentId $name) -eq $file.Length) { return }
      if ($i -eq 5 -or $code -eq 400 -or $code -eq 409) { throw $err }
      Start-Sleep -Seconds ([math]::Pow(2, $i))
    }
  }
}

function UploadFile([System.IO.FileInfo]$file, [string]$parentId, [string]$name) {
  $tmp = LocalPath $file
  $path = $(if ($tmp) { $tmp } else { $file.FullName })
  try { UploadPath $path $file $parentId $name }
  finally { if ($tmp) { try { [System.IO.Directory]::Delete([System.IO.Path]::GetDirectoryName($tmp), $true) } catch {} } }
}

function UploadPath([string]$path, [System.IO.FileInfo]$file, [string]$parentId, [string]$name) {
  if ($file.Length -le $SMALL) { PutFile $path $file $parentId $name; return }
  # geen fileSystemInfo in deze oproep: SharePoint weigert die (400); de datum komt nadien
  try { $session = Graph POST "https://graph.microsoft.com/v1.0/drives/$driveId/items/${parentId}:/$(Esc $name):/createUploadSession" @{ item = @{ '@microsoft.graph.conflictBehavior' = 'fail' } } }
  catch { if ($file.Length -le $PUTMAX) { PutFile $path $file $parentId $name; return }; throw }
  $url = $session.uploadUrl
  $stream = [System.IO.File]::OpenRead($path)
  try {
    $buffer = New-Object byte[] $CHUNK
    $pos = 0L; $total = $file.Length
    while ($pos -lt $total) {
      $read = $stream.Read($buffer, 0, $CHUNK)
      # let op: PowerShell ziet $CHUNK en $chunk als dezelfde variabele, vandaar $bytes
      if ($read -eq $CHUNK) { $bytes = $buffer } else { $bytes = New-Object byte[] $read; [Array]::Copy($buffer, $bytes, $read) }
      $range = "bytes $pos-$($pos + $read - 1)/$total"
      for ($i = 1; $i -le 6; $i++) {
        try { $res = Invoke-RestMethod -Method Put -Uri $url -Body $bytes -Headers @{ 'Content-Range' = $range } -ContentType 'application/octet-stream'; break }
        catch { if ($i -eq 6) { throw }; Start-Sleep -Seconds ([math]::Pow(2, $i)) }
      }
      $pos += $read
    }
    if ($res -and $res.id) { QueueDate $res.id $file }
  } finally { $stream.Dispose() }
}

# Honderden logbestandjes van een toestel (een per minuut): samen in een zip in plaats van een voor een
$LOGMAX = 500
$ZIPNAME = 'Logbestanden.zip'
function ZipLogs($logs, [string]$src) {
  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  $zipPath = Join-Path ([System.IO.Path]::GetTempPath()) ("nas-log-{0}.zip" -f [guid]::NewGuid())
  $zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    $z = 0
    foreach ($lf in $logs) {
      $z++
      if ($z % 5000 -eq 0) { Log ("   zip: {0} van {1}" -f $z, $logs.Count) }
      $entry = $lf.FullName.Substring($src.TrimEnd('\').Length).Trim('\').Replace('\', '/')
      [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $lf.FullName, $entry)
    }
  } finally { $zip.Dispose() }
  return $zipPath
}

# ---------- kopieren ----------
$jobs = @($planData.jobs)
if ($EnkelArchief) { $jobs = @($jobs | Where-Object { $_.archive }) }
elseif ($ZonderArchief) { $jobs = @($jobs | Where-Object { -not $_.archive }) }
# archief als laatste
$jobs = @($jobs | Where-Object { -not $_.archive }) + @($jobs | Where-Object { $_.archive })
if ($Aantal -gt 0) { $jobs = @($jobs | Where-Object { -not $_.archive } | Select-Object -First $Aantal) }

# mappen die al volledig gekopieerd zijn niet opnieuw (ze kunnen intussen al gesorteerd zijn)
if (-not $Opnieuw -and (Test-Path -LiteralPath $doneFile)) {
  $done = @{}
  foreach ($line in @(Get-Content -LiteralPath $doneFile -Encoding UTF8)) { $t = ([string]$line) -replace '\D', ''; if ($t) { $done[$t] = $true } }
  $before = $jobs.Count
  $jobs = @($jobs | Where-Object { -not $done.ContainsKey([string]$_.id) })
  if ($before -ne $jobs.Count) { Log ("{0} map(pen) waren al volledig gekopieerd en worden overgeslagen." -f ($before - $jobs.Count)) 'Cyan' }
}

Log ("Start: {0} map(pen) uit het kopieerplan van {1}. Logboek: {2}" -f $jobs.Count, $planData.createdAt, $log) 'Cyan'
$totBeside = 0; $totFiles = 0; $totSkipped = 0; $totErrors = 0; $totBytes = 0L
$n = 0
foreach ($job in $jobs) {
  $n++
  $root = if ($job.drive -eq 'Y') { $Y } else { $W }
  $src = Join-Path $root $job.source
  if (-not (Test-Path -LiteralPath $src)) { Log ("[{0}/{1}] NIET GEVONDEN: {2}" -f $n, $jobs.Count, $src) 'Yellow'; continue }
  Log ("[{0}/{1}] {2}  ->  {3}" -f $n, $jobs.Count, $src, $job.target) 'White'
  $files = @(Get-ChildItem -LiteralPath $src -Recurse -File -Force -ErrorAction SilentlyContinue -ErrorVariable listErr | Where-Object {
      $_.FullName -notmatch $SKIP_DIRS -and ($SKIP_NAMES -notcontains $_.Name.ToLower()) -and -not $_.Name.StartsWith('~$')
    })
  $copied = 0; $skipped = 0; $errors = 0; $beside = 0
  # submappen die Windows PowerShell niet kan openen (pad te lang): met robocopy tijdelijk naar een korte plaats
  $relOf = @{}; $staged = @()
  foreach ($le in @($listErr)) {
    $deep = [string]$le.TargetObject
    if (-not $deep -or $deep -match $SKIP_DIRS -or $deep.Length -le $src.Length) { $errors++; Log ("   FOUT map niet leesbaar: {0}" -f (ErrText $le)) 'Red'; continue }
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ("nas-" + [guid]::NewGuid().ToString('N').Substring(0, 8)); $staged += $dir
    [void][System.IO.Directory]::CreateDirectory($dir)
    & robocopy $deep $dir /E /R:2 /W:2 /NP /NJH /NJS /NDL /NFL | Out-Null
    $got = @(Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction SilentlyContinue)
    Log ("   lange submap: {0} bestand(en) in {1}" -f $got.Count, $deep)
    foreach ($g in $got) {
      if ($SKIP_NAMES -contains $g.Name.ToLower() -or $g.Name.StartsWith('~$')) { continue }
      $relOf[$g.FullName] = ($deep.Substring($src.TrimEnd('\').Length).Trim('\') + '\' + $g.DirectoryName.Substring($dir.Length).Trim('\')).Trim('\'); $files += $g
    }
  }
  if (-not $files.Count -and -not $errors) { Log '   leeg, niets te doen'; Add-Content -LiteralPath $doneFile -Value $job.id -Encoding UTF8; continue }
  # doelmap in SharePoint: bestaande mappen worden gebruikt, ontbrekende aangemaakt
  $base = $job.targetId
  try { foreach ($part in @($job.sub)) { if ($part) { $base = EnsureFolder $base (SafeName $part) } } }
  catch { $totErrors++; Log ("   FOUT doelmap {0}: {1}" -f $job.target, (ErrText $_)) 'Red'; continue }
  $logs = @($files | Where-Object { $_.Extension -eq '.log' })
  if ($logs.Count -gt $LOGMAX) {
    $zipPath = $null
    try {
      Log ("   {0} logbestanden gaan samen in {1}" -f $logs.Count, $ZIPNAME)
      $zipPath = ZipLogs $logs $src
      $zf = Get-Item -LiteralPath $zipPath
      $free = FreeName $base $ZIPNAME $zf.Length
      if ($free) { UploadFile $zf $base $free; (Listing $base)[$free] = @{ id = ''; size = [int64]$zf.Length; folder = $false }; $copied++; $totBytes += $zf.Length } else { $skipped++ }
    } catch { $errors++; Log ("   FOUT {0}: {1}" -f $ZIPNAME, (ErrText $_)) 'Red' }
    finally { if ($zipPath -and (Test-Path -LiteralPath $zipPath)) { Remove-Item -LiteralPath $zipPath -Force } }
    $files = @($files | Where-Object { $_.Extension -ne '.log' })
  }
  if ($files.Count -gt 100) { Log ("   {0} bestanden, dit duurt even..." -f $files.Count) }
  $seen = 0
  foreach ($f in $files) {
    $seen++
    if ($seen % 100 -eq 0) { Log ("   {0} van {1}" -f $seen, $files.Count) }
    try {
      $rel = if ($relOf.ContainsKey($f.FullName)) { $relOf[$f.FullName] } else { $f.DirectoryName.Substring($src.TrimEnd('\').Length).Trim('\') }
      $parent = $base
      if ($rel) { foreach ($part in $rel.Split('\')) { if ($part) { $parent = EnsureFolder $parent (SafeName $part) } } }
      $name = SafeName $f.Name
      $free = FreeName $parent $name $f.Length $f.LastWriteTimeUtc
      if (-not $free) { $skipped++; continue }
      if ($free -ne $name) { $beside++; Log ("   Bestaat al met andere inhoud, NAS-versie komt ernaast: {0}" -f $free) 'Yellow' }
      UploadFile $f $parent $free
      (Listing $parent)[$free] = @{ id = ''; size = [int64]$f.Length; folder = $false }
      $copied++; $totBytes += $f.Length
    } catch {
      $errors++
      Log ("   FOUT {0}: {1}" -f $f.FullName, (ErrText $_)) 'Red'
    }
  }
  FlushDates
  foreach ($dir in $staged) { try { [System.IO.Directory]::Delete($dir, $true) } catch {} }
  $totFiles += $copied; $totSkipped += $skipped; $totErrors += $errors; $totBeside += $beside
  Log ("   {0} gekopieerd, {1} stonden er al, {2} fout(en)" -f $copied, $skipped, $errors) $(if ($errors) { 'Yellow' } else { 'Green' })
  if (-not $errors) { Add-Content -LiteralPath $doneFile -Value $job.id -Encoding UTF8 }
}
Log ("KLAAR: {0} bestanden gekopieerd ({1:N1} GB), {2} overgeslagen, {3} fout(en)." -f $totFiles, ($totBytes / 1GB), $totSkipped, $totErrors) 'Cyan'
if ($totBeside) { Log ("{0} bestand(en) bestonden al met andere inhoud: de NAS-versie staat ernaast als 'naam (NAS)'." -f $totBeside) 'Yellow' }
if ($totErrors) { Log 'Start het script gerust opnieuw: wat al gekopieerd is, wordt overgeslagen.' 'Yellow' }
Log 'Ga daarna in de cockpit naar Documenten -> NAS-verhuis en kies bij stap 4 het bestand nas-gekopieerd.txt (in Downloads).' 'Cyan'
