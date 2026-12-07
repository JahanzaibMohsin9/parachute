# Deploy Parachute to devnet and initialize it, in one go.
#
# Before running:
#   1. Build the program for SBPF v3 (README, "Run it"). Devnet rejects v0-v2 since SIMD-0500.
#   2. Fund the admin key with about 4 devnet SOL at https://faucet.solana.com
#      (address: 841EBxzt...Y1W9 in this repo, the public key of keys/admin.json).
#
#   powershell -ExecutionPolicy Bypass -File scripts/deploy-devnet.ps1
#
# Deploys with scripts/deploy-program.ts (web3.js), because Solana CLI 3.x can't
# parse SBPF v3 ELFs. Resumable: run it again if it's interrupted.

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$rpc = if ($env:RPC_URL) { $env:RPC_URL } else { "https://api.devnet.solana.com" }

if (-not (Test-Path "target/deploy/parachute.so")) {
  throw "target/deploy/parachute.so is missing. Build it first (see README, 'Run it')."
}

Write-Host "Deploying the program (resumable; public devnet RPC is slow)..."
npx tsx scripts/deploy-program.ts --url $rpc
if ($LASTEXITCODE -ne 0) { throw "deploy failed" }

Write-Host "`nInitializing config, test USDC mint, faucet and vault..."
$env:RPC_URL = $rpc
# Devnet demo setting: triggers may be 0.5% from the price, so a short cover can touch on camera.
if (-not $env:MIN_DISTANCE_BPS) { $env:MIN_DISTANCE_BPS = "50" }
npx tsx scripts/setup.ts
if ($LASTEXITCODE -ne 0) { throw "setup failed" }

Write-Host "`nDone. Next: set HERMES_API_KEY in web/.env.local, then 'npm run dev'."
