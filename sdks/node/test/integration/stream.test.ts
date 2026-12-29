/** The change stream over real sockets, against the Fireweave-protocol stub (test-server). */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fw, resetForTests, start } from '@fireweaveai/server-sdk/start';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..', '..');
const key = 'project-api-key_integration';
type Started = {
  url: string;
  close: () => Promise<void>;
  state: { streams: Set<unknown>; requestLog: Array<{ path: string }>; flagsBody: { flags: Record<string, { enabled: boolean }> } };
};

const until = async (what: string, done: () => boolean): Promise<void> => {
  for (let n = 0; n < 200; n += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out: ${what}`);
};

describe('stream ↔ test-server', () => {
  let server: Started;
  const admin = (body: unknown) => fetch(`${server.url}/_test/stream`, { method: 'POST', body: JSON.stringify(body) });
  const read = () => fw.controlPoints.getBooleanValue('fw-bool-on', false, { targetingKey: 'u-1' });

  before(async () => {
    const mod = (await import(join(here, '../../../../test-server/implementation/server.mjs'))) as {
      startTestServer: (opts: { port: number; fireweaveApiKey?: string }) => Promise<Started>;
    };
    server = await mod.startTestServer({ port: 0, fireweaveApiKey: key });
  });
  beforeEach(() => fetch(`${server.url}/_test/reset`, { method: 'POST' }));
  after(async () => {
    await resetForTests();
    await server.close();
  });

  it('a message brings the change to the next read; shutdown closes the connection', async () => {
    const lines: string[] = [];
    start({ key, url: server.url, env: {}, refreshIntervalMs: 3_600_000, stream: true, log: (line) => void lines.push(line) });
    await fw.client();
    await until('the stream is open', () => server.state.streams.size === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await read(), true);
    server.state.flagsBody.flags['fw-bool-on']!.enabled = false;
    assert.equal(await read(), true, 'from memory');
    await admin({ message: { keys: ['fw-bool-on'], spreadMs: 1000 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await read(), false);
    await fw.shutdown();
    await until('the stream is closed', () => server.state.streams.size === 0);
    assert.deepEqual(lines, []);
  });

  it('an old fw-server: one log line, the state stays ready, reads continue', async () => {
    await admin({ refuse: { status: 404, error: 'NOT_FOUND' } });
    const lines: string[] = [];
    start({ key, url: server.url, env: {}, refreshIntervalMs: 30_000, stream: true, log: (line) => void lines.push(line) });
    await fw.client();
    await until('one log line', () => lines.length === 1);
    assert.match(lines[0]!, /No change stream from fw-server \(HTTP 404\)/);
    assert.equal(await read(), true);
    assert.equal(fw.status().state, 'ready');
    assert.equal(fw.status().lastErrorKind, undefined);
    await fw.shutdown();
  });

  it('a process with an open stream exits by itself', async () => {
    const script = `
      import { start, fw } from '@fireweaveai/server-sdk/start';
      start({ key: '${key}', url: '${server.url}', env: {}, refreshIntervalMs: 30000, stream: true });
      await new Promise((resolve) => setTimeout(resolve, 300));
      console.log(await fw.controlPoints.getBooleanValue('fw-bool-on', false, { targetingKey: 'u-1' }));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: packageRoot, timeout: 10_000 });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0, out);
    assert.equal(out.trim(), 'true');
    assert.equal(server.state.requestLog.filter((r) => r.path === '/v1/control-points/stream').length, 1, 'the stream was open');
  });
});
