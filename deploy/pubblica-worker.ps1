# Pubblica il Worker (wrangler.jsonc) dal commit estratto in questo clone. Lo lancia l'agente di deploy di VS-CONTROL (istanza p4,
# scheda 'worker' di deploy/servizi.psd1) dopo un merge firmato e approvato con Face ID; a mano, da PowerShell amministratore:
#   powershell -NoProfile -ExecutionPolicy Bypass -File C:\ProgramData\vs-deploy\installa-servizio.ps1 worker -Parametri C:\ProgramData\vs-deploy\p4\parametri.psd1 -DryRun
#  1. i test del Worker (node test/worker.test.mjs): se falliscono non si pubblica niente;
#  2. wrangler deploy con il token account-owned (ruolo Editor sul solo Worker) letto da -TokenFile e l'account -Account, passati
#     a wrangler come CLOUDFLARE_API_TOKEN e CLOUDFLARE_ACCOUNT_ID solo per questo processo. Il token non si stampa mai.
# Con -DryRun: i test e "wrangler deploy --dry-run" (prepara il Worker senza pubblicarlo, senza token).
# Codici: 0 pubblicato; 1 errore prima di pubblicare (file, token, test); altrimenti il codice di wrangler.
param(
    [Parameter(Mandatory)][string]$Node,
    [Parameter(Mandatory)][string]$Wrangler,
    [Parameter(Mandatory)][string]$TokenFile,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{32}\z')][string]$Account,
    [switch]$DryRun
)

function Ferma([string]$testo) { Write-Host "ERRORE: $testo"; exit 1 }

$repo = Split-Path -Parent $PSScriptRoot
foreach ($f in $Node, $Wrangler) { if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { Ferma "manca $f (installa-wrangler.ps1 di vs-controlboard)." } }
$sha = git -C $repo rev-parse --verify --quiet 'HEAD^{commit}'
if ($LASTEXITCODE -ne 0 -or "$sha" -cnotmatch '^[0-9a-f]{40}$') { Ferma "HEAD non si legge in $repo." }

Push-Location $repo
try {
    Write-Host "==> test del Worker al commit $($sha.Substring(0, 7))"
    & $Node 'test/worker.test.mjs' 2>&1 | Select-Object -Last 3 | ForEach-Object { "  $_" }
    if ($LASTEXITCODE -ne 0) { Ferma "i test del Worker falliscono (codice $LASTEXITCODE): non pubblico." }

    # wrangler scrive configurazione e log nel profilo: per SYSTEM in una cartella accanto al token, non in quello di sistema.
    $env:XDG_CONFIG_HOME = Join-Path (Split-Path -Parent $TokenFile) 'wrangler'
    $env:WRANGLER_SEND_METRICS = 'false'
    if ($DryRun) {
        Write-Host '==> wrangler deploy --dry-run'
        & $Node $Wrangler deploy --dry-run 2>&1 | ForEach-Object { "  $_" }
        exit $LASTEXITCODE
    }
    if (-not (Test-Path -LiteralPath $TokenFile -PathType Leaf)) { Ferma "manca $TokenFile (installa-wrangler.ps1 -SalvaToken)." }
    $token = ([IO.File]::ReadAllText($TokenFile)).Trim()
    if ($token -cnotmatch '^[A-Za-z0-9_-]{20,200}\z') { Ferma "il token in $TokenFile non ha la forma attesa." }
    $env:CLOUDFLARE_API_TOKEN = $token
    $env:CLOUDFLARE_ACCOUNT_ID = $Account
    Write-Host "==> wrangler deploy (commit $($sha.Substring(0, 7)))"
    & $Node $Wrangler deploy --message "$($sha.Substring(0, 7)) da VS Deploy p4" 2>&1 | ForEach-Object { "  $_" }
    $codice = $LASTEXITCODE
    Write-Host "==> wrangler ha finito con il codice $codice"
    exit $codice
} finally {
    Remove-Item Env:\CLOUDFLARE_API_TOKEN, Env:\CLOUDFLARE_ACCOUNT_ID -ErrorAction SilentlyContinue
    Pop-Location
}
