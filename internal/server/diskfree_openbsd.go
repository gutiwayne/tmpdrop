//go:build openbsd

package server

import "syscall"

// diskFree returns the bytes available to unprivileged users on the
// filesystem holding dir, or -1 when it cannot be determined.
func diskFree(dir string) int64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return -1
	}
	// Bavail is signed on the BSDs and goes negative past the root reserve.
	if avail := int64(st.F_bavail); avail < 0 {
		return 0
	}
	return int64(uint64(st.F_bavail) * uint64(st.F_bsize))
}
