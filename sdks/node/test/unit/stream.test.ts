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
    mock.timers.enable({ apis: ['setTimeout'] });
    let opened = 0;
    const ended = () => new Response('', { headers: { 'content-type': 'text/event-stream' } });
    const closes = Array.from({ length: 1_000 }, () => {
      let first = true;
      return openChangeStream({
        ...quiet,
        onChange: () => undefined,
        fetch: async () => {
          if (first) return (first = false), ended();
          opened += 1;
          return sse(': ok\n\n');
        },
      });
    });
    await settle();
    let most = 0;
    for (let second = 0; second < 20; second += 1) {
      const before = opened;
      mock.timers.tick(1_000);
      await settle();
      most = Math.max(most, opened - before);
    }
    for (const close of closes) close();
    assert.equal(opened, 1_000);
    assert.ok(most <= 100, `${most} streams in one second`);
  });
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
