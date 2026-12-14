package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseWhereOutput(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		want    string
		wantErr bool
	}{
		{
			name:  "single result no spaces",
			input: "C:\\ffmpeg\\bin\\ffmpeg.exe\r\n",
			want:  "C:\\ffmpeg\\bin\\ffmpeg.exe",
		},
		{
			name:  "single result with spaces",
			input: "C:\\Users\\John Doe\\ffmpeg\\bin\\ffmpeg.exe\r\n",
			want:  "C:\\Users\\John Doe\\ffmpeg\\bin\\ffmpeg.exe",
		},
		{
			name:  "multiple results, choose first",
			input: "C:\\Path1\\ffmpeg.exe\r\nC:\\Path2\\ffmpeg.exe\r\n",
			want:  "C:\\Path1\\ffmpeg.exe",
		},
		{
			name:  "multiple results with spaces, choose first",
			input: "C:\\Path1 Space\\ffmpeg.exe\r\nC:\\Path2 Space\\ffmpeg.exe\r\n",
			want:  "C:\\Path1 Space\\ffmpeg.exe",
		},
		{
			name:    "empty output gives error",
			input:   "\r\n",
			wantErr: true,
		},
		{
			name:  "mixed line endings",
			input: "C:\\Path1\\ffmpeg.exe\nC:\\Path2\\ffmpeg.exe\r\n",
			want:  "C:\\Path1\\ffmpeg.exe",
		},
		{
			name:  "leading whitespace",
			input: "   C:\\ffmpeg\\bin\\ffmpeg.exe\r\n",
			want:  "C:\\ffmpeg\\bin\\ffmpeg.exe",
		},
		{
			name:  "trailing whitespace",
			input: "C:\\ffmpeg\\bin\\ffmpeg.exe    \r\n",
			want:  "C:\\ffmpeg\\bin\\ffmpeg.exe",
		},
		{
			name:  "ignore non-path lines",
			input: "INFO: Something weird\r\nC:\\ffmpeg\\bin\\ffmpeg.exe\r\n",
			want:  "C:\\ffmpeg\\bin\\ffmpeg.exe",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseWhereOutput(tt.input)
			if (err != nil) != tt.wantErr {
				t.Fatalf("unexpected error state: %v", err)
			}
			if got != tt.want {
				t.Fatalf("got %q want %q", got, tt.want)
			}
		})
	}
}

func TestResolveAudioStreamAndChannel(t *testing.T) {
	tests := []struct {
		name              string
		channelIndex      int
		audioStreams      []AudioStream
		wantStreamIndex   int
		wantChannelStream int
		wantErr           bool
	}{
		{
			name:         "4 mono streams - channel 0",
			channelIndex: 0,
			audioStreams: []AudioStream{
				{FFmpegIndex: 1, Channels: 1},
				{FFmpegIndex: 2, Channels: 1},
				{FFmpegIndex: 3, Channels: 1},
				{FFmpegIndex: 4, Channels: 1},
			},
			wantStreamIndex:   0,
			wantChannelStream: 0,
		},
		{
			name:         "4 mono streams - channel 1",
			channelIndex: 1,
			audioStreams: []AudioStream{
				{FFmpegIndex: 1, Channels: 1},
				{FFmpegIndex: 2, Channels: 1},
				{FFmpegIndex: 3, Channels: 1},
				{FFmpegIndex: 4, Channels: 1},
			},
			wantStreamIndex:   1,
			wantChannelStream: 0,
		},
		{
			name:         "4 mono streams - channel 2",
			channelIndex: 2,
			audioStreams: []AudioStream{
				{FFmpegIndex: 1, Channels: 1},
				{FFmpegIndex: 2, Channels: 1},
				{FFmpegIndex: 3, Channels: 1},
				{FFmpegIndex: 4, Channels: 1},
			},
			wantStreamIndex:   2,
			wantChannelStream: 0,
		},
		{
			name:         "4 mono streams - channel 3",
			channelIndex: 3,
			audioStreams: []AudioStream{
				{FFmpegIndex: 1, Channels: 1},
				{FFmpegIndex: 2, Channels: 1},
				{FFmpegIndex: 3, Channels: 1},
				{FFmpegIndex: 4, Channels: 1},
			},
			wantStreamIndex:   3,
			wantChannelStream: 0,
		},
		{
			name:         "4 mono streams - out of bounds",
			channelIndex: 4,
			audioStreams: []AudioStream{
				{FFmpegIndex: 1, Channels: 1},
				{FFmpegIndex: 2, Channels: 1},
				{FFmpegIndex: 3, Channels: 1},
				{FFmpegIndex: 4, Channels: 1},
			},
			wantErr: true,
		},
		{
			name:         "single quad stream - channel 2",
			channelIndex: 2,
			audioStreams: []AudioStream{
				{FFmpegIndex: 1, Channels: 4},
			},
			wantStreamIndex:   0,
			wantChannelStream: 2,
		},
		{
			name:         "dual stereo streams - channel 3",
			channelIndex: 3,
			audioStreams: []AudioStream{
				{FFmpegIndex: 1, Channels: 2},
				{FFmpegIndex: 2, Channels: 2},
			},
			wantStreamIndex:   1,
			wantChannelStream: 1,
		},
		{
			name:         "empty streams list",
			channelIndex: 0,
			audioStreams: []AudioStream{},
			wantErr:      true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			gotStream, gotChan, err := resolveAudioStreamAndChannel(tt.channelIndex, tt.audioStreams)
			if (err != nil) != tt.wantErr {
				t.Fatalf("unexpected error state: %v, wantErr: %v", err, tt.wantErr)
			}
			if !tt.wantErr {
				if gotStream != tt.wantStreamIndex {
					t.Errorf("got streamIndex %d, want %d", gotStream, tt.wantStreamIndex)
				}
				if gotChan != tt.wantChannelStream {
					t.Errorf("got channelInStream %d, want %d", gotChan, tt.wantChannelStream)
				}
			}
		})
	}
}

func TestStandardizeAudioToWav_MissingFile(t *testing.T) {
	a := NewApp()
	a.ctx = context.Background()
	a.tmpPath = t.TempDir()
	a.ffmpegStatus = StatusReady

	missingInput := filepath.Join(t.TempDir(), "does_not_exist.mp4")
	outputWav := filepath.Join(a.tmpPath, "out.wav")

	err := a.StandardizeAudioToWav(missingInput, outputWav, &SourceChannel{StreamIndex: 1, ChannelIndex: 0})
	if err == nil {
		t.Fatal("expected error for missing input file, got nil")
	}
	if !strings.Contains(err.Error(), "missing or offline") {
		t.Fatalf("expected error containing %q, got %v", "missing or offline", err)
	}
	if _, loaded := a.progressTracker.Load(outputWav); loaded {
		t.Fatalf("expected progressTracker entry for %s to be cleaned up", outputWav)
	}
}

func writeTestFile(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte("stub"), 0o755); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestResolvePythonBackend(t *testing.T) {
	t.Run("HUSHCUT_PYTHON override", func(t *testing.T) {
		root := t.TempDir()
		scriptPath := filepath.Join(root, "python-backend", "src", "HushCut.py")
		writeTestFile(t, scriptPath)

		// Even if a packaged binary exists, env override takes precedence.
		resourcesDir := filepath.Join(root, "Resources")
		writeTestFile(t, filepath.Join(resourcesDir, "python_backend", "python_backend"))

		spec, err := resolvePythonBackendForOS("darwin", resourcesDir, filepath.Join(root, "MacOS", "HushCut"), root, "/custom/python3")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if spec.Command != "/custom/python3" {
			t.Fatalf("got command %q, want %q", spec.Command, "/custom/python3")
		}
		if len(spec.PrefixArgs) != 1 || spec.PrefixArgs[0] != scriptPath {
			t.Fatalf("got prefix args %v, want [%q]", spec.PrefixArgs, scriptPath)
		}
		if spec.Dir != filepath.Join(root, "python-backend") {
			t.Fatalf("got dir %q, want %q", spec.Dir, filepath.Join(root, "python-backend"))
		}
	})

	t.Run("prefers packaged onedir over venv", func(t *testing.T) {
		root := t.TempDir()
		resourcesDir := filepath.Join(root, "Resources")
		onedirBin := filepath.Join(resourcesDir, "python_backend", "python_backend")
		writeTestFile(t, onedirBin)
		writeTestFile(t, filepath.Join(root, "python-backend", "src", "HushCut.py"))
		writeTestFile(t, filepath.Join(root, "python-backend", ".venv", "bin", "python"))

		spec, err := resolvePythonBackendForOS("darwin", resourcesDir, filepath.Join(root, "MacOS", "HushCut"), root, "")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if spec.Command != onedirBin {
			t.Fatalf("got command %q, want %q", spec.Command, onedirBin)
		}
		if len(spec.PrefixArgs) != 0 {
			t.Fatalf("expected no prefix args for packaged binary, got %v", spec.PrefixArgs)
		}
	})

	t.Run("legacy onefile layout fallback", func(t *testing.T) {
		root := t.TempDir()
		resourcesDir := filepath.Join(root, "Resources")
		onefileBin := filepath.Join(resourcesDir, "python_backend")
		writeTestFile(t, onefileBin)

		spec, err := resolvePythonBackendForOS("darwin", resourcesDir, filepath.Join(root, "MacOS", "HushCut"), root, "")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if spec.Command != onefileBin {
			t.Fatalf("got command %q, want %q", spec.Command, onefileBin)
		}
	})

	t.Run("dev mode uses venv unix", func(t *testing.T) {
		root := t.TempDir()
		scriptPath := filepath.Join(root, "python-backend", "src", "HushCut.py")
		venvPy := filepath.Join(root, "python-backend", ".venv", "bin", "python")
		writeTestFile(t, scriptPath)
		writeTestFile(t, venvPy)

		nestedCwd := filepath.Join(root, "bin", "HushCut.dev.app", "Contents", "MacOS")
		if err := os.MkdirAll(nestedCwd, 0o755); err != nil {
			t.Fatal(err)
		}

		spec, err := resolvePythonBackendForOS("darwin", filepath.Join(root, "empty-res"), filepath.Join(nestedCwd, "HushCut"), nestedCwd, "")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if spec.Command != venvPy {
			t.Fatalf("got command %q, want %q", spec.Command, venvPy)
		}
		if len(spec.PrefixArgs) != 1 || spec.PrefixArgs[0] != scriptPath {
			t.Fatalf("got prefix args %v, want [%q]", spec.PrefixArgs, scriptPath)
		}
	})

	t.Run("dev mode uses venv windows", func(t *testing.T) {
		root := t.TempDir()
		scriptPath := filepath.Join(root, "python-backend", "src", "HushCut.py")
		venvPy := filepath.Join(root, "python-backend", ".venv", "Scripts", "python.exe")
		writeTestFile(t, scriptPath)
		writeTestFile(t, venvPy)

		spec, err := resolvePythonBackendForOS("windows", filepath.Join(root, "empty-res"), filepath.Join(root, "HushCut.exe"), root, "")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if spec.Command != venvPy {
			t.Fatalf("got command %q, want %q", spec.Command, venvPy)
		}
		if len(spec.PrefixArgs) != 1 || spec.PrefixArgs[0] != scriptPath {
			t.Fatalf("got prefix args %v, want [%q]", spec.PrefixArgs, scriptPath)
		}
	})

	t.Run("error when nothing exists", func(t *testing.T) {
		root := t.TempDir()
		_, err := resolvePythonBackendForOS("darwin", filepath.Join(root, "res"), filepath.Join(root, "HushCut"), root, "")
		if err == nil {
			t.Fatal("expected error when no backend exists, got nil")
		}
	})
}
