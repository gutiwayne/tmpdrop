//go:build !linux && !darwin

package server

// diskFree is unknown on this platform; the free-space guard is skipped.
func diskFree(string) int64 { return -1 }
