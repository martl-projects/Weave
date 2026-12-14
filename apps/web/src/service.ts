import * as cli from '@bytecodealliance/preview2-shim/cli';
import * as clocks from '@bytecodealliance/preview2-shim/clocks';
import * as filesystem from '@bytecodealliance/preview2-shim/filesystem';
import * as http from '@bytecodealliance/preview2-shim/http';
import * as io from '@bytecodealliance/preview2-shim/io';
import * as random from '@bytecodealliance/preview2-shim/random';
import { heapMB, memoryTeller } from './memory.ts';
import { waitingHttp, waitingIo, type Answered, type Sent } from './waitinghttp.ts';

/*
 * One of Weave's own components in a Worker of its own: what packages/node/src/wasmworker.ts is on a computer, for what
 * a browser runs (host/runtime.ts). A service that only folds and answers (Unread, Spotlight) gets the WASI pieces every
 * program needs and nothing else: no network, no host calls, no files of the person. A verifier (GitHub) also reaches
 * the hosts its manifest names, over HTTPS, and has a log; it waits for their answers suspended by JSPI (build.ts).
 * A release's pure component (a board's lens, a chat's widget) comes as its bytes, checked by the node: transpiled here
 * by jco's bindgen (transpile.ts, loaded only then), and given exactly what Weave's own pure services get.
 *
 * In an app (the phone's, packages/ios-node) a service also calls its host, as on a computer: the page names an
 * address of the app's own (`calls`), and a call is a request there that waits for its answer, which a Worker may
 * make. The app asks the node and answers; nothing of a browser page has such an address, so there it stays refused.
 */

declare const self: { onmessage: ((event: { data: { base?: string; component?: Uint8Array; from?: string; net?: string[]; calls?: string; port: MessagePort } }) => void) | null; postMessage(message: unknown): void };

/** The part of wasi:http's outgoing-request looked at here (preview2-shim's class). */
interface OutgoingRequest {
  scheme(): { tag: string } | undefined;
  authority(): string | undefined;
}

const camel = (text: string) => text.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
const packages: Record<string, Record<string, unknown>> = { cli, clocks, io, random, filesystem };
const refuse = (): never => {
  throw new Error('a service here calls nothing');
};

/** Where its calls to the host go, in an app: nowhere in a browser. */
let callsAt: string | undefined;

/** Bytes cross as text: {$bytes: base64}, both ways. */
const packed = (value: unknown): unknown => {
  if (!(value instanceof Uint8Array)) return value;
  let binary = '';
  for (let i = 0; i < value.length; i += 0x8000) binary += String.fromCharCode(...value.subarray(i, i + 0x8000));
  return { $bytes: btoa(binary) };
};
const unpacked = (value: unknown): unknown => {
  const bytes = (value as { $bytes?: unknown } | null)?.$bytes;
  return typeof bytes === 'string' ? Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)) : value;
};

/** A host call: asked of the app, which asks the node; this Worker stands still until it is answered. A refusal is the call's error. */
function call(name: string, args: unknown[]): unknown {
  if (!callsAt) return refuse();
  const asked = new XMLHttpRequest();
  asked.open('POST', callsAt, false);
  asked.send(JSON.stringify({ name, args: args.map(packed) }));
  let reply: { value?: unknown; error?: string };
  try {
    reply = JSON.parse(asked.responseText) as typeof reply;
  } catch {
    throw 'the host gave no answer';
  }
  if (reply.error !== undefined) throw reply.error;
  return unpacked(reply.value ?? undefined);
}

/**
 * A request out, in an app: handed to the app whole (what it is in a header, its body as it is), which sends it over
 * the phone's own network once the node let its host pass, and answered whole. This Worker stands still meanwhile.
 */
function send(request: Sent): Answered {
  const asked = new XMLHttpRequest();
  asked.open('POST', callsAt!.replace('/_call?', '/_net?'), false);
  asked.responseType = 'arraybuffer';
  asked.setRequestHeader('X-Weave-Request', btoa(unescape(encodeURIComponent(JSON.stringify({ method: request.method, url: request.url, headers: request.headers })))));
  asked.send((request.body as Uint8Array<ArrayBuffer> | undefined) ?? null);
  const body = new Uint8Array((asked.response as ArrayBuffer | null) ?? new ArrayBuffer(0));
  if (asked.status !== 200) throw new Error(new TextDecoder().decode(body) || 'the request went nowhere');
  const headers = JSON.parse(decodeURIComponent(escape(atob(asked.getResponseHeader('X-Weave-Headers') ?? 'W10=')))) as Array<[string, string]>;
  return { status: Number(asked.getResponseHeader('X-Weave-Status')), headers, body };
}
/** wasi:http in an app: requests that wait (waitinghttp.ts), each host asked of the node first. */
const waiting = waitingHttp(send, (host) => void call('reach', [host]));
/** Waiting itself in an app (polling, timers): made when the first component here asks for it. */
let stood: ReturnType<typeof waitingIo> | undefined;
const waitingParts = () => (stood ??= waitingIo((clocks as unknown as { monotonicClock: Record<string, unknown> }).monotonicClock));

/** The hosts this one may reach: none, unless it's a verifier. */
let net: string[] = [];

const overrides: Record<string, unknown> = {
  'cli/environment': { getEnvironment: () => [], getArguments: () => [], initialCwd: () => undefined },
  'cli/exit': { exit: refuse },
  // Requests out: HTTPS on its usual port, to a host its manifest names. Redirects aren't followed (fetch's own).
  'http/outgoing-handler': {
    handle: (request: OutgoingRequest, options: unknown) => {
      const authority = (request.authority() ?? '').toLowerCase();
      const [name, port, ...rest] = authority.split(':');
      if (rest.length || (request.scheme()?.tag ?? 'HTTPS') !== 'HTTPS' || (port && port !== '443') || !net.includes(name)) {
        console.error(`weave: refused a request to ${authority || '(no host)'}`);
        throw { tag: 'HTTP-request-denied' };
      }
      return (http.outgoingHandler as { handle(request: unknown, options: unknown): unknown }).handle(request, options);
    },
  },
  'http/types': http.types,
};
const weave: Record<string, unknown> = {
  'service/verifying': { log: (message: string) => console.info(String(message).slice(0, 2000)) },
};
/** Weave's host functions, as packages/node/src/wasmworker.ts hands them out: only where there is a host to call. */
const called: Record<string, unknown> = {
  'service/host': {
    me: () => call('me', []),
    setting: (name: string) => call('setting', [name]),
    publish: (space: string, kind: string, body: string) => call('publish', [space, kind, body]),
    answer: (request: string, text?: string, value?: string, error?: string) => call('answer', [request, text, value, error]),
    load: (name: string) => call('load', [name]),
    save: (name: string, value: string) => call('save', [name, value]),
    log: (message: string) => call('log', [message]),
    tickEvery: (ms: number) => call('tickEvery', [ms]),
    sign: (setting: string, algorithm: string, data: Uint8Array) => call('sign', [setting, algorithm, data]),
    release: (space: string, id: string) => call('release', [space, id]),
    fingerprint: (url: string) => call('fingerprint', [url]),
    readers: (space: string, board?: string) => call('readers', [space, board]),
    accounts: (space: string, platform: string) => call('accounts', [space, platform]),
    pinImage: (image: string, tags: string[]) => call('pinImage', [image, tags]),
    websites: (space: string) => call('websites', [space]),
    closeWebsite: (id: string) => call('closeWebsite', [id]),
    token: (platform: string, space: string, resources: string[]) => call('token', [platform, space, resources]),
    handed: (platform: string, space: string) => call('handed', [platform, space]),
  },
  'service/fetching': {
    setting: (name: string) => call('setting', [name]),
    log: (message: string) => call('log', [message]),
    write: (bytes: Uint8Array) => call('write', [bytes]),
  },
  'service/verifying': { log: (message: string) => call('log', [message]) },
  'service/vaulting': {
    setting: (name: string) => call('setting', [name]),
    sign: (setting: string, algorithm: string, data: Uint8Array) => call('sign', [setting, algorithm, data]),
    log: (message: string) => call('log', [message]),
  },
};

const imports = new Proxy(
  {},
  {
    get(_, key) {
      const m = /^(wasi|weave):([a-z0-9-]+)\/([a-z0-9-]+)(@.*)?$/.exec(String(key));
      if (!m) return undefined;
      const path = `${m[2]}/${m[3]}`;
      if (m[1] === 'weave') return (callsAt ? called[path] : weave[path]) ?? new Proxy({}, { get: () => refuse });
      if (callsAt && path === 'http/outgoing-handler') return waiting.outgoingHandler;
      if (callsAt && path === 'http/types') return waiting.types;
      if (callsAt && path === 'io/poll') return waitingParts().poll;
      if (callsAt && path === 'clocks/monotonic-clock') return waitingParts().monotonicClock;
      return overrides[path] ?? packages[m[2]]?.[camel(m[3])];
    },
  },
);

type Component = Record<string, (...args: unknown[]) => unknown>;
let component: Component | undefined;

type Instantiate = { instantiate(getCoreModule: (file: string) => Promise<WebAssembly.Module>, imports: object, instantiateCore?: (module: WebAssembly.Module, importObject?: WebAssembly.Imports) => Promise<WebAssembly.Instance>): Promise<Component> };

/*
 * How much memory this component takes (memory.ts): its WebAssembly memories, which every browser lets a page read,
 * and this Worker's JavaScript objects where the browser tells. Said to the page once it is ready and whenever it is
 * 16 MB more or less after a call (a fold of a large board grows it): the page writes it down where its person asked.
 */
const memories: WebAssembly.Memory[] = [];
/** As the glue instantiates its core modules, with their memories noted. */
const instantiateCore = async (module: WebAssembly.Module, importObject?: WebAssembly.Imports): Promise<WebAssembly.Instance> => {
  const instance = await WebAssembly.instantiate(module, importObject);
  for (const exported of Object.values(instance.exports)) if (exported instanceof WebAssembly.Memory) memories.push(exported);
  return instance;
};
const wasmMB = () => Math.round(memories.reduce((sum, memory) => sum + memory.buffer.byteLength, 0) / 1e6);
let transpiledMB = 0;
const memory = memoryTeller(
  (mb) => {
    const heap = heapMB();
    self.postMessage({ event: 'log', level: 'info', text: `memory: ${mb} MB of its own (WebAssembly)${transpiledMB ? `, ${transpiledMB} MB transpiled` : ''}${heap === undefined ? '' : `, ${heap} MB of JavaScript objects in its Worker`}` });
  },
  wasmMB,
  16,
);

async function start(base: string): Promise<void> {
  const { instantiate } = (await import(/* @vite-ignore */ `${base}/component.js`)) as Instantiate;
  component = await instantiate((file) => WebAssembly.compileStreaming(fetch(`${base}/${file}`)), imports, instantiateCore);
}

/** Where the page's transpiler is (build.ts): a name, so the bundler leaves it for the browser to load. */
const TRANSPILER = '/lens-transpile.js';

/** A release's pure component, from its bytes: transpiled here, its glue imported from a blob: address of this Worker's. */
async function startRelease(bytes: Uint8Array): Promise<void> {
  // Each step said with its time (as a log line of this Worker's): on a phone a widget stayed empty with "fold took too
  // long" and nothing told which step it was at (martl's iPhone, 9.12.2026).
  const began = performance.now();
  const step = (what: string) => self.postMessage({ event: 'log', level: 'info', text: `${what} after ${Math.round(performance.now() - began)} ms` });
  const { transpileComponent } = (await import(/* @vite-ignore */ TRANSPILER)) as { transpileComponent(component: Uint8Array): Promise<Map<string, Uint8Array>> };
  step('the transpiler is loaded');
  const files = await transpileComponent(bytes);
  step(`the component (${Math.round(bytes.byteLength / 1024)} KB) is transpiled`);
  transpiledMB = Math.round([...files.values()].reduce((sum, file) => sum + file.byteLength, 0) / 1e6);
  const glue = URL.createObjectURL(new Blob([files.get('component.js')! as Uint8Array<ArrayBuffer>], { type: 'text/javascript' }));
  try {
    const { instantiate } = (await import(/* @vite-ignore */ glue)) as Instantiate;
    component = await instantiate(async (file) => {
      const core = files.get(file);
      if (!core) throw new Error(`it has no ${file}`);
      return WebAssembly.compile(core as Uint8Array<ArrayBuffer>);
    }, imports, instantiateCore);
  } finally {
    URL.revokeObjectURL(glue);
  }
}

/** The page starts this with where the component is, what it may reach, and the channel to the node. */
self.onmessage = async ({ data: { base, component: given, from, net: hosts, calls, port } }) => {
  let release: Uint8Array | undefined = given;
  callsAt = calls;
  net = (hosts ?? []).map((host) => host.toLowerCase());
  port.onmessage = async ({ data }: MessageEvent<{ id: number; fn: string; args: unknown[] }>) => {
    try {
      const fn = component?.[camel(data.fn)];
      if (typeof fn !== 'function') throw new Error(`it has no ${data.fn}`);
      // A verifier's answer comes once its requests have; a service's at once.
      port.postMessage({ type: 'done', id: data.id, value: await fn(...data.args) });
      memory.look();
    } catch (error) {
      const why = (error as { payload?: unknown })?.payload ?? (error as Error)?.message ?? error;
      port.postMessage({ type: 'done', id: data.id, error: String(why) });
    }
  };
  try {
    // A verifier waits suspended, and a browser without JSPI can't: it can't check accounts yet.
    if (net.length && !callsAt && !('Suspending' in WebAssembly)) throw new Error("this browser can't check accounts yet (it has no JSPI)");
    // A release's component as a file the page can read (the phone app's own files): fetched here, not sent whole.
    if (!release && from) {
      const res = await fetch(from);
      if (!res.ok) throw new Error(`its component couldn't be read (${res.status})`);
      release = new Uint8Array(await res.arrayBuffer());
    }
    if (release) await startRelease(release);
    else await start(base!);
    port.postMessage({ type: 'ready' });
    memory.look();
  } catch (error) {
    port.postMessage({ type: 'failed', error: String((error as Error)?.message ?? error) });
  }
};
