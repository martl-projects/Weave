import { describe, expect, it, vi } from 'vitest';

// The Worker's streams are the browser's (the tests run in Node, whose own are another kind).
vi.mock('@bytecodealliance/preview2-shim/io', () => import('../../../node_modules/@bytecodealliance/preview2-shim/dist/browser/io.js'));

const { waitingHttp, waitingIo } = await import('../src/waitinghttp.ts');

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/*
 * wasi:http for a component that can't be suspended (waitinghttp.ts), used as a component's glue uses it: a request
 * is built, handed over, and its answer read from a stream.
 */
describe('requests that wait', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const text = (data: Uint8Array) => new TextDecoder().decode(data);

  it('sends a request whole when its answer is asked for, and gives the answer as a stream', () => {
    const sent: Any[] = [];
    const asked: string[] = [];
    const http = waitingHttp(
      (request) => {
        sent.push(request);
        return { status: 201, headers: [['content-type', 'application/json']], body: bytes('{"ok":true}') };
      },
      (host) => void asked.push(host),
    );
    const { Fields, OutgoingRequest, OutgoingBody, IncomingBody } = http.types as Any;
    // Every class a component's glue asks for is there, as preview2-shim's own names them.
    for (const name of ['Fields', 'FutureIncomingResponse', 'FutureTrailers', 'IncomingBody', 'IncomingRequest', 'IncomingResponse', 'OutgoingBody', 'OutgoingRequest', 'OutgoingResponse', 'ResponseOutparam', 'RequestOptions', 'httpErrorCode']) {
      expect(typeof (http.types as Any)[name], name).toBe('function');
    }
    const headers = Fields.fromList([['Accept', bytes('application/json')]]);
    headers.append('Authorization', bytes('Bearer abc'));
    const request = new OutgoingRequest(headers);
    request.setMethod({ tag: 'post' });
    request.setScheme({ tag: 'HTTPS' });
    request.setAuthority('api.github.com');
    request.setPathWithQuery('/gists?per_page=1');
    // Its headers are fixed once the request has them.
    expect(() => request.headers().append('X', bytes('y'))).toThrow();
    const body = request.body();
    const out = body.write();
    out.checkWrite();
    out.write(bytes('{"a":'));
    out.checkWrite();
    out.write(bytes('1}'));
    OutgoingBody.finish(body, undefined);

    const future = http.outgoingHandler.handle(request, undefined) as Any;
    // The node was asked about the host; nothing went out yet.
    expect(asked).toEqual(['api.github.com']);
    expect(sent).toHaveLength(0);
    expect(future.subscribe().ready()).toBe(true);
    const answer = future.get();
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('POST');
    expect(sent[0].url).toBe('https://api.github.com/gists?per_page=1');
    expect(sent[0].headers).toEqual([['Accept', 'application/json'], ['Authorization', 'Bearer abc']]);
    expect(text(sent[0].body)).toBe('{"a":1}');
    expect(answer.tag).toBe('ok');
    expect(answer.val.tag).toBe('ok');
    const response = answer.val.val;
    expect(response.status()).toBe(201);
    expect(text(response.headers().get('Content-Type')[0])).toBe('application/json');
    const incoming = response.consume();
    const stream = incoming.stream();
    expect(text(stream.blockingRead(4n))).toBe('{"ok');
    expect(text(stream.blockingRead(100n))).toBe('":true}');
    // The end is the stream's closing.
    expect(() => stream.blockingRead(1n)).toThrow();
    expect(IncomingBody.finish(incoming).get()).toEqual({ tag: 'ok', val: { tag: 'ok', val: undefined } });
    // An answer is given once, and the request went out once.
    expect(future.get().tag).toBe('err');
    expect(sent).toHaveLength(1);
  });

  it('polls without a promise: what is ready at once, a timer by waiting for it', () => {
    const http = waitingHttp(() => ({ status: 200, headers: [], body: bytes('ok') }), () => {});
    const io = waitingIo({ resolution: () => 1n });
    const { Fields, OutgoingRequest } = http.types as Any;
    const request = new OutgoingRequest(new Fields());
    request.setAuthority('api.github.com');
    const future = http.outgoingHandler.handle(request, undefined) as Any;
    const answer = future.subscribe();
    const clock = io.monotonicClock as Any;
    const long = clock.subscribeDuration(60_000_000_000n);
    // The request's answer and a minute's timer, as a component waits with a time limit: the answer is there.
    const ready = (io.poll as Any).poll([long, answer]);
    expect(ready).toBeInstanceOf(Uint32Array);
    expect([...ready]).toEqual([1]);
    expect(long.ready()).toBe(false);
    // A short timer alone is waited for, here and when it is blocked on.
    const began = performance.now();
    const short = clock.subscribeDuration(30_000_000n);
    expect([...(io.poll as Any).poll([short])]).toEqual([0]);
    expect(performance.now() - began).toBeGreaterThanOrEqual(29);
    const again = clock.subscribeInstant(clock.now() + 20_000_000n);
    const before = performance.now();
    again.block();
    expect(performance.now() - before).toBeGreaterThanOrEqual(19);
    // Dropped pollables are looked at by nothing later.
    answer[Symbol.dispose ?? Symbol.for('dispose')]();
    long[Symbol.dispose ?? Symbol.for('dispose')]();
  });

  it('refuses a host the node refuses, plain HTTP and another port, and says why a request failed', () => {
    const http = waitingHttp(
      () => {
        throw new Error('no network');
      },
      (host) => {
        if (host !== 'api.github.com') throw new Error(`${host} isn't among the hosts its contract names`);
      },
    );
    const { Fields, OutgoingRequest } = http.types as Any;
    const to = (authority: string, scheme = 'HTTPS') => {
      const request = new OutgoingRequest(new Fields());
      request.setScheme({ tag: scheme });
      request.setAuthority(authority);
      return request;
    };
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const refused of [to('example.com'), to('api.github.com', 'HTTP'), to('api.github.com:8443')]) {
        expect(() => http.outgoingHandler.handle(refused, undefined)).toThrow(expect.objectContaining({ tag: 'HTTP-request-denied' }));
      }
    } finally {
      quiet.mockRestore();
    }
    // A GET has no body, and a failure is the answer's error.
    const answer = (http.outgoingHandler.handle(to('api.github.com:443'), undefined) as Any).get();
    expect(answer).toEqual({ tag: 'ok', val: { tag: 'err', val: { tag: 'internal-error', val: 'no network' } } });
  });
});
