/**
 * The shared result cache and stream suite (contracts/cache/, spec/result-cache.md)
 * on web: the client fixtures, through start() of the built package, with a fake
 * clock and a fixed random number. Writes
 * test/conformance/compatibility-report.cache.web.json (gitignored).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fw, resetForTests, start } from '@fireweaveai/web-sdk/start';
import type { Decision, JsonValue } from '@fireweaveai/web-sdk';
import { BROWSER_KEY, FakeClock, FakeServer, settle, type Answer } from './fake-fw-server.ts';

const LANG = 'web';
const here = dirname(fileURLToPath(import.meta.url));
const contractsDir = join(here, '..', '..', '..', '..', 'contracts', 'cache');
const reportPath = join(here, '..', 'conformance', `compatibility-report.cache.${LANG}.json`);

interface Step extends Answer {
  do: string;
  key?: string;
  type?: 'boolean' | 'string' | 'number' | 'object';
  default?: JsonValue;
  context?: { targetingKey: string };
  ms?: number;
  times?: number;
  keys?: string[];
  spreadMs?: number;
  expect?: Record<string, unknown>;
}
interface Case {
  name: string;
  options?: object;
  random?: number;
  steps: Step[];
}
interface Fixture {
  id: string;
  cases: Case[];
  compatibility: Record<string, string>;
}

async function runCase(c: Case): Promise<void> {
  await resetForTests();
  localStorage.clear();
  const clock = new FakeClock(c.random);
  const server = new FakeServer();
  let logLines = 0;
  let changedKeys: string[] = [];
  // "The one at start counts in the first `advance`": until then these two do not count.
  const atStart = { streams: 0, logLines: 0 };
  let advanced = false;
  // Lines about failed evaluate calls do not count (SP-27).
  const log = (line: string): void => void (logLines += /refused the browser key|Could not reach/.test(line) ? 0 : 1);
  // Optional: the 3.1 package has no onChange, and `client-unchanged-3.1` also runs against it.
  const stop = (fw as Partial<typeof fw>).onChange?.((keys) => void changedKeys.push(...keys));
  const originalError = console.error;
  console.error = () => undefined;
  try {
    for (const [n, step] of c.steps.entries()) {
      const label = `step ${n + 1} (${step.do})`;
      const first: boolean = step.do === 'advance' && !advanced;
      advanced ||= first;
      const before = { calls: server.calls, ...(first ? atStart : { streams: server.streams, logLines }) };
      changedKeys = [];
      const got: Decision[] = [];
      switch (step.do) {
        case 'answer':
          server.answer = step;
          break;
        case 'stream-answer':
          server.streamAnswer = step;
          break;
        case 'stream-message':
          server.change(step.keys, step.spreadMs!);
          break;
        case 'stream-heartbeat':
          server.send(': keepalive\n\n');
          break;
        case 'stream-end':
          server.end();
          break;
        case 'advance':
          await clock.advance(step.ms!);
          break;
        case 'load': {
          const { targetingKey } = step.context!;
          if (fw.client() === undefined) await start({ key: BROWSER_KEY, deviceId: targetingKey, fetch: server.fetch, log, ...c.options });
          else if (server.targets.at(-1) !== targetingKey) await fw.identify(targetingKey);
          else await fw.client()!.runtime.refresh();
          break;
        }
        case 'read':
          for (let i = 0; i < (step.times ?? 1); i += 1) got.push(fw.controlPoints.evaluate(step.key!, step.type!, step.default!));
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
        changedKeys: changedKeys.sort(),
      };
      for (const decision of got.length > 0 ? got : [{}]) {
        for (const [field, want] of Object.entries(step.expect ?? {})) {
          assert.deepEqual(({ ...decision, ...counts } as Record<string, unknown>)[field], want, `${label}: ${field}`);
        }
      }
    }
  } finally {
    stop?.();
    await resetForTests();
    clock.restore();
    console.error = originalError;
  }
}

const fixtures = readdirSync(contractsDir)
  .filter((f) => f.endsWith('.json') && !f.endsWith('-fixture.schema.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(contractsDir, f), 'utf8')) as Fixture);
const results: Array<{ fixtureId: string; status: string; cases: Array<{ name: string; status: string }>; message: string }> = [];

test('contracts/cache has fixtures for this SDK', () => {
  assert.ok(fixtures.filter((fx) => fx.compatibility[LANG] === 'pass').length >= 8);
});

for (const fx of fixtures) {
  const row = { fixtureId: fx.id, status: 'not-applicable', cases: [] as Array<{ name: string; status: string }>, message: '' };
  results.push(row);
  if (fx.compatibility[LANG] !== 'pass' || fx.id.startsWith('client-stream')) continue;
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
