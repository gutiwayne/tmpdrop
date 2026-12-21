//go:build !linux && !darwin && !freebsd && !dragonfly && !openbsd && !windows

package server

// diskFree is unknown on this platform; the free-space guard is skipped.
func diskFree(string) int64 { return -1 }
