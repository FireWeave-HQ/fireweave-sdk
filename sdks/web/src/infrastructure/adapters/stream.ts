/**
 * The change stream (spec/result-cache.md section 8): one connection to
 * POST /v1/control-points/stream that names the control points that changed.
 * It never carries a value, and every failure leaves the reads as they are.
 *
 * `fetch` and a body reader, not `EventSource`: that one cannot send the key in
 * a header.
 */
const REOPEN_MS = 20_000;
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 300_000;
/** Two missed heartbeats, and the time after which a stream counts as useful. */
const SILENCE_MS = 30_000;
const NEVER = Infinity;

export interface ChangeStreamOptions {
  readonly url: string;
  readonly apiKey: string;
  readonly fetch: typeof fetch;
  /** The first byte of a stream arrived. `isAtOnce`: it is the first try after `open()`, without a wait before it. */
  readonly onOpen: (isAtOnce: boolean) => void;
  /** These control points changed; undefined means all of them. */
  readonly onChange: (keys: readonly string[] | undefined, spreadMs: number) => void;
  /** Why there is no stream. */
  readonly onUnavailable: (why: string) => void;
}

export interface ChangeStream {
  /** Opens the stream and keeps it open. After a refusal or a failure it keeps the wait, also when it was closed in between. */
  open(): void;
  close(): void;
}

export function changeStream(options: ChangeStreamOptions): ChangeStream {
  let connection: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Wall-clock time of the next stream. */
  let notBefore = 0;

  const connect = async (isAtOnce: boolean): Promise<void> => {
    const mine = new AbortController();
    connection = mine;
    const wait = await run(options, mine, isAtOnce, () => connection === mine);
    if (connection !== mine) return;
    notBefore = Date.now() + wait;
    schedule(false);
  };
  const schedule = (isAtOnce: boolean): void => {
    if (notBefore === NEVER) return;
    // At most the longest wait: the clock of the device can go back.
    const wait = Math.min(notBefore - Date.now(), RETRY_MAX_MS);
    if (wait <= 0) void connect(isAtOnce);
    else timer = setTimeout(() => void connect(false), wait);
  };
  const close = (): void => {
    clearTimeout(timer);
    const last = connection;
    connection = undefined;
    last?.abort();
  };
  return {
    open() {
      close();
      schedule(true);
    },
    close,
  };
}

/** Runs one stream to its end. Gives the time until the next one. Never rejects. */
async function run(options: ChangeStreamOptions, controller: AbortController, isAtOnce: boolean, isCurrent: () => boolean): Promise<number> {
  // The stream is open at its first byte: a proxy can send the headers and hold the data back.
  let openedAt: number | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  const heard = (): void => {
    clearTimeout(silence);
    silence = setTimeout(() => controller.abort(), SILENCE_MS);
  };
  const { signal } = controller;
  // An own fetch can ignore the signal.
  const ended = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  heard();
  let why = 'no answer';
  let isStopping = false;
  let wait = RETRY_MIN_MS + Math.random() * (RETRY_MAX_MS - RETRY_MIN_MS);
  const onBytes = (): void => {
    heard();
    if (openedAt !== undefined) return;
    openedAt = Date.now();
    options.onOpen(isAtOnce);
  };
  const attempt = async (): Promise<void> => {
    const response = await options.fetch(options.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${options.apiKey}` },
      body: '{}',
      signal,
    });
    const { status, body } = response;
    if (status !== 200) {
      why = `HTTP ${status}`;
      if ([400, 401, 404].includes(status)) wait = NEVER;
      else if (status === 503) isStopping = ((await response.json()) as { error?: unknown }).error === 'SERVER_STOPPING';
    } else {
      why = 'the answer is not a stream';
      if (response.headers.get('content-type')?.startsWith('text/event-stream') === true && body !== null) {
        why = 'the connection ends at once or has no data';
        await readMessages(body, options.onChange, signal, onBytes);
      }
    }
  };
  try {
    await Promise.race([attempt(), ended]);
  } catch {
    // The connection broke, or the transport is not one of fetch.
  }
  clearTimeout(silence);
  if (!isCurrent()) return wait;
  controller.abort();
  if (isStopping || (openedAt !== undefined && Date.now() - openedAt >= SILENCE_MS)) return Math.random() * REOPEN_MS;
  options.onUnavailable(why);
  return wait;
}

/** Reads server-sent events until the body ends: `event: change` with `{ keys?, spreadMs }`. */
async function readMessages(
  body: ReadableStream<Uint8Array>,
  onChange: ChangeStreamOptions['onChange'],
  signal: AbortSignal,
  onBytes: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  let event = '';
  let data = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done || signal.aborted) return;
    onBytes();
    const lines = (rest + decoder.decode(value, { stream: true })).split('\n');
    rest = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.replace(/\r$/, '');
      if (line === '') {
        if (event === 'change') onChange(...changeOf(data));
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
function changeOf(data: string): [keys: readonly string[] | undefined, spreadMs: number] {
  try {
    const { keys, spreadMs } = JSON.parse(data) as { keys?: unknown; spreadMs?: unknown };
    const named = Array.isArray(keys) && keys.every((key) => typeof key === 'string') ? (keys as string[]) : undefined;
    return [named, typeof spreadMs === 'number' && spreadMs > 0 ? spreadMs : 0];
  } catch {
    return [undefined, 0];
  }
}
