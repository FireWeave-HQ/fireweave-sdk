/**
 * What contracts/cache/ cannot say in JSON: the objects a caller gets, cancel
 * signals, answers that arrive late, and the start profile's options.
 */
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ResultCache } from '../../src/application/result-cache.ts';
import { FireweaveError, TargetControlPoints, initFireweave } from '../../src/index.ts';
import type { AdapterResolution, BackendAdapter, CanonicalContext, JsonValue } from '../../src/index.ts';
import { fw, resetForTests, start } from '../../src/start/index.ts';
import type { ControlPoints, FireweaveStart } from '../../src/start/index.ts';

const user: CanonicalContext = { targetingKey: 'u-1', attributes: {} };
const found = (value: JsonValue): AdapterResolution => ({ found: true, value, reason: 'TARGETING_MATCH' });

/** An adapter whose calls the test answers by hand. */
function byHand() {
  const calls: Array<{ resolve: (r: AdapterResolution) => void; reject: (e: unknown) => void }> = [];
  const adapter = {
    resolve: () => new Promise<AdapterResolution>((resolve, reject) => void calls.push({ resolve, reject })),
  } as unknown as BackendAdapter;
  return { adapter, calls };
}
const network = (): FireweaveError => new FireweaveError('Network');

describe('ResultCache', () => {
  it('a caller that changes its object does not change the cache', async () => {
    const { adapter, calls } = byHand();
    const cache = new ResultCache(adapter, { refreshIntervalMs: 30_000 });
    const read = cache.resolve('a', user);
    calls[0]!.resolve(found({ maxItems: 50 }));
    ((await read).value as { maxItems: number }).maxItems = 1;
    assert.deepEqual((await cache.resolve('a', user)).value, { maxItems: 50 });
  });

  it('an answer never replaces the result of a later call', async () => {
    const { adapter, calls } = byHand();
    const cache = new ResultCache(adapter);
    const [first, second] = [cache.resolve('a', user), cache.resolve('a', user)];
    calls[1]!.resolve(found('new'));
    await second;
    calls[0]!.resolve(found('old'));
    assert.equal((await first).value, 'old');
    const third = cache.resolve('a', user);
    calls[2]!.reject(network());
    assert.equal((await third).value, 'new');
  });

  it('an answer of a call from before a 401 or a message is not used as a new result', async () => {
    const { adapter, calls } = byHand();
    const cache = new ResultCache(adapter, { refreshIntervalMs: 30_000 });
    const early = cache.resolve('a', user);
    cache.invalidate(['a']);
    const later = cache.resolve('a', user);
    assert.equal(calls.length, 2, 'does not join the call from before the message');
    calls[0]!.resolve(found('old'));
    calls[1]!.resolve(found('new'));
    assert.deepEqual([(await early).value, (await later).value], ['old', 'new']);
    assert.equal((await cache.resolve('a', user)).value, 'new');

    const other = cache.resolve('b', user);
    cache.clear();
    calls[2]!.resolve(found('old'));
    await other;
    const again = cache.resolve('b', user);
    calls[3]!.reject(network());
    await assert.rejects(again, (err: unknown) => (err as FireweaveError).kind === 'Network');
  });

  it('a cancel ends only its own read, and other targets do not wait', async () => {
    const { adapter, calls } = byHand();
    const cache = new ResultCache(adapter, { refreshIntervalMs: 30_000 });
    const controller = new AbortController();
    const cancelled = cache.resolve('a', user, { signal: controller.signal });
    const shared = [cache.resolve('a', user), cache.resolve('a', user)];
    assert.equal(calls.length, 2);
    calls[1]!.resolve(found('x'));
    assert.deepEqual((await Promise.all(shared)).map((r) => r.value), ['x', 'x']);
    controller.abort();
    calls[0]!.reject(new FireweaveError('Timeout'));
    assert.equal((await cancelled).reason, 'STALE');
    cache.invalidate();
    void cache.resolve('a', user);
    assert.equal(calls.length, 3);
  });

  it('RC-15: the state of a wait is there only while a call has no success', async () => {
    let clock = 0;
    mock.method(performance, 'now', () => clock);
    const { adapter, calls } = byHand();
    const cache = new ResultCache(adapter, { refreshIntervalMs: 30_000, cache: { maxEntries: 3 } });
    const state = cache as unknown as { outages: Map<string, unknown>; ownWaits: Map<string, unknown> };
    const size = () => [state.outages.size, state.ownWaits.size];
    const read = (n: number) => cache.resolve('a', { targetingKey: `u-${n}`, attributes: {} });
    const answer = async (reads: Array<Promise<unknown>>, end: (call: (typeof calls)[number]) => void) => {
      for (const call of calls.splice(0)) end(call);
      await Promise.allSettled(reads);
    };
    await answer([read(1), read(2), read(3)], (call) => call.resolve(found(true)));
    clock = 30_000;
    await answer([read(1), read(2)], (call) => call.reject(network()));
    assert.deepEqual(size(), [1, 2]);
    clock = 60_000;
    const asks = read(3);
    const [asked] = calls.splice(0);
    await answer([read(4), read(5), read(6)], (call) => call.reject(network()));
    assert.deepEqual(size(), [1, 2], 'targets without a result leave nothing');
    await answer([read(4), read(5), read(6)], (call) => call.resolve(found(true)));
    assert.deepEqual(size(), [0, 0], 'the success ends the outage; the results of u-1 to u-3 are evicted');
    asked!.reject(network());
    await assert.rejects(asks);
    assert.deepEqual(size(), [0, 0], 'an evicted result of a read that asked leaves nothing');
    mock.restoreAll();
  });

  it('RC-15: after a wait one read asks, and another read of the same result does not hang on its call', async () => {
    let clock = 0;
    mock.method(performance, 'now', () => clock);
    const { adapter, calls } = byHand();
    const cache = new ResultCache(adapter, { refreshIntervalMs: 30_000 });
    const first = cache.resolve('a', user);
    calls[0]!.resolve(found(true));
    await first;
    clock = 30_000;
    const failed = cache.resolve('a', user);
    calls[1]!.reject(network());
    await failed;
    clock = 60_000;
    const asks = cache.resolve('a', user);
    assert.equal((await cache.resolve('a', user)).reason, 'STALE');
    assert.equal(calls.length, 3);
    calls[2]!.resolve(found('new'));
    assert.equal((await asks).value, 'new');
    mock.restoreAll();
  });

  it('RC-15: no answer or a bad answer', async () => {
    const decide = async (last: () => Promise<Response>) => {
      let clock = 0;
      mock.method(performance, 'now', () => clock);
      let calls = 0;
      let end: (() => Promise<Response>) | undefined;
      const client = await initFireweave({
        mode: 'remote',
        apiKey: 'project-api-key_test',
        apiUrl: 'http://127.0.0.1:3901',
        refreshIntervalMs: 30_000,
        fetch: async (_url, init) => {
          calls += 1;
          const [controlPointKey] = (JSON.parse(init!.body!) as { controlPointKeys: string[] }).controlPointKeys;
          if (end !== undefined) return end();
          return Response.json({ decisions: [{ controlPointKey, value: true, reason: 'STATIC', found: true }] });
        },
      });
      const read = (key: string) => client.controlPoints.getBooleanDetails(key, false, { targetingKey: 'u-1' });
      await read('a');
      await read('b');
      clock = 30_000;
      end = last;
      calls = 0;
      assert.deepEqual([(await read('a')).reason, (await read('b')).reason], ['STALE', 'STALE']);
      await client.shutdown();
      mock.restoreAll();
      return calls;
    };
    const closed = async (): Promise<Response> => {
      throw new TypeError('the connection closed before the status');
    };
    const breaks = async (): Promise<Response> =>
      new Response(new ReadableStream({ start: (c) => c.error(Object.assign(new Error('the body hangs'), { name: 'AbortError' })) }));
    assert.equal(await decide(closed), 1, 'no answer: b waits for the server');
    assert.equal(await decide(breaks), 2, 'a status came: only a waits');
  });

  it('the last known result of a disabled control point is STALE too', async () => {
    let status = 200;
    const decisions = [{ controlPointKey: 'a', value: false, reason: 'DISABLED', found: true, enabled: false }];
    const client = await initFireweave({
      mode: 'remote',
      apiKey: 'project-api-key_test',
      apiUrl: 'http://127.0.0.1:3901',
      fetch: async () => Response.json({ decisions }, { status }),
    });
    assert.equal((await client.controlPoints.getBooleanDetails('a', true, { targetingKey: 'u-1' })).reason, 'DISABLED');
    status = 500;
    const last = await client.controlPoints.getBooleanDetails('a', true, { targetingKey: 'u-1' });
    assert.deepEqual([last.value, last.reason, last.metadata], [false, 'STALE', { 'fireweave.fromCache': true }]);
    await client.shutdown();
  });
});

describe('start(): results and forTarget', () => {
  const KEY = 'project-api-key_abc123';
  const log = (): void => undefined;
  let calls: string[] = [];
  const fetch = async (_url: string, init?: { body?: string }) => {
    calls.push(init?.body ?? '');
    return Response.json({ decisions: [{ controlPointKey: 'a', value: true, reason: 'TARGETING_MATCH', found: true }] });
  };
  beforeEach(async () => {
    calls = [];
    await resetForTests();
  });
  afterEach(() => resetForTests());

  it('refreshIntervalMs: many reads, one call', async () => {
    start({ key: KEY, env: {}, log, fetch, refreshIntervalMs: 30_000 });
    for (let n = 0; n < 5; n += 1) assert.equal(await fw.controlPoints.getBooleanValue('a', false, { targetingKey: 'u-1' }), true);
    assert.equal(calls.length, 1);
  });

  it('forTarget sends no keys and answers at once', async () => {
    start({ key: KEY, env: {}, log, fetch });
    const cp = await fw.controlPoints.forTarget({ targetingKey: 'u-1' });
    assert.equal(cp.getBooleanValue('a', false), true);
    assert.equal(cp.getBooleanDetails('a', false).reason, 'TARGETING_MATCH');
    assert.equal(cp.getStringValue('b', 'x'), 'x');
    assert.deepEqual(calls.map((body) => JSON.parse(body)), [{ targetingKey: 'u-1' }]);
  });

  it('forTarget in local mode reads the local values', async () => {
    const lines: string[] = [];
    start({ mode: 'local', env: {}, controlPoints: { a: { local: true } }, log: (line) => void lines.push(line) });
    const cp = await fw.controlPoints.forTarget({ targetingKey: 'u-1' });
    assert.equal(cp.getBooleanDetails('a', false).reason, 'STATIC');
    assert.equal(cp.getBooleanDetails('b', false).reason, 'DEFAULT');
    assert.equal(lines.filter((l) => l.includes("'b' is not in your control points")).length, 1);
  });

  it('forTarget never rejects: a failed start, a client of an older copy', async () => {
    await fw.shutdown();
    assert.equal((await fw.controlPoints.forTarget({ targetingKey: 'u-1' })).getBooleanDetails('a', false).errorKind, 'Configuration');
    start({ key: KEY, env: {}, log, fetch });
    Object.defineProperty((await fw.client()).controlPoints, 'forTarget', { value: undefined });
    assert.equal((await fw.controlPoints.forTarget({ targetingKey: 'u-1' })).getBooleanDetails('a', false).errorKind, 'UnsupportedCapability');
  });

  it('a value outside the limits throws from start() itself, in each mode', () => {
    assert.throws(() => start({ key: KEY, env: {}, log, refreshIntervalMs: 1_000 }), /refreshIntervalMs/);
    assert.throws(() => start({ mode: 'local', env: {}, log, cache: { maxEntries: 0 } }), /maxEntries/);
    assert.equal(fw.status().state, 'unstarted');
  });

  it('SP-20: other result options are a conflict; the defaults written out are not', () => {
    start({ key: KEY, env: {}, log, fetch });
    assert.doesNotThrow(() => start({ key: KEY, env: {}, log, refreshIntervalMs: 0 }));
    start({ key: KEY, env: {}, log, cache: { disabled: false } });
    assert.throws(() => start({ key: KEY, env: {}, log, cache: { disabled: true } }), /different configuration/);
    assert.throws(() => start({ key: KEY, env: {}, log, refreshIntervalMs: 30_000 }), /different configuration/);
  });

  it('SP-20: stream alone is the same as stream with 30 seconds, and not the same as stream with 0', () => {
    start({ key: KEY, env: {}, log, fetch, stream: true });
    assert.doesNotThrow(() => start({ key: KEY, env: {}, log, stream: true, refreshIntervalMs: 30_000 }));
    assert.throws(() => start({ key: KEY, env: {}, log, stream: true, refreshIntervalMs: 0 }), /different configuration/);
  });

  it('stream with an explicit 0 opens no stream and says so once', async () => {
    const lines: string[] = [];
    start({ key: KEY, env: {}, fetch, stream: true, refreshIntervalMs: 0, log: (line) => void lines.push(line) });
    for (let n = 0; n < 2; n += 1) await fw.controlPoints.getBooleanValue('a', false, { targetingKey: 'u-1' });
    assert.equal(calls.length, 2);
    assert.deepEqual(lines.map((line) => line.includes('refreshIntervalMs: 0')), [true]);
  });
});

it('RC-9: a fake that a customer wrote by hand for 3.1 still has the types of 3.1', () => {
  const details = async () => ({ controlPointKey: 'k', value: true, reason: 'STATIC' as const, metadata: {} });
  const fake: ControlPoints = {
    evaluate: details,
    getBooleanValue: async (_key, value) => value,
    getStringValue: async (_key, value) => value,
    getNumberValue: async (_key, value) => value,
    getObjectValue: async (_key, value) => value,
    getBooleanDetails: details,
    getStringDetails: details,
    getNumberDetails: details,
    getObjectDetails: details,
  };
  const fakeStart: FireweaveStart = {
    controlPoints: fake,
    identify: async () => ({ ok: true }),
    instanceKey: () => 'i',
    status: () => fw.status(),
    client: () => fw.client(),
    shutdown: async () => undefined,
  };
  const real: FireweaveStart = fw; // the wider type fits where 3.1's type is asked for
  assert.ok(fakeStart !== real);
});

it('surface: the server SDK has forTarget with the nine methods, without a context', () => {
  const surface = JSON.parse(readFileSync(new URL('../../../../conformance/surface/control-points.surface.json', import.meta.url), 'utf8')) as {
    methods: Array<{ name: string; args: string[] }>;
  };
  const target = TargetControlPoints.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const { name, args } of surface.methods) {
    assert.equal(target[name]?.length, args.filter((arg) => arg !== 'context?').length, name);
  }
});
