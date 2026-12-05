package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

func e2eStart(t *testing.T, base string, body map[string]any) (int, map[string]any) {
	t.Helper()
	b, _ := json.Marshal(body)
	res, err := http.Post(base+"/api/upload/encrypted", "application/json", bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

func e2ePut(t *testing.T, base, sid string, n int, off int, data []byte) (int, map[string]any) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPut, fmt.Sprintf("%s/api/upload/encrypted/%s/%d?offset=%d", base, sid, n, off), bytes.NewReader(data))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

func e2eFinish(t *testing.T, base, sid string) (int, map[string]any) {
	t.Helper()
	res, err := http.Post(base+"/api/upload/encrypted/"+sid+"/finish", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

const testStride = e2eMinStride

func TestE2EUploadRoundTrip(t *testing.T) {
	srv := newTestServer(t, t.TempDir(), testConfig())
	// Three chunks: header + one stride, one stride, then a short tail.
	c0 := bytes.Repeat([]byte("a"), e2eHeader+testStride)
	c1 := bytes.Repeat([]byte("b"), testStride)
	c2 := []byte("tail-bytes")
	total := len(c0) + len(c1) + len(c2)
	off1, off2 := len(c0), len(c0)+len(c1)

	code, start := e2eStart(t, srv.URL, map[string]any{"name": "secret.pdf", "size": total, "stride": testStride, "note": "hi"})
	if code != http.StatusCreated || start["chunks"].(float64) != 3 {
		t.Fatalf("start: %d %v", code, start)
	}
	sid := start["session"].(string)

	// Chunks may arrive out of order.
	if code, out := e2ePut(t, srv.URL, sid, 2, off2, c2); code != http.StatusOK {
		t.Fatalf("last chunk first: %d %v", code, out)
	}
	if code, _ := e2eFinish(t, srv.URL, sid); code != http.StatusBadRequest {
		t.Fatalf("finish with missing chunks: %d", code)
	}
	// Offsets and lengths are fixed by the stride: anything else is refused.
	if code, _ := e2ePut(t, srv.URL, sid, 1, off1+1, c1); code != http.StatusBadRequest {
		t.Fatalf("wrong offset: %d", code)
	}
	if code, _ := e2ePut(t, srv.URL, sid, 1, off1, c1[:10]); code != http.StatusBadRequest {
		t.Fatalf("short middle chunk: %d", code)
	}
	if code, _ := e2ePut(t, srv.URL, sid, 3, off2+len(c2), []byte("x")); code != http.StatusBadRequest {
		t.Fatalf("chunk past the end: %d", code)
	}
	if code, _ := e2ePut(t, srv.URL, sid, 0, 0, c0); code != http.StatusOK {
		t.Fatalf("chunk 0: %d", code)
	}
	if code, _ := e2ePut(t, srv.URL, sid, 1, off1, c1); code != http.StatusOK {
		t.Fatalf("chunk 1: %d", code)
	}
	// A retried chunk is accepted and counted once.
	if code, out := e2ePut(t, srv.URL, sid, 1, off1, c1); code != http.StatusOK || out["received"].(float64) != 3 {
		t.Fatalf("retried chunk: %d %v", code, out)
	}
	code, dto := e2eFinish(t, srv.URL, sid)
	if code != http.StatusCreated {
		t.Fatalf("finish: %d %v", code, dto)
	}
	if dto["encrypted"] != true || dto["name"] != "secret.pdf" || dto["mime"] != "application/octet-stream" {
		t.Fatalf("unexpected dto: %v", dto)
	}
	id := dto["id"].(string)
	if dto["share_url"] != "/s/"+id || dto["convert_available"] != false || dto["targets"] != nil {
		t.Fatalf("encrypted file must offer the share page and no conversion: %v", dto)
	}

	res, err := http.Get(srv.URL + "/d/" + id + "?inline=1")
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(res.Body)
	res.Body.Close()
	want := append(append(append([]byte{}, c0...), c1...), c2...)
	if !bytes.Equal(got, want) {
		t.Fatalf("stored bytes differ (%d vs %d bytes)", len(got), len(want))
	}
	if cd := res.Header.Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment") {
		t.Fatalf("encrypted file must never be inline, got %q", cd)
	}

	// The session is gone after finishing.
	if code, _ := e2ePut(t, srv.URL, sid, 0, 0, c0); code != http.StatusNotFound {
		t.Fatalf("chunk after finish: %d", code)
	}

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/files/"+id+"/convert", strings.NewReader(`{"target":"png"}`))
	if r, err := http.DefaultClient.Do(req); err != nil {
		t.Fatal(err)
	} else {
		r.Body.Close()
		// Without ConvertX configured the service answers 503 first; both mean "no".
		if r.StatusCode != http.StatusServiceUnavailable && r.StatusCode != http.StatusConflict {
			t.Fatalf("convert on encrypted: %d", r.StatusCode)
		}
	}
}

func TestE2ERejectsBadSessionsAndChunks(t *testing.T) {
	cfg := testConfig()
	srv := newTestServer(t, t.TempDir(), cfg)

	for _, c := range []struct {
		body map[string]any
		want int
	}{
		{map[string]any{"name": "big", "size": cfg.MaxFileSize + 1, "stride": testStride}, http.StatusRequestEntityTooLarge},
		{map[string]any{"name": "empty", "size": 0, "stride": testStride}, http.StatusBadRequest},
		{map[string]any{"name": "", "size": 5, "stride": testStride}, http.StatusBadRequest},
		{map[string]any{"name": "tiny-stride", "size": 5, "stride": 16}, http.StatusBadRequest},
		{map[string]any{"name": "huge-stride", "size": 5, "stride": e2eMaxChunk}, http.StatusBadRequest},
	} {
		if code, _ := e2eStart(t, srv.URL, c.body); code != c.want {
			t.Fatalf("%v: got %d, want %d", c.body["name"], code, c.want)
		}
	}

	_, start := e2eStart(t, srv.URL, map[string]any{"name": "f", "size": 4, "stride": testStride})
	sid := start["session"].(string)
	if code, _ := e2ePut(t, srv.URL, sid, 0, 0, []byte("12345")); code != http.StatusBadRequest {
		t.Fatalf("chunk longer than the file: %d", code)
	}
	if code, _ := e2ePut(t, srv.URL, sid, 0, 0, bytes.Repeat([]byte("x"), e2eMaxChunk+1)); code != http.StatusRequestEntityTooLarge && code != http.StatusBadRequest {
		t.Fatalf("oversized chunk: %d", code)
	}
	if code, _ := e2ePut(t, srv.URL, sid, 0, 9223372036854775800, []byte("1234")); code != http.StatusBadRequest {
		t.Fatalf("overflowing offset: %d", code)
	}
	req, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/upload/encrypted/"+sid, nil)
	if r, err := http.DefaultClient.Do(req); err != nil || r.StatusCode != http.StatusNoContent {
		t.Fatalf("abort: %v %v", err, r)
	}
	if code, _ := e2ePut(t, srv.URL, sid, 0, 0, []byte("1234")); code != http.StatusNotFound {
		t.Fatalf("chunk after abort: %d", code)
	}
}

func TestE2ESessionCap(t *testing.T) {
	srv := newTestServer(t, t.TempDir(), testConfig())
	for i := 0; i < e2eMaxSessions; i++ {
		if code, _ := e2eStart(t, srv.URL, map[string]any{"name": "f", "size": 4, "stride": testStride}); code != http.StatusCreated {
			t.Fatalf("session %d: %d", i, code)
		}
	}
	if code, _ := e2eStart(t, srv.URL, map[string]any{"name": "f", "size": 4, "stride": testStride}); code != http.StatusTooManyRequests {
		t.Fatalf("session over the cap: %d", code)
	}
}

func TestE2EPasswordAndDownloadLimitStillApply(t *testing.T) {
	srv := newTestServer(t, t.TempDir(), testConfig())
	_, start := e2eStart(t, srv.URL, map[string]any{"name": "p.bin", "size": 3, "stride": testStride, "password": "pw", "max_downloads": "1"})
	sid := start["session"].(string)
	e2ePut(t, srv.URL, sid, 0, 0, []byte("abc"))
	_, dto := e2eFinish(t, srv.URL, sid)
	id := dto["id"].(string)
	if dto["protected"] != true {
		t.Fatalf("expected protected: %v", dto)
	}

	if r, _ := http.Get(srv.URL + "/d/" + id); r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no password: %d", r.StatusCode)
	}
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/d/"+id, nil)
	req.Header.Set("X-File-Password", "pw")
	r, err := http.DefaultClient.Do(req)
	if err != nil || r.StatusCode != http.StatusOK {
		t.Fatalf("with password: %v %v", err, r)
	}
	io.Copy(io.Discard, r.Body)
	r.Body.Close()
	if r, _ := http.Get(srv.URL + "/api/files/" + id); r.StatusCode != http.StatusNotFound && r.StatusCode != http.StatusGone {
		t.Fatalf("file should be gone after its only download: %d", r.StatusCode)
	}
}

func TestE2EPageAndWorkerAreServed(t *testing.T) {
	srv := newTestServer(t, t.TempDir(), testConfig())

	r, err := http.Get(srv.URL + "/s/0123456789abcdef01234567")
	if err != nil || r.StatusCode != http.StatusOK {
		t.Fatalf("decrypt page: %v %v", err, r)
	}
	body, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if !bytes.Contains(body, []byte("/assets/decrypt.js")) {
		t.Fatal("decrypt page does not load its script")
	}
	if r, _ := http.Get(srv.URL + "/s/not-an-id"); r.StatusCode != http.StatusNotFound {
		t.Fatalf("bad id: %d", r.StatusCode)
	}

	r, err = http.Get(srv.URL + "/sw.js")
	if err != nil || r.StatusCode != http.StatusOK {
		t.Fatalf("sw.js: %v %v", err, r)
	}
	r.Body.Close()
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/javascript") {
		t.Fatalf("sw.js content type: %q", ct)
	}
	if csp := r.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "worker-src 'self'") {
		t.Fatalf("CSP lacks worker-src: %q", csp)
	}
	for _, a := range []string{"/assets/e2e.js", "/assets/decrypt.js"} {
		if r, _ := http.Get(srv.URL + a); r.StatusCode != http.StatusOK {
			t.Fatalf("%s: %d", a, r.StatusCode)
		}
	}
}

func TestE2ERespectsStoragePool(t *testing.T) {
	cfg := testConfig()
	cfg.MaxStorage = 10
	srv := newTestServer(t, t.TempDir(), cfg)
	if code, _ := e2eStart(t, srv.URL, map[string]any{"name": "f", "size": 11, "stride": testStride}); code != http.StatusInsufficientStorage {
		t.Fatalf("session larger than the pool: %d", code)
	}
}

func TestUnlimitedSizes(t *testing.T) {
	cfg := testConfig()
	cfg.MaxFileSize = 0
	cfg.MaxStorage = 0
	cfg.QuotaDefault = 0
	srv := newTestServer(t, t.TempDir(), cfg)

	// A plain upload bigger than the old default per-file limit of the test
	// config (1 MiB) goes through: no MaxBytesReader overflow, no LimitReader.
	big := strings.Repeat("x", 2<<20)
	out := uploadOK(t, srv.URL, "big.txt", big, nil)
	if out["size"].(float64) != float64(len(big)) {
		t.Fatalf("size = %v", out["size"])
	}
	res, err := http.Get(srv.URL + "/api/files")
	if err != nil {
		t.Fatal(err)
	}
	var list map[string]any
	_ = json.NewDecoder(res.Body).Decode(&list)
	res.Body.Close()
	if list["max_file_size"].(float64) != 0 || list["max_storage"].(float64) != 0 {
		t.Fatalf("limits should be reported as 0 (unlimited): %v", list)
	}
	if code, _ := e2eStart(t, srv.URL, map[string]any{"name": "f", "size": 3 << 20, "stride": testStride}); code != http.StatusCreated {
		t.Fatalf("encrypted session with no limits: %d", code)
	}
}

func TestPlainUploadIsCutWhenThePoolIsFull(t *testing.T) {
	cfg := testConfig()
	cfg.MaxFileSize = 0
	cfg.MaxStorage = 1 << 20
	srv := newTestServer(t, t.TempDir(), cfg)
	res := uploadFile(t, srv.URL, "big.txt", strings.Repeat("x", 2<<20), nil)
	res.Body.Close()
	if res.StatusCode != http.StatusInsufficientStorage {
		t.Fatalf("upload past the pool: %d", res.StatusCode)
	}
}

func TestPlainUploadRefusedWhenThePoolIsAlreadyFull(t *testing.T) {
	cfg := testConfig()
	cfg.MaxFileSize = 0
	cfg.MaxStorage = 600 << 10
	srv := newTestServer(t, t.TempDir(), cfg)
	uploadOK(t, srv.URL, "fill.txt", strings.Repeat("x", 600<<10), nil)
	// The pool is exactly full: 0 bytes left must mean "refuse", not "no limit".
	res := uploadFile(t, srv.URL, "more.txt", strings.Repeat("y", 1<<20), nil)
	res.Body.Close()
	if res.StatusCode != http.StatusInsufficientStorage {
		t.Fatalf("upload into a full pool: %d", res.StatusCode)
	}
}
