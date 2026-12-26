package application

import (
	"bytes"
	"container/list"
	"context"
	"encoding/json"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/internal/answers"
)

// allKeys stands for "all control points" where a control point key stands
// otherwise; server stands for fw-server itself in the state of the waits.
// Neither is a valid control point key.
const (
	allKeys = ""
	server  = "\x00"
)

// asker makes one evaluate call for the given control points of a target, or
// for all of them without keys (fwserver.Client).
type asker interface {
	Ask(ctx context.Context, target answers.Target, keys ...string) (said map[string]answers.Answer, quotaLimited bool, err *domain.Error)
}

// place is one control point (or allKeys, or server) of one target, with its
// attributes and groups.
type place struct {
	target answers.Target
	key    string
}

// result is one answer as JSON, so a caller that changes its value cannot
// change the cache.
type result struct {
	json  []byte
	found bool
}

func toResult(answer answers.Answer) result {
	raw, _ := json.Marshal(answer) // it comes from JSON
	return result{raw, answer.Found}
}

// entry is one result in the cache. The entry with allKeys is the list of the control
// points that the last call for all of them named.
type entry struct {
	place
	result
	at   time.Time // when the answer arrived
	call int       // the number of the call that brought it
}

func (e *entry) size() int { return len(e.target) + len(e.key) + len(e.json) }

// failure is a call that gave no result.
type failure struct {
	err          *domain.Error
	quotaLimited bool
}

// outcome is what a read of one control point gets: a result, or a failure.
type outcome struct {
	result
	stale bool
	failure
}

func (o outcome) decision(req domain.ResolveRequest) domain.Decision {
	if o.err != nil {
		var meta map[string]any
		if o.quotaLimited {
			meta = map[string]any{domain.MetaQuotaLimited: true}
		}
		return domain.ErrorDecision(req.ControlPointKey, req.DefaultValue, o.err, meta)
	}
	var answer answers.Answer
	dec := json.NewDecoder(bytes.NewReader(o.json))
	dec.UseNumber()
	_ = dec.Decode(&answer) // the cache wrote it
	if o.stale {
		answer.Reason = domain.ReasonStale
		if answer.Metadata == nil {
			answer.Metadata = map[string]any{}
		}
		answer.Metadata[domain.MetaFromCache] = true
	}
	return answer.Decision(req)
}

// results is what one question gets: the outcome of each control point, and
// the one of a control point that is not there.
type results struct {
	of   map[string]outcome
	miss outcome
}

func (r results) decision(req domain.ResolveRequest) domain.Decision {
	if o, ok := r.of[req.ControlPointKey]; ok {
		return o.decision(req)
	}
	return r.miss.decision(req)
}

var notFound = outcome{result: toResult(answers.Answer{})}

// wait: reads give last known results without a call until at is 30 seconds
// ago (RC-15), or a stream message comes after since.
type wait struct {
	at      time.Time
	since   int
	failure failure
	asks    answers.Target // the target whose read asks fw-server while the others wait again
}

// openCall is a call without an answer yet. results is set before done closes.
type openCall struct {
	number  int
	done    chan struct{}
	results results
}

// resultCache keeps the results of fw-server in memory (spec/result-cache.md).
// It stands between the runtime and the remote adapter.
//
// With a refresh interval of 0, the default, each read is still one call, and
// the cache only gives the last known result when a call fails.
//
// mu is never held during a call.
type resultCache struct {
	source  asker
	refresh time.Duration
	limits  domain.CacheOptions
	life    context.Context // its end ends the open calls

	mu sync.Mutex
	// order has the entries; the one that was not refreshed for the longest
	// time is first. targets finds them.
	order   *list.List
	targets map[answers.Target]map[string]*list.Element
	bytes   int
	open    map[place]*openCall
	// counter numbers calls, stream messages and deletions in one order.
	counter int
	// The last message for one key, for all keys, and for anything.
	changed                map[string]int
	changedAll, changedAny int
	cleared                int
	// outages has the control points (or server, or allKeys) with a first
	// failure and no success since. Its value is the wait of all targets, nil
	// until a second target fails.
	outages map[string]*wait
	// ownWaits has the waits of single targets. One stays when it is over,
	// until a success: the last call of this target failed there.
	ownWaits map[place]wait
}

func newResultCache(life context.Context, source asker, refresh time.Duration, limits domain.CacheOptions) *resultCache {
	return &resultCache{
		source: source, refresh: refresh, limits: limits, life: life,
		order: list.New(), targets: map[answers.Target]map[string]*list.Element{}, open: map[place]*openCall{},
		changed: map[string]int{}, outages: map[string]*wait{}, ownWaits: map[place]wait{},
	}
}

// Resolve answers a read of one control point (spec/result-cache.md section 4).
func (c *resultCache) Resolve(ctx context.Context, req domain.ResolveRequest) domain.Decision {
	return c.read(ctx, req.Context, req.ControlPointKey).decision(req)
}

// ResolveAll answers for all control points of one target (section 5).
func (c *resultCache) ResolveAll(ctx context.Context, evalCtx domain.EvaluationContext) func(domain.ResolveRequest) domain.Decision {
	return c.read(ctx, evalCtx, allKeys).decision
}

func (c *resultCache) read(ctx context.Context, evalCtx domain.EvaluationContext, key string) results {
	target, err := answers.TargetOf(evalCtx)
	if err != nil {
		return results{miss: outcome{failure: failure{err: err}}}
	}
	p := place{target, key}

	c.mu.Lock()
	changed := max(c.changedAll, c.changed[key])
	if key == allKeys {
		changed = c.changedAny
	}
	if e := c.entry(p); e != nil && e.call > changed && time.Since(e.at) < c.refresh {
		if known, ok := c.fresh(e); ok {
			c.mu.Unlock()
			return known
		}
	}
	if c.refresh > 0 && ctx.Err() != nil {
		defer c.mu.Unlock()
		return c.gone(ctx, p) // nobody waits for a call
	}
	if c.entry(p) != nil {
		if f, ok := c.waiting(p); ok {
			defer c.mu.Unlock()
			return c.lastKnown(p, f)
		}
	}
	if c.refresh == 0 {
		call := c.newCall()
		c.mu.Unlock()
		c.run(ctx, p, call)
		return call.results
	}
	// RC-16: the same question at the same time is one call. It runs on its
	// own, so a caller that goes away ends only its own wait.
	call := c.open[p]
	if call == nil || call.number < changed {
		call = c.newCall()
		c.open[p] = call
		go c.runAlone(context.WithoutCancel(ctx), p, call)
	}
	c.mu.Unlock()
	select {
	case <-call.done:
		return call.results
	case <-ctx.Done():
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.gone(ctx, p)
	}
}

// gone is what a caller gets whose context ended.
func (c *resultCache) gone(ctx context.Context, p place) results {
	return c.lastKnown(p, failure{err: domain.NewError(domain.KindTimeout, "", ctx.Err())})
}

func (c *resultCache) newCall() *openCall {
	c.counter++
	call := &openCall{number: c.counter, done: make(chan struct{})}
	call.results.miss.err = domain.NewError(domain.KindInternal, "", nil) // what the callers get after a panic
	return call
}

// runAlone is run in a goroutine of its own. Shutdown ends it, and a panic (of
// a log handler that hears of the failure) must not end the process.
func (c *resultCache) runAlone(ctx context.Context, p place, call *openCall) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(c.life, cancel)()
	defer func() { _ = recover() }()
	c.run(ctx, p, call)
}

// run makes the call and sets its results.
func (c *resultCache) run(ctx context.Context, p place, call *openCall) {
	defer func() {
		c.mu.Lock()
		c.close(p, call) // after a panic
		c.mu.Unlock()
		close(call.done)
	}()
	var keys []string
	if p.key != allKeys {
		keys = []string{p.key}
	}
	named, quotaLimited, failed := c.source.Ask(ctx, p.target, keys...)
	said := make(map[string]result, len(named))
	for key, answer := range named {
		if answer.Found || !quotaLimited { // else it was perhaps not evaluated (RC-11)
			said[key] = toResult(answer)
		}
	}
	c.answered(p, call, said, quotaLimited, failed)
	// A caller who went away is no failure of fw-server.
	if failed != nil && ctx.Err() == nil {
		reportFailure(ctx, failed)
	}
}

// close: no other read joins this call. It runs with mu held.
func (c *resultCache) close(p place, call *openCall) {
	if c.open[p] == call {
		delete(c.open, p)
	}
}

// failureKey has the function of package fw that hears of failed calls: a read
// that gets a last known result has no error to look at. The start profile
// imports only the public facade, so both sides write the same type, which has
// no name.
var failureKey = struct{ FireweaveFailedCall bool }{}

func reportFailure(ctx context.Context, failed *domain.Error) {
	if report, ok := ctx.Value(failureKey).(func(*domain.Error)); ok {
		report(failed)
	}
}

func (c *resultCache) answered(p place, call *openCall, said map[string]result, quotaLimited bool, failed *domain.Error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// Before a log handler hears of a failure: a read in it must not wait for
	// this call, which waits for the handler.
	c.close(p, call)
	switch {
	case failed != nil:
		call.results = c.failed(p, failure{err: failed})
	case p.key == allKeys:
		call.results = c.answeredAll(p, call.number, said, quotaLimited)
	default:
		call.results = c.answeredOne(p, call.number, said, quotaLimited)
	}
}

// noResult is what an answer without a word about the control point gives when
// there is no last known result, as in 3.1.
func noResult(quotaLimited bool) failure {
	err := domain.NewError(domain.KindControlPointNotFound, "", nil)
	return failure{err: err, quotaLimited: quotaLimited}
}

func (c *resultCache) answeredOne(p place, call int, said map[string]result, quotaLimited bool) results {
	r, ok := said[p.key]
	if !ok {
		return c.failed(p, noResult(quotaLimited))
	}
	c.succeeded(p)
	c.keep(p, r, call)
	return results{miss: outcome{result: r}}
}

func (c *resultCache) answeredAll(p place, call int, said map[string]result, quotaLimited bool) results {
	out := results{of: make(map[string]outcome, len(said)), miss: notFound}
	if quotaLimited {
		out = c.failed(p, noResult(true))
	} else {
		c.succeeded(p)
		for key, element := range c.targets[p.target] {
			if _, ok := said[key]; !ok && key != allKeys && element.Value.(*entry).call < call {
				c.drop(element)
			}
		}
		names, _ := json.Marshal(slices.Collect(maps.Keys(said)))
		c.keep(p, result{json: names}, call)
	}
	for key, r := range said {
		c.keep(place{p.target, key}, r, call)
		out.of[key] = outcome{result: r}
	}
	return out
}

// changes is a stream message: these results, or all with nil, are not new any
// more. It also ends each wait: fw-server is there again.
func (c *resultCache) changes(keys []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.counter++
	c.changedAny = c.counter
	clear(c.outages)
	if keys == nil {
		c.changedAll = c.counter
		clear(c.changed)
	}
	for _, key := range keys {
		c.changed[key] = c.counter
	}
}

// deleteAll: after a 401 no result may stay, also not one that is still on its
// way (RC-12).
func (c *resultCache) deleteAll() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.deleteAllLocked()
}

func (c *resultCache) deleteAllLocked() {
	c.order.Init()
	clear(c.targets)
	clear(c.outages)
	clear(c.ownWaits)
	c.bytes = 0
	c.counter++
	c.cleared = c.counter
}

// Everything below runs with mu held.

func (c *resultCache) entry(p place) *entry {
	if element := c.targets[p.target][p.key]; element != nil {
		return element.Value.(*entry)
	}
	return nil
}

// fresh gives the result that is new. For all control points: the results that
// the list names, unless one of them was evicted.
func (c *resultCache) fresh(e *entry) (results, bool) {
	if e.key != allKeys {
		return results{miss: outcome{result: e.result}}, true
	}
	var keys []string
	_ = json.Unmarshal(e.json, &keys) // the cache wrote it
	out := results{of: make(map[string]outcome, len(keys)), miss: notFound}
	for _, key := range keys {
		listed := c.entry(place{e.target, key})
		if listed == nil {
			return results{}, false
		}
		out.of[key] = outcome{result: listed.result}
	}
	return out, true
}

// waiting is RC-15: the failure behind a wait for the server or for this
// control point, of all targets or of this one. When a wait is over with no
// success, this read asks fw-server, and the wait starts again for the others:
// they do not all hang on a server that is still down.
func (c *resultCache) waiting(p place) (failure, bool) {
	if c.refresh == 0 {
		return failure{}, false
	}
	for _, key := range []string{server, p.key} {
		if w := c.outages[key]; w != nil && c.isActive(*w) {
			return w.failure, true
		}
		if w, ok := c.ownWaits[place{p.target, key}]; ok && c.isActive(w) {
			return w.failure, true
		}
	}
	for _, key := range []string{server, p.key} {
		// A target that failed itself asks only for itself: it is no proof for the others.
		if w, ok := c.ownWaits[place{p.target, key}]; ok {
			c.ownWaits[place{p.target, key}] = c.wait(w.failure)
		} else if w := c.outages[key]; w != nil {
			again := c.wait(w.failure)
			again.asks = p.target
			c.outages[key] = &again
		}
	}
	return failure{}, false
}

func (c *resultCache) wait(f failure) wait {
	c.counter++
	return wait{at: time.Now(), since: c.counter, failure: f}
}

func (c *resultCache) isActive(w wait) bool {
	return w.since > c.changedAny && time.Since(w.at) < shortestRefresh
}

// succeeded ends the waits here. Other targets that failed go on waiting alone.
func (c *resultCache) succeeded(p place) {
	c.good(p.target, server)
	c.good(p.target, p.key)
}

func (c *resultCache) good(target answers.Target, key string) {
	delete(c.outages, key)
	delete(c.ownWaits, place{target, key})
}

// failed notes a failed call for the waits and gives the last known results.
//
// No answer is about the server, any other failure about the control point.
// There the target waits alone. When it is the second target that fails for
// the first time with no success in between, it is an outage and all targets
// wait. A target that keeps failing does not count again.
func (c *resultCache) failed(p place, f failure) results {
	asIs := results{miss: outcome{failure: f}}
	noCall, noAnswer := false, false
	switch f.err.Kind {
	case domain.KindAuthentication:
		c.deleteAllLocked()
		return asIs
	case domain.KindInvalidContext, domain.KindNotReady, domain.KindAlreadyClosed, domain.KindInternal:
		noCall = true // the adapter did not send it
	case domain.KindTimeout, domain.KindNetwork:
		noAnswer = f.err.Status == 0
	}
	if !noCall && !noAnswer {
		c.good(p.target, server) // an answer, also a bad one, says that the server is there
	}
	here := p.key
	if noAnswer {
		here = server
	}
	known := c.entry(p) != nil
	own := c.wait(f)
	for _, key := range []string{server, p.key} {
		// The read that asked for all had no success, however it ended: it must not ask first again.
		_, waits := c.ownWaits[place{p.target, key}]
		if w := c.outages[key]; known && w != nil && w.asks == p.target && !waits {
			c.ownWaits[place{p.target, key}] = own
		}
	}
	if noCall || f.err.Status == 400 {
		return asIs
	}
	if known {
		c.startWait(place{p.target, here}, own)
	}
	return c.lastKnown(p, f)
}

func (c *resultCache) startWait(p place, own wait) {
	if w, ok := c.ownWaits[p]; ok && c.isActive(w) {
		return // also the read that asked for all
	}
	all, failedBefore := c.outages[p.key]
	if all != nil && c.isActive(*all) {
		return // calls that were on their way when all began to wait say nothing new
	}
	if failedBefore {
		c.outages[p.key] = &own
	} else {
		c.outages[p.key] = nil
	}
	c.ownWaits[p] = own
}

// lastKnown gives the last known results after a failed call, or its error.
func (c *resultCache) lastKnown(p place, f failure) results {
	out := results{miss: outcome{failure: f}}
	if p.key != allKeys {
		if element := c.targets[p.target][p.key]; element != nil {
			out.miss = c.lastKnownOne(element, f)
		}
		return out
	}
	out.of = map[string]outcome{}
	for key, element := range c.targets[p.target] {
		if key != allKeys {
			out.of[key] = c.lastKnownOne(element, f)
		}
	}
	return out
}

func (c *resultCache) lastKnownOne(element *list.Element, f failure) outcome {
	e := element.Value.(*entry)
	if !e.found {
		return outcome{failure: f}
	}
	maxAge, ok := c.limits.MaxAgeFor[e.key]
	if !ok {
		maxAge = c.limits.MaxAge
	}
	if time.Since(e.at) >= maxAge {
		c.drop(element)
		err := domain.NewError(f.err.Kind, f.err.Message+"; the last known result is too old", f.err)
		err.Status = f.err.Status
		return outcome{failure: failure{err: err, quotaLimited: f.quotaLimited}}
	}
	return outcome{result: e.result, stale: true}
}

// keep stores a result, unless a later call or a 401 was faster.
func (c *resultCache) keep(p place, r result, call int) {
	previous := c.targets[p.target][p.key]
	if call < c.cleared || (previous != nil && previous.Value.(*entry).call > call) {
		return
	}
	e := &entry{place: p, result: r, at: time.Now(), call: call}
	if e.size() > c.limits.MaxBytes {
		if previous != nil {
			c.drop(previous)
		}
		return
	}
	if previous != nil {
		c.bytes -= previous.Value.(*entry).size()
		previous.Value = e
		c.order.MoveToBack(previous)
	} else {
		if c.targets[p.target] == nil {
			c.targets[p.target] = map[string]*list.Element{}
		}
		c.targets[p.target][p.key] = c.order.PushBack(e)
	}
	c.bytes += e.size()
	for c.order.Len() > c.limits.MaxEntries || c.bytes > c.limits.MaxBytes {
		c.drop(c.order.Front())
	}
}

// drop deletes a result and the state of its waits.
func (c *resultCache) drop(element *list.Element) {
	e := c.order.Remove(element).(*entry)
	c.bytes -= e.size()
	delete(c.ownWaits, e.place)
	delete(c.targets[e.target], e.key)
	if len(c.targets[e.target]) == 0 {
		delete(c.targets, e.target)
		delete(c.ownWaits, place{e.target, server})
	}
}
