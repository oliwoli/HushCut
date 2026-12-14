package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync"
	"testing"
	"time"
)

func TestMakeFinalTimeline_CleansUpPendingTaskAndEmitsFinished(t *testing.T) {
	a := NewApp()
	a.authToken = "test-token"
	a.pythonReady = true

	var mu sync.Mutex
	var events []string
	var finishedElapsed float64
	a.testEventHook = func(name string, data ...any) {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, name)
		if name == "finished" && len(data) > 0 {
			if m, ok := data[0].(map[string]interface{}); ok {
				if v, ok := m["elapsed"].(float64); ok {
					finishedElapsed = v
				}
			}
		}
	}

	// Mock Python HTTP server: sends Content-Length + 200 accepted immediately,
	// delivers taskAck and delayed taskResult via a.msgEndpoint on a goroutine.
	mux := http.NewServeMux()
	mux.HandleFunc("/command", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Command string                 `json:"command"`
			Params  map[string]interface{} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		taskID, _ := body.Params["taskId"].(string)

		respBytes := []byte(`{"status":"accepted"}`)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(respBytes)))
		w.WriteHeader(http.StatusOK)
		w.Write(respBytes)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}

		go func() {
			sendMsg := func(msgType string, payload interface{}) {
				raw, _ := json.Marshal(map[string]interface{}{
					"type":    msgType,
					"payload": payload,
				})
				req := httptest.NewRequest(http.MethodPost, "/msg?task_id="+taskID, bytes.NewReader(raw))
				rec := httptest.NewRecorder()
				a.msgEndpoint(rec, req)
			}
			sendMsg("taskAck", map[string]string{"message": "started"})
			time.Sleep(150 * time.Millisecond)
			sendMsg("taskResult", map[string]interface{}{
				"status":  "success",
				"taskID":  taskID,
				"message": "Edit successful!",
			})
		}()
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()
	parsed, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse url: %v", err)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		t.Fatalf("parse port: %v", err)
	}
	a.pythonCommandPort = port

	resp, err := a.MakeFinalTimeline(&ProjectDataPayload{
		Timeline: Timeline{Name: "TestTL", FPS: 25, ProjectFPS: 25},
	}, true)
	if err != nil {
		t.Fatalf("MakeFinalTimeline returned unexpected error: %v", err)
	}
	if resp == nil || resp.Status != "success" {
		t.Fatalf("expected status=success, got %+v", resp)
	}

	a.pendingMu.Lock()
	remaining := len(a.pendingTasks)
	a.pendingMu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected pendingTasks to be cleaned up, got %d remaining", remaining)
	}

	mu.Lock()
	defer mu.Unlock()
	if finishedElapsed <= 0.1 {
		t.Fatalf("expected finished elapsed > 0.1s, got %.4f", finishedElapsed)
	}
	hasShow, hasFinished, hasHide := false, false, false
	for _, ev := range events {
		switch ev {
		case "showFinalTimelineProgress":
			hasShow = true
		case "finished":
			hasFinished = true
		case "hideFinalTimelineProgress":
			hasHide = true
		}
	}
	if !hasShow || !hasFinished || hasHide {
		t.Fatalf("unexpected events %v", events)
	}
}

func TestMakeFinalTimeline_CommandErrorCleansPendingAndHidesProgress(t *testing.T) {
	a := NewApp()
	a.authToken = "test-token"
	a.pythonReady = true

	var mu sync.Mutex
	var events []string
	a.testEventHook = func(name string, data ...any) {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, name)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"status":"error","message":"bad request"}`, http.StatusBadRequest)
	}))
	defer srv.Close()
	parsed, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(parsed.Port())
	a.pythonCommandPort = port

	_, err := a.MakeFinalTimeline(&ProjectDataPayload{
		Timeline: Timeline{Name: "TestTL", FPS: 25, ProjectFPS: 25},
	}, true)
	if err == nil {
		t.Fatal("expected error from MakeFinalTimeline on HTTP 400, got nil")
	}

	a.pendingMu.Lock()
	remaining := len(a.pendingTasks)
	a.pendingMu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected pendingTasks to be cleaned up on error, got %d remaining", remaining)
	}

	mu.Lock()
	defer mu.Unlock()
	hasFinished, hasHide := false, false
	for _, ev := range events {
		if ev == "finished" {
			hasFinished = true
		}
		if ev == "hideFinalTimelineProgress" {
			hasHide = true
		}
	}
	if hasFinished {
		t.Fatalf("expected no finished event on error, got %v", events)
	}
	if !hasHide {
		t.Fatalf("expected hideFinalTimelineProgress event on error, got %v", events)
	}
}
