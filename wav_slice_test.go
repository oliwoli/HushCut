package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func buildTestPCMWav(sampleRate uint32, numChannels uint16, numFrames int, extraChunks ...struct {
	id   string
	data []byte
}) ([]byte, []byte) {
	blockAlign := numChannels * 2
	pcm := make([]byte, numFrames*int(blockAlign))
	for frame := 0; frame < numFrames; frame++ {
		for ch := 0; ch < int(numChannels); ch++ {
			sample := int16((frame*17 + ch*1000) % 30000)
			off := (frame*int(numChannels) + ch) * 2
			binary.LittleEndian.PutUint16(pcm[off:off+2], uint16(sample))
		}
	}

	var buf bytes.Buffer
	buf.WriteString("RIFF")
	buf.Write([]byte{0, 0, 0, 0}) // placeholder for RIFF size
	buf.WriteString("WAVE")

	// fmt chunk
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1)) // PCM
	_ = binary.Write(&buf, binary.LittleEndian, numChannels)
	_ = binary.Write(&buf, binary.LittleEndian, sampleRate)
	_ = binary.Write(&buf, binary.LittleEndian, sampleRate*uint32(blockAlign))
	_ = binary.Write(&buf, binary.LittleEndian, blockAlign)
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))

	for _, c := range extraChunks {
		buf.WriteString(c.id)
		_ = binary.Write(&buf, binary.LittleEndian, uint32(len(c.data)))
		buf.Write(c.data)
		if len(c.data)%2 == 1 {
			buf.WriteByte(0)
		}
	}

	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(len(pcm)))
	buf.Write(pcm)
	if len(pcm)%2 == 1 {
		buf.WriteByte(0)
	}

	out := buf.Bytes()
	binary.LittleEndian.PutUint32(out[4:8], uint32(len(out)-8))
	return out, pcm
}

func writeTempWav(t *testing.T, dir, name string, data []byte) (string, int64) {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, data, 0644); err != nil {
		t.Fatalf("write temp wav %s: %v", p, err)
	}
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatalf("stat temp wav %s: %v", p, err)
	}
	return p, fi.Size()
}

func TestWavSliceReadSeeker_SlicesAndChunks(t *testing.T) {
	dir := t.TempDir()
	// 1000 Hz mono 16-bit PCM, 1000 frames (1.0 second) with odd-sized JUNK & LIST chunks
	wavBytes, pcm := buildTestPCMWav(1000, 1, 1000,
		struct {
			id   string
			data []byte
		}{id: "JUNK", data: []byte{1, 2, 3}}, // odd length 3 -> padded to 4
		struct {
			id   string
			data []byte
		}{id: "LIST", data: []byte("INFOtest")},
	)
	wavPath, size := writeTempWav(t, dir, "sample.wav", wavBytes)

	f, err := os.Open(wavPath)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer f.Close()

	// 1) Mid-clip slice [0.25s, 0.75s) -> frames 250..750 (500 frames = 1000 bytes)
	rs, err := newWavSliceReadSeeker(f, size, 0.25, 0.75)
	if err != nil {
		t.Fatalf("newWavSliceReadSeeker mid: %v", err)
	}
	got, err := io.ReadAll(rs)
	if err != nil {
		t.Fatalf("ReadAll mid: %v", err)
	}
	expectedPCM := pcm[250*2 : 750*2]
	if len(got) != wavHeaderSize+len(expectedPCM) {
		t.Fatalf("expected length %d, got %d", wavHeaderSize+len(expectedPCM), len(got))
	}
	if string(got[0:4]) != "RIFF" || string(got[8:12]) != "WAVE" || string(got[36:40]) != "data" {
		t.Fatalf("invalid header magic in sliced output")
	}
	if gotDataSize := binary.LittleEndian.Uint32(got[40:44]); gotDataSize != uint32(len(expectedPCM)) {
		t.Fatalf("expected data chunk size %d, got %d", len(expectedPCM), gotDataSize)
	}
	if gotRiffSize := binary.LittleEndian.Uint32(got[4:8]); gotRiffSize != uint32(36+len(expectedPCM)) {
		t.Fatalf("expected RIFF size %d, got %d", 36+len(expectedPCM), gotRiffSize)
	}
	if !bytes.Equal(got[wavHeaderSize:], expectedPCM) {
		t.Fatalf("sliced PCM data mismatch")
	}

	// 2) Seek boundary tests across header/PCM split
	if pos, err := rs.Seek(0, io.SeekEnd); err != nil || pos != int64(len(got)) {
		t.Fatalf("SeekEnd got (%d, %v), want (%d, nil)", pos, err, len(got))
	}
	if pos, err := rs.Seek(-100, io.SeekCurrent); err != nil || pos != int64(len(got)-100) {
		t.Fatalf("SeekCurrent got (%d, %v), want (%d, nil)", pos, err, len(got)-100)
	}
	if _, err := rs.Seek(-1, io.SeekStart); err == nil {
		t.Fatal("expected error for negative seek position")
	}
	if pos, err := rs.Seek(40, io.SeekStart); err != nil || pos != 40 {
		t.Fatalf("SeekStart(40) got (%d, %v)", pos, err)
	}
	crossBuf := make([]byte, 12) // 4 bytes from header (40..43) + 8 bytes from PCM (44..51)
	if _, err := io.ReadFull(rs, crossBuf); err != nil {
		t.Fatalf("ReadFull across boundary: %v", err)
	}
	if !bytes.Equal(crossBuf, got[40:52]) {
		t.Fatalf("cross-boundary read mismatch: got %v, want %v", crossBuf, got[40:52])
	}

	// 3) endSeconds past EOF clamps cleanly to totalFrames
	rsClamp, err := newWavSliceReadSeeker(f, size, 0.8, 5.0)
	if err != nil {
		t.Fatalf("newWavSliceReadSeeker clamp: %v", err)
	}
	clampBytes, err := io.ReadAll(rsClamp)
	if err != nil {
		t.Fatalf("ReadAll clamp: %v", err)
	}
	if !bytes.Equal(clampBytes[wavHeaderSize:], pcm[800*2:]) {
		t.Fatalf("clamped end PCM mismatch")
	}

	// 4) startSeconds past EOF yields valid 44-byte empty WAV
	rsEmpty, err := newWavSliceReadSeeker(f, size, 2.0, 3.0)
	if err != nil {
		t.Fatalf("newWavSliceReadSeeker empty: %v", err)
	}
	emptyBytes, err := io.ReadAll(rsEmpty)
	if err != nil {
		t.Fatalf("ReadAll empty: %v", err)
	}
	if len(emptyBytes) != wavHeaderSize {
		t.Fatalf("expected 44-byte empty WAV, got %d bytes", len(emptyBytes))
	}
	if binary.LittleEndian.Uint32(emptyBytes[40:44]) != 0 {
		t.Fatalf("expected 0 data size for empty WAV")
	}
}

func TestWavSliceReadSeeker_RejectsNonPCM(t *testing.T) {
	dir := t.TempDir()
	wavBytes, _ := buildTestPCMWav(1000, 1, 100)
	// Mutate AudioFormat at byte 20..22 from 1 (PCM) to 6 (A-law)
	binary.LittleEndian.PutUint16(wavBytes[20:22], 6)
	wavPath, size := writeTempWav(t, dir, "alaw.wav", wavBytes)

	f, err := os.Open(wavPath)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer f.Close()

	if _, err := newWavSliceReadSeeker(f, size, 0, 0.05); err == nil {
		t.Fatal("expected error for non-PCM WAV format 6, got nil")
	}
}

func TestHandleRenderClip_ZeroCopyAndRangeCaching(t *testing.T) {
	dir := t.TempDir()
	wavBytes, pcm := buildTestPCMWav(1000, 1, 1000)
	writeTempWav(t, dir, "clip.wav", wavBytes)

	a := NewApp()
	a.tmpPath = dir
	// Leave ffmpegBinaryPath empty so any accidental FFmpeg fallback fails immediately
	a.ffmpegBinaryPath = ""

	targetURL := "/render_clip?file=clip.wav&start=0.1&end=0.6"
	expectedPCM := pcm[100*2 : 600*2]
	expectedTotalLen := wavHeaderSize + len(expectedPCM)

	// 1) Full GET -> 200 OK, WAV bytes, ETag, Cache-Control, Accept-Ranges
	req := httptest.NewRequest(http.MethodGet, targetURL, nil)
	rec := httptest.NewRecorder()
	a.handleRenderClip(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Accept-Ranges") != "bytes" {
		t.Fatalf("Accept-Ranges = %q, want bytes", rec.Header().Get("Accept-Ranges"))
	}
	etag := rec.Header().Get("ETag")
	if etag == "" {
		t.Fatal("expected non-empty ETag header")
	}
	if cc := rec.Header().Get("Cache-Control"); cc == "" {
		t.Fatal("expected non-empty Cache-Control header")
	}
	if lastMod := rec.Header().Get("Last-Modified"); lastMod == "" {
		t.Fatal("expected non-empty Last-Modified header")
	}
	body := rec.Body.Bytes()
	if len(body) != expectedTotalLen {
		t.Fatalf("GET body len = %d, want %d", len(body), expectedTotalLen)
	}
	if !bytes.Equal(body[wavHeaderSize:], expectedPCM) {
		t.Fatal("GET PCM payload mismatch")
	}

	// 2) Range: bytes=0-1 -> 206 Partial Content "RI"
	reqRangeHdr := httptest.NewRequest(http.MethodGet, targetURL, nil)
	reqRangeHdr.Header.Set("Range", "bytes=0-1")
	recRangeHdr := httptest.NewRecorder()
	a.handleRenderClip(recRangeHdr, reqRangeHdr)

	if recRangeHdr.Code != http.StatusPartialContent {
		t.Fatalf("Range header status = %d, want 206", recRangeHdr.Code)
	}
	wantCR := "bytes 0-1/" + strconv.Itoa(expectedTotalLen)
	if gotCR := recRangeHdr.Header().Get("Content-Range"); gotCR != wantCR {
		t.Fatalf("Content-Range = %q, want %q", gotCR, wantCR)
	}
	if recRangeHdr.Body.String() != "RI" {
		t.Fatalf("Range 0-1 body = %q, want RI", recRangeHdr.Body.String())
	}

	// 3) Range: bytes=44-143 with If-Range: <etag> -> 206 Partial Content with PCM bytes
	reqRangePCM := httptest.NewRequest(http.MethodGet, targetURL, nil)
	reqRangePCM.Header.Set("Range", "bytes=44-143")
	reqRangePCM.Header.Set("If-Range", etag)
	recRangePCM := httptest.NewRecorder()
	a.handleRenderClip(recRangePCM, reqRangePCM)

	if recRangePCM.Code != http.StatusPartialContent {
		t.Fatalf("Range PCM status = %d, want 206", recRangePCM.Code)
	}
	if !bytes.Equal(recRangePCM.Body.Bytes(), expectedPCM[0:100]) {
		t.Fatal("Range PCM bytes 44-143 mismatch")
	}

	// 4) If-None-Match: <etag> -> 304 Not Modified
	req304 := httptest.NewRequest(http.MethodGet, targetURL, nil)
	req304.Header.Set("If-None-Match", etag)
	rec304 := httptest.NewRecorder()
	a.handleRenderClip(rec304, req304)

	if rec304.Code != http.StatusNotModified {
		t.Fatalf("If-None-Match status = %d, want 304", rec304.Code)
	}

	// 5) HEAD -> 200 OK, Content-Length matches, empty body
	reqHead := httptest.NewRequest(http.MethodHead, targetURL, nil)
	recHead := httptest.NewRecorder()
	a.handleRenderClip(recHead, reqHead)

	if recHead.Code != http.StatusOK {
		t.Fatalf("HEAD status = %d, want 200", recHead.Code)
	}
	if gotCL := recHead.Header().Get("Content-Length"); gotCL != strconv.Itoa(expectedTotalLen) {
		t.Fatalf("HEAD Content-Length = %q, want %d", gotCL, expectedTotalLen)
	}
	if recHead.Body.Len() != 0 {
		t.Fatalf("HEAD body should be empty, got %d bytes", recHead.Body.Len())
	}
}

func TestCommonMiddleware_CORSLocalAndWailsOrigins(t *testing.T) {
	dir := t.TempDir()
	wavBytes, _ := buildTestPCMWav(1000, 1, 200)
	writeTempWav(t, dir, "clip.wav", wavBytes)

	a := NewApp()
	a.tmpPath = dir
	a.authToken = "test-cors-token"

	handler := a.commonMiddleware(http.HandlerFunc(a.handleRenderClip), true)
	targetURL := "/render_clip?file=clip.wav&start=0&end=0.1&token=test-cors-token"

	for _, origin := range []string{"wails://wails.localhost", "http://localhost:9245", "https://wails.localhost"} {
		// Preflight OPTIONS
		optReq := httptest.NewRequest(http.MethodOptions, targetURL, nil)
		optReq.Header.Set("Origin", origin)
		optRec := httptest.NewRecorder()
		handler.ServeHTTP(optRec, optReq)
		if optRec.Code != http.StatusOK {
			t.Fatalf("OPTIONS origin=%s status=%d, want 200", origin, optRec.Code)
		}
		if got := optRec.Header().Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("OPTIONS origin=%s Access-Control-Allow-Origin=%q, want %q", origin, got, origin)
		}

		// GET /render_clip
		getReq := httptest.NewRequest(http.MethodGet, targetURL, nil)
		getReq.Header.Set("Origin", origin)
		getRec := httptest.NewRecorder()
		handler.ServeHTTP(getRec, getReq)
		if getRec.Code != http.StatusOK {
			t.Fatalf("GET origin=%s status=%d, want 200", origin, getRec.Code)
		}
		if got := getRec.Header().Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("GET origin=%s Access-Control-Allow-Origin=%q, want %q", origin, got, origin)
		}
		expose := getRec.Header().Get("Access-Control-Expose-Headers")
		if expose == "" {
			t.Fatalf("GET origin=%s missing Access-Control-Expose-Headers", origin)
		}
	}

	// External origin must NOT be reflected
	evilReq := httptest.NewRequest(http.MethodGet, targetURL, nil)
	evilReq.Header.Set("Origin", "https://evil.example")
	evilRec := httptest.NewRecorder()
	handler.ServeHTTP(evilRec, evilReq)
	if got := evilRec.Header().Get("Access-Control-Allow-Origin"); got == "https://evil.example" {
		t.Fatalf("external origin must not be reflected, got %q", got)
	}
}
