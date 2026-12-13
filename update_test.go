package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestIsNewerVersion(t *testing.T) {
	tests := []struct {
		current string
		latest  string
		want    bool
	}{
		// Basic upgrades
		{"v0.3.4", "v0.4.0", true},
		{"0.3.4", "0.4.0", true},
		{"v0.4.0", "v0.4.1", true},
		{"v0.4.0", "v1.0.0", true},

		// Same version
		{"v0.4.0", "v0.4.0", false},
		{"0.4.0", "v0.4.0", false},
		{"v0.4.0", "0.4.0", false},

		// Current is newer
		{"v0.4.1", "v0.4.0", false},
		{"v1.0.0", "v0.9.9", false},

		// Prerelease comparisons
		{"v0.4.0-beta.1", "v0.4.0", true},        // Stable is newer than its prerelease
		{"v0.4.0", "v0.4.0-beta.1", false},       // Prerelease is not newer than stable
		{"v0.4.0-alpha.1", "v0.4.0-beta.1", true}, // Newer prerelease
		{"v0.4.0-beta.2", "v0.4.0-beta.1", false},
		{"v0.4.0-beta.1", "v0.4.1-beta.1", true}, // Higher patch version prerelease
	}

	for _, tt := range tests {
		t.Run(tt.current+"_vs_"+tt.latest, func(t *testing.T) {
			got := isNewerVersion(tt.current, tt.latest)
			if got != tt.want {
				t.Errorf("isNewerVersion(%q, %q) = %v; want %v", tt.current, tt.latest, got, tt.want)
			}
		})
	}
}

func TestCheckForUpdateFromURL_NewRelease(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name": "v1.2.0",
			"html_url": "https://github.com/oliwoli/HushCut/releases/tag/v1.2.0",
			"body":     "Release notes",
			"assets": []map[string]any{
				{
					"browser_download_url": "https://example.com/HushCut.dmg",
					"name":                 "HushCut.dmg",
					"size":                 1234,
					"content_type":         "application/octet-stream",
				},
			},
		})
	}))
	defer srv.Close()

	app := NewApp()
	var eventsMu sync.Mutex
	var emittedEvents []string
	app.testEventHook = func(name string, data ...any) {
		eventsMu.Lock()
		emittedEvents = append(emittedEvents, name)
		eventsMu.Unlock()
	}

	app.checkForUpdateFromURL(context.Background(), "v1.0.0", srv.URL, srv.Client())

	info := app.GetUpdateInfo()
	if info == nil {
		t.Fatal("expected GetUpdateInfo() to return non-nil UpdateResponseV1")
	}
	if info.LatestVersion != "v1.2.0" {
		t.Fatalf("got LatestVersion %q, want %q", info.LatestVersion, "v1.2.0")
	}

	eventsMu.Lock()
	defer eventsMu.Unlock()
	if len(emittedEvents) != 2 || emittedEvents[0] != "updateAvailable" || emittedEvents[1] != "updateAvailable" {
		t.Fatalf("expected two updateAvailable events (from check and GetUpdateInfo), got %v", emittedEvents)
	}
}

func TestCheckForUpdateFromURL_OfflineFailsFast(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	url := srv.URL
	srv.Close()

	app := NewApp()
	var emitted []string
	app.testEventHook = func(name string, data ...any) {
		emitted = append(emitted, name)
	}

	start := time.Now()
	app.checkForUpdateFromURL(context.Background(), "v1.0.0", url, &http.Client{Timeout: 5 * time.Second})
	elapsed := time.Since(start)

	if elapsed >= time.Second {
		t.Fatalf("expected unreachable update check to fail fast (<1s), took %v", elapsed)
	}
	if info := app.GetUpdateInfo(); info != nil {
		t.Fatalf("expected GetUpdateInfo() to return nil, got %+v", info)
	}
	if len(emitted) != 0 {
		t.Fatalf("expected no emitted events when offline/nil, got %v", emitted)
	}
}

func TestCheckForUpdateFromURL_ContextCancellation(t *testing.T) {
	releaseHandler := make(chan struct{})
	defer close(releaseHandler)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-releaseHandler:
		}
	}))
	defer srv.Close()

	app := NewApp()
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(50 * time.Millisecond)
		cancel()
	}()

	start := time.Now()
	app.checkForUpdateFromURL(ctx, "v1.0.0", srv.URL, &http.Client{Timeout: 5 * time.Second})
	elapsed := time.Since(start)

	if elapsed >= time.Second {
		t.Fatalf("expected cancelled context to abort update check promptly (<1s), took %v", elapsed)
	}
}

func TestCheckForUpdateFromURL_ConcurrentAccess(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tag_name": "v2.0.0",
			"html_url": "https://github.com/oliwoli/HushCut/releases/tag/v2.0.0",
			"body":     "Notes",
		})
	}))
	defer srv.Close()

	app := NewApp()
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			app.checkForUpdateFromURL(context.Background(), "v1.0.0", srv.URL, srv.Client())
		}()
		go func() {
			defer wg.Done()
			_ = app.GetUpdateInfo()
		}()
	}
	wg.Wait()
}
