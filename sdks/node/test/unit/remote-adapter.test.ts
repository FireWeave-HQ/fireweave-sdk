import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FireweaveRemoteAdapter, FireweaveError, FireweaveRuntime } from '@fireweaveai/server-sdk';

type FetchCall = { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } };

function mockFetch(
  handler: (url: string, init?: FetchCall['init']) => { status: number; body: unknown },
  calls: FetchCall[] = [],
) {
  return async (url: string, init?: FetchCall['init']) => {
    calls.push(init === undefined ? { url } : { url, init });
    const result = handler(url, init);
    const text = JSON.stringify(result.body);
    return {
      status: result.status,
      text: async () => text,
      json: async () => result.body,
    };
  };
}

describe('FireweaveRemoteAdapter', () => {
  it('requires apiUrl and apiKey on initialize', async () => {
    const adapter = new FireweaveRemoteAdapter({});
    await assert.rejects(() => adapter.initialize(), (err: unknown) => {
      assert.ok(err instanceof FireweaveError);
      assert.equal(err.kind, 'Configuration');
      return true;
    });
  });

  it('evaluates a flag via POST /v1/control-points/evaluate with Bearer auth', async () => {
    const calls: FetchCall[] = [];
    const fetch = mockFetch((url) => {
      assert.ok(url.endsWith('/v1/control-points/evaluate'));
      return {
        status: 200,
        body: {
          decisions: [
            {
              controlPointKey: 'checkout-v2',
              value: true,
              reason: 'TARGETING_MATCH',
              found: true,
              enabled: true,
              controlPointMetadata: { 'fireweave.backend': 'other' },
            },
          ],
          requestId: 'req-1',
        },
      };
    }, calls);

    const adapter = new FireweaveRemoteAdapter({
      apiUrl: 'http://127.0.0.1:3901',
      apiKey: 'project-api-key_test',
      fetch,
    });
    await adapter.initialize();
    const resolution = await adapter.resolve('checkout-v2', {
      targetingKey: 'user-1',
      attributes: { plan: 'pro' },
    });
    assert.equal(resolution.found, true);
    assert.equal(resolution.value, true);
    assert.equal(resolution.reason, 'TARGETING_MATCH');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.init?.headers?.['authorization'], 'Bearer project-api-key_test');
    const body = JSON.parse(calls[0]?.init?.body ?? '{}') as {
      targetingKey: string;
      controlPointKeys: string[];
      attributes: Record<string, string>;
    };
    assert.equal(body.targetingKey, 'user-1');
    assert.deepEqual(body.controlPointKeys, ['checkout-v2']);
    assert.equal(body.attributes.plan, 'pro');
    await adapter.shutdown();
  });

  it('maps 401 to Authentication', async () => {
    const adapter = new FireweaveRemoteAdapter({
      apiUrl: 'http://127.0.0.1:3901',
      apiKey: 'project-api-key_bad',
      fetch: mockFetch(() => ({ status: 401, body: { ok: false } })),
    });
    await adapter.initialize();
    await assert.rejects(
      () => adapter.resolve('x', { targetingKey: 'u', attributes: {} }),
      (err: unknown) => {
        assert.ok(err instanceof FireweaveError);
        assert.equal(err.kind, 'Authentication');
        return true;
      },
    );
    await adapter.shutdown();
  });

  it('exposures and signals are deprecated: nothing is kept and nothing is sent', async () => {
    const calls: FetchCall[] = [];
    const decisions = [{ controlPointKey: 'f', value: true, reason: 'STATIC', found: true }];
    const adapter = new FireweaveRemoteAdapter({
      apiUrl: 'http://127.0.0.1:3901',
      apiKey: 'project-api-key_test',
      fetch: mockFetch(() => ({ status: 200, body: { decisions } }), calls),
    });
    const runtime = new FireweaveRuntime(adapter);
    await runtime.initialize();
    const decision = await runtime.evaluate('f', 'boolean', false, { targetingKey: 'user-1' }, { sendExposure: true });
    assert.equal(decision.value, true);
    adapter.recordExposure({ targetingKey: 'user-1', controlPointKey: 'f', value: true });
    adapter.recordSignal({ kind: 'error', name: 'checkout' });
    await adapter.flush();
    await runtime.shutdown();
    assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/v1/control-points/evaluate']);
  });

  it('rejects non-loopback http apiUrl', async () => {
    const adapter = new FireweaveRemoteAdapter({
      apiUrl: 'http://example.com',
      apiKey: 'project-api-key_test',
      allowedHosts: ['*'],
    });
    await assert.rejects(() => adapter.initialize(), (err: unknown) => {
      assert.ok(err instanceof FireweaveError);
      assert.equal(err.kind, 'Configuration');
      return true;
    });
  });

  it('reports remote-only features', async () => {
    const adapter = new FireweaveRemoteAdapter({
      apiUrl: 'http://127.0.0.1:3901',
      apiKey: 'project-api-key_test',
      fetch: mockFetch(() => ({ status: 200, body: { decisions: [] } })),
    });
    await adapter.initialize();
    const features = adapter.features();
    assert.equal(features.remoteEvaluation, true);
    assert.equal(features.localEvaluation, false);
    assert.equal(features.sideEffectFreeReads, true);
    assert.equal(adapter.name, 'fireweave');
    await adapter.shutdown();
  });
});
