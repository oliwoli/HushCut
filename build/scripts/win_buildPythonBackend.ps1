# Stop script execution on any error, similar to `set -e` in Bash.
$ErrorActionPreference = "Stop"

$InitialCWD = Get-Location
Write-Host "Hook invoked with initial CWD: $($InitialCWD.Path)"

# Get the last component of the directory path.
$LastDirComponent = (Split-Path $InitialCWD.Path -Leaf)
Write-Host "Last directory component of CWD: $LastDirComponent"

# If we are in the 'frontend' directory, skip the backend build.
if ($LastDirComponent -eq "frontend") {
    Write-Host "Detected frontend context (CWD's last component is 'frontend'). Skipping Python backend build steps."
    exit 0
}

Write-Host "Not a frontend context. Proceeding with Python backend build."

$ScriptDir = $PSScriptRoot
$ProjectRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path
$BackendDir = Join-Path $ProjectRoot "python-backend"

Write-Host "Changing working directory to project root: $ProjectRoot"
Set-Location $ProjectRoot

try {
    Write-Host "Syncing Python environment via uv..."
    uv --directory "$BackendDir" sync --frozen

    Write-Host "Running PyInstaller in onedir mode..."
    uv --directory "$BackendDir" run pyinstaller --noconfirm --clean --distpath dist python_backend.spec

    $DistBackendDir = Join-Path $BackendDir "dist\python_backend"

    foreach ($TargetDir in @("bin\python_backend", "build\bin\python_backend")) {
        $FullTarget = Join-Path $ProjectRoot $TargetDir
        $ParentDir = Split-Path $FullTarget -Parent
        if (-not (Test-Path $ParentDir)) {
            New-Item -ItemType Directory -Path $ParentDir -Force | Out-Null
        }
        if (Test-Path $FullTarget) {
            Write-Host "Removing existing target: $FullTarget"
            Remove-Item -Path $FullTarget -Recurse -Force
        }
        Write-Host "Copying PyInstaller output to $FullTarget..."
        Copy-Item -Path $DistBackendDir -Destination $FullTarget -Recurse -Force
    }

    Write-Host "Pre-build hook for Python backend completed successfully."
} catch {
    Write-Error "An error occurred during the build process: $_"
    exit 1
}

exit 0
