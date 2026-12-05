package server

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gutiwayne/tmpdrop/internal/server/web"
	"github.com/gutiwayne/tmpdrop/internal/store"
)

// End-to-end encrypted uploads. The browser encrypts the file (format "TDE1",
// see web/e2e.js) with a key that only lives in the share link's #fragment, and
// sends the ciphertext here in sequential chunks. The server never sees the key
// or the plaintext: it only stores the bytes and flags the record as encrypted,
// so that it skips sniffing, metadata stripping, previews and conversion.

const (
	// e2eMaxChunk bounds one PUT: a 4 MiB plaintext block plus its GCM tag and
	// the 32-byte header that travels with the first block, with some margin.
	e2eMaxChunk = 4<<20 + 4096
	// e2eHeader is the size of the TDE1 header, which travels with chunk 0.
	e2eHeader = 32
	// e2eMinStride bounds the number of chunks per session (and so its
	// bookkeeping) from below; the browser uses 4 MiB + 16-byte tag.
	e2eMinStride   = 64 << 10
	e2eSessionIdle = time.Hour
	e2eMaxSessions = 32
	// e2eMaxBuffered caps how many chunk bodies are held in memory at once,
	// across all sessions (8 × ~4 MiB), well inside a small container limit.
	e2eMaxBuffered = 8
)

var validSID = validID

// The ciphertext layout is fixed by the session's stride (the size of a
// full encrypted chunk): chunk 0 holds the header plus one stride, chunk n > 0
// starts at header + n·stride, and only the last chunk may be shorter. The
// server derives every chunk's bounds from that, so client-chosen offsets can
// neither overlap nor leave gaps, and received chunks fit in a bitset.
// Chunks may arrive in any order (the browser keeps several in flight).
type e2eSession struct {
	mu       sync.Mutex
	tmpPath  string
	name     string
	opt      store.AddOptions
	size     int64
	stride   int64
	count    int64
	got      []uint64
	received int64
	lastSeen time.Time
}

func newE2ESession(tmpPath, name string, opt store.AddOptions, size, stride int64) *e2eSession {
	count := int64(1)
	if first := e2eHeader + stride; size > first {
		count += (size - first + stride - 1) / stride
	}
	return &e2eSession{
		tmpPath:  tmpPath,
		name:     name,
		opt:      opt,
		size:     size,
		stride:   stride,
		count:    count,
		got:      make([]uint64, (count+63)/64),
		lastSeen: time.Now(),
	}
}

// bounds returns where chunk n starts and how long it must be.
func (ss *e2eSession) bounds(n int64) (off, length int64) {
	if n > 0 {
		off = e2eHeader + n*ss.stride
	}
	end := min(e2eHeader+(n+1)*ss.stride, ss.size)
	return off, end - off
}

func (ss *e2eSession) has(n int64) bool { return ss.got[n/64]&(1<<(n%64)) != 0 }
func (ss *e2eSession) mark(n int64)     { ss.got[n/64] |= 1 << (n % 64) }

type e2eSessions struct {
	mu   sync.Mutex
	byID map[string]*e2eSession
	buf  chan struct{}
}

func newE2ESessions() *e2eSessions {
	return &e2eSessions{byID: map[string]*e2eSession{}, buf: make(chan struct{}, e2eMaxBuffered)}
}

// purgeLocked drops idle sessions. Their temp files are also removed by the
// store's own reclaim pass (same one-hour age), this just keeps the map small.
func (e *e2eSessions) purgeLocked(now time.Time) {
	for id, ss := range e.byID {
		if now.Sub(ss.lastSeen) > e2eSessionIdle {
			_ = os.Remove(ss.tmpPath)
			delete(e.byID, id)
		}
	}
}

func (e *e2eSessions) get(id string) *e2eSession {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.purgeLocked(time.Now())
	return e.byID[id]
}

func (e *e2eSessions) drop(id string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	delete(e.byID, id)
}

func (s *Server) handleE2EStart(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name         string `json:"name"`
		Note         string `json:"note"`
		TTL          string `json:"ttl"`
		Password     string `json:"password"`
		MaxDownloads string `json:"max_downloads"`
		Key          string `json:"key"`
		Size         int64  `json:"size"`
		Stride       int64  `json:"stride"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if strings.TrimSpace(body.Name) == "" {
		writeError(w, http.StatusBadRequest, "invalid file name")
		return
	}
	if body.Size <= 0 {
		writeError(w, http.StatusBadRequest, "empty file")
		return
	}
	if body.Stride < e2eMinStride || body.Stride > e2eMaxChunk-e2eHeader {
		writeError(w, http.StatusBadRequest, "invalid chunk size")
		return
	}
	if s.cfg.MaxFileSize > 0 && body.Size > s.cfg.MaxFileSize {
		writeError(w, http.StatusRequestEntityTooLarge, "file exceeds the size limit")
		return
	}
	if s.cfg.MaxStorage > 0 {
		if used, _ := s.store.Stats(); used+body.Size > s.cfg.MaxStorage {
			writeError(w, http.StatusInsufficientStorage, "storage is full")
			return
		}
	}
	if !s.diskHasRoom(body.Size) {
		writeError(w, http.StatusInsufficientStorage, "not enough disk space")
		return
	}
	if len(body.Password) > 128 {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	opt := store.AddOptions{
		ClientKey: firstNonEmpty(body.Key, s.clientIP(r)),
		Note:      strings.TrimSpace(body.Note),
		Password:  body.Password,
		Encrypted: true,
	}
	if dl := strings.TrimSpace(body.MaxDownloads); dl != "" {
		n, err := strconv.Atoi(dl)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "invalid max_downloads")
			return
		}
		opt.MaxDownloads = n
	}
	var err error
	if opt.TTL, err = parseTTL(body.TTL); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	tmp, err := s.store.TempFile()
	if err != nil {
		s.log.Error("e2e temp file", "error", err)
		writeError(w, http.StatusInternalServerError, "upload failed")
		return
	}
	_ = tmp.Close()

	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		_ = os.Remove(tmp.Name())
		writeError(w, http.StatusInternalServerError, "upload failed")
		return
	}
	sid := hex.EncodeToString(b[:])

	// Check the cap and insert in one critical section, so concurrent starts
	// cannot all pass the check.
	s.e2e.mu.Lock()
	s.e2e.purgeLocked(time.Now())
	if len(s.e2e.byID) >= e2eMaxSessions {
		s.e2e.mu.Unlock()
		_ = os.Remove(tmp.Name())
		writeError(w, http.StatusTooManyRequests, "too many uploads in progress")
		return
	}
	ss := newE2ESession(tmp.Name(), body.Name, opt, body.Size, body.Stride)
	s.e2e.byID[sid] = ss
	s.e2e.mu.Unlock()

	writeJSON(w, http.StatusCreated, map[string]any{"session": sid, "chunks": ss.count})
}

func (s *Server) handleE2EChunk(w http.ResponseWriter, r *http.Request) {
	sid := r.PathValue("sid")
	ss := s.e2eSessionFor(w, sid)
	if ss == nil {
		return
	}
	n, err := strconv.ParseInt(r.PathValue("n"), 10, 64)
	if err != nil || n < 0 || n >= ss.count {
		writeError(w, http.StatusBadRequest, "invalid chunk")
		return
	}
	off, want := ss.bounds(n) // immutable after creation: safe without the lock
	if q := r.URL.Query().Get("offset"); q != "" && q != strconv.FormatInt(off, 10) {
		writeError(w, http.StatusBadRequest, "invalid chunk")
		return
	}

	// Read the body before taking the session lock, so parallel chunks of the
	// same upload do not wait on each other's network transfer.
	select {
	case s.e2e.buf <- struct{}{}:
	case <-r.Context().Done():
		return
	}
	defer func() { <-s.e2e.buf }()
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, e2eMaxChunk))
	if err != nil {
		writeUploadError(w, err)
		return
	}
	if int64(len(data)) != want {
		writeError(w, http.StatusBadRequest, "invalid chunk")
		return
	}

	ss.mu.Lock()
	defer ss.mu.Unlock()
	if s.e2e.get(sid) != ss {
		writeError(w, http.StatusNotFound, "upload session not found")
		return
	}
	retry := ss.has(n)
	if !retry && !s.diskHasRoom(want) {
		s.abortE2E(sid, ss)
		writeError(w, http.StatusInsufficientStorage, "not enough disk space")
		return
	}
	f, err := os.OpenFile(ss.tmpPath, os.O_WRONLY, 0o644)
	if err != nil {
		s.log.Error("e2e open temp", "error", err)
		writeError(w, http.StatusInternalServerError, "upload failed")
		return
	}
	_, werr := f.WriteAt(data, off)
	cerr := f.Close()
	if werr != nil || cerr != nil {
		s.log.Error("e2e write chunk", "error", errors.Join(werr, cerr))
		s.abortE2E(sid, ss)
		writeError(w, http.StatusInternalServerError, "upload failed")
		return
	}
	if !retry {
		ss.mark(n)
		ss.received++
	}
	ss.lastSeen = time.Now()
	writeJSON(w, http.StatusOK, map[string]any{"received": ss.received, "count": ss.count})
}

func (s *Server) handleE2EFinish(w http.ResponseWriter, r *http.Request) {
	sid := r.PathValue("sid")
	ss := s.e2eSessionFor(w, sid)
	if ss == nil {
		return
	}
	ss.mu.Lock()
	defer ss.mu.Unlock()
	if ss.received != ss.count {
		writeError(w, http.StatusBadRequest, "upload incomplete")
		return
	}
	s.e2e.drop(sid)

	created, err := s.store.Adopt(ss.tmpPath, ss.name, "application/octet-stream", ss.opt)
	if err != nil {
		_ = os.Remove(ss.tmpPath)
		writeStoreWriteError(w, s.log, err)
		return
	}
	writeJSON(w, http.StatusCreated, s.toDTO(created))
}

func (s *Server) handleE2EAbort(w http.ResponseWriter, r *http.Request) {
	sid := r.PathValue("sid")
	ss := s.e2eSessionFor(w, sid)
	if ss == nil {
		return
	}
	ss.mu.Lock()
	defer ss.mu.Unlock()
	s.abortE2E(sid, ss)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) abortE2E(sid string, ss *e2eSession) {
	s.e2e.drop(sid)
	_ = os.Remove(ss.tmpPath)
}

func (s *Server) e2eSessionFor(w http.ResponseWriter, sid string) *e2eSession {
	if !validSID.MatchString(sid) {
		writeError(w, http.StatusNotFound, "upload session not found")
		return nil
	}
	ss := s.e2e.get(sid)
	if ss == nil {
		writeError(w, http.StatusNotFound, "upload session not found")
		return nil
	}
	return ss
}

// handleE2EPage serves the decryption page for /s/{id}. The key is in the
// #fragment, which browsers never send, so the page is the same for every file.
func (s *Server) handleE2EPage(w http.ResponseWriter, r *http.Request) {
	if !validID.MatchString(r.PathValue("id")) {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	data, err := web.FS.ReadFile("decrypt.html")
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

// handleServiceWorker serves the worker from the site root so its scope covers
// /s/{id}/get, the URL it answers with the decrypted stream.
func (s *Server) handleServiceWorker(w http.ResponseWriter, r *http.Request) {
	data, err := web.FS.ReadFile("sw.js")
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Service-Worker-Allowed", "/")
	_, _ = w.Write(data)
}
