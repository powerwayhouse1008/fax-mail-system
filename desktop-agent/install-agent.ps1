param(
  [string]$ServerUrl = "",
  [Parameter(Mandatory = $true)][string]$AgentKey,
  [string]$SupabaseUrl = "",
  [string]$SupabaseAnonKey = "",
  [string]$AgentId = "office-pc",
  [ValidateSet("sharp_pcfax", "windows_fax")][string]$Mode = "sharp_pcfax",
  [string]$PrinterName = "SHARP MX-2661 FAX"
)

$ErrorActionPreference = "Stop"
if ($SupabaseUrl -or $SupabaseAnonKey) {
  if (-not ($SupabaseUrl -and $SupabaseAnonKey)) { throw "Pass both SupabaseUrl and SupabaseAnonKey." }
  if (-not $SupabaseUrl.StartsWith("https://")) { throw "SupabaseUrl must use HTTPS." }
} elseif (-not $ServerUrl.StartsWith("https://")) { throw "Pass SupabaseUrl/SupabaseAnonKey, or an HTTPS ServerUrl." }
$sourceDir = Join-Path $PSScriptRoot "dist\FaxMailAgent"
if (-not (Test-Path -LiteralPath (Join-Path $sourceDir "FaxMailAgent.exe"))) { throw "Run build.bat first (dist\FaxMailAgent\FaxMailAgent.exe)." }

$installDir = Join-Path $env:LOCALAPPDATA "FaxMailAgent"
$configDir = Join-Path $env:APPDATA "FaxMailAgent"
New-Item -ItemType Directory -Force -Path $installDir, $configDir | Out-Null
$installedExe = Join-Path $installDir "FaxMailAgent.exe"
Get-Process FaxMailAgent -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 500
$internalDir = Join-Path $installDir "_internal"
if (Test-Path -LiteralPath $internalDir) { Remove-Item -LiteralPath $internalDir -Recurse -Force }
Copy-Item -Path (Join-Path $sourceDir "*") -Destination $installDir -Recurse -Force

$sumatraCandidates = @(
  (Join-Path $env:LOCALAPPDATA "SumatraPDF\SumatraPDF.exe"),
  (Join-Path $env:ProgramFiles "SumatraPDF\SumatraPDF.exe"),
  (Join-Path ${env:ProgramFiles(x86)} "SumatraPDF\SumatraPDF.exe")
)
$pdfViewer = $sumatraCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if ($Mode -eq "sharp_pcfax" -and -not $pdfViewer) { throw "SumatraPDF.exe was not found." }

$config = [ordered]@{
  server_url = $ServerUrl.TrimEnd("/")
  supabase_url = $SupabaseUrl.TrimEnd("/")
  supabase_anon_key = $SupabaseAnonKey
  agent_id = $AgentId
  agent_key = $AgentKey
  mode = $Mode
  printer_name = $PrinterName
  pdf_viewer = $pdfViewer
  recipient_window = ".*相手先の選択.*"
  dialog_timeout_seconds = 60
  fax_server = ""
  poll_seconds = 5
  max_poll_seconds = 60
  quiet_start_hour = 0
  quiet_end_hour = 7
}
# Python's json.load rejects a BOM, and Windows PowerShell's -Encoding UTF8 adds one.
[IO.File]::WriteAllText((Join-Path $configDir "config.json"), ($config | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))

$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
New-ItemProperty -Path $runKey -Name "FaxMailAgent" -Value ('"' + $installedExe + '"') -PropertyType String -Force | Out-Null
Start-Process -FilePath $installedExe -WorkingDirectory $installDir -WindowStyle Hidden
Write-Host "Fax Mail Agent installed and started. Log: $installDir\agent.log"
