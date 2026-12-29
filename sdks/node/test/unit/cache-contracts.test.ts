/**
 * The shared result cache and stream suite (contracts/cache/, spec/result-cache.md)
 * on Node: the reference runner. Each case runs a real client (initFireweave)
 * against a fake fw-server, with a fake clock and a fixed random number, and
 * writes test/conformance/compatibility-report.cache.node.json (gitignored).
 */
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initFireweave, isFireweaveError } from '../../src/index.ts';
import type { Decision, FireweaveClient, InitFireweaveRemoteOptions, JsonValue } from '../../src/index.ts';

const LANG = 'node';
const here = dirname(fileURLToPath(import.meta.url));
const contractsDir = join(here, '..', '..', '..', '..', 'contracts', 'cache');
const reportPath = join(here, '..', 'conformance', `compatibility-report.cache.${LANG}.json`);

type Read = 'boolean' | 'string' | 'number' | 'object';
interface Answer {
  status?: number;
  decisions?: Record<string, JsonValue>;
  targetingKey?: string;
  html?: true;
  networkError?: true;
  body?: JsonValue;
  quotaLimited?: true;
  silent?: true;
  hang?: true;
  timeout?: true;
  error?: string;
}
interface Step extends Answer {
  do: string;
  key?: string;
  type?: Read;
  default?: JsonValue;
  context?: { targetingKey?: string; attributes?: Record<string, JsonValue> };
  contexts?: Array<{ targetingKey?: string }>;
  cancel?: true;
  on?: string;
  as?: string;
  ms?: number;
  times?: number;
  together?: true;
  keys?: string[];
  spreadMs?: number;
  expect?: Record<string, unknown>;
}
interface Case {
  name: string;
  options?: object;
  random?: number;
  expectStart?: { errorKind: string; mentions: string[] };
  steps: Step[];
}
interface Fixture {
  id: string;
  cases: Case[];
  compatibility: Record<string, string>;
}

const encoder = new TextEncoder();
/** Lets every pending promise and stream chunk settle; the fake clock does not move. */
const settle = async (): Promise<void> => {
  for (let n = 0; n < 5; n += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** fw-server as the fixture scripts it. */
class FakeServer {
  calls = 0;
  streams = 0;
  requestedKeys: string[] | undefined;
  readonly answers = new Map<string, Answer>();
  streamAnswer: Answer = { status: 200 };
  private open: ReadableStreamDefaultController<Uint8Array> | undefined;

  readonly fetch = async (url: string, init?: { body?: string; signal?: AbortSignal }): Promise<Response> => {
    const body = JSON.parse(init?.body ?? '{}') as { targetingKey?: string; controlPointKeys?: string[] };
    if (url.endsWith('/stream')) return this.stream(init?.signal);
    this.calls += 1;
    this.requestedKeys = body.controlPointKeys;
    const [only] = body.controlPointKeys ?? [];
    const answer = this.answers.get(`target ${body.targetingKey}`) ?? this.answers.get(`key ${only}`) ?? this.answers.get('');
    if (answer?.hang) {
      return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    }
    if (answer?.timeout) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (answer?.networkError) throw new TypeError('fetch failed');
    if (answer?.html) return new Response('<html></html>');
    if (answer?.body !== undefined) return Response.json(answer.body);
    const known = answer?.decisions;
    if (known === undefined) return Response.json({ ok: false }, { status: answer?.status ?? 500 });
    const decisions = (body.controlPointKeys ?? Object.keys(known)).map((controlPointKey) =>
      controlPointKey in known
        ? { controlPointKey, value: known[controlPointKey], reason: 'TARGETING_MATCH', found: true, enabled: true }
        : { controlPointKey, value: null, reason: 'ERROR', found: false },
    );
    return Response.json({ decisions, ...(answer?.quotaLimited ? { quotaLimited: true } : {}) });
  };

  private stream(signal: AbortSignal | undefined): Response {
    this.streams += 1;
    if (this.streamAnswer.html) return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
    const status = this.streamAnswer.status ?? 200;
    if (status !== 200) return Response.json({ ok: false, error: this.streamAnswer.error }, { status });
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.open = controller;
        if (!this.streamAnswer.silent) controller.enqueue(encoder.encode(': ok\n\n'));
        signal?.addEventListener('abort', () => controller.error(signal.reason));
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }

  send(text: string): void {
    this.open?.enqueue(encoder.encode(text));
  }
  end(): void {
    this.open?.close();
  }
}

function check(step: string, expect: Record<string, unknown>, got: Record<string, unknown>): void {
  for (const [field, want] of Object.entries(expect)) {
    if (field === 'messageContains') assert.match(String(got.errorMessage), new RegExp(String(want)), step);
    else assert.deepEqual(got[field], want, `${step}: ${field}`);
  }
}

async function runCase(c: Case): Promise<void> {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  mock.method(performance, 'now', () => Date.now());
  mock.method(Math, 'random', () => c.random ?? 0);
  const server = new FakeServer();
  let logLines = 0;
  let client: FireweaveClient | undefined;
  const start = () =>
    initFireweave({
      mode: 'remote',
      apiKey: 'project-api-key_test',
      apiUrl: 'http://127.0.0.1:3901',
      fetch: server.fetch as InitFireweaveRemoteOptions['fetch'],
      log: () => void (logLines += 1),
      ...c.options,
    } as InitFireweaveRemoteOptions);
  try {
    if (c.expectStart !== undefined) {
      const { errorKind, mentions } = c.expectStart;
      await assert.rejects(start, (err: unknown) => {
        assert.ok(isFireweaveError(err));
        assert.equal(err.kind, errorKind);
        for (const name of mentions) assert.ok(err.message.includes(name), `${err.message} names ${name}`);
        return true;
      });
      return;
    }
    const targets = new Map<string, Awaited<ReturnType<FireweaveClient['controlPoints']['forTarget']>>>();
    for (const [n, step] of c.steps.entries()) {
      const label = `step ${n + 1} (${step.do})`;
      const before = { calls: server.calls, streams: server.streams, logLines };
      // The first `advance` counts what start did, so the client starts in the first step that needs it.
      if (client === undefined && ['read', 'forTarget', 'advance'].includes(step.do)) client = await start();
      const got: Decision[] = [];
      const repeat = async (once: () => Promise<void>) => {
        const times = Array.from({ length: step.times ?? 1 }, () => once);
        if (step.together) await Promise.all(times.map((run) => run()));
        else for (const run of times) await run();
      };
      switch (step.do) {
        case 'answer':
          if (step.targetingKey === undefined && step.key === undefined) server.answers.clear();
          server.answers.set(step.targetingKey !== undefined ? `target ${step.targetingKey}` : step.key !== undefined ? `key ${step.key}` : '', step);
          break;
        case 'stream-answer':
          server.streamAnswer = step;
          break;
        case 'stream-message':
          server.send(`event: change\ndata: ${JSON.stringify({ keys: step.keys, spreadMs: step.spreadMs })}\n\n`);
          break;
        case 'stream-heartbeat':
          server.send(': keepalive\n\n');
          break;
        case 'stream-end':
          server.end();
          break;
        case 'advance':
          await settle();
          mock.timers.tick(step.ms!);
          break;
        case 'forTarget':
          await repeat(async () => void targets.set(step.as!, await client!.controlPoints.forTarget(step.context!)));
          break;
        case 'read':
          await repeat(async () => {
            const once = async (context: Step['context']) => {
              if (step.on !== undefined) return targets.get(step.on)!.evaluate(step.key!, step.type!, step.default!);
              const cancel = step.cancel ? new AbortController() : undefined;
              const read = client!.controlPoints.evaluate(step.key!, step.type!, step.default!, context, cancel && { signal: cancel.signal });
              if (cancel !== undefined) {
                await settle();
                cancel.abort();
              }
              return read;
            };
            got.push(...(await Promise.all((step.contexts ?? [step.context]).map(once))));
          });
          break;
        default:
          throw new Error(`unknown step ${step.do}`);
      }
      await settle();
      const counts = {
        calls: server.calls - before.calls,
        streams: server.streams - before.streams,
        logLines: logLines - before.logLines,
        requestedKeys: server.requestedKeys,
      };
      for (const decision of got.length > 0 ? got : [{}]) check(label, step.expect ?? {}, { ...decision, ...counts });
    }
  } finally {
    await client?.shutdown();
    mock.reset();
    mock.timers.reset();
  }
}

const fixtures = readdirSync(contractsDir)
  .filter((f) => f.endsWith('.json') && !f.endsWith('-fixture.schema.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(contractsDir, f), 'utf8')) as Fixture);
const results: Array<{ fixtureId: string; status: string; cases: Array<{ name: string; status: string }>; message: string }> = [];

test('contracts/cache has fixtures for this SDK', () => {
  assert.ok(fixtures.filter((fx) => fx.compatibility[LANG] === 'pass').length >= 15);
});

for (const fx of fixtures) {
  const row = { fixtureId: fx.id, status: 'not-applicable', cases: [] as Array<{ name: string; status: string }>, message: '' };
  results.push(row);
  if (fx.compatibility[LANG] !== 'pass') continue;
  row.status = 'pass';
  for (const c of fx.cases) {
    test(`contracts/cache ${fx.id}: ${c.name}`, async () => {
      try {
        await runCase(c);
        row.cases.push({ name: c.name, status: 'pass' });
      } catch (err) {
        row.status = 'fail';
        row.cases.push({ name: c.name, status: 'fail' });
        row.message += `${c.name}: ${(err as Error).message}; `;
        throw err;
      }
    });
  }
}

test('write the cache report', () => {
  writeFileSync(reportPath, `${JSON.stringify({ language: LANG, suite: 'cache', results }, null, 2)}\n`);
});
