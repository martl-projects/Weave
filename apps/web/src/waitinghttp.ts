import * as io from '@bytecodealliance/preview2-shim/io';

/*
 * wasi:http for a component whose Worker can't be suspended (an iPhone's web view has no JSPI): requests out that wait
 * for their answer. preview2-shim's own in a browser hands a request to fetch and lets the component poll a promise,
 * which only works where the engine suspends it. Here the request goes out whole when the component first asks for
 * its answer, through `send` (in the phone app: a waiting request to the app, which sends it over iOS's own network,
 * so no CORS stands between a service and GitHub), and the answer is there whole.
 *
 * Only the client's half (outgoing-request → incoming-response); a component here serves nothing. The streams and
 * pollables are preview2-shim's own classes, so they are the ones the component's wasi:io imports know.
 */

export interface Sent {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body?: Uint8Array;
}
export interface Answered {
  status: number;
  headers: Array<[string, string]>;
  body: Uint8Array;
}
/** Sends a request and waits for its answer; a throw is why none came. */
export type Send = (request: Sent) => Answered;

type Stream = object;
const made = io as unknown as {
  inputStreamCreate(handler: { blockingRead(len: bigint): Uint8Array; subscribe?(): unknown }): Stream;
  outputStreamCreate(handler: { write(bytes: Uint8Array): void; blockingFlush?(): void; checkWrite?(): bigint }): Stream;
  pollableCreate(source?: { ready(): boolean; wait(): Promise<void> }): unknown;
};

const text = new TextDecoder();
const bytes = new TextEncoder();
const FORBIDDEN = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'host', 'te']);
const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

type Entry = [string, Uint8Array];

class Fields {
  #entries: Entry[] = [];
  #immutable = false;

  static fromList(entries: Entry[]): Fields {
    const fields = new Fields();
    for (const [name, value] of entries) fields.append(name, value);
    return fields;
  }

  /** Fields nobody changes any more (a request's, once it has them; an answer's). */
  static fixed(entries: Entry[]): Fields {
    const fields = new Fields();
    fields.#entries = entries.map(([name, value]) => [name, value]);
    fields.#immutable = true;
    return fields;
  }

  #check(name: string): void {
    if (this.#immutable) throw { tag: 'immutable' };
    if (!NAME.test(name)) throw { tag: 'invalid-syntax' };
    if (FORBIDDEN.has(name.toLowerCase())) throw { tag: 'forbidden' };
  }

  get(name: string): Uint8Array[] {
    const lower = name.toLowerCase();
    return this.#entries.filter(([n]) => n.toLowerCase() === lower).map(([, value]) => value);
  }

  has(name: string): boolean {
    return this.get(name).length > 0;
  }

  set(name: string, values: Uint8Array[]): void {
    this.#check(name);
    const lower = name.toLowerCase();
    this.#entries = [...this.#entries.filter(([n]) => n.toLowerCase() !== lower), ...values.map((value): Entry => [name, value])];
  }

  delete(name: string): void {
    this.#check(name);
    const lower = name.toLowerCase();
    this.#entries = this.#entries.filter(([n]) => n.toLowerCase() !== lower);
  }

  append(name: string, value: Uint8Array): void {
    this.#check(name);
    this.#entries.push([name, value]);
  }

  entries(): Entry[] {
    return this.#entries.map(([name, value]) => [name, value]);
  }

  clone(): Fields {
    const fields = new Fields();
    fields.#entries = this.entries();
    return fields;
  }
}

type Method = { tag: string; val?: string };
type Scheme = { tag: string; val?: string };

class OutgoingBody {
  parts: Uint8Array[] = [];
  #stream: Stream | undefined;
  finished = false;

  write(): Stream {
    // Its stream is given out once.
    if (this.#stream) throw undefined;
    this.#stream = made.outputStreamCreate({
      write: (chunk) => void this.parts.push(chunk.slice()),
      checkWrite: () => 1_000_000n,
      blockingFlush: () => {},
    });
    return this.#stream;
  }

  static finish(body: OutgoingBody, _trailers: Fields | undefined): void {
    body.finished = true;
  }
}

class OutgoingRequest {
  #headers: Fields;
  #method: Method = { tag: 'get' };
  #path: string | undefined;
  #scheme: Scheme | undefined;
  #authority: string | undefined;
  #body: OutgoingBody | undefined;

  constructor(headers: Fields) {
    this.#headers = Fields.fixed(headers.entries());
  }

  body(): OutgoingBody {
    if (this.#body) throw undefined;
    this.#body = new OutgoingBody();
    return this.#body;
  }

  method(): Method {
    return this.#method;
  }
  setMethod(method: Method): void {
    this.#method = method;
  }
  pathWithQuery(): string | undefined {
    return this.#path;
  }
  setPathWithQuery(path: string | undefined): void {
    this.#path = path;
  }
  scheme(): Scheme | undefined {
    return this.#scheme;
  }
  setScheme(scheme: Scheme | undefined): void {
    this.#scheme = scheme;
  }
  authority(): string | undefined {
    return this.#authority;
  }
  setAuthority(authority: string | undefined): void {
    this.#authority = authority;
  }
  headers(): Fields {
    return this.#headers;
  }

  /** As it goes out: only HTTPS, to the host it names. */
  sent(): Sent {
    const method = this.#method.tag === 'other' ? String(this.#method.val) : this.#method.tag.toUpperCase();
    const parts = this.#body?.parts ?? [];
    const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const body = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      body.set(part, at);
      at += part.byteLength;
    }
    return {
      method,
      url: `https://${this.#authority ?? ''}${this.#path ?? '/'}`,
      headers: this.#headers.entries().map(([name, value]) => [name, text.decode(value)]),
      ...(size && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
    };
  }
}

class RequestOptions {
  #connect: bigint | undefined;
  #firstByte: bigint | undefined;
  #betweenBytes: bigint | undefined;
  connectTimeout(): bigint | undefined {
    return this.#connect;
  }
  setConnectTimeout(duration: bigint | undefined): void {
    this.#connect = duration;
  }
  firstByteTimeout(): bigint | undefined {
    return this.#firstByte;
  }
  setFirstByteTimeout(duration: bigint | undefined): void {
    this.#firstByte = duration;
  }
  betweenBytesTimeout(): bigint | undefined {
    return this.#betweenBytes;
  }
  setBetweenBytesTimeout(duration: bigint | undefined): void {
    this.#betweenBytes = duration;
  }
}

class FutureTrailers {
  #asked = false;
  subscribe(): unknown {
    return made.pollableCreate();
  }
  get(): unknown {
    if (this.#asked) return { tag: 'err', val: undefined };
    this.#asked = true;
    return { tag: 'ok', val: { tag: 'ok', val: undefined } };
  }
}

class IncomingBody {
  #body: Uint8Array;
  #stream: Stream | undefined;
  constructor(body: Uint8Array) {
    this.#body = body;
  }

  stream(): Stream {
    if (this.#stream) throw undefined;
    let at = 0;
    this.#stream = made.inputStreamCreate({
      blockingRead: (len) => {
        if (at >= this.#body.byteLength) throw { tag: 'closed' };
        const to = Math.min(this.#body.byteLength, at + Number(len > 1_048_576n ? 1_048_576n : len));
        const piece = this.#body.slice(at, to);
        at = to;
        return piece;
      },
    });
    return this.#stream;
  }

  static finish(_body: IncomingBody): FutureTrailers {
    return new FutureTrailers();
  }
}

class IncomingResponse {
  #answer: Answered;
  #consumed = false;
  constructor(answer: Answered) {
    this.#answer = answer;
  }
  status(): number {
    return this.#answer.status;
  }
  headers(): Fields {
    return Fields.fixed(this.#answer.headers.map(([name, value]) => [name, bytes.encode(value)]));
  }
  consume(): IncomingBody {
    if (this.#consumed) throw undefined;
    this.#consumed = true;
    return new IncomingBody(this.#answer.body);
  }
}

class FutureIncomingResponse {
  #go: (() => unknown) | undefined;
  #result: unknown;
  #given = false;
  constructor(go: () => unknown) {
    this.#go = go;
  }

  /** The request goes out when its answer is first asked for, and that waits until it is there. */
  #settle(): void {
    if (!this.#go) return;
    const go = this.#go;
    this.#go = undefined;
    this.#result = go();
  }

  subscribe(): unknown {
    return made.pollableCreate({
      ready: () => {
        this.#settle();
        return true;
      },
      wait: () => Promise.resolve(),
    });
  }

  get(): unknown {
    this.#settle();
    if (this.#given) return { tag: 'err', val: undefined };
    this.#given = true;
    return { tag: 'ok', val: this.#result };
  }
}

/**
 * The serving half's names: a component's glue asks for every class of wasi:http/types when it is made, whether it
 * serves anything or not (the GitHub verifier didn't start on a phone without them: "unexpectedly undefined instance
 * import 'IncomingRequest'", 14.12.2026). Nothing here ever makes one.
 */
class IncomingRequest {}
class OutgoingResponse {}
class ResponseOutparam {}

/** The wasi:http imports of a component whose requests go out through `send`, after `allowed` let its host pass (a throw refuses it). */
export function waitingHttp(send: Send, allowed: (host: string) => void): { types: Record<string, unknown>; outgoingHandler: { handle(request: OutgoingRequest, options: RequestOptions | undefined): FutureIncomingResponse } } {
  return {
    types: { Fields, FutureIncomingResponse, FutureTrailers, IncomingBody, IncomingRequest, IncomingResponse, OutgoingBody, OutgoingRequest, OutgoingResponse, RequestOptions, ResponseOutparam, httpErrorCode: () => undefined },
    outgoingHandler: {
      handle(request) {
        const authority = (request.authority() ?? '').toLowerCase();
        const [name, port, ...rest] = authority.split(':');
        try {
          if (rest.length || (request.scheme()?.tag ?? 'HTTPS') !== 'HTTPS' || (port && port !== '443')) throw new Error('only HTTPS, on its usual port');
          allowed(name);
        } catch (error) {
          console.error(`weave: refused a request to ${authority || '(no host)'}: ${(error as Error)?.message ?? String(error)}`);
          throw { tag: 'HTTP-request-denied' };
        }
        return new FutureIncomingResponse(() => {
          try {
            return { tag: 'ok', val: new IncomingResponse(send(request.sent())) };
          } catch (error) {
            return { tag: 'err', val: { tag: 'internal-error', val: String((error as Error)?.message ?? error) } };
          }
        });
      },
    },
  };
}

/*
 * Waiting itself, for a component that can't be suspended. preview2-shim's poll in a browser answers with a promise
 * (the engine is to suspend the component until it settles), and its timers are promises too: unsuspended, a
 * component gets the promise in place of the list it asked for, goes on, and the shim's late look at pollables the
 * component has dropped by then ends its Worker ("pollable has been disposed": the GitHub verifier on martl's iPhone,
 * 14.12.2026). Here poll answers at once with what is ready (a request's answer is, once asked: see above), and a
 * timer is a time that is waited for by standing still until it has come.
 */
type Pollable = { ready(): boolean; block(): unknown };
const shim = io as unknown as { poll: { Pollable: { prototype: Pollable } & (new () => Pollable); pollOne: unknown } };

/** When a timer's pollable is due, in the clock's nanoseconds. */
const due = new WeakMap<object, bigint>();
const now = (): bigint => BigInt(Math.floor(performance.now() * 1e6));
const standStill = (until: bigint): void => {
  while (now() < until) {
    // Nothing else can run in this Worker meanwhile: that is what waiting is here.
  }
};

/** wasi:io/poll and wasi:clocks/monotonic-clock for such a component (`clock`: preview2-shim's, for what stays as it is). */
export function waitingIo(clock: Record<string, unknown>): { poll: Record<string, unknown>; monotonicClock: Record<string, unknown> } {
  // A timer's pollable, blocked on, waits for its time; any other is ready when asked (or never was a thing to wait for).
  const blocked = shim.poll.Pollable.prototype.block;
  if (!(blocked as { waits?: true }).waits) {
    const waits = function (this: Pollable): unknown {
      const until = due.get(this);
      if (until !== undefined) standStill(until);
      return blocked.call(this);
    };
    (waits as { waits?: true }).waits = true;
    shim.poll.Pollable.prototype.block = waits;
  }
  const timer = (until: bigint): unknown => {
    const pollable = made.pollableCreate({ ready: () => now() >= until, wait: () => Promise.resolve() }) as object;
    due.set(pollable, until);
    return pollable;
  };
  const poll = (list: Pollable[]): Uint32Array => {
    if (!list.length) throw new Error('poll list must not be empty');
    for (;;) {
      const ready = list.flatMap((pollable, index) => (pollable.ready() ? [index] : []));
      if (ready.length) return new Uint32Array(ready);
      // Nothing is ready: the next timer among them is waited for. With none, nothing would ever come.
      const next = list.map((pollable) => due.get(pollable)).filter((until) => until !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0];
      if (next === undefined) throw new Error('nothing of this can be waited for here');
      standStill(next);
    }
  };
  return {
    poll: { Pollable: shim.poll.Pollable, poll, pollList: poll, pollOne: (pollable: Pollable) => void pollable.block() },
    monotonicClock: { ...clock, now, subscribeDuration: (duration: bigint) => timer(now() + duration), subscribeInstant: (instant: bigint) => timer(instant) },
  };
}
