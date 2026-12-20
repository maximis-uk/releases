# Covers: src, scripts, tests, package.json, package-lock.json, astro.config.mjs, tsconfig.json, publication-exceptions.json, .github
# Runs the site's node test suite (npm test) for the shared test runner, which discovers PowerShell suites only.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Push-Location $root
try {
    if (-not (Test-Path (Join-Path $root 'node_modules'))) {
        npm ci --no-audit --no-fund
        if ($LASTEXITCODE) { Write-Error "npm ci failed ($LASTEXITCODE)"; exit 1 }
    }
    npm test
    exit $LASTEXITCODE
} finally { Pop-Location }
