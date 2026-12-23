// Prometheus text exposition and probe handlers, written by hand to avoid a new
// dependency.

package main

import (
	"context"
	"fmt"
	"io"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/valyala/fasthttp"
)

const readyTimeout = 2 * time.Second

var (
	eventsReceived    atomic.Uint64
	eventsPublished   atomic.Uint64
	ingestLatency     = newHistogram(0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5)
	duplicatesSkipped = &labeledCounter{name: "ingest_duplicates_skipped_total", help: "Duplicate callback events skipped by idempotency cache", label: "provider"}
)

// labeledCounter is a tiny Prometheus counter vec for low-cardinality labels.
type labeledCounter struct {
	name  string
	help  string
	label string
	mu    sync.Mutex
	vals  map[string]uint64
}

func (c *labeledCounter) Inc(label string) {
	c.mu.Lock()
	if c.vals == nil {
		c.vals = map[string]uint64{}
	}
	c.vals[label]++
	c.mu.Unlock()
}

func (c *labeledCounter) write(w io.Writer) {
	c.mu.Lock()
	defer c.mu.Unlock()
	fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s counter\n", c.name, c.help, c.name)
	if len(c.vals) == 0 {
		return
	}
	keys := make([]string, 0, len(c.vals))
	for k := range c.vals {
		keys = append(keys, k)
	}
	sortStrings(keys)
	for _, k := range keys {
		fmt.Fprintf(w, "%s{%s=\"%s\"} %d\n", c.name, c.label, k, c.vals[k])
	}
}

func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

var ingestDuplicatesSkippedTotal = duplicatesSkipped

type histogram struct {
	mu      sync.Mutex
	bounds  []float64
	buckets []uint64
	count   uint64
	sum     float64
}

func newHistogram(bounds ...float64) *histogram {
	return &histogram{bounds: bounds, buckets: make([]uint64, len(bounds))}
}

func (h *histogram) observe(seconds float64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.count++
	h.sum += seconds
	for i, bound := range h.bounds {
		if seconds <= bound {
			h.buckets[i]++
			return
		}
	}
}

func (h *histogram) write(w io.Writer, name, help string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s histogram\n", name, help, name)
	var cumulative uint64
	for i, bound := range h.bounds {
		cumulative += h.buckets[i]
		fmt.Fprintf(w, "%s_bucket{le=\"%g\"} %d\n", name, bound, cumulative)
	}
	fmt.Fprintf(w, "%s_bucket{le=\"+Inf\"} %d\n", name, h.count)
	fmt.Fprintf(w, "%s_sum %g\n%s_count %d\n", name, h.sum, name, h.count)
}

func writeMetric(w io.Writer, name, kind, help string, value uint64) {
	fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s %s\n%s %d\n", name, help, name, kind, name, value)
}

func handlePrometheus(c *fasthttp.RequestCtx) {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)

	c.SetContentType("text/plain; version=0.0.4")
	writeMetric(c, "ingest_events_received_total", "counter", "Callback events received", eventsReceived.Load())
	writeMetric(c, "ingest_events_published_total", "counter", "Callback events published", eventsPublished.Load())
	ingestDuplicatesSkippedTotal.write(c)
	ingestLatency.write(c, "ingest_latency_seconds", "Time spent handling an ingest request")
	writeMetric(c, "go_goroutines", "gauge", "Number of goroutines", uint64(runtime.NumGoroutine()))
	writeMetric(c, "go_memstats_alloc_bytes", "gauge", "Bytes of allocated heap objects", m.Alloc)
	writeMetric(c, "go_memstats_sys_bytes", "gauge", "Bytes obtained from the OS", m.Sys)
	writeMetric(c, "go_gc_cycles_total", "counter", "Completed GC cycles", uint64(m.NumGC))
}

// handleHealthz is the liveness probe: no dependency calls.
func handleHealthz(c *fasthttp.RequestCtx) {
	c.SetStatusCode(fasthttp.StatusOK)
	c.SetBodyString(`{"status":"ok"}`)
}

// handleReadyz checks Redis and NATS within one shared deadline.
func handleReadyz(c *fasthttp.RequestCtx) {
	deadline := time.Now().Add(readyTimeout)

	if redisEnabled && !redisReady(deadline) {
		c.SetStatusCode(fasthttp.StatusServiceUnavailable)
		c.SetBodyString(`{"status":"unavailable","dependency":"redis"}`)
		return
	}
	if natsEnabled && (natsCtrl == nil || !natsCtrl.Ping(time.Until(deadline))) {
		c.SetStatusCode(fasthttp.StatusServiceUnavailable)
		c.SetBodyString(`{"status":"unavailable","dependency":"nats"}`)
		return
	}

	c.SetStatusCode(fasthttp.StatusOK)
	c.SetBodyString(`{"status":"ready"}`)
}

// redisReady enforces the deadline itself because go-redis ignores context
// deadlines on socket reads unless ContextTimeoutEnabled is set.
func redisReady(deadline time.Time) bool {
	if rdb == nil {
		return false
	}
	timeoutCtx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()

	done := make(chan error, 1)
	go func() { done <- rdb.Ping(timeoutCtx).Err() }()

	select {
	case err := <-done:
		return err == nil
	case <-timeoutCtx.Done():
		return false
	}
}

// Ping round-trips to the NATS server.
func (c *natsController) Ping(timeout time.Duration) bool {
	c.mu.RLock()
	nc := c.nc
	c.mu.RUnlock()
	return nc != nil && nc.IsConnected() && nc.FlushTimeout(timeout) == nil
}
