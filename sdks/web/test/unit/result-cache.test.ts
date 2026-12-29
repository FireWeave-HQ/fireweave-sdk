/** Results of the web SDK (spec/result-cache.md section 7), for what contracts/cache/ cannot say. */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { FireweaveRemoteWebAdapter, FireweaveWebRuntime, InMemoryWebAdapter } from '@fireweaveai/web-sdk';
import type { JsonValue } from '@fireweaveai/web-sdk';
import { fw, resetForTests, start } from '@fireweaveai/web-sdk/start';
import type { FireweaveWebStart, StartOptions } from '@fireweaveai/web-sdk/start';
import { BROWSER_KEY, FakeClock, FakeServer, setVisible, settle } from './fake-fw-server.ts';

const RECORD = 'fireweave.results';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let clock: FakeClock;
let server: FakeServer;
let lines: string[];
let errors: string[];
const originalError = console.error;

beforeEach(async () => {
  await resetForTests();
  localStorage.clear();
  clock = new FakeClock();
  server = new FakeServer();
  server.answer = { decisions: { a: true, b: 'x' } };
  lines = [];
  errors = [];
  console.error = (line: string) => void errors.push(line);
});
afterEach(async () => {
  await resetForTests();
  clock.restore();
  setVisible(true);
  console.error = originalError;
});

const begin = (options: StartOptions = {}): Promise<void> =>
  start({ key: BROWSER_KEY, fetch: server.fetch, log: (line) => void lines.push(line), ...options });
/** A new page of the same visitor. */
const reload = async (options: StartOptions = {}): Promise<void> => {
  await resetForTests();
  await begin(options);
};
const a = () => {
  const { value, reason, errorKind } = fw.controlPoints.getBooleanDetails('a', false);
  return [value, reason, ...(errorKind !== undefined ? [errorKind] : [])];
};
const offline = { networkError: true } as const;

// ── loads ───────────────────────────────────────────────────────────────────

test('a hidden page loads nothing; when it is visible again it loads one time', async () => {
  await begin({ refreshIntervalMs: MINUTE });
  setVisible(false);
  await clock.advance(30 * MINUTE);
  assert.equal(server.calls, 1);
  setVisible(true);
  await settle();
  assert.equal(server.calls, 2);
  await clock.advance(MINUTE);
  assert.equal(server.calls, 3, 'the timer runs again');
});

test('a short time away is no load: the timer goes on with the time that is left', async () => {
  await begin({ refreshIntervalMs: MINUTE });
  await clock.advance(20_000);
  for (let i = 0; i < 5; i += 1) {
    setVisible(false);
    await clock.advance(1_000);
    setVisible(true);
    await settle();
  }
  assert.equal(server.calls, 1);
  await clock.advance(34_999);
  assert.equal(server.calls, 1);
  await clock.advance(1);
  setVisible(false);
  setVisible(true);
  await settle();
  assert.equal(server.calls, 2);
  setVisible(false);
  await clock.advance(MINUTE);
  setVisible(true);
  await settle();
  assert.equal(server.calls, 3, 'as old as the interval');
  setVisible(false);
  clock.now -= DAY;
  setVisible(true);
  await settle();
  assert.equal(server.calls, 4, 'a clock that went back: an age below zero is old');
});

test('a page that starts hidden has no timer until a person sees it', async () => {
  setVisible(false);
  await begin({ refreshIntervalMs: MINUTE });
  await clock.advance(10 * MINUTE);
  assert.equal(server.calls, 1);
});

test('when the network is back, a page whose last load failed loads at once', async () => {
  await begin({ refreshIntervalMs: 10 * MINUTE });
  window.dispatchEvent(new Event('online'));
  await settle();
  assert.equal(server.calls, 1, 'the last load succeeded');
  server.answer = offline;
  await clock.advance(10 * MINUTE);
  assert.deepEqual(a(), [true, 'STALE']);
  server.answer = { decisions: { a: true } };
  window.dispatchEvent(new Event('online'));
  await settle();
  assert.equal(server.calls, 3);
  assert.deepEqual(a(), [true, 'TARGETING_MATCH']);
});

test('the network comes back while nobody sees the page: the load waits for the person', async () => {
  await begin({ refreshIntervalMs: MINUTE });
  server.answer = offline;
  await clock.advance(MINUTE);
  setVisible(false);
  window.dispatchEvent(new Event('online'));
  await clock.advance(1_000);
  assert.equal(server.calls, 2);
  setVisible(true);
  await settle();
  assert.equal(server.calls, 3);
});

test('an interval of 24 hours: the result is not too old at the first failed refresh', async () => {
  await begin({ refreshIntervalMs: DAY });
  server.answer = offline;
  await clock.advance(DAY + MINUTE);
  assert.equal(server.calls, 2);
  assert.deepEqual(a(), [true, 'STALE']);
});

test('without an option nothing but a load of 3.1 calls fw-server', async () => {
  await begin();
  server.answer = offline;
  await fw.identify('user-1');
  const before = server.paths.length;
  setVisible(false);
  setVisible(true);
  window.dispatchEvent(new Event('online'));
  await clock.advance(2 * DAY);
  assert.equal(server.paths.length, before);
  assert.equal(clock.pending(), 0);
});

test('shutdown ends the timer', async () => {
  await begin({ refreshIntervalMs: MINUTE });
  await fw.shutdown();
  assert.equal(clock.pending(), 0);
  setVisible(false);
  setVisible(true);
  await clock.advance(DAY);
  assert.equal(server.calls, 1);
});

test('the last target wins when two loads run at the same time', async () => {
  const answers = new Map<string, () => void>();
  const refusals = new Map<string, () => void>();
  const runtime = new FireweaveWebRuntime({
    name: 'other',
    async initialize() {},
    prefetch: ({ targetingKey }) =>
      new Promise((resolve, reject) => {
        refusals.set(targetingKey!, () => reject(new Error('down')));
        answers.set(targetingKey!, () => resolve(new Map([['who', { found: true, value: targetingKey! }]])));
      }),
    async shutdown() {},
    features: () => ({}),
  });
  const one = runtime.setContext({ targetingKey: 'one' });
  const two = runtime.setContext({ targetingKey: 'two' });
  await settle();
  answers.get('two')!();
  await two;
  answers.get('one')!();
  await one;
  assert.equal(runtime.evaluateSync('who', 'string', '').value, 'two');
  const alice = runtime.setContext({ targetingKey: 'alice' });
  const bob = runtime.setContext({ targetingKey: 'bob' });
  await settle();
  refusals.get('bob')!();
  await bob;
  answers.get('alice')!();
  await alice;
  assert.equal(runtime.evaluateSync('who', 'string', '').value, '', 'also when the load of the last target failed');
  void runtime.setContext({ targetingKey: 'two' });
  const three = runtime.refresh();
  await settle();
  await runtime.shutdown();
  answers.get('two')!();
  await three;
  assert.equal(runtime.getState(), 'SHUTDOWN');
});

// ── failed loads ────────────────────────────────────────────────────────────

test('an answer that says nothing about a control point keeps its last known result', async () => {
  for (const answer of [{ body: {} }, { decisions: { b: 'y' }, quotaLimited: true }, { body: { quotaLimited: true, decisions: [{ controlPointKey: 'a', value: null, found: false }] } }] as const) {
    server.answer = { decisions: { a: true, b: 'x' } };
    await reload();
    server.answer = answer as typeof server.answer;
    await fw.client()!.runtime.refresh();
    assert.deepEqual(a(), [true, 'STALE'], JSON.stringify(answer));
    await clock.advance(DAY);
    assert.deepEqual(a(), [false, 'ERROR', 'ControlPointNotFound']);
    server.answer = { decisions: { b: 'z' } };
    await fw.client()!.runtime.refresh();
    assert.deepEqual(a(), [false, 'ERROR', 'ControlPointNotFound'], 'now it does not exist');
    assert.equal(fw.controlPoints.getStringValue('b', ''), 'z');
  }
  server.answer = { body: {} };
  localStorage.clear();
  await reload();
  assert.equal(fw.status().state, 'READY', 'without a last known result: as in 3.1');
  assert.deepEqual(a(), [false, 'ERROR', 'ControlPointNotFound']);
});

test('a status that is not 2xx is a failure', async () => {
  await begin();
  for (const status of [304, 400, 404, 429, 503]) {
    server.answer = { status };
    await fw.client()!.runtime.refresh();
    assert.deepEqual(a(), [true, 'STALE'], String(status));
  }
});

test('the status is in the error of the adapter', async () => {
  const adapter = new FireweaveRemoteWebAdapter({ apiUrl: 'http://localhost:1', apiKey: BROWSER_KEY, fetch: server.fetch });
  await adapter.initialize();
  server.answer = { status: 400 };
  await assert.rejects(adapter.prefetch({ targetingKey: 'u', attributes: {} }), (err: Error) => {
    assert.deepEqual(err.cause, { status: 400 });
    return true;
  });
});

test('maxAgeForMs of one control point; the message says why', async () => {
  await begin({ cache: { maxAgeForMs: { a: MINUTE } } });
  server.answer = offline;
  await fw.client()!.runtime.refresh();
  await clock.advance(MINUTE);
  assert.match(fw.controlPoints.getBooleanDetails('a', false).errorMessage ?? '', /the last known result is too old/);
  assert.deepEqual(a(), [false, 'ERROR', 'Network']);
  assert.equal(fw.controlPoints.getStringDetails('b', '').reason, 'STALE');
});

test('an age below zero is too old', async () => {
  await begin();
  server.answer = offline;
  await fw.client()!.runtime.refresh();
  clock.now -= 2 * DAY;
  assert.deepEqual(a(), [false, 'ERROR', 'Network']);
});

test('a change of the target that fails gives the default with the error, never the results of the person before', async () => {
  const gone = [false, 'ERROR', 'Network'];
  await begin();
  for (const change of [() => fw.identify('alice'), () => fw.identify('bob'), () => fw.reset(), () => fw.forget()]) {
    server.answer = { decisions: { a: true } };
    await fw.client()!.runtime.refresh();
    assert.deepEqual(a(), [true, 'TARGETING_MATCH']);
    server.answer = offline;
    await change();
    assert.deepEqual(a(), gone);
    await fw.client()!.runtime.refresh();
    assert.deepEqual(a(), gone, 'also after the next failure');
  }
  server.answer = { decisions: { a: true } };
  await fw.client()!.runtime.refresh();
  assert.deepEqual(a(), [true, 'TARGETING_MATCH']);
  server.answer = offline;
  await fw.client()!.runtime.refresh();
  assert.equal(fw.controlPoints.getBooleanDetails('missing', false).reason, 'STALE', 'as in 3.1');
});

test('stored results never go to another person', async () => {
  await begin();
  await fw.identify('alice');
  server.answer = offline;
  await reload();
  assert.deepEqual(a(), [true, 'STALE'], 'alice, without a network');
  await fw.identify('bob');
  assert.deepEqual(a(), [false, 'ERROR', 'Network']);
  await fw.client()!.runtime.refresh();
  assert.deepEqual(a(), [false, 'ERROR', 'Network']);
  await reload();
  assert.equal(a()[0], false);
});

test('stored results of the new target are its last known results', async () => {
  await begin({ deviceId: 'd' });
  await fw.identify('alice');
  localStorage.removeItem('fireweave.identity');
  server.answer = { status: 502 };
  const record = localStorage.getItem(RECORD)!;
  await reload({ deviceId: 'd' });
  localStorage.setItem(RECORD, record);
  await fw.identify('alice');
  assert.deepEqual(a(), [true, 'STALE']);
});

test('an answer never replaces a result of a later load', async () => {
  const waiting: Array<(value?: JsonValue) => void> = [];
  const runtime = new FireweaveWebRuntime({
    name: 'other',
    async initialize() {},
    prefetch: (_context, options) =>
      new Promise((resolve, reject) =>
        waiting.push((value) =>
          value === undefined
            ? reject(new Error('down'))
            : resolve(typeof value === 'object' ? new Map() : new Map((options?.controlPointKeys ?? ['a', 'b']).map((key) => [key, { found: true, value }]))),
        ),
      ),
    async shutdown() {},
    features: () => ({}),
  });
  const read = () => ['a', 'b'].map((key) => runtime.evaluateSync(key, 'number', 0)).map(({ value, reason }) => `${value} ${reason}`);
  const NEW = 'TARGETING_MATCH';
  const load = (keys?: string[]) => runtime.refresh(keys !== undefined ? { controlPointKeys: keys } : {});
  const end = async (n: number, value?: JsonValue) => {
    waiting[n]!(value);
    await settle();
  };
  void runtime.setContext({ targetingKey: 'u' });
  await settle();
  await end(0, 1);
  void load();
  void load(['a']);
  await settle();
  await end(2, 3);
  await end(1, 2);
  assert.deepEqual(read(), [`3 ${NEW}`, `2 ${NEW}`], 'an older load of all does not touch a');
  void load(['a']);
  void load();
  void load();
  await settle();
  await end(5, 6);
  await end(3, 4);
  await end(4);
  assert.deepEqual(read(), [`6 ${NEW}`, `6 ${NEW}`], 'older loads, one good and one that failed, change nothing');
  void load();
  void load();
  await settle();
  waiting[7]!({ gone: true });
  await settle();
  await end(6, 9);
  assert.equal(runtime.evaluateSync('b', 'number', 0).errorKind, 'ControlPointNotFound', 'what a later load removed stays away');
  void load();
  await settle();
  await end(8, 6);
  void load(['a']);
  void load();
  await settle();
  await end(10);
  await end(9, 7);
  assert.deepEqual(read(), ['7 STALE', '6 STALE'], 'a load of a does not make b new');
});

test('an older load of all does not bring back what a later load of given keys removed', async () => {
  const ON = { controlPointKey: 'a', value: true, reason: 'TARGETING_MATCH', found: true };
  const GONE = { controlPointKey: 'a', value: null, reason: 'ERROR', found: false };
  for (const [first, expected] of [
    [[ON], [false, 'ERROR', 'ControlPointNotFound']],
    [[], [false, 'ERROR', 'ControlPointNotFound']],
  ] as const) {
    server.answer = { body: { decisions: [...first] } };
    await reload();
    const { runtime } = fw.client()!;
    let release!: () => void;
    server.gate = new Promise((resolve) => (release = resolve));
    server.answer = { body: { decisions: [ON] } };
    const older = runtime.refresh();
    await settle();
    server.gate = undefined;
    server.answer = { body: { decisions: [GONE] } };
    await runtime.refresh({ controlPointKeys: ['a'] });
    assert.deepEqual(a(), expected);
    release();
    await older;
    assert.deepEqual(a(), expected, `a known before: ${first.length > 0}`);
  }
});

// ── stored results ──────────────────────────────────────────────────────────

test('a page that starts without a network gives the stored results, until maxAge', async () => {
  await begin();
  await clock.advance(DAY - MINUTE);
  server.answer = offline;
  let release!: () => void;
  server.gate = new Promise((resolve) => (release = resolve));
  await resetForTests();
  const ready = begin();
  await settle();
  assert.deepEqual(a(), [false, 'ERROR', 'NotReady'], 'while the first load runs: as in 3.1');
  release();
  await ready;
  assert.deepEqual(a(), [true, 'STALE']);
  await clock.advance(MINUTE);
  assert.deepEqual(a(), [false, 'ERROR', 'Network']);
});

test('an answer without decisions at the first load also gives the stored results', async () => {
  await begin();
  server.answer = { body: {} };
  await reload();
  assert.deepEqual(a(), [true, 'STALE']);
});

test('a record is for one key, url, environment and target', async () => {
  const same = { environment: 'eu', url: 'http://localhost:1', deviceId: 'device-1' };
  for (const other of [{ key: `${BROWSER_KEY}2` }, { url: 'http://localhost:2' }, { environment: 'us' }, { deviceId: 'device-2' }]) {
    server.answer = { decisions: { a: true } };
    await reload(same);
    server.answer = offline;
    await reload(same);
    assert.deepEqual(a(), [true, 'STALE']);
    await reload({ ...same, ...other });
    assert.deepEqual(a(), [false, 'STALE'], JSON.stringify(other));
  }
});

test('another target, reset() and forget() delete the record', async () => {
  await begin();
  for (const change of [() => fw.identify('user-1'), () => fw.reset(), () => fw.forget()]) {
    server.answer = { decisions: { a: true } };
    await fw.client()!.runtime.refresh();
    assert.notEqual(localStorage.getItem(RECORD), null);
    server.answer = offline;
    await change();
    assert.equal(localStorage.getItem(RECORD), null);
  }
  await fw.client()!.runtime.refresh();
  assert.equal(localStorage.length, 0, 'after forget() nothing is stored');
});

test('reset() of a visitor who is not signed in changes nothing, as in 3.1', async () => {
  await begin();
  await fw.reset();
  assert.equal(server.calls, 1);
  assert.deepEqual(a(), [true, 'TARGETING_MATCH']);
  assert.notEqual(localStorage.getItem(RECORD), null);
});

test('cache.disabled stores nothing, and deletes the record of an earlier visit', async () => {
  await begin();
  assert.notEqual(localStorage.getItem(RECORD), null);
  await reload({ cache: { disabled: true } });
  assert.equal(localStorage.getItem(RECORD), null);
  await fw.client()!.runtime.refresh();
  assert.equal(localStorage.getItem(RECORD), null);
  assert.deepEqual(a(), [true, 'TARGETING_MATCH']);
});

test('cache.disabled: a sign-out deletes the record that another tab wrote', async () => {
  await begin();
  const record = localStorage.getItem(RECORD)!;
  await reload({ cache: { disabled: true } });
  await fw.identify('user-1');
  localStorage.setItem(RECORD, record);
  await fw.reset();
  assert.equal(localStorage.getItem(RECORD), null);
});

test('cache.disabled: an answer for some keys does not come back after a later load failed', async () => {
  await begin({ cache: { disabled: true } });
  const { runtime } = fw.client()!;
  let release!: () => void;
  server.gate = new Promise((resolve) => (release = resolve));
  const older = runtime.refresh({ controlPointKeys: ['a'] });
  await settle();
  server.gate = undefined;
  server.answer = offline;
  await runtime.refresh();
  assert.deepEqual(a(), [false, 'ERROR', 'Network']);
  server.answer = { decisions: { a: true, b: 'x' } };
  release();
  await older;
  assert.deepEqual(a(), [false, 'ERROR', 'Network']);
  await runtime.refresh();
  assert.deepEqual(a(), [true, 'TARGETING_MATCH']);
});

test("persistence 'memory' writes no results, and deletes them when it comes later", async () => {
  await begin({ persistence: 'memory' });
  assert.equal(localStorage.length, 0);
  await reload();
  assert.notEqual(localStorage.getItem(RECORD), null);
  fw.setPersistence('memory');
  await fw.client()!.runtime.refresh();
  assert.equal(localStorage.length, 0);
});

test('local mode writes nothing', async () => {
  await start({ mode: 'local', controlPoints: { a: { local: true } }, log: () => undefined });
  assert.equal(localStorage.length, 0);
});

test('after a sign-out in one tab another tab writes no record again', async () => {
  await begin();
  await fw.identify('alice');
  const refresh = () => fw.client()!.runtime.refresh();
  await refresh();
  assert.notEqual(localStorage.getItem(RECORD), null);
  localStorage.removeItem('fireweave.identity');
  localStorage.removeItem(RECORD);
  await refresh();
  assert.equal(localStorage.getItem(RECORD), null, 'reset() in the other tab');
  localStorage.setItem('fireweave.identity', 'bob');
  await refresh();
  assert.equal(localStorage.getItem(RECORD), null, 'bob signed in there');
  await fw.reset();
  assert.notEqual(localStorage.getItem(RECORD), null);
  localStorage.clear();
  await refresh();
  assert.equal(localStorage.length, 0, 'forget() in the other tab');
  fw.setPersistence('memory');
  fw.setPersistence('localStorage');
  await refresh();
  assert.notEqual(localStorage.getItem(RECORD), null);
});

test('a change of the user in this tab deletes the record of a user who signed in in another tab', async () => {
  await begin();
  await fw.identify('bob');
  const [record, device] = [localStorage.getItem(RECORD)!, fw.deviceId()!];
  for (const change of [() => fw.identify('carol'), () => fw.reset()]) {
    localStorage.clear();
    localStorage.setItem('fireweave.device-id', device);
    server.answer = { decisions: { a: true } };
    await reload();
    await fw.identify('alice');
    localStorage.setItem('fireweave.identity', 'bob');
    localStorage.setItem(RECORD, record);
    server.answer = offline;
    await change();
    assert.equal(localStorage.getItem(RECORD), null);
    server.answer = { decisions: { a: true } };
    await fw.client()!.runtime.refresh();
    assert.notEqual(localStorage.getItem(RECORD), null, 'this tab stores its own results again');
  }
});

test("start({ persistence: 'memory' }) deletes the record of an earlier visit", async () => {
  await begin();
  await reload({ persistence: 'memory' });
  assert.equal(localStorage.getItem(RECORD), null);
});

test('an offline start of another project on this origin leaves the record alone', async () => {
  await begin();
  server.answer = offline;
  await reload({ key: `${BROWSER_KEY}2` });
  assert.equal(a()[0], false);
  await reload();
  assert.deepEqual(a(), [true, 'STALE']);
});

test('a log function that throws does not make a good load old', async () => {
  await begin({
    cache: { maxBytes: 1 },
    log: () => {
      throw new Error('a bug of the app');
    },
  });
  assert.deepEqual(a(), [true, 'TARGETING_MATCH']);
});

test('the record has no key and no device id of the app', async () => {
  await begin({ deviceId: 'analytics-123' });
  const record = localStorage.getItem(RECORD) ?? '';
  assert.match(record, /^\{"v":1,/);
  assert.doesNotMatch(record, /analytics-123|fw_public_/);
});

test('results larger than maxBytes stay in memory, with one line, and the older record goes away', async () => {
  await begin({ cache: { maxBytes: 300 } });
  assert.notEqual(localStorage.getItem(RECORD), null);
  server.answer = { decisions: { a: false, big: 'x'.repeat(300) } };
  await fw.client()!.runtime.refresh();
  await fw.client()!.runtime.refresh();
  assert.equal(localStorage.getItem(RECORD), null);
  assert.deepEqual(a(), [false, 'TARGETING_MATCH']);
  assert.equal(lines.filter((line) => line.includes('cache.maxBytes')).length, 1);
});

test('a record that is broken, or storage that throws, never makes a read throw', async () => {
  await begin();
  const good = localStorage.getItem(RECORD)!;
  server.answer = offline;
  for (const bad of ['{', '{}', 'null', good.replace(/"results":.*/, '"results":[["a",null]]}'), good.replace(/"results":.*/, '"results":[["a",{"resolution":null,"at":1}]]}'), good.replace(/"at":\d+/g, '"at":"soon"')]) {
    localStorage.setItem(RECORD, bad);
    await reload();
    assert.equal(a()[0], false, bad);
  }
  const { setItem } = Storage.prototype;
  Storage.prototype.setItem = () => {
    throw new Error('quota');
  };
  try {
    server.answer = { decisions: { a: true } };
    await reload();
    assert.deepEqual(a(), [true, 'TARGETING_MATCH']);
  } finally {
    Storage.prototype.setItem = setItem;
  }
});

// ── fw.onChange and fw.subscribe ────────────────────────────────────────────

test('onChange gives the changed keys; subscribe fires only when a refresh of an option changes something', async () => {
  const changes: Array<readonly string[]> = [];
  const states: string[] = [];
  const stop = fw.onChange((keys) => {
    changes.push(keys);
    throw new Error('a bug of the app');
  });
  fw.subscribe((state) => states.push(state));
  await begin({ refreshIntervalMs: MINUTE });
  assert.deepEqual([changes, states], [[], ['INITIALIZING', 'READY']], 'the first load is not a change');

  await clock.advance(MINUTE);
  assert.deepEqual([changes, states.length], [[], 2], 'the same values');
  server.answer = { decisions: { a: false, c: 1 } };
  await clock.advance(MINUTE);
  assert.deepEqual([changes.map((keys) => [...keys].sort()), states.length], [[['a', 'b', 'c']], 3]);
  server.answer = offline;
  await clock.advance(2 * MINUTE);
  assert.deepEqual([changes.length, states.slice(3)], [1, ['STALE']], 'one event for two failures');

  server.answer = { decisions: { a: false, c: 1 } };
  await fw.identify('user-1');
  await fw.client()!.runtime.refresh();
  assert.deepEqual([changes.length, states.slice(4)], [1, ['READY', 'READY']], 'a load of 3.1 always fires');
  stop();
  server.answer = { decisions: { a: true } };
  await clock.advance(MINUTE);
  assert.equal(changes.length, 1);
});

test('onChange works in a slot that a 3.1 copy of this package made', async () => {
  await fw.ready;
  delete ((globalThis as Record<symbol, unknown>)[Symbol.for('@fireweaveai/web-sdk/start')] as { changeListeners?: unknown }).changeListeners;
  let count = 0;
  fw.onChange(() => void (count += 1));
  await begin();
  server.answer = { decisions: { a: false } };
  await fw.identify('user-1');
  assert.equal(count, 1);
});

// ── options, reads and names of 3.1 ─────────────────────────────────────────

test('start() two times: the new options count only when they are set', async () => {
  const fingerprint = () => ((globalThis as Record<symbol, unknown>)[Symbol.for('@fireweaveai/web-sdk/start')] as { fingerprint: string }).fingerprint;
  await begin();
  assert.doesNotMatch(fingerprint(), /refresh|cache/);
  await begin({ refreshIntervalMs: 0, cache: { disabled: false } });
  assert.equal(errors.length, 0);
  await begin({ refreshIntervalMs: MINUTE });
  assert.equal(errors.filter((line) => line.includes('different configuration')).length, 1);
});

test('each wrong option gets its default, with one line for all of them', async () => {
  await begin({ refreshIntervalMs: '5m', cache: { maxAgeMs: 1, maxAgeForMs: { a: 1, b: MINUTE }, maxBytes: 0 } } as unknown as StartOptions);
  await settle();
  const [line = '', ...others] = lines;
  assert.deepEqual(others, []);
  for (const name of ['refreshIntervalMs', 'cache.maxAgeMs', "cache.maxAgeForMs['a']", 'cache.maxBytes']) assert.ok(line.includes(name), name);
  assert.equal(clock.pending(), 0);
  server.answer = offline;
  await fw.client()!.runtime.refresh();
  await clock.advance(MINUTE);
  assert.deepEqual(a(), [true, 'STALE']);
  assert.equal(fw.controlPoints.getStringDetails('b', '').reason, 'ERROR', 'the good value beside it applies');
});

test('an object read gives the same object for the same result and default', async () => {
  server.answer = { decisions: { o: { x: 1 } } };
  await begin();
  const read = (fallback: JsonValue) => fw.controlPoints.getObjectValue('o', fallback);
  assert.equal(read({ x: 0 }), read({ x: 0 }));
  assert.equal(read({ x: 0, y: 1 }), read({ x: 0, y: 1 }), 'also when a field is missing, and for a default that is written in the call');
  assert.equal(read({ y: 1 }), read({ y: 1 }));
  assert.deepEqual(read({ y: 2 }), { x: 1, y: 2 });
  assert.deepEqual(read({ x: 0, toString: 'y' }), { x: 1, toString: 'y' });
  assert.deepEqual(read({}), { x: 1 }, 'a read does not change the result');
});

test('exposures and signals are deprecated: nothing is kept and nothing is sent', async () => {
  const adapter = new FireweaveRemoteWebAdapter({ apiUrl: 'http://localhost:1', apiKey: BROWSER_KEY, fetch: server.fetch });
  const runtime = new FireweaveWebRuntime(adapter, { sendExposure: true, globalContext: { targetingKey: 'u' } });
  await runtime.initialize();
  assert.equal(runtime.evaluateSync('a', 'boolean', false).value, true);
  runtime.recordExposure({ controlPointKey: 'a', targetingKey: 'u', value: true });
  runtime.recordSignal({ kind: 'health', name: 'x' });
  await runtime.flush();
  await runtime.flush({ beacon: true });
  await runtime.shutdown();
  assert.deepEqual(server.paths, ['/v1/control-points/evaluate']);
  const memory = new InMemoryWebAdapter();
  memory.recordExposure({ controlPointKey: 'a', targetingKey: 'u', value: true });
  memory.recordSignal({ kind: 'health', name: 'x' });
  assert.deepEqual([memory.getExposures(), memory.getSignals()], [[], []]);
});

/** RC-9: fakes that an app wrote for 3.1 still compile. */
export const fakeOf31: FireweaveWebStart = {
  controlPoints: fw.controlPoints,
  identify: async () => ({ ok: true }),
  reset: async () => undefined,
  deviceId: () => undefined,
  setPersistence: () => undefined,
  forget: async () => undefined,
  ready: Promise.resolve(),
  status: () => ({ state: 'READY', channel: 'production', sdkVersion: '3.1.1' }),
  subscribe: () => () => undefined,
  client: () => undefined,
  shutdown: async () => undefined,
};
