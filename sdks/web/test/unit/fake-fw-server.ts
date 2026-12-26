/** A fake clock and a scripted fw-server for the tests of results and of the stream. No test waits in real time. */
import type { JsonValue } from '@fireweaveai/web-sdk';

export const BROWSER_KEY = 'fw_public_test_abc123';

const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setImmediate: globalThis.setImmediate, now: Date.now, random: Math.random };

/** Lets every pending promise and stream chunk settle; the fake clock does not move. */
export const settle = async (): Promise<void> => {
  for (let n = 0; n < 5; n += 1) await new Promise((resolve) => real.setImmediate(resolve));
};

export class FakeClock {
  now = 1_800_000_000_000;
  private readonly timers = new Map<number, { at: number; run: () => void }>();
  private id = 0;

  constructor(random = 0) {
    Object.assign(globalThis, {
      setTimeout: (run: () => void, ms = 0) => {
        this.timers.set((this.id += 1), { at: this.now + Math.max(ms, 0), run });
        return this.id;
      },
      clearTimeout: (id: number) => void this.timers.delete(id),
    });
    Date.now = () => this.now;
    Math.random = () => random;
  }

  /** Runs each timer that is due, in order, and waits until the SDK is idle. */
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    await settle();
    for (;;) {
      const next = [...this.timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (next === undefined || next[1].at > end) break;
      this.now = Math.max(this.now, next[1].at);
      this.timers.delete(next[0]);
      next[1].run();
      await settle();
    }
    this.now = end;
  }

  pending(): number {
    return this.timers.size;
  }

  restore(): void {
    Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
    Date.now = real.now;
    Math.random = real.random;
  }
}

export interface Answer {
  status?: number;
  decisions?: Record<string, JsonValue>;
  html?: true;
  networkError?: true;
  timeout?: true;
  hang?: true;
  body?: JsonValue;
  quotaLimited?: true;
  silent?: true;
  error?: string;
}

const encoder = new TextEncoder();

export class FakeServer {
  calls = 0;
  streams = 0;
  /** Streams that are open now. */
  open = 0;
  paths: string[] = [];
  targets: string[] = [];
  requestedKeys: string[] | undefined;
  streamInit: RequestInit | undefined;
  answer: Answer = {};
  streamAnswer: Answer = {};
  /** Each evaluate call waits for it, when it is there. */
  gate: Promise<void> | undefined;
  private body: ReadableStreamDefaultController<Uint8Array> | undefined;

  readonly fetch = (async (url: string, init: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    this.paths.push(path);
    if (path.endsWith('/stream')) return this.stream(init);
    if (!path.endsWith('/evaluate')) return Response.json({ ok: true });
    const body = JSON.parse(String(init.body)) as { targetingKey: string; controlPointKeys?: string[] };
    this.calls += 1;
    this.targets.push(body.targetingKey);
    this.requestedKeys = body.controlPointKeys;
    const answer = this.answer;
    if (this.gate !== undefined) await this.gate;
    if (answer.timeout) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (answer.networkError) throw new TypeError('Failed to fetch');
    if (answer.html) return new Response('<html></html>');
    if (answer.body !== undefined) return Response.json(answer.body);
    const known = answer.decisions;
    if (known === undefined) return Response.json({ ok: false }, { status: answer.status ?? 500 });
    const decisions = (body.controlPointKeys ?? Object.keys(known)).map((controlPointKey) =>
      controlPointKey in known
        ? { controlPointKey, value: known[controlPointKey], reason: 'TARGETING_MATCH', found: true, enabled: true }
        : { controlPointKey, value: null, reason: 'ERROR', found: false },
    );
    return Response.json({ decisions, ...(answer.quotaLimited ? { quotaLimited: true } : {}) });
  }) as typeof fetch;

  private stream(init: RequestInit): Response {
    this.streams += 1;
    this.streamInit = init;
    const { html, networkError, status = 200, silent, error } = this.streamAnswer;
    if (networkError) throw new TypeError('Failed to fetch');
    if (html) return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
    if (status !== 200) return Response.json({ ok: false, error }, { status });
    this.open += 1;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.body = controller;
        if (!silent) controller.enqueue(encoder.encode(': ok\n\n'));
        init.signal?.addEventListener('abort', () => {
          if (this.body === controller) this.body = undefined;
          this.open -= 1;
          controller.error(new Error('aborted'));
        });
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }

  send(text: string): void {
    this.body?.enqueue(encoder.encode(text));
  }
  change(keys: string[] | undefined, spreadMs: number): void {
    this.send(`event: change\ndata: ${JSON.stringify({ keys, spreadMs })}\n\n`);
  }
  end(): void {
    this.body?.close();
    this.body = undefined;
  }
}

/** What the browser does when a person leaves the page or comes back. */
export function setVisible(visible: boolean): void {
  Object.defineProperty(document, 'visibilityState', { value: visible ? 'visible' : 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}
