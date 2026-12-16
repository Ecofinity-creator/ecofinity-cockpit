# Kopieert alle omgevingsvariabelen van de oude backend (Oregon) naar de nieuwe (Frankfurt)
# via de Render API. Er verschijnen geen waarden op het scherm, enkel namen.
#
# Gebruik (PowerShell):
#   powershell -ExecutionPolicy Bypass -File tools\copy-render-env.ps1
# Je wordt gevraagd om een Render API-sleutel (Render > Account Settings > API Keys).
#
# Wat het doet:
#   - alle variabelen van ecofinity-cockpit-backend overnemen;
#   - DATABASE_URL = Internal URL van ecofinity-cockpit-db (zelfde regio, geen omweg);
#   - PUBLIC_BASE_URL = https://cockpit-api.ecofinity.eu;
#   - REDIRECT_TO nooit meenemen.
# Er wordt NIETS gedeployed: dat doe je daarna zelf (zie stappen in de chat).

param(
  [string]$OldServiceId = 'srv-daf5bfv40ujc739m0vug',
  [string]$NewServiceName = 'ecofinity-cockpit-api',
  [string]$PostgresId = 'dpg-dche7mgn74is73echgh0-a',
  [string]$PublicBaseUrl = 'https://cockpit-api.ecofinity.eu'
)

$ErrorActionPreference = 'Stop'
$secure = Read-Host 'Render API-sleutel' -AsSecureString
$apiKey = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
$headers = @{ Authorization = "Bearer $apiKey"; Accept = 'application/json' }
$api = 'https://api.render.com/v1'

# 1. Nieuwe dienst opzoeken
# Windows PowerShell 5.1 geeft een JSON-lijst als één object terug: met foreach (geen pipeline) overlopen.
$found = Invoke-RestMethod -Headers $headers -Uri "$api/services?name=$NewServiceName&limit=20"
$newService = $null
foreach ($s in $found) { if ($s.service.name -eq $NewServiceName) { $newService = $s; break } }
if (-not $newService) { throw "Dienst '$NewServiceName' niet gevonden. Is de Blueprint al gesynchroniseerd?" }
$newId = $newService.service.id
Write-Host "Nieuwe dienst: $newId ($($newService.service.serviceDetails.region))"

# 2. Variabelen van de oude dienst ophalen (met paginering)
$vars = [ordered]@{}
$cursor = $null
do {
  $uri = "$api/services/$OldServiceId/env-vars?limit=100"
  if ($cursor) { $uri += "&cursor=$cursor" }
  $page = Invoke-RestMethod -Headers $headers -Uri $uri
  $n = 0; $last = $null
  foreach ($item in $page) { $vars[[string]$item.envVar.key] = [string]$item.envVar.value; $n++; $last = $item }
  $cursor = if ($n -eq 100) { $last.cursor } else { $null }
} while ($cursor)
Write-Host "$($vars.Count) variabelen gelezen van de oude dienst."

# 3. Aanpassingen voor Frankfurt
$conn = Invoke-RestMethod -Headers $headers -Uri "$api/postgres/$PostgresId/connection-info"
if (-not $conn.internalConnectionString) { throw 'Geen Internal URL gekregen voor de databank.' }
$vars['DATABASE_URL'] = $conn.internalConnectionString
$vars['PUBLIC_BASE_URL'] = $PublicBaseUrl
if ($vars.Contains('REDIRECT_TO')) { $vars.Remove('REDIRECT_TO') }

# 4. Wegschrijven naar de nieuwe dienst (vervangt de volledige lijst)
$list = New-Object System.Collections.ArrayList
foreach ($k in $vars.Keys) { [void]$list.Add(@{ key = [string]$k; value = [string]$vars[$k] }) }
$body = ConvertTo-Json -InputObject $list -Depth 3
if ($list.Count -eq 1) { $body = "[$body]" }
if ($list.Count -lt 5) { throw "Slechts $($list.Count) variabelen gevonden — er klopt iets niet, er is niets weggeschreven." }
Invoke-RestMethod -Method Put -Headers $headers -ContentType 'application/json' -Uri "$api/services/$newId/env-vars" -Body $body | Out-Null

Write-Host ''
Write-Host "Klaar: $($vars.Count) variabelen gezet op ${NewServiceName}:" -ForegroundColor Green
Write-Host (($vars.Keys | Sort-Object) -join ', ')
Write-Host ''
Write-Host 'DATABASE_URL = Internal URL, PUBLIC_BASE_URL = ' $PublicBaseUrl
Write-Host 'Nog niets gedeployed. Sluit dit venster na afloop.'
