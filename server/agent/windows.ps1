# Fokus-Agent für Windows: meldet, welches Programm gerade vorne ist, an die Zentrale.
# Installation (einmal, normale PowerShell, nicht als Administrator):
#   & ([scriptblock]::Create((irm https://DEINE-ZENTRALE/agent/windows.ps1))) -Adresse https://DEINE-ZENTRALE -Koppeln 123456
# Aktualisieren (normale PowerShell, behält die Kopplung):
#   & ([scriptblock]::Create((irm https://DEINE-ZENTRALE/agent/windows.ps1))) -Aktualisieren
# Fokus-Schutz einrichten (PowerShell ALS ADMINISTRATOR, nach dem Koppeln):
#   & ([scriptblock]::Create((irm https://DEINE-ZENTRALE/agent/windows.ps1))) -Schutz
#   Die Schutz-Wache läuft als SYSTEM, setzt jede Minute SafeSearch-Richtlinien für Chrome/Edge/Brave, schaltet
#   «Sicheres DNS» in den Browsern ab und stellt den DNS der Netzwerkkarten auf AdGuard Family (18+-Sperre, SafeSearch).
#   Gesperrte Seiten der Zentrale trägt sie zusätzlich in die Hosts-Datei ein (gilt für jeden Browser).
#   Wird etwas davon verändert, stellt sie es wieder her und die Zentrale meldet es aufs Handy.
param(
  [string]$Koppeln,
  [string]$Adresse,
  [string]$Name = $env:COMPUTERNAME,
  [switch]$Lauf,
  [switch]$Entfernen,
  [switch]$BrowserZaehlen,
  [switch]$Aktualisieren,
  [switch]$Schutz,
  [switch]$SchutzLauf
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Version = '1.5'
$Ordner = Join-Path $env:APPDATA 'FokusAgent'
$ConfigDatei = Join-Path $Ordner 'config.json'
$Skript = Join-Path $Ordner 'fokus-agent.ps1'
$TaskName = 'FokusAgent'
$Browser = @('chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi', 'chromium')

# Fokus-Schutz (Wache als SYSTEM)
$SchutzOrdner = Join-Path $env:ProgramData 'FokusSchutz'
$SchutzConfig = Join-Path $SchutzOrdner 'config.json'
$SchutzSkript = Join-Path $SchutzOrdner 'fokus-schutz.ps1'
$SchutzLebt = Join-Path $SchutzOrdner 'lebt.txt'
$SchutzEingerichtet = Join-Path $SchutzOrdner 'eingerichtet.txt'
$SchutzTask = 'FokusSchutz'

function Config-Lesen { if (Test-Path $ConfigDatei) { Get-Content $ConfigDatei -Raw | ConvertFrom-Json } else { $null } }

function Task-Entfernen {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
}

function Agent-Prozesse-Beenden {
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*fokus-agent.ps1*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Ist-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Programm und Browser-Erweiterung von der Zentrale holen (beim Koppeln und beim Aktualisieren)
function Dateien-Holen($adr, $token) {
  New-Item -ItemType Directory -Force -Path $Ordner | Out-Null
  $inhalt = Invoke-RestMethod -Uri "$adr/agent/windows.ps1"
  [IO.File]::WriteAllText($Skript, $inhalt, (New-Object System.Text.UTF8Encoding $true))
  $ext = Join-Path $Ordner 'erweiterung'
  New-Item -ItemType Directory -Force -Path $ext | Out-Null
  foreach ($f in 'manifest.json', 'background.js', 'gesperrt.html') { Invoke-WebRequest -Uri "$adr/agent/browser/$f" -OutFile (Join-Path $ext $f) -UseBasicParsing }
  (Get-Content (Join-Path $ext 'manifest.json') -Raw).Replace('__ADRESSE__', $adr) | Set-Content (Join-Path $ext 'manifest.json') -Encoding UTF8
  "const CONFIG = { adresse: '$adr', token: '$token' };" | Set-Content (Join-Path $ext 'config.js') -Encoding UTF8
  return $ext
}

function Agent-Starten {
  Task-Entfernen
  $start = Join-Path ([Environment]::GetFolderPath('Startup')) 'FokusAgent.vbs'
  if (Test-Path $start) { Remove-Item $start -Force }
  try {
    $aktion = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Skript`" -Lauf"
    $ausloeser = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $einst = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
    Register-ScheduledTask -TaskName $TaskName -Action $aktion -Trigger $ausloeser -Settings $einst -Description 'Fokus-Agent der Zentrale' | Out-Null
    Start-ScheduledTask -TaskName $TaskName
  } catch {
    "CreateObject(`"WScript.Shell`").Run `"powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"`"$Skript`"`" -Lauf`", 0, False" | Set-Content $start -Encoding ASCII
    Start-Process 'wscript.exe' -ArgumentList "`"$start`""
  }
}

# ---------- Entfernen ----------
if ($Entfernen) {
  Task-Entfernen
  Agent-Prozesse-Beenden
  if (Test-Path $Ordner) { Remove-Item $Ordner -Recurse -Force }
  Write-Host 'Fokus-Agent entfernt. (Das Gerät in der Zentrale kannst du unter Fokus > Geräte entfernen.)'
  Write-Host 'Hinweis: Die Fokus-Schutz-Wache bleibt bestehen. Die Zentrale meldet, wenn sie fehlt.'
  return
}

# ---------- Koppeln und installieren ----------
if ($Koppeln) {
  if (-not $Adresse) { throw 'Bitte -Adresse angeben, z. B. https://homelabkerim.taila4b96b.ts.net:8443' }
  $Adresse = $Adresse.TrimEnd('/')
  $antwort = Invoke-RestMethod -Method Post -Uri "$Adresse/api/fokus/agent/koppeln" -ContentType 'application/json' -Body (@{ code = $Koppeln; name = $Name; art = 'windows' } | ConvertTo-Json)
  New-Item -ItemType Directory -Force -Path $Ordner | Out-Null
  @{ adresse = $Adresse; token = $antwort.token; id = $antwort.id; name = $Name; browserZaehlen = [bool]$BrowserZaehlen } | ConvertTo-Json | Set-Content $ConfigDatei -Encoding UTF8
  $ext = Dateien-Holen $Adresse $antwort.token
  Agent-Starten
  Write-Host ''
  Write-Host "Gekoppelt als «$Name». Der Agent läuft und startet bei jeder Anmeldung."
  Write-Host "Ordner der Browser-Erweiterung: $ext"
  Write-Host 'Fokus-Schutz: diesen Befehl nochmals in einer PowerShell ALS ADMINISTRATOR mit -Schutz ausführen.'
  return
}

# ---------- Aktualisieren (behält die Kopplung) ----------
if ($Aktualisieren) {
  $cfg = Config-Lesen
  if (-not $cfg) { throw 'Nicht gekoppelt. Bitte zuerst mit -Adresse und -Koppeln installieren.' }
  $ext = Dateien-Holen $cfg.adresse $cfg.token
  Agent-Prozesse-Beenden
  Agent-Starten
  Write-Host "Fokus-Agent aktualisiert (Version $Version)."
  Write-Host "Browser-Erweiterung aktualisiert ($ext): in chrome://extensions bei «Fokus für die Zentrale» auf Neu laden (Pfeil) klicken."
  return
}

# ---------- Fokus-Schutz einrichten (als Administrator) ----------
if ($Schutz) {
  if (-not (Ist-Admin)) { throw 'Bitte PowerShell als Administrator öffnen (Rechtsklick > Als Administrator ausführen) und den Befehl nochmals ausführen.' }
  $cfg = Config-Lesen
  if (-not $cfg -and -not $Adresse) { throw 'Kein gekoppelter Fokus-Agent gefunden. Zuerst normal koppeln (ohne Administrator), dann -Schutz.' }
  $adr = if ($cfg) { $cfg.adresse } else { $Adresse.TrimEnd('/') }
  New-Item -ItemType Directory -Force -Path $SchutzOrdner | Out-Null
  # Nur SYSTEM und Administratoren dürfen schreiben (sonst könnte ein normales Programm die Wache verändern)
  & icacls $SchutzOrdner /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
  $inhalt = Invoke-RestMethod -Uri "$adr/agent/windows.ps1"
  [IO.File]::WriteAllText($SchutzSkript, $inhalt, (New-Object System.Text.UTF8Encoding $true))
  $alt = if (Test-Path $SchutzConfig) { Get-Content $SchutzConfig -Raw | ConvertFrom-Json } else { $null }
  $yt = if ($alt -and $alt.youtube) { $alt.youtube } else { 'moderat' }
  @{ adresse = $adr; token = $(if ($cfg) { $cfg.token } else { $null }); youtube = $yt } | ConvertTo-Json | Set-Content $SchutzConfig -Encoding UTF8

  if (Get-ScheduledTask -TaskName $SchutzTask -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $SchutzTask -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $SchutzTask -Confirm:$false
  }
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*fokus-schutz.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $aktion = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$SchutzSkript`" -SchutzLauf"
  $beimStart = New-ScheduledTaskTrigger -AtStartup
  $alle5 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $wer = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $einst = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $SchutzTask -Action $aktion -Trigger $beimStart, $alle5 -Principal $wer -Settings $einst -Description 'Fokus-Schutz der Zentrale: SafeSearch, kein Sicheres DNS, AdGuard Family DNS' | Out-Null
  Start-ScheduledTask -TaskName $SchutzTask
  Start-Sleep -Seconds 8
  Write-Host ''
  if (Test-Path $SchutzLebt) { Write-Host 'Fokus-Schutz läuft. ✓' } else { Write-Host 'Fokus-Schutz ist eingerichtet, hat sich aber noch nicht gemeldet. In einer Minute nochmals in der Zentrale schauen.' }
  Write-Host 'Bitte Chrome, Edge und Brave einmal ganz schliessen und neu öffnen, damit die Richtlinien greifen (chrome://policy zeigt sie).'
  return
}

# ---------- Fokus-Schutz: Dauerbetrieb (läuft als SYSTEM) ----------
if ($SchutzLauf) {
  $ErrorActionPreference = 'Continue'
  $DNS4 = @('94.140.14.15', '94.140.15.16')
  $DNS6 = @('2a10:50c0::bad1:ff', '2a10:50c0::bad2:ff')
  $Suchmaschinen = @('search.brave.com', 'startpage.com', 'yandex.com', 'yandex.ru', 'yandex.ch', 'ya.ru', 'ecosia.org', 'qwant.com', 'mojeek.com', 'presearch.com', 'search.yahoo.com', 'you.com', 'kagi.com', 'metager.org', 'metager.de', 'searx.be', 'search.aol.com', 'baidu.com', 'yep.com', 'gibiru.com')
  $Chromium = @('HKLM:\SOFTWARE\Policies\Google\Chrome', 'HKLM:\SOFTWARE\Policies\Microsoft\Edge', 'HKLM:\SOFTWARE\Policies\BraveSoftware\Brave')

  function Wert-Sicherstellen($pfad, $name, $wert, $typ) {
    if (-not (Test-Path $pfad)) { New-Item -Path $pfad -Force -ErrorAction Stop | Out-Null }
    $ist = (Get-ItemProperty -Path $pfad -Name $name -ErrorAction SilentlyContinue).$name
    if ($null -ne $ist -and "$ist" -eq "$wert") { return $false }
    New-ItemProperty -Path $pfad -Name $name -Value $wert -PropertyType $typ -Force -ErrorAction Stop | Out-Null
    return $true
  }

  function Liste-Sicherstellen($pfad, $werte) {
    $geaendert = $false
    if (-not (Test-Path $pfad)) { New-Item -Path $pfad -Force -ErrorAction Stop | Out-Null; $geaendert = $true }
    $props = Get-ItemProperty -Path $pfad -ErrorAction SilentlyContinue
    $ist = @()
    if ($props) { $ist = @($props.PSObject.Properties | Where-Object { $_.Name -match '^\d+$' } | ForEach-Object { "$($_.Value)" }) }
    foreach ($w in $werte) {
      if ($ist -notcontains $w) {
        $n = 1
        while ($null -ne (Get-ItemProperty -Path $pfad -Name "$n" -ErrorAction SilentlyContinue)) { $n++ }
        New-ItemProperty -Path $pfad -Name "$n" -Value $w -PropertyType String -Force -ErrorAction Stop | Out-Null
        $geaendert = $true
      }
    }
    return $geaendert
  }

  # Die Liste gehört der Wache: genau Suchmaschinen + Webseiten-Sperren der Zentrale, nichts anderes.
  function Liste-Setzen($pfad, $soll) {
    $soll = @($soll | Where-Object { $_ } | Sort-Object -Unique)
    $neu = $false
    if (-not (Test-Path $pfad)) { New-Item -Path $pfad -Force -ErrorAction Stop | Out-Null; $neu = $true }
    $props = Get-ItemProperty -Path $pfad -ErrorAction SilentlyContinue
    $nummern = @()
    if ($props) { $nummern = @($props.PSObject.Properties | Where-Object { $_.Name -match '^\d+$' }) }
    $ist = @($nummern | ForEach-Object { "$($_.Value)" } | Sort-Object -Unique)
    if (-not $neu -and (($ist -join '|') -eq ($soll -join '|'))) { return $false }
    foreach ($n in $nummern) { Remove-ItemProperty -Path $pfad -Name $n.Name -ErrorAction Stop }
    $i = 1
    foreach ($w in $soll) { New-ItemProperty -Path $pfad -Name "$i" -Value $w -PropertyType String -Force -ErrorAction Stop | Out-Null; $i++ }
    return $true
  }

  # Firefox-Browser (Zen, Firefox, Floorp, LibreWolf, Waterfox): «Sicheres DNS» aus, über distribution\policies.json neben der EXE.
  # Gefunden werden sie über die laufenden Programme; Änderungen gelten ab dem nächsten Start des Browsers.
  function Firefox-Dateien($web) {
    $ordner = New-Object System.Collections.Generic.List[string]
    foreach ($n in 'zen', 'firefox', 'floorp', 'librewolf', 'waterfox') {
      foreach ($p in @(Get-Process -Name $n -ErrorAction SilentlyContinue)) {
        try { if ($p.Path) { $o = Split-Path $p.Path -Parent; if (-not $ordner.Contains($o)) { $ordner.Add($o) } } } catch {}
      }
    }
    foreach ($o in @("$env:ProgramFiles\Mozilla Firefox", "${env:ProgramFiles(x86)}\Mozilla Firefox", "$env:ProgramFiles\Zen Browser")) {
      if ((Test-Path $o) -and -not $ordner.Contains($o)) { $ordner.Add($o) }
    }
    $geaendert = $false
    foreach ($o in $ordner) {
      $dist = Join-Path $o 'distribution'
      $datei = Join-Path $dist 'policies.json'
      $obj = $null
      if (Test-Path $datei) { try { $obj = Get-Content $datei -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $obj = $null } }
      if (-not $obj) { $obj = [pscustomobject]@{} }
      if (-not $obj.policies) { $obj | Add-Member -NotePropertyName policies -NotePropertyValue ([pscustomobject]@{}) -Force }
      $vorher = $obj | ConvertTo-Json -Depth 20
      $obj.policies | Add-Member -NotePropertyName DNSOverHTTPS -NotePropertyValue ([pscustomobject]@{ Enabled = $false; Locked = $true }) -Force
      # Die Webseiten-Sperre (WebsiteFilter) ist abgeschaltet: Zen sperrte damit alle Seiten. Eine frühere Sperre wird entfernt.
      $obj.policies.PSObject.Properties.Remove('WebsiteFilter')
      $nachher = $obj | ConvertTo-Json -Depth 20
      if ($vorher -ne $nachher -or -not (Test-Path $datei)) {
        if (-not (Test-Path $dist)) { New-Item -ItemType Directory -Path $dist -Force -ErrorAction Stop | Out-Null }
        [IO.File]::WriteAllText($datei, $nachher, (New-Object System.Text.UTF8Encoding $false))
        $geaendert = $true
      }
    }
    return $geaendert
  }

  # Hosts-Datei: gesperrte Seiten zeigen auf 0.0.0.0 – gilt für jeden Browser und jede App, auch ohne Tailscale.
  function Hosts-Setzen($web) {
    $pfad = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
    $start = '# >>> FOKUS-SPERREN (von der Zentrale verwaltet, nicht von Hand aendern)'
    $ende = '# <<< FOKUS-SPERREN'
    $namen = New-Object System.Collections.Generic.SortedSet[string]
    foreach ($d in @($web)) {
      $d = "$d".Trim().ToLower()
      if ($d -notmatch '^[a-z0-9-]+(\.[a-z0-9-]+)+$') { continue }
      [void]$namen.Add($d)
      foreach ($pre in 'www', 'm', 'mobile', 'i', 'web', 'old', 'new', 'api', 'app') { [void]$namen.Add("$pre.$d") }
    }
    $zeilen = New-Object System.Collections.Generic.List[string]
    if ($namen.Count -gt 0) {
      $liste = @($namen)
      foreach ($ip in '0.0.0.0', '::') {
        for ($i = 0; $i -lt $liste.Count; $i += 8) {
          $zeilen.Add("$ip " + (($liste[$i..([Math]::Min($i + 7, $liste.Count - 1))]) -join ' '))
        }
      }
    }
    $block = if ($zeilen.Count -gt 0) { ($start, ($zeilen -join "`r`n"), $ende) -join "`r`n" } else { '' }
    $text = [IO.File]::ReadAllText($pfad)
    $muster = '(?s)[ \t]*' + [regex]::Escape($start) + '.*?' + [regex]::Escape($ende) + '[ \t]*(\r?\n)?'
    $alt = [regex]::Match($text, $muster)
    $altBlock = if ($alt.Success) { $alt.Value.Trim() } else { '' }
    if ($altBlock -eq $block) { return $false }
    $ohne = [regex]::Replace($text, $muster, '').TrimEnd()
    $neu = if ($block) { $ohne + "`r`n`r`n" + $block + "`r`n" } else { $ohne + "`r`n" }
    [IO.File]::WriteAllText($pfad, $neu, (New-Object System.Text.UTF8Encoding $false))
    Clear-DnsClientCache -ErrorAction SilentlyContinue
    return $true
  }

  function Schutz-Anwenden($youtube, $web, $webNeu) {
    $zurueck = New-Object System.Collections.Generic.List[string]
    $fehler = New-Object System.Collections.Generic.List[string]
    $yt = if ($youtube -eq 'streng') { 2 } else { 1 }
    foreach ($pfad in $Chromium) {
      $name = Split-Path $pfad -Leaf
      try {
        $g = $false
        $g = (Wert-Sicherstellen $pfad 'ForceGoogleSafeSearch' 1 'DWord') -or $g
        $g = (Wert-Sicherstellen $pfad 'ForceBingSafeSearch' 2 'DWord') -or $g
        $g = (Wert-Sicherstellen $pfad 'ForceYouTubeRestrict' $yt 'DWord') -or $g
        $g = (Wert-Sicherstellen $pfad 'DnsOverHttpsMode' 'off' 'String') -or $g
        # Eine neue Liste aus der Zentrale ist kein Umgehungsversuch und wird nicht gemeldet
        $gl = Liste-Setzen "$pfad\URLBlocklist" ($Suchmaschinen + $web)
        if ($gl -and -not $webNeu) { $g = $true }
        if ($g) { $zurueck.Add("Richtlinien $name") }
      } catch { $fehler.Add("Richtlinien $name nicht setzbar") }
    }
    try {
      $ff = 'HKLM:\SOFTWARE\Policies\Mozilla\Firefox\DNSOverHTTPS'
      $g = (Wert-Sicherstellen $ff 'Enabled' 0 'DWord')
      $g = (Wert-Sicherstellen $ff 'Locked' 1 'DWord') -or $g
      if ($g) { $zurueck.Add('Richtlinien Firefox') }
    } catch { $fehler.Add('Richtlinien Firefox nicht setzbar') }
    try {
      $gf = Firefox-Dateien $web
      if ($gf -and -not $webNeu) { $zurueck.Add('Richtlinien Zen/Firefox') }
    } catch { $fehler.Add('Richtlinien Zen/Firefox nicht setzbar') }
    try {
      $gh = Hosts-Setzen $web
      if ($gh -and -not $webNeu) { $zurueck.Add('Hosts-Datei') }
    } catch { $fehler.Add('Hosts-Datei nicht setzbar') }

    $karten = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' })
    foreach ($k in $karten) {
      try {
        $mit6 = $false
        try { $mit6 = [bool](Get-NetAdapterBinding -Name $k.Name -ComponentID ms_tcpip6 -ErrorAction Stop).Enabled } catch {}
        $soll = if ($mit6) { $DNS4 + $DNS6 } else { $DNS4 }
        $ist4 = @((Get-DnsClientServerAddress -InterfaceIndex $k.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).ServerAddresses)
        $ist6 = @((Get-DnsClientServerAddress -InterfaceIndex $k.ifIndex -AddressFamily IPv6 -ErrorAction SilentlyContinue).ServerAddresses)
        if (($ist4 -join ',') -ne ($DNS4 -join ',') -or ($mit6 -and ($ist6 -join ',') -ne ($DNS6 -join ','))) {
          Set-DnsClientServerAddress -InterfaceIndex $k.ifIndex -ServerAddresses $soll -ErrorAction Stop
          $zurueck.Add("DNS $($k.Name)")
        }
      } catch { $fehler.Add("DNS $($k.Name) nicht setzbar") }
    }
    if ($zurueck | Where-Object { $_ -like 'DNS *' }) { Clear-DnsClientCache -ErrorAction SilentlyContinue }
    return @{ zurueck = @($zurueck); fehler = @($fehler) }
  }

  $sc = if (Test-Path $SchutzConfig) { Get-Content $SchutzConfig -Raw | ConvertFrom-Json } else { $null }
  $youtube = if ($sc -and $sc.youtube) { $sc.youtube } else { 'moderat' }
  $web = if ($sc -and $sc.web) { @($sc.web) } else { @() }
  $webNeu = $true
  $letzteMeldung = [DateTime]::MinValue
  $offen = New-Object System.Collections.Generic.List[string]

  while ($true) {
    $r = Schutz-Anwenden $youtube $web $webNeu
    $webNeu = $false
    try { [IO.File]::WriteAllText($SchutzLebt, (Get-Date).ToString('o')) } catch {}
    # Beim allerersten Lauf ist alles neu – das ist kein Umgehungsversuch. Danach zählt jede Änderung.
    if (-not (Test-Path $SchutzEingerichtet)) {
      if ($r.fehler.Count -eq 0) { try { [IO.File]::WriteAllText($SchutzEingerichtet, (Get-Date).ToString('o')) } catch {} }
    } else {
      foreach ($z in $r.zurueck) { if (-not $offen.Contains($z)) { $offen.Add($z) } }
    }
    $faellig = ((Get-Date) - $letzteMeldung).TotalMinutes -ge 5 -or $offen.Count -gt 0 -or $r.fehler.Count -gt 0
    if ($faellig -and $sc -and $sc.token) {
      try {
        $koerper = @{ version = $Version; ok = ($r.fehler.Count -eq 0); gruende = @($r.fehler); zurueckgesetzt = @($offen) } | ConvertTo-Json -Depth 4
        $a = Invoke-RestMethod -Method Post -Uri "$($sc.adresse)/api/fokus/agent/schutz" -Headers @{ Authorization = "Bearer $($sc.token)" } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($koerper)) -TimeoutSec 10
        $letzteMeldung = Get-Date
        $offen.Clear()
        if ($a.schutz -and $a.schutz.youtube -and $a.schutz.youtube -ne $youtube) {
          $youtube = $a.schutz.youtube
          try { $sc.youtube = $youtube } catch { $sc | Add-Member -NotePropertyName youtube -NotePropertyValue $youtube -Force }
          try { $sc | ConvertTo-Json | Set-Content $SchutzConfig -Encoding UTF8 } catch {}
        }
        if ($null -ne $a.web) {
          $neuesWeb = @($a.web | Where-Object { $_ } | Sort-Object -Unique)
          if (($neuesWeb -join '|') -ne (@($web | Sort-Object -Unique) -join '|')) {
            $web = $neuesWeb
            $webNeu = $true
            try { $sc.web = $web } catch { $sc | Add-Member -NotePropertyName web -NotePropertyValue $web -Force }
            try { $sc | ConvertTo-Json -Depth 4 | Set-Content $SchutzConfig -Encoding UTF8 } catch {}
          }
        }
      } catch {} # Zentrale nicht erreichbar (z. B. Tailscale aus): Schutz wirkt trotzdem, Meldung folgt später
    }
    Start-Sleep -Seconds 60
  }
}

# ---------- Dauerbetrieb ----------
if (-not $Lauf) { Write-Host 'Nichts zu tun. Mit -Koppeln installieren, -Aktualisieren, -Schutz (als Administrator) oder -Entfernen.'; return }

$cfg = Config-Lesen
if (-not $cfg) { throw 'Nicht gekoppelt.' }

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FokusWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
  public static uint LeerlaufMs() { LASTINPUTINFO l = new LASTINPUTINFO(); l.cbSize = (uint)Marshal.SizeOf(l); GetLastInputInfo(ref l); return unchecked((uint)Environment.TickCount - l.dwTime); }
  public static uint VordergrundPid() { uint pid; IntPtr h = GetForegroundWindow(); if (h == IntPtr.Zero) return 0; GetWindowThreadProcessId(h, out pid); return pid; }
}
"@

$namenCache = @{}
function Anzeigename($p) {
  if ($namenCache.ContainsKey($p.ProcessName)) { return $namenCache[$p.ProcessName] }
  $n = $p.ProcessName
  try { $d = $p.MainModule.FileVersionInfo.FileDescription; if ($d -and $d.Trim().Length -gt 1) { $n = $d.Trim() } } catch {}
  $namenCache[$p.ProcessName] = $n
  return $n
}

# Läuft die Schutz-Wache? Sie schreibt jede Minute einen Zeitstempel.
function Wache-Laeuft {
  try {
    if (-not (Test-Path $SchutzLebt)) { return $false }
    $t = [DateTime]::Parse((Get-Content $SchutzLebt -Raw).Trim())
    return ((Get-Date) - $t).TotalMinutes -lt 4
  } catch { return $false }
}

$puffer = @{}
$jetzt = $null
$tick = 5
$senden = 30
$seit = 0
$kopf = @{ Authorization = "Bearer $($cfg.token)" }

while ($true) {
  Start-Sleep -Seconds $tick
  $seit += $tick
  try {
    $jetzt = $null
    if ([FokusWin]::LeerlaufMs() -lt 120000) {
      $pidV = [FokusWin]::VordergrundPid()
      if ($pidV -gt 0) {
        $p = Get-Process -Id $pidV -ErrorAction SilentlyContinue
        if ($p -and $p.ProcessName -notin @('LockApp', 'LogonUI', 'idle')) {
          $istBrowser = $Browser -contains $p.ProcessName.ToLower()
          if (-not ($istBrowser -and -not $cfg.browserZaehlen)) {
            $n = Anzeigename $p
            $jetzt = $n
            if ($puffer.ContainsKey($n)) { $puffer[$n] += $tick } else { $puffer[$n] = $tick }
          }
        }
      }
    }
  } catch {}

  if ($seit -ge $senden) {
    $seit = 0
    try {
      $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -match '^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))\.' } | ForEach-Object { $_.IPAddress })
      $eintraege = @($puffer.GetEnumerator() | ForEach-Object { @{ art = 'prog'; name = $_.Key; sek = $_.Value } })
      $koerper = @{ version = $Version; eintraege = $eintraege; ips = $ips; schutz = @{ wache = (Wache-Laeuft) } }
      if ($jetzt) { $koerper.jetzt = @{ art = 'prog'; name = $jetzt } }
      $json = $koerper | ConvertTo-Json -Depth 5
      $null = Invoke-RestMethod -Method Post -Uri "$($cfg.adresse)/api/fokus/agent/bericht" -Headers $kopf -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 10
      $puffer = @{}
    } catch {
      if ($puffer.Count -gt 500) { $puffer = @{} }
    }
  }
}
