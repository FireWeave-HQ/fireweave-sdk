package fwserver

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// The change stream (spec/result-cache.md section 8): one connection to
// POST /v1/control-points/stream that says which results are not new any more.
// It never carries a value, and every failure leaves the reads as they are.

const (
	streamPath = "/v1/control-points/stream"

	reopenWithin = 20 * time.Second
	retryAfter   = time.Minute
	retryWithin  = 5 * time.Minute
	// silenceLimit is two missed heartbeats. A stream that was open for less
	// is no use.
	silenceLimit = 30 * time.Second
)

// StreamOptions configures FollowChanges.
type StreamOptions struct {
	// OnChange hears which control points changed; nil means all of them. It is
	// also called at the first byte of each stream.
	OnChange       func(keys []string)
	OnUnauthorized func()
	// Log gets one line when there is no stream.
	Log func(string)
	// Random gives the number (0 to 1) of each random time.
	Random func() float64
}

// FollowChanges opens the stream and keeps it open until ctx ends or fw-server
// refuses it for good. Call it in a goroutine of its own.
func (c *Client) FollowChanges(ctx context.Context, opts StreamOptions) {
	client := c.HTTP
	if c.OwnHTTP {
		// Its own connection, without a time limit, beside the pool of the
		// evaluate calls (ST-9).
		transport := NewTransport()
		defer transport.CloseIdleConnections()
		client = &http.Client{Transport: transport}
	}
	logged := false
	for {
		next, again, why := c.followOnce(ctx, client, opts)
		if ctx.Err() != nil {
			return
		}
		if why != "" && !logged {
			logged = true
			safely(func() {
				opts.Log("[fireweave] No change stream from fw-server (" + why + "). Control points still work: new results come after RefreshInterval.")
			})
		}
		if !again {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(next):
		}
	}
}

// followOnce runs one stream to its end. It gives the time until the next one,
// and why the stream was no use ("" for one that was).
func (c *Client) followOnce(ctx context.Context, client *http.Client, opts StreamOptions) (next time.Duration, again bool, why string) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	silence := time.AfterFunc(silenceLimit, cancel)
	defer silence.Stop()
	// The stream is open at its first byte: a proxy can send the headers and
	// hold the data back.
	var openedAt time.Time
	heard := func() {
		silence.Reset(silenceLimit)
		if openedAt.IsZero() {
			openedAt = time.Now()
			opts.OnChange(nil)
		}
	}

	status, code := 0, ""
	why = "no answer"
	safely(func() {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+streamPath, strings.NewReader("{}"))
		if err != nil {
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "text/event-stream")
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
		resp, err := client.Do(req)
		if err != nil {
			return
		}
		defer resp.Body.Close()
		status = resp.StatusCode
		if status != http.StatusOK {
			why = "HTTP " + strconv.Itoa(status)
			var body struct {
				Error string `json:"error"`
			}
			_ = json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&body)
			code = body.Error
			return
		}
		if mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type")); mediaType != "text/event-stream" {
			why = "the answer is not a stream"
			return
		}
		why = "the connection ends at once or has no data"
		readMessages(heardReader{resp.Body, heard}, opts.OnChange)
	})

	switch {
	case status == http.StatusServiceUnavailable && code == "SERVER_STOPPING",
		!openedAt.IsZero() && time.Since(openedAt) >= silenceLimit:
		return between(0, reopenWithin, opts.Random()), true, ""
	case status == http.StatusUnauthorized:
		opts.OnUnauthorized()
		return 0, false, why
	case status == http.StatusBadRequest, status == http.StatusNotFound:
		return 0, false, why
	}
	return between(retryAfter, retryWithin, opts.Random()), true, why
}

func between(shortest, longest time.Duration, random float64) time.Duration {
	return shortest + time.Duration(random*float64(longest-shortest))
}

// safely runs code that a customer can replace (a transport, a log sink): a
// panic there must not end the process from the background.
func safely(run func()) {
	defer func() { _ = recover() }()
	run()
}

// heardReader tells of each read that has bytes.
type heardReader struct {
	io.Reader
	heard func()
}

func (r heardReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if n > 0 {
		r.heard()
	}
	return n, err
}

// readMessages reads server-sent events until the body ends: "event: change"
// with {"keys": […], "spreadMs": n}.
func readMessages(body io.Reader, onChange func(keys []string)) {
	lines := bufio.NewReader(body)
	event, data := "", ""
	for {
		line, err := lines.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			if event == "change" {
				onChange(changedKeys(data))
			}
			event, data = "", ""
		} else if value, ok := strings.CutPrefix(line, "event:"); ok {
			event = strings.TrimSpace(value)
		} else if value, ok := strings.CutPrefix(line, "data:"); ok {
			data += value
		}
	}
}

// changedKeys gives nil, everything, for data that it cannot read.
func changedKeys(data string) []string {
	var message struct {
		Keys []string `json:"keys"`
	}
	if json.Unmarshal([]byte(data), &message) != nil {
		return nil
	}
	return message.Keys
}
