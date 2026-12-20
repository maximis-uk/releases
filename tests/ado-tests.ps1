# Covers: ado
# Runs the Pester tests for the Azure DevOps pipeline scripts under ado/tests, for the shared test runner.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$result = Invoke-Pester -Path (Join-Path $root 'ado/tests') -PassThru -Output Detailed
if ($result.FailedCount -gt 0 -or $result.Result -ne 'Passed') { exit 1 }
exit 0
