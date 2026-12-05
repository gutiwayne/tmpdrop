//go:build linux || darwin

package server

import "syscall"

// diskFree returns the bytes available to unprivileged users on the
// filesystem holding dir, or -1 when it cannot be determined.
func diskFree(dir string) int64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return -1
	}
	return int64(uint64(st.Bavail) * uint64(st.Bsize))
}
