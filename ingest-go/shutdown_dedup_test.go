package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/valyala/fasthttp"
)

type fakeDedupClient struct {
	mu   sync.Mutex
	keys map[string]bool
	err  error
}

func (f *fakeDedupClient) SetNX(_ context.Context, key string, _ interface{}, _ time.Duration) *redis.BoolCmd {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return redis.NewBoolResult(false, f.err)
	}
	if f.keys == nil {
		f.keys = map[string]bool{}
	}
	if f.keys[key] {
		return redis.NewBoolResult(false, nil)
	}
	f.keys[key] = true
	return redis.NewBoolResult(true, nil)
}

func TestDedupFirstSeenAndDuplicate(t *testing.T) {
	client := &fakeDedupClient{}
	duplicatesSkipped.mu.Lock()
	duplicatesSkipped.vals = nil
	duplicatesSkipped.mu.Unlock()
	p := &CallbackPayload{Provider: "mtn", Reference: "evt-1", Metadata: map[string]interface{}{"external_event_id": "external-1"}}

	dup, err := reserveEventWith(context.Background(), client, p, false)
	if err != nil {
		t.Fatalf("first event: %v", err)
	}
	if dup {
		t.Fatal("first event should not be a duplicate")
	}

	dup, err = reserveEventWith(context.Background(), client, p, false)
	if err != nil {
		t.Fatalf("duplicate event: %v", err)
	}
	if !dup {
		t.Fatal("second event should be a duplicate")
	}

	if !client.keys[dedupKey("mtn", "external-1")] {
		t.Fatal("dedup key was not stored")
	}

}

func TestDedupRedisOutagePolicy(t *testing.T) {
	p := &CallbackPayload{Provider: "mtn", Reference: "evt-2"}

	dup, err := reserveEventWith(context.Background(), &fakeDedupClient{err: errors.New("redis down")}, p, true)
	if err != nil || dup {
		t.Fatalf("fail open: dup=%v err=%v", dup, err)
	}

	dup, err = reserveEventWith(context.Background(), &fakeDedupClient{err: errors.New("redis down")}, p, false)
	if err == nil || dup {
		t.Fatalf("fail closed: dup=%v err=%v", dup, err)
	}
}

func TestRunShutdownContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	started := make(chan struct{})
	closeFn := func() error {
		close(started)
		time.Sleep(50 * time.Millisecond)
		return nil
	}

	done := make(chan error, 1)
	go func() { done <- runShutdown(ctx, closeFn) }()

	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown did not honour context cancellation")
	}
	<-started
}

func TestRunShutdownCompletesWhenDepsClose(t *testing.T) {
	called := false
	err := runShutdown(context.Background(), func() error {
		called = true
		return nil
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !called {
		t.Fatal("close function was not called")
	}
}

func TestStructuredLogIncludesRequestIDAndNoSecrets(t *testing.T) {
	var buf bytes.Buffer
	old := logger
	logger = slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	t.Cleanup(func() { logger = old })

	ctx := &fasthttp.RequestCtx{}
	ctx.Request.Header.SetMethod("POST")
	ctx.Request.SetRequestURI("/ingest")
	ctx.Request.Header.Set("X-Request-ID", "req-abc")
	ctx.Request.Header.Set("Authorization", "Bearer super-secret-token")
	withRequestID(ctx, func(c *fasthttp.RequestCtx) {
		logger.Info("event accepted", "requestId", requestID(c), "provider", "mtn", "reference", "evt-1")
		c.SetStatusCode(fasthttp.StatusAccepted)
	})

	out := buf.String()
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		var entry map[string]interface{}
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("log line is not JSON: %s: %v", line, err)
		}
		if entry["requestId"] != "req-abc" {
			t.Fatalf("missing requestId in log entry: %v", entry)
		}
		if _, ok := entry["time"].(string); !ok {
			t.Fatalf("missing ISO-8601 time in log entry: %v", entry)
		}
	}
	if strings.Contains(out, "super-secret-token") {
		t.Fatal("secret header leaked into logs")
	}
	if got := string(ctx.Response.Header.Peek("X-Request-ID")); got != "req-abc" {
		t.Fatalf("response request id = %q", got)
	}
}

func TestNATSMessageIncludesRequestID(t *testing.T) {
	msg := newNATSMessage("callbacks.ingest", []byte(`{"ok":true}`), "req-123")
	if got := msg.Header.Get("X-Request-ID"); got != "req-123" {
		t.Fatalf("X-Request-ID header = %q", got)
	}
	if string(msg.Data) != `{"ok":true}` {
		t.Fatalf("message data = %q", string(msg.Data))
	}
	if msg.Subject != "callbacks.ingest" {
		t.Fatalf("subject = %q", msg.Subject)
	}
}
