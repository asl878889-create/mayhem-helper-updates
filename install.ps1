# Mayhem helper installer/repair: downloads the latest files into the existing install
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$base = "https://raw.githubusercontent.com/asl878889-create/mayhem-helper-updates/main"
function Say($t) { Write-Host $t -ForegroundColor Cyan }
$app = $null
$procs = Get-Process | Where-Object { $_.Path -and (Test-Path (Join-Path (Split-Path $_.Path) "resources\app\updater.js")) }
if ($procs) { $app = Join-Path (Split-Path ($procs | Select-Object -First 1).Path) "resources\app" }
if (-not $app) {
  Say ([regex]::Unescape("\u641c\u5c0b\u5927\u4e82\u9b25\u52a9\u624b\u5b89\u88dd\u4f4d\u7f6e\u2026"))
  $roots = @([Environment]::GetFolderPath("Desktop"), [Environment]::GetFolderPath("MyDocuments"), (Join-Path $env:USERPROFILE "Downloads"), $env:USERPROFILE, "C:\", "D:\") | Where-Object { $_ -and (Test-Path $_) }
  foreach ($r in $roots) {
    $hit = Get-ChildItem -Path $r -Filter updater.js -Recurse -Depth 6 -ErrorAction SilentlyContinue | Where-Object { $_.FullName -like "*\resources\app\updater.js" } | Select-Object -First 1
    if ($hit) { $app = $hit.DirectoryName; break }
  }
}
if (-not $app) { Write-Host ([regex]::Unescape("\u627e\u4e0d\u5230\u5927\u4e82\u9b25\u52a9\u624b\uff0c\u8acb\u5148\u628a\u5b89\u88dd\u6a94\u89e3\u58d3\u7e2e\u518d\u57f7\u884c\u4e00\u6b21\u3002")) -ForegroundColor Red; return }
$exe = Get-ChildItem (Split-Path (Split-Path $app)) -Filter *.exe | Where-Object { $_.Name -notlike "*crashpad*" } | Select-Object -First 1
Say (([regex]::Unescape("\u5b89\u88dd\u4f4d\u7f6e\uff1a")) + $app)
if ($procs) { $procs | Stop-Process -Force; Start-Sleep -Seconds 2 }
Get-Process | Where-Object { $_.Path -and $exe -and $_.Path -eq $exe.FullName } | Stop-Process -Force -ErrorAction SilentlyContinue
$man = Invoke-RestMethod "$base/manifest.json"
$n = 0
foreach ($p in $man.files.PSObject.Properties) {
  $rel = $p.Name; $want = $p.Value
  $dst = Join-Path $app ($rel -replace "/", "\")
  if ((Test-Path $dst) -and ((Get-FileHash $dst -Algorithm SHA256).Hash -eq $want.ToUpper())) { continue }
  $url = "$base/files/" + (($rel -split "/" | ForEach-Object { [uri]::EscapeDataString($_) }) -join "/")
  New-Item -ItemType Directory -Force -Path (Split-Path $dst) | Out-Null
  $tmp = "$dst.new"
  Invoke-WebRequest $url -OutFile $tmp -UseBasicParsing
  if ((Get-FileHash $tmp -Algorithm SHA256).Hash -ne $want.ToUpper()) { Remove-Item $tmp; throw "hash mismatch: $rel" }
  Move-Item $tmp $dst -Force
  $n++
}
Say (([regex]::Unescape("\u5b8c\u6210\uff1a\u66f4\u65b0\u4e86 ")) + $n + ([regex]::Unescape(" \u500b\u6a94\u6848\uff0c\u7248\u672c ")) + $man.version)
if ($exe) { Start-Process $exe.FullName }
