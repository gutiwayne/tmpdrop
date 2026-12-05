// tmpdrop — temporary file sharing. Copyright (C) 2026 gutiwayne.
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE, and section 13: a modified version run as a network service
// must offer its source to the people using it.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/gutiwayne/tmpdrop/internal/config"
	"github.com/gutiwayne/tmpdrop/internal/server"
	"github.com/gutiwayne/tmpdrop/internal/store"
)

var version = "dev"

func main() {
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}

	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))

	cfg, err := config.Load()
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		os.Exit(2)
	}

	logger = newLogger(cfg.LogLevel)

	st, err := store.Open(cfg.StorageDir, store.Limits{
		MaxFileSize:    cfg.MaxFileSize,
		MaxStorage:     cfg.MaxStorage,
		DefaultTTL:     cfg.DefaultTTL,
		QuotaDefault:   cfg.QuotaDefault,
		MaxFilesClient: cfg.MaxFilesClient,
	})
	if err != nil {
		logger.Error("storage init failed", "error", err)
		os.Exit(1)
	}

	sweepCtx, stopSweep := context.WithCancel(context.Background())
	defer stopSweep()
	go sweepLoop(sweepCtx, st, cfg.SweepInterval, logger)

	srv := server.New(st, cfg, logger)
	httpServer := &http.Server{
		Addr:              cfg.Addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if cfg.MaxFileSize == 0 || cfg.MaxStorage == 0 {
		logger.Warn("size limits disabled: uploads are bounded only by the free disk space (1 GiB is always kept free); set max_file_size / max_storage if the network is not trusted",
			"max_file_size", cfg.MaxFileSize, "max_storage", cfg.MaxStorage)
	}
	logger.Info("starting tmpdrop", "version", version, "addr", cfg.Addr, "storage", cfg.StorageDir, "convertx", cfg.ConvertX.Enabled())
	// ConvertX logs its own "Elysia is running at http://localhost:3000"; that
	// is its internal port, not reachable from the host. Point at ours instead.
	url := "http://" + displayAddr(cfg.Addr)
	logger.Info("tmpdrop is running", "url", url)
	go printBanner(ctx, url, cfg.ConvertX.URL)

	errCh := make(chan error, 1)
	go func() {
		errCh <- httpServer.ListenAndServe()
	}()

	select {
	case err := <-errCh:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server failed", "error", err)
			os.Exit(1)
		}
	case <-ctx.Done():
		logger.Info("shutdown signal received")
		stopSweep()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		defer cancel()
		if err := httpServer.Shutdown(shutdownCtx); err != nil {
			logger.Error("graceful shutdown failed", "error", err)
		}
		logger.Info("shutdown complete")
	}
}

// printBanner prints the URL in a box that stands out from the log lines. When
// ConvertX is configured it first waits for ConvertX to answer and to finish
// listing its tools, so the banner comes last instead of getting buried.
func printBanner(ctx context.Context, url, convertxURL string) {
	if convertxURL != "" {
		client := &http.Client{Timeout: 2 * time.Second}
		deadline := time.Now().Add(2 * time.Minute)
		for time.Now().Before(deadline) {
			resp, err := client.Get(convertxURL)
			if err == nil {
				resp.Body.Close()
				break
			}
			if !sleepCtx(ctx, 2*time.Second) {
				return
			}
		}
		if !sleepCtx(ctx, 10*time.Second) {
			return
		}
	}
	line := strings.Repeat("*", 60)
	text := "TMPDROP IS READY  -->  " + url
	pad := 60 - 6 - len(text)
	if pad < 0 {
		pad = 0
	}
	blank := "*" + strings.Repeat(" ", 58) + "*"
	fmt.Fprintf(os.Stderr, "\n%s\n%s\n*   %s%s *\n%s\n%s\n\n", line, blank, text, strings.Repeat(" ", pad), blank, line)
}

// sleepCtx waits for d and reports false if ctx ended first.
func sleepCtx(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

// displayAddr turns a listen address such as ":8080" into "localhost:8080".
func displayAddr(addr string) string {
	if strings.HasPrefix(addr, ":") || strings.HasPrefix(addr, "0.0.0.0:") {
		return "localhost:" + addr[strings.LastIndex(addr, ":")+1:]
	}
	return addr
}

func newLogger(level string) *slog.Logger {
	var lvl slog.Level
	_ = lvl.UnmarshalText([]byte(level))
	return slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: lvl}))
}

func sweepLoop(ctx context.Context, st *store.Store, interval time.Duration, log *slog.Logger) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if removed := st.Sweep(time.Now()); removed > 0 {
				log.Info("removed expired files", "count", removed)
			}
			if st.ReclaimBlocked() {
				log.Warn("stored files are present but the manifest lists none; refusing to reclaim them, restore the manifest or move the files out")
			}
		}
	}
}
