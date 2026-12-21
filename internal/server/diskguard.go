package server

import (
	"errors"
	"io"
)

// diskReserve is the free space always left on the storage filesystem: an
// upload is refused (before it starts when its size is known, and while it is
// written otherwise) if it would leave less than this. With size limits set
// to 0 (unlimited) it is the only thing between an upload and a full disk,
// which would also hurt everything else on the host.
const diskReserve = 5 << 30

// diskCheckEvery is how often (in bytes written) a spooling upload re-checks
// the free disk space; statfs is cheap, but not free.
const diskCheckEvery = 64 << 20

var (
	errDiskFull        = errors.New("not enough disk space")
	errStorageExceeded = errors.New("storage limit exceeded")
	errFileTooLarge    = errors.New("file exceeds the size limit")
)

// diskHasRoom reports whether n more bytes fit on the storage filesystem
// while keeping diskReserve free. Unknown free space counts as room.
func (s *Server) diskHasRoom(n int64) bool {
	free := diskFree(s.cfg.StorageDir)
	return free < 0 || free-n >= diskReserve
}

// diskAvailable is what uploads may still use: the free space minus
// diskReserve, never negative, or -1 when the free space is unknown.
func (s *Server) diskAvailable() int64 {
	free := diskFree(s.cfg.StorageDir)
	if free < 0 {
		return -1
	}
	return max(free-diskReserve, 0)
}

// spoolLimit is the most a single upload may write before being cut: the
// per-file limit and/or what is left of the storage pool. limited is false
// when neither is set; a full pool yields (0, true), which refuses any byte.
// Checking while writing (not only when the upload completes) stops one huge
// upload from filling the disk before it is refused.
func (s *Server) spoolLimit() (limit int64, limited bool) {
	limit, limited = s.cfg.MaxFileSize, s.cfg.MaxFileSize > 0
	if s.cfg.MaxStorage > 0 {
		used, _ := s.store.Stats()
		left := max(s.cfg.MaxStorage-used, 0)
		if !limited || left < limit {
			limit, limited = left, true
		}
	}
	return limit, limited
}

// guardedWriter enforces spoolLimit and the disk reserve during a copy.
type guardedWriter struct {
	w         io.Writer
	s         *Server
	written   int64
	limit     int64
	limited   bool
	sinceDisk int64
}

func (g *guardedWriter) Write(p []byte) (int, error) {
	if g.limited && g.written+int64(len(p)) > g.limit {
		if g.s.cfg.MaxFileSize > 0 && g.limit == g.s.cfg.MaxFileSize {
			return 0, errFileTooLarge
		}
		return 0, errStorageExceeded
	}
	if g.sinceDisk += int64(len(p)); g.sinceDisk >= diskCheckEvery || g.written == 0 {
		g.sinceDisk = 0
		if !g.s.diskHasRoom(int64(len(p))) {
			return 0, errDiskFull
		}
	}
	n, err := g.w.Write(p)
	g.written += int64(n)
	return n, err
}
