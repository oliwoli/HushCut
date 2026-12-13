#!/bin/bash
set -euo pipefail

INITIAL_CWD=$(pwd)
echo "Hook invoked with initial CWD: $INITIAL_CWD"

LAST_DIR_COMPONENT=$(basename "$INITIAL_CWD")
echo "Last directory component of CWD: $LAST_DIR_COMPONENT"

if [ "$LAST_DIR_COMPONENT" = "frontend" ]; then
    echo "Detected frontend context. Skipping Python backend build."
    exit 0
fi

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)
PROJECT_ROOT="$SCRIPT_DIR/../.."
BACKEND_DIR="$PROJECT_ROOT/python-backend"

echo "Changing working directory to backend root: $BACKEND_DIR"
cd "$BACKEND_DIR"

echo "Syncing Python environment via uv..."
uv sync --frozen

echo "Running PyInstaller in onedir mode..."
uv run pyinstaller --noconfirm --clean --distpath dist python_backend.spec

DIST_BACKEND_DIR="$BACKEND_DIR/dist/python_backend"
TARGET_WAILS_DIR="$PROJECT_ROOT/bin/python_backend"
LEGACY_WAILS_DIR="$PROJECT_ROOT/build/bin/python_backend"

echo "Copying PyInstaller output to Wails bin directories..."

mkdir -p "$(dirname "$TARGET_WAILS_DIR")"
rm -rf "$TARGET_WAILS_DIR"
cp -R "$DIST_BACKEND_DIR" "$TARGET_WAILS_DIR"
chmod +x "$TARGET_WAILS_DIR/python_backend"

mkdir -p "$(dirname "$LEGACY_WAILS_DIR")"
rm -rf "$LEGACY_WAILS_DIR"
cp -R "$DIST_BACKEND_DIR" "$LEGACY_WAILS_DIR"
chmod +x "$LEGACY_WAILS_DIR/python_backend"

# Copy to existing production macOS app bundles (intentionally skip HushCut.dev.app so dev runs .venv)
for app_bundle in "$PROJECT_ROOT/bin/HushCut.app" "$PROJECT_ROOT/build/bin/HushCut.app"; do
    if [ -d "$app_bundle" ]; then
        echo "Detected macOS app bundle at $app_bundle. Copying backend into Resources..."
        resources_dir="$app_bundle/Contents/Resources"
        mkdir -p "$resources_dir"
        rm -rf "$resources_dir/python_backend"
        cp -R "$DIST_BACKEND_DIR" "$resources_dir/python_backend"
        chmod +x "$resources_dir/python_backend/python_backend"
    fi
done

echo "Pre-build hook for Python backend completed successfully."
exit 0
