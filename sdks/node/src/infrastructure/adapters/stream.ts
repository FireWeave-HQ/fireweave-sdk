/**
 * The change stream (spec/result-cache.md section 8): one connection to
 * POST /v1/control-points/stream that says which results are not new any more.
 * It never carries a value, and every failure leaves the reads as they are.
 */
const REOPEN_MS = 20_000;
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 300_000;
/** Two missed heartbeats. */
const SILENCE_MS = 30_000;

export interface ChangeStreamOptions {
  readonly url: string;
  readonly apiKey: string;
  readonly fetch: (url: string, init: RequestInit) => Promise<unknown>;
  /** These control points changed; undefined means all of them. Also called each time the stream opens. */
  readonly onChange: (keys?: readonly string[]) => void;
  readonly onUnauthorized: () => void;
  readonly log: (line: string) => void;
}

/** Opens the stream and keeps it open. Returns the function that ends it. */
export function openChangeStream(options: ChangeStreamOptions): () => void {
  let closed = false;
  let logged = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let connection: AbortController | undefined;

  /** One timer at a time: the silence of an open stream, or the wait for the next one. It never keeps a process alive. */
  const wait = (ms: number, then: () => void): void => {
    clearTimeout(timer);
    timer = setTimeout(then, ms);
    (timer as { unref?: () => void }).unref?.();
  };

  const notAvailable = (why: string): void => {
    if (logged) return;
    logged = true;
    options.log(`[fireweave] No change stream from fw-server (${why}). Control points still work: new results come after refreshIntervalMs.`);
  };

  /** Runs one stream to its end. Gives the time until the next one; undefined means never again. */
  const run = async (): Promise<number | undefined> => {
    const retry = (): number => RETRY_MIN_MS + Math.random() * (RETRY_MAX_MS - RETRY_MIN_MS);
    const controller = new AbortController();
    connection = controller;
    const heard = (): void => wait(SILENCE_MS, () => controller.abort());
    heard();
    let response: Response;
    try {
      response = (await options.fetch(options.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${options.apiKey}` },
        body: '{}',
        signal: controller.signal,
      })) as Response;
    } catch {
      if (!closed) notAvailable('no answer');
      return retry();
    }
    if (response.status !== 200) {
      const { error } = ((await response.json().catch(() => undefined)) ?? {}) as { error?: unknown };
      if (response.status === 503 && error === 'SERVER_STOPPING') return Math.random() * REOPEN_MS;
      if (!closed) notAvailable(`HTTP ${response.status}`);
      if (response.status === 401) options.onUnauthorized();
      return [400, 401, 404].includes(response.status) ? undefined : retry();
    }
    // An injected transport can have no headers and no body.
    if (response.headers?.get('content-type')?.startsWith('text/event-stream') !== true || !response.body) {
      controller.abort();
      notAvailable('the answer is not a stream');
      return retry();
    }
    options.onChange();
    try {
      await readMessages(response.body, heard, options.onChange);
    } catch {
      // The connection broke, or it was silent for too long.
    }
    return Math.random() * REOPEN_MS;
  };

  const loop = async (): Promise<void> => {
    const next = await run();
    clearTimeout(timer);
    if (!closed && next !== undefined) wait(next, () => void loop());
  };
  void loop();

  return () => {
    closed = true;
    clearTimeout(timer);
    connection?.abort();
  };
}

/** Reads server-sent events until the body ends: `event: change` with `{ keys?, spreadMs }`. */
async function readMessages(
  body: ReadableStream<Uint8Array>,
  heard: () => void,
  onChange: (keys?: readonly string[]) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  let event = '';
  let data = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    heard();
    const lines = (rest + decoder.decode(value, { stream: true })).split('\n');
    rest = lines.pop()!;
    for (const raw of lines) {
      const line = raw.replace(/\r$/, '');
      if (line === '') {
        if (event === 'change') onChange(changedKeys(data));
        event = '';
        data = '';
      } else if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        data += line.slice(5);
      }
    }
  }
}

/** Data that cannot be read means that everything can be different. */
function changedKeys(data: string): readonly string[] | undefined {
  try {
    const { keys } = JSON.parse(data) as { keys?: unknown };
    return Array.isArray(keys) ? keys : undefined;
  } catch {
    return undefined;
  }
}
