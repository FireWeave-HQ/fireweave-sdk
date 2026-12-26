/** What contracts/cache/stream-*.json cannot say: odd bytes, faulty sinks, many clients. */
import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { openChangeStream } from '../../src/infrastructure/adapters/stream.ts';
import { initFireweave } from '../../src/index.ts';
import type { InitFireweaveRemoteOptions } from '../../src/index.ts';

const settle = async (): Promise<void> => {
  for (let n = 0; n < 5; n += 1) await new Promise((resolve) => setImmediate(resolve));
};
const sse = (...chunks: string[]): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      },
    }),
    { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
  );
const quiet = { url: 'http://127.0.0.1:1/v1/control-points/stream', apiKey: 'k', onUnauthorized: () => undefined, log: () => undefined };

afterEach(() => mock.timers.reset());

describe('openChangeStream', () => {
  it('sends the key in a header and a JSON body, and reads messages that arrive in pieces', async () => {
    const changes: unknown[] = [];
    let init: RequestInit | undefined;
    const close = openChangeStream({
      ...quiet,
      fetch: async (_url, i) => {
        init = i;
        return sse(': ok\n\n', 'event: cha', 'nge\r\nda', 'ta: {"keys":["a"],', '"spreadMs":0}\r\n\r', '\nevent: other\ndata: {}\n\nevent: change\ndata: not json\n\n');
      },
      onChange: (keys) => void changes.push(keys),
    });
    await settle();
    close();
    assert.deepEqual(changes, [undefined, ['a'], undefined], 'open, one key, all');
    assert.deepEqual([init?.method, init?.body], ['POST', '{}']);
    assert.deepEqual(init?.headers, { 'content-type': 'application/json', accept: 'text/event-stream', authorization: 'Bearer k' });
  });

  it('close ends the connection and opens no other one', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    let opened = 0;
    let signal: AbortSignal | null | undefined;
    const close = openChangeStream({ ...quiet, onChange: () => undefined, fetch: async (_url, init) => ((opened += 1), (signal = init.signal), sse(': ok\n\n')) });
    await settle();
    close();
    assert.equal(signal?.aborted, true);
    mock.timers.tick(600_000);
    await settle();
    assert.equal(opened, 1);
  });

  it('1,000 clients whose streams end together open at most 100 streams in one second', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    mock.method(performance, 'now', () => Date.now());
    let opened = 0;
    const first: Array<ReadableStreamDefaultController<Uint8Array>> = [];
    const send = () => first.forEach((c) => c.enqueue(new TextEncoder().encode(': ok\n\n')));
    const closes = Array.from({ length: 1_000 }, () => {
      let isFirst = true;
      return openChangeStream({
        ...quiet,
        onChange: () => undefined,
        fetch: async () => {
          if (isFirst) {
            isFirst = false;
            return new Response(new ReadableStream<Uint8Array>({ start: (c) => void first.push(c) }), { headers: { 'content-type': 'text/event-stream' } });
          }
          opened += 1;
          return sse(': ok\n\n');
        },
      });
    });
    await settle();
    for (const ms of [20_000, 10_000]) {
      send();
      await settle();
      mock.timers.tick(ms);
    }
    first.forEach((c) => c.close());
    await settle();
    let most = 0;
    for (let second = 0; second < 20; second += 1) {
      const before = opened;
      mock.timers.tick(1_000);
      await settle();
      most = Math.max(most, opened - before);
    }
    for (const close of closes) close();
    mock.restoreAll();
    assert.equal(opened, 1_000);
    assert.ok(most <= 100, `${most} streams in one second`);
  });
});

describe('a stream that is no use', () => {
  /** Evaluate calls and stream requests of one simulated hour, with a read every 10 seconds. */
  const hour = async (stream: (signal: AbortSignal) => Response) => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    mock.method(performance, 'now', () => Date.now());
    const count = { evaluate: 0, stream: 0, lines: 0 };
    const client = await initFireweave({
      mode: 'remote',
      apiKey: 'project-api-key_test',
      apiUrl: 'http://127.0.0.1:3901',
      refreshIntervalMs: 24 * 3_600_000 - 1,
      stream: true,
      log: () => void (count.lines += 1),
      fetch: async (url, init) => {
        if (url.endsWith('/stream')) return (count.stream += 1), stream(init!.signal!);
        count.evaluate += 1;
        return Response.json({ decisions: [{ controlPointKey: 'a', value: true, reason: 'STATIC', found: true }] });
      },
    });
    for (let second = 0; second < 3_600; second += 10) {
      await client.controlPoints.getBooleanValue('a', false, { targetingKey: 'u-1' });
      mock.timers.tick(10_000);
      await settle();
    }
    await client.shutdown();
    mock.restoreAll();
    return count;
  };

  it('headers and no byte (a proxy that holds the data back): no extra evaluate call', async () => {
    const { evaluate, stream, lines } = await hour((signal) => {
      const silent = new ReadableStream({ start: (c) => signal.addEventListener('abort', () => c.error(signal.reason)) });
      return new Response(silent, { headers: { 'content-type': 'text/event-stream' } });
    });
    assert.equal(evaluate, 1);
    assert.ok(stream <= 41, `${stream} streams`); // at most one in 90 seconds
    assert.equal(lines, 1);
  });

  it('a first line and then the end, each time: at most one evaluate call a minute for a result', async () => {
    const { evaluate, stream, lines } = await hour(() => new Response(': ok\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    assert.ok(stream <= 61 && evaluate <= stream + 1, `${stream} streams, ${evaluate} evaluate calls`);
    assert.equal(lines, 1);
  });
});

it('a transport with headers as a plain object ends no process: one log line, then again', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let opened = 0;
  const lines: string[] = [];
  const close = openChangeStream({
    ...quiet,
    onChange: () => undefined,
    log: (line) => void lines.push(line),
    fetch: async () => ((opened += 1), { status: 200, headers: { 'content-type': 'text/event-stream' }, body: {} }),
  });
  await settle();
  assert.equal(lines.length, 1);
  mock.timers.tick(300_000);
  await settle();
  assert.equal(opened, 2);
  close();
});

it('a transport without headers and body, and a log sink that throws, leave the reads as they are', async () => {
  const decisions = [{ controlPointKey: 'a', value: true, reason: 'TARGETING_MATCH', found: true }];
  let lines = 0;
  const client = await initFireweave({
    mode: 'remote',
    apiKey: 'project-api-key_test',
    apiUrl: 'http://127.0.0.1:3901',
    refreshIntervalMs: 30_000,
    stream: true,
    fetch: (async () => ({ status: 200, text: async () => '', json: async () => ({ decisions }) })) as InitFireweaveRemoteOptions['fetch'],
    log: () => {
      lines += 1;
      throw new Error('sink');
    },
  } as InitFireweaveRemoteOptions);
  await settle();
  assert.equal(await client.controlPoints.getBooleanValue('a', false, { targetingKey: 'u-1' }), true);
  assert.equal(lines, 1);
  await client.shutdown();
});
