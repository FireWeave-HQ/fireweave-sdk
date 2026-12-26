/** The change stream of the web SDK (spec/result-cache.md section 8), for what contracts/cache/ cannot say. */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fw, resetForTests, start } from '@fireweaveai/web-sdk/start';
import type { StartOptions } from '@fireweaveai/web-sdk/start';
import { BROWSER_KEY, FakeClock, FakeServer, setVisible, settle } from './fake-fw-server.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

let clock: FakeClock;
let server: FakeServer;
let lines: string[];
let states: string[];
const originalError = console.error;

beforeEach(async () => {
  await resetForTests();
  localStorage.clear();
  clock = new FakeClock(0.5);
  server = new FakeServer();
  server.answer = { decisions: { a: true, b: true } };
  lines = [];
  states = [];
  console.error = () => undefined;
});
afterEach(async () => {
  await resetForTests();
  clock.restore();
  setVisible(true);
  console.error = originalError;
});

/** Starts, lets the stream open, and counts from there. */
const begin = async (options: StartOptions = {}): Promise<void> => {
  await start({ key: BROWSER_KEY, fetch: server.fetch, stream: true, log: (line) => void lines.push(line), ...options });
  fw.subscribe((state) => states.push(state));
  await clock.advance(0);
};
const a = () => fw.controlPoints.getBooleanDetails('a', false);
/** Keeps the open stream alive for some minutes. */
const live = async (ms: number): Promise<void> => {
  for (let left = ms; left > 0; left -= 15 * SECOND) {
    await clock.advance(Math.min(left, 15 * SECOND));
    server.send(': keepalive\n\n');
  }
};

test('the request has the key in a header, and the stream uses the url of start()', async () => {
  await begin({ url: '/fw' });
  assert.equal(server.streams, 1);
  assert.ok(server.paths.includes('/fw/v1/control-points/stream'));
  assert.deepEqual([server.streamInit?.method, server.streamInit?.body], ['POST', '{}']);
  assert.deepEqual(server.streamInit?.headers, {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: `Bearer ${BROWSER_KEY}`,
  });
});

test('a hidden page closes the stream; visible again it opens it and loads one time', async () => {
  await begin();
  assert.deepEqual([server.calls, server.open], [1, 1]);
  setVisible(false);
  await settle();
  assert.equal(server.open, 0);
  await clock.advance(30 * MINUTE);
  assert.deepEqual([server.calls, server.streams], [1, 1]);
  setVisible(true);
  await clock.advance(0);
  assert.deepEqual([server.calls, server.streams, server.open], [2, 2, 1]);
  await live(4 * MINUTE);
  assert.equal(server.calls, 2);
});

test('with a stream, a short time away is one load too: a message can be lost', async () => {
  await begin();
  setVisible(false);
  await clock.advance(SECOND);
  setVisible(true);
  await clock.advance(SECOND);
  assert.deepEqual([server.calls, server.streams], [2, 2]);
});

test('visible again after a failed load: one load, also when the stream opens before its answer', async () => {
  await begin();
  server.answer = { networkError: true };
  await live(5 * MINUTE);
  assert.equal(server.calls, 2);
  assert.equal(a().reason, 'STALE');
  setVisible(false);
  let release!: () => void;
  server.gate = new Promise((resolve) => (release = resolve));
  server.answer = { decisions: { a: true } };
  setVisible(true);
  await clock.advance(0);
  assert.equal(server.streams, 2);
  release();
  await settle();
  assert.equal(server.calls, 3);
  assert.equal(a().reason, 'TARGETING_MATCH');
});

test('the first opening after a failed first load loads one time', async () => {
  server.answer = { networkError: true };
  await start({ key: BROWSER_KEY, fetch: server.fetch, stream: true, log: () => undefined });
  server.answer = { decisions: { a: true } };
  await clock.advance(0);
  assert.equal(server.calls, 2);
  assert.equal(a().value, true);
});

test('messages in one spread are one load, of all their keys', async () => {
  await begin();
  server.change(['a'], 10 * SECOND);
  await clock.advance(SECOND);
  server.change(['b'], 10 * SECOND);
  server.change([], 10 * SECOND);
  await clock.advance(4 * SECOND);
  assert.deepEqual([server.calls, server.requestedKeys], [2, ['a', 'b']]);
  server.change(['a'], 10 * SECOND);
  await settle();
  server.change(undefined, 10 * SECOND);
  await clock.advance(5 * SECOND);
  assert.deepEqual([server.calls, server.requestedKeys], [3, undefined]);
});

test('a message that names nothing loads nothing', async () => {
  await begin();
  server.change([], 0);
  await clock.advance(MINUTE / 4);
  assert.equal(server.calls, 1);
});

test('a message that waits when the page gets hidden is part of the one load on return', async () => {
  await begin();
  server.change(['a'], 10 * SECOND);
  await settle();
  setVisible(false);
  await clock.advance(MINUTE);
  assert.equal(server.calls, 1);
  setVisible(true);
  await clock.advance(MINUTE / 4);
  assert.deepEqual([server.calls, server.requestedKeys], [2, undefined]);
});

test('a load of some keys: a missing answer keeps the last known result, a control point that is gone is gone', async () => {
  await begin();
  server.answer = { body: { decisions: [] } };
  server.change(['a'], 0);
  await clock.advance(0);
  assert.deepEqual([a().value, a().reason], [true, 'STALE']);
  assert.equal(fw.controlPoints.getBooleanDetails('b', false).reason, 'TARGETING_MATCH');
  server.answer = { decisions: { b: true } };
  server.change(['a'], 0);
  await clock.advance(0);
  assert.equal(a().errorKind, 'ControlPointNotFound');
});

test('after a load of some keys that failed, the next message loads all', async () => {
  await begin();
  server.answer = { status: 502 };
  server.change(['a'], 0);
  await clock.advance(0);
  assert.equal(fw.controlPoints.getBooleanDetails('b', false).reason, 'STALE');
  server.answer = { decisions: { a: false, b: true } };
  server.change(['a'], 0);
  await clock.advance(0);
  assert.equal(server.requestedKeys, undefined);
  assert.equal(fw.controlPoints.getBooleanDetails('b', false).reason, 'TARGETING_MATCH');
});

test('with a slow server: one load at a time, one load for all that comes in between, and reset() does not wait for it', async () => {
  await begin();
  await fw.identify('alice');
  const before = server.calls;
  const gates: Array<() => void> = [];
  server.answer = { decisions: { a: false } };
  const hold = () => (server.gate = new Promise((resolve) => gates.push(resolve)));
  hold();
  for (let i = 0; i < 30; i += 1) {
    server.change([`k${i}`], 0);
    await clock.advance(20);
  }
  for (let i = 0; i < 10; i += 1) {
    setVisible(false);
    setVisible(true);
  }
  await settle();
  assert.equal(server.calls - before, 1);
  server.gate = undefined;
  server.answer = { decisions: { a: true, device: true } };
  await fw.reset();
  assert.equal(server.targets.at(-1), fw.deviceId());
  assert.equal(a().value, true);
  gates[0]!();
  await clock.advance(0);
  assert.equal(a().value, true, 'the answer for alice is dropped');
  assert.equal(server.calls - before, 3, 'one load for the messages and the returns');
  assert.equal(server.targets.at(-1), fw.deviceId());
});

test('shutdown while a load waits for identify ends everything', async () => {
  await begin();
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => void rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  const before = server.calls;
  server.gate = new Promise(() => undefined);
  void fw.identify('alice');
  await settle();
  server.change(['a'], 0);
  await clock.advance(0);
  assert.equal(server.calls, before + 1, 'the message waits for the load of identify');
  await fw.shutdown();
  server.gate = undefined;
  await clock.advance(MINUTE);
  process.off('unhandledRejection', onRejection);
  assert.deepEqual([rejections, clock.pending(), server.open], [[], 0, 0]);
});

test('a message during a load keeps its own spread; also one during the load of identify', async () => {
  await begin();
  let release!: () => void;
  server.gate = new Promise((resolve) => (release = resolve));
  const alice = fw.identify('alice');
  await settle();
  server.change(['a'], 0);
  await clock.advance(0);
  assert.equal(server.calls, 2);
  release();
  await alice;
  await settle();
  assert.deepEqual([server.calls, server.requestedKeys, server.targets.at(-1)], [3, ['a'], 'alice']);
  server.gate = new Promise((resolve) => (release = resolve));
  server.change(['a'], 0);
  await clock.advance(0);
  server.change(['b'], 10 * SECOND);
  await settle();
  release();
  await clock.advance(5 * SECOND - 1);
  assert.equal(server.calls, 4);
  await clock.advance(1);
  assert.deepEqual([server.calls, server.requestedKeys], [5, ['b']]);
});

test('a stream that opens again after 0 seconds loads one time too', async () => {
  await begin();
  await live(MINUTE);
  Math.random = () => 0;
  server.end();
  await settle();
  assert.deepEqual([server.calls, server.streams], [2, 2]);
});

test('a stream that opens after a wait loads one time: at a return, after SERVER_STOPPING, with no timer', async () => {
  server.streamAnswer = { status: 503, error: 'SERVER_STOPPING' };
  await begin({ refreshIntervalMs: 0 });
  setVisible(false);
  setVisible(true);
  await settle();
  assert.deepEqual([server.calls, server.streams], [2, 1]);
  server.streamAnswer = {};
  server.answer = { decisions: { a: false } };
  await clock.advance(10 * SECOND);
  assert.deepEqual([server.calls, server.streams, a().value], [3, 2, false]);
});

test('a fetch that ignores the signal: a silent stream is opened again, and no timer is left', async () => {
  await begin({
    fetch: ((url: string, init: RequestInit) => server.fetch(url, url.endsWith('/stream') ? { ...init, signal: null } : init)) as typeof fetch,
  });
  await clock.advance(30 * SECOND);
  await clock.advance(10 * SECOND);
  assert.equal(server.streams, 2);
  setVisible(false);
  await settle();
  server.send(': keepalive\n\n');
  await settle();
  await fw.shutdown();
  await settle();
  assert.equal(clock.pending(), 0);
  setVisible(true);
  let streams = 0;
  await begin({ fetch: ((url: string, init: RequestInit) => (url.endsWith('/stream') ? ((streams += 1), new Promise(() => undefined)) : server.fetch(url, init))) as typeof fetch });
  await clock.advance(4 * MINUTE);
  assert.equal(streams, 2);
});

test('data that cannot be read means all; other events and pieces of a line are nothing', async () => {
  await begin();
  server.send('event: hello\ndata: {}\n\n: keepalive\n\n');
  await clock.advance(0);
  assert.equal(server.calls, 1);
  for (const data of ['{', 'null', '{"keys":[1],"spreadMs":-5}', '{"keys":"a","spreadMs":"x"}']) {
    const before: number = server.calls;
    server.send(`event: change\r\ndata: ${data}\r\n\r\n`);
    await clock.advance(0);
    assert.deepEqual([server.calls, server.requestedKeys], [before + 1, undefined], data);
  }
  server.send('event: cha');
  await settle();
  server.send('nge\ndata: {"keys":["b"],"spr');
  await settle();
  server.send('eadMs":0}\n\n');
  await clock.advance(0);
  assert.deepEqual(server.requestedKeys, ['b']);
});

test('a refused preflight does not change the state: one line, and a new try after 1 to 5 minutes', async () => {
  server.streamAnswer = { networkError: true };
  await begin();
  assert.deepEqual([fw.status().state, fw.status().problem, states], ['READY', undefined, []]);
  await clock.advance(3 * MINUTE - 1);
  assert.equal(server.streams, 1);
  await clock.advance(1);
  assert.equal(server.streams, 2);
  await clock.advance(60 * MINUTE);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /No change stream/);
  assert.deepEqual([fw.status().state, states], ['READY', []]);
});

test('after 400, 401 or 404 there is no new try, also not when the page is visible again', async () => {
  for (const status of [400, 401, 404]) {
    await resetForTests();
    server.streams = 0;
    server.streamAnswer = { status };
    await begin();
    setVisible(false);
    setVisible(true);
    await clock.advance(60 * MINUTE);
    assert.equal(server.streams, 1, String(status));
    assert.deepEqual([fw.status().state, a().value, a().reason], ['READY', true, 'TARGETING_MATCH'], 'a 401 of the stream changes no result');
  }
});

test('the wait after a failure goes on when a person leaves the page and comes back', async () => {
  server.streamAnswer = { status: 503, error: 'STREAM_NOT_AVAILABLE' };
  await begin();
  for (let i = 0; i < 5; i += 1) {
    setVisible(false);
    setVisible(true);
    await clock.advance(SECOND);
  }
  assert.equal(server.streams, 1);
  await clock.advance(3 * MINUTE);
  assert.equal(server.streams, 2);
});

test('a server that stops, and a stream of 30 seconds or more: again after 0 to 20 seconds', async () => {
  server.streamAnswer = { status: 503, error: 'SERVER_STOPPING' };
  await begin();
  server.streamAnswer = {};
  await clock.advance(10 * SECOND);
  assert.equal(server.streams, 2);
  await live(MINUTE);
  server.end();
  await settle();
  await clock.advance(10 * SECOND);
  assert.equal(server.streams, 3);
  assert.deepEqual(lines, []);
});

test('no stream: an HTML page, no byte in 30 seconds, an end at once', async () => {
  for (const answer of [{ html: true }, { silent: true }, {}] as const) {
    await resetForTests();
    server.streams = 0;
    server.streamAnswer = answer;
    await begin();
    const calls = server.calls;
    if (!('html' in answer) && !('silent' in answer)) server.end();
    await clock.advance(30 * SECOND);
    assert.equal(server.streams, 1);
    await clock.advance(3 * MINUTE);
    assert.equal(server.streams, 2, JSON.stringify(answer));
    assert.ok(server.calls - calls <= 1);
  }
});

test('30 seconds without a byte end an open stream', async () => {
  await begin();
  await live(MINUTE);
  await clock.advance(30 * SECOND);
  assert.equal(server.open, 0);
  await clock.advance(10 * SECOND);
  assert.equal(server.open, 1);
});

test('shutdown closes the stream and ends each timer', async () => {
  await begin();
  server.change(['a'], 10 * SECOND);
  await settle();
  await fw.shutdown();
  await settle();
  assert.deepEqual([server.open, clock.pending()], [0, 0]);
  setVisible(false);
  setVisible(true);
  await clock.advance(60 * MINUTE);
  assert.deepEqual([server.calls, server.streams], [1, 1]);
});

test('refreshIntervalMs 0 with stream: only messages, no timer', async () => {
  await begin({ refreshIntervalMs: 0 });
  await live(20 * MINUTE);
  assert.equal(server.calls, 1);
  server.change(['a'], 0);
  await clock.advance(0);
  assert.equal(server.calls, 2);
});

test('a log function that throws, and a transport that is not one of fetch, do not end anything', async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => void rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    let streams = 0;
    await begin({
      log: () => {
        throw new Error('a bug of the app');
      },
      fetch: (async (url: string, init: RequestInit) => {
        if (!url.endsWith('/stream')) return server.fetch(url, init);
        streams += 1;
        return streams === 1 ? { status: 200 } : undefined;
      }) as typeof fetch,
    });
    await clock.advance(6 * MINUTE);
    assert.equal(streams, 3);
    assert.deepEqual(rejections, []);
    assert.equal(a().value, true);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test('start() two times: stream alone is stream with 5 minutes', async () => {
  await begin();
  await start({ key: BROWSER_KEY, stream: true, refreshIntervalMs: 5 * MINUTE });
  const errors: string[] = [];
  console.error = (line: string) => void errors.push(line);
  await start({ key: BROWSER_KEY, stream: true });
  assert.equal(errors.length, 0);
  await start({ key: BROWSER_KEY });
  assert.equal(errors.length, 1);
});
