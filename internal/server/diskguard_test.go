package server

import (
	"encoding/json"
	"net/http"
	"testing"
)

// The listing reports what uploads may still use (free space minus the
// reserve), so the web page can refuse an upload before sending it.
func TestListReportsDiskAvailable(t *testing.T) {
	dir := t.TempDir()
	srv := newTestServer(t, dir, testConfig())
	res, err := http.Get(srv.URL + "/api/files")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var body struct {
		DiskAvailable *int64 `json:"disk_available"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if body.DiskAvailable == nil {
		t.Fatal("disk_available missing from the listing")
	}
	want := diskFree(dir)
	if want >= 0 {
		want = max(want-diskReserve, 0)
	}
	// Free space moves a little between the two reads; only the sign and
	// rough size matter.
	if got := *body.DiskAvailable; (got < 0) != (want < 0) || abs64(got-want) > 64<<20 {
		t.Fatalf("disk_available = %d, want about %d", got, want)
	}
}

func abs64(n int64) int64 {
	if n < 0 {
		return -n
	}
	return n
}
