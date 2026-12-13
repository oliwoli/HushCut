# HushCut Architecture Migration Plan (Adopting Wormhole Improvements)

This document captures the phased plan for bringing architectural improvements from `lat/wormhole` into HushCut, preserving compatibility with both **DaVinci Resolve Studio (Python)** and **DaVinci Resolve Free (Lua)**.

---

## Phase 1 — PyInstaller `--onedir` + Dev `.venv` + Inside-Out Signing & NSIS Hardening (**Completed**)

*Lowest risk, immediate startup speedup, zero IPC protocol changes.*

### What Was Done
1. **Python packaging & dependency cleanup**
   - `python-backend/pyproject.toml` & `python-backend/uv.lock`: Removed unused runtime dependencies (`requests`, `urllib3`, `certifi`, `charset-normalizer`, `idna`, `setuptools`, `altgraph`, `packaging`) since `HushCut.py` uses Python stdlib only; moved `pyinstaller>=6.17.0` into `[dependency-groups] dev`.
   - `python-backend/python_backend.spec` & `.gitignore`: Switched from `--onefile` to `--onedir` (`exclude_binaries=True` + `COLLECT`), `upx=False`, `excludes=['tkinter', 'unittest']`, and tracked `python_backend.spec` in git.
   - `python-backend/python_backend.exe.manifest`: Added Windows `longPathAware` and `asInvoker` manifest.
2. **Taskfile & build scripts**
   - `Taskfile.yml` & `build/Taskfile.yml`: Added `build:python` (`common:build:python`) using `uv run pyinstaller --noconfirm --clean --distpath dist python_backend.spec` with `HUSHCUT_PYINSTALLER_CACHED=1` skip support.
   - `build/scripts/buildPythonBackend.sh` & `build/scripts/win_buildPythonBackend.ps1`: Updated to `uv sync --frozen` + `--onedir` spec build and directory copy (intentionally skipping `HushCut.dev.app` so dev runs `.venv`).
3. **Go backend discovery & dev `.venv` execution**
   - `app.go` (`resolvePythonBackend`, `resolvePythonBackendForOS`, `LaunchPythonBackend`): Resolves in precedence order:
     1. `HUSHCUT_PYTHON` env override
     2. Packaged `--onedir` (`python_backend/python_backend(.exe)`)
     3. Legacy `--onefile` fallback
     4. Dev mode (`python-backend/.venv/bin/python` or `.venv/Scripts/python.exe`, falling back to `python3`/`python`) running `python-backend/src/HushCut.py`
     5. Repo-relative built binary fallbacks
     Also forces `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` on the child process.
   - `app_test.go`: Added `TestResolvePythonBackend` covering all resolution paths across macOS and Windows.
4. **macOS inside-out signing, Windows NSIS & CI**
   - `build/darwin/sign-and-notarize.sh`: Signs all nested Mach-O binaries inside `Contents/Resources/` (including `python_backend/_internal/` libs/frameworks) inside-out before signing the main executable and `.app` bundle, plus DMG creation/signing and optional notarization/stapling.
   - `build/darwin/Taskfile.yml`: Wired `common:build:python` into `package`/`package:universal`, updated `create:app:bundle` for `--onedir`, removed `python_backend` copying from dev `run`, and added `darwin:release`.
   - `build/windows/installer/project.nsi`: Stops running `HushCut.exe` and `python_backend.exe` via `taskkill`, removes legacy `python_backend.exe` and old `python_backend/` dir, and installs `--onedir` via `File /r`.
   - `.github/workflows/build-release.yml`: Uses `astral-sh/setup-uv@v10.4.2`, caches `wails3` and PyInstaller output via `actions/cache@v6`, passes `ARG_PYTHON_BACKEND_DIR` on Windows, and runs `build/darwin/sign-and-notarize.sh --app-only` on macOS.

---

## Phase 2 — Direct NDJSON JSON-RPC 2.0 IPC (Python / Studio Mode)

*Replaces the Python HTTP server and Go `/ready`/`/msg` control-plane for Studio mode, while temporarily keeping `--python-port` intact so Lua Free mode stays unbroken until Phase 3.*

1. **Add `internal/ipc/` in Go**
   - Port Wormhole's `internal/ipc/client.go`, `hidewindow_*.go`, and `job_windows.go` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so Windows never orphans `python_backend.exe` if HushCut crashes).
   - Add a `NewStreamClient(r io.ReadCloser, w io.WriteCloser, opts Options)` constructor alongside `Start(opts)` so the exact same JSON-RPC client can later talk to Lua over a pipe/FIFO in Phase 3.

2. **Add stdio JSON-RPC server to Python**
   - Port Wormhole's `rpc.py` (`protect_stdio()` duplicating fd 1 for RPC and redirecting fd 1 → fd 2 so accidental `print()` calls or `fusionscript.so` output never corrupt JSON framing, plus `StdioRPCServer` and `notify()`).
   - Port Wormhole's Windows `fusionscript.dll` discovery and persistent `os.add_dll_directory()` handles from `connection.py`.
   - Wire `python-backend/src/HushCut.py` to serve JSON-RPC methods (plus `ping` and `shutdown`):
     - `resolve.sync` → exports OTIO and returns `{status, taskID, message, data, otioPath, shouldShowAlert, ...}` directly as the RPC result.
     - `resolve.makeFinalTimeline` → streams `task.update` notifications (`server.notify("task.update", {taskId, progress, message})`) during progress updates and returns the final `PythonCommandResponse` as the RPC result.
     - `resolve.setPlayhead` → returns `{ok: true/false}` directly.
     - `resolve.saveProject` → returns `{status, message}` directly.
   - Emit `backend.ready` notification on startup; remove Python's `HTTPServer`, `PythonCommandHandler`, stdin `AUTH_TOKEN` handshake, and `taskAck` round-trip.

3. **Wire Go (`app.go` + `httpserver.go`) to `ipc.Client`**
   - Add `ensureClient()` (automatically respawns Python if it crashed instead of leaving `pythonReady = false`) and process-level Resolve checks (`resolve_running_darwin.go` / `resolve_running_windows.go`).
   - Route `SyncWithDavinci`, `MakeFinalTimeline`, and `SetDavinciPlayhead` through `ipc.Client.Call(...)` when running in IPC mode, handling `task.update`, `toast`, `alert`, and `backend.ready` in `OnNotification`.
   - Simplify `shutdown` to `client.Close(ctx)` (graceful `"shutdown"` RPC → close stdin → Job Object guarantees kill).
   - Keep `httpserver.go`'s WebView media endpoints (`/`, `/render_clip`, `/logo`) for WAV byte-range serving.

4. **Verification**
   - Replace `python-backend/tests/test_http_command_server.py` with `test_rpc.py` (testing NDJSON framing, `protect_stdio`, progress notifications, and error alerts).
   - Add `internal/ipc/client_test.go` and update `httpserver_test.go` to test `MakeFinalTimeline` / `SyncWithDavinci` / `SetDavinciPlayhead` over an in-memory `io.Pipe` RPC client.

---

## Phase 3 — Direct NDJSON JSON-RPC 2.0 IPC for Lua (Resolve Free) & Deleting `lua-helper`

*Brings Lua onto the exact same JSON-RPC protocol, removing `davinci_lua_helper.exe`, `curl`, `payload.json`, and all remaining HTTP IPC code.*

1. **OS-isolated IPC channel between Lua and Go**
   - Avoid using the Wails GUI process's own `stdout` (macOS AppKit/WebKit and Linux GTK can occasionally write directly to fd 1 and corrupt JSON framing). Instead, pass dedicated IPC endpoints via CLI flags:
     - **macOS & Linux:** `HushCut.lua` creates two FIFOs in `TEMP_DIR` via `mkfifo` (`hushcut_req.fifo` and `hushcut_resp.fifo`), launches `HushCut --ipc-in=<resp.fifo> --ipc-out=<req.fifo> &`, and uses built-in Lua `io.open` (no Unix FFI needed).
     - **Windows:** Go creates a local Named Pipe (`\\.\pipe\hushcut-<id>`) when passed `--ipc-pipe=<name>`, and Lua connects using LuaJIT FFI `CreateFileW` + `ReadFile` + `WriteFile` (building directly on the Win32 FFI block already in `HushCut.lua`).
   - In `main.go`, when `--ipc-in`/`--ipc-out` or `--ipc-pipe` is passed, Go attaches `ipc.NewStreamClient(...)` instead of spawning `python_backend`. Everything above `ipc.Client` becomes shared between Studio and Free modes.

2. **Eliminate `lua-helper`, `curl`, and `payload.json` in `HushCut.lua`**
   - Replace `send_message_to_go` (`payload.json` + `curl`) with writing a single NDJSON line to the pipe + `:flush()`.
   - Replace the `lua-helper --port=...` loop with a JSON-RPC 2.0 NDJSON read loop handling `ping`, `shutdown`, `resolve.sync`, `resolve.makeFinalTimeline`, `resolve.setPlayhead`, and `resolve.saveProject`. When the user closes HushCut, the pipe hits EOF and Lua exits cleanly.
   - Replace the remaining `--lua-helper` UUID calls (`uuid`, `uuid_from_path`, `uuid_from_paths`, `generate_uuid_from_nested_clips`) with a ~50-line pure-LuaJIT MD5 + UUIDv3 helper using the `bit` library, matching Go's `uuid.NewMD5(uuid.Nil, ...)` byte-for-byte so existing `.wav` cache keys remain identical.

3. **Delete dead HTTP IPC & helper code**
   - Remove `lua-helper/`, `internal/luahelperlogic/`, `go.work`, `--lua-helper`/`--python-port` flags in `main.go`, `davinci_lua_helper.exe` from `build/windows/installer/project.nsi` & `.github/workflows/build-release.yml`, and `/ready`, `/msg`, `pendingTasks`, `ackTasks`, `registerWithPython` from `app.go` & `httpserver.go`.

4. **Verification**
   - Verify pure-LuaJIT MD5/UUIDv3 matches Go's `uuid.NewMD5(uuid.Nil, ...)` on known vectors (including Unicode paths).
   - Add an automated Go ↔ `luajit` IPC test using FIFOs with a stubbed `Resolve()` global.
   - Run `luajit -bl`, `luacheck`, `go test -race ./...`, and Python simulator tests.
   - Manual check in DaVinci Resolve Free: launch `HushCut.lua`, sync, scrub playhead, render final timeline with live progress, close window → verify clean Lua exit.

---

## Phase 4 — Follow-up Hardening (Optional Separate PRs)

- **Windows-safe session logging (`internal/applog`):** Replace `logging.go`'s `init()` + `io.MultiWriter(os.Stdout, logFile)` with Wormhole's file-first `applog.Init()` (`latest.log` written first, stderr errors ignored) so `-H windowsgui` builds never drop logs and tests do not overwrite user logs.
- **CI & Taskfile parity:** Add `go test -race ./...`, `lint:bindings`, `golangci-lint`, `govulncheck`, `ruff`, and a `windows-latest` Go test job to `.github/workflows/unit-tests.yml` and `Taskfile.yml`.
- **Incremental cleanup:** Split `HushCut.py` into focused modules behind `entry.py`, extract `internal/resolve` + typed Wails events (`application.RegisterEvent[T]`) + `BackendPort` seam in frontend, and optionally adopt a single `VERSION` file and GitHub-backed silent self-updates on macOS/Windows.
