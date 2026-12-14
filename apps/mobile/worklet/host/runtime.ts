import { mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { netAllows } from '@weave/core';
import { Runtime as OnAComputer, type WasmRun } from '../../../../packages/node/src/runtime.ts';

export * from '../../../../packages/node/src/runtime.ts';

/*
 * In place of packages/node/src/runtime.ts on a phone: a phone runs no programs, and its WebAssembly components run in
 * the app's screen, not here. The screen is a WebView, which runs WebAssembly wherever the app is allowed; whether the
 * worker's own engine does depends on the phone (an iPhone's allows it no compiled code). So a component goes to the
 * screen as its bytes, which the node read and checked; the screen starts a Worker for it, which transpiles and
 * instantiates it (Weave Web's service.ts), and every call goes there and back over the worker's line to the screen:
 *
 *   worker → screen  {service: {key, component, net}}      start it (component: its bytes, base64)
 *                    {serviceCall: {key, id, fn, args}}    call one of its functions
 *                    {serviceStop: key}                    end its Worker
 *   screen → worker  {op: 'service', key, type: 'ready'}
 *                    {op: 'service', key, type: 'failed', error}
 *                    {op: 'service', key, type: 'done', id, value | error}
 *                    {op: 'serviceHost', key, call}        the component calls its host (call: {name, args} as JSON),
 *                                                          and its Worker waits for the answer ({value} as JSON)
 *
 * A component's calls to its host (a service's publish, a fetcher's write, a keyvault's sign) are answered here by what
 * started it (`run.host`), as on a computer; an event for it is a call of its on-event, one after the other.
 *
 * What goes to a component and comes back is text (JSON, or null), as on a computer.
 *
 * Weave's own services (Unread, Spotlight, Badges, From Weave, the GitHub verifier) are in the app, transpiled when it was built, as in
 * Weave Web (build.ts): for one of those the screen gets where it is (`base`) in place of bytes. Any other component
 * (the rest of what Weave ships, a project's own service) is a file of the node's, transpiled on the screen.
 */

/** How long one call may take, starting the component included. */
const CALL_MS = 60_000;

let toScreen: ((message: unknown) => void) | undefined;

/** The line to the screen, from the worker's entry: components run there from now on. */
export function useScreen(send: (message: unknown) => void): void {
  toScreen = send;
}

/** Weave's own services that are in the app, by name. */
let inTheApp = new Set<string>();
export const useShipped = (names: string[]): void => void (inTheApp = new Set(names));

const SHIPPED = 'shipped:';

/** One of Weave's own services that is in the app is ready already; any other is its file, transpiled when it starts. */
export async function prepareWasm(component: string): Promise<string> {
  const name = basename(component).replace(/\.wasm$/, '');
  return inTheApp.has(name) ? `${SHIPPED}${name}` : component;
}

/** A release's pure component (a lens's, a widget's): its file is its entry, its bytes are read when it starts. */
export async function preparePureWasm(component: string): Promise<string> {
  return component;
}

interface Running {
  /** What started it: who answers its calls to the host, which hosts it may reach, who hears of its events. */
  run: Partial<WasmRun>;
  ready: Promise<void>;
  started(): void;
  failed(error: Error): void;
  next: number;
  waiting: Map<number, { resolve(value: unknown): void; reject(error: Error): void }>;
}

/** What runs on the screen now, by key: one node in a worker, so one list. */
const running = new Map<string, Running>();

/** Where each release's component is, by key: for a screen that can't read the file itself (the browser preview). */
const files = new Map<string, string>();

/** A component's bytes (base64), for such a screen. */
export function componentBytes(key: string): string {
  const file = files.get(key);
  if (!file) throw new Error('no such component here');
  return Buffer.from(readFileSync(file) as Uint8Array).toString('base64');
}

/** From the screen: what a component's Worker said. */
export function serviceSaid(message: { key?: unknown; type?: unknown; id?: unknown; value?: unknown; error?: unknown }): void {
  const entry = running.get(String(message.key));
  if (!entry) return;
  if (message.type === 'ready') return entry.started();
  if (message.type === 'failed') {
    // Why it didn't start is what its callers hear, not that it was stopped.
    const why = new Error(String(message.error ?? "it didn't start"));
    for (const call of [...entry.waiting.values()]) call.reject(why);
    stopRunning(String(message.key));
    return entry.failed(why);
  }
  const call = entry.waiting.get(Number(message.id));
  if (message.error !== undefined) call?.reject(new Error(String(message.error)));
  else call?.resolve(message.value);
}

/** Bytes cross as text: {$bytes: base64}, both ways (service.ts). */
const packed = (value: unknown): unknown => (value instanceof Uint8Array ? { $bytes: Buffer.from(value).toString('base64') } : value);
const unpacked = (value: unknown): unknown => {
  const bytes = (value as { $bytes?: unknown } | null)?.$bytes;
  return typeof bytes === 'string' ? new Uint8Array(Buffer.from(bytes, 'base64')) : value;
};

/**
 * From the screen: a component calls its host, and waits. Answered by what started it; `reach` (may it send a request
 * to this host?) by its contract's hosts. A throw is the call's error.
 */
export async function serviceHost(key: string, call: string): Promise<string> {
  const entry = running.get(key);
  if (!entry) throw new Error('not running');
  const { name, args } = JSON.parse(call) as { name: string; args: unknown[] };
  if (typeof name !== 'string' || !Array.isArray(args)) throw new Error('not a call');
  if (name === 'reach') {
    if (!netAllows(entry.run.net, String(args[0]))) throw new Error(`${String(args[0])} isn't among the hosts its contract names`);
    return '{}';
  }
  if (typeof entry.run.host !== 'function') throw new Error('a service here calls nothing');
  const value = await entry.run.host(name, args.map(unpacked));
  return JSON.stringify({ value: packed(value) ?? null });
}

function stopRunning(key: string): void {
  const entry = running.get(key);
  if (!entry) return;
  running.delete(key);
  for (const call of entry.waiting.values()) call.reject(new Error('it was stopped'));
  toScreen?.({ serviceStop: key });
}

export class Runtime extends OnAComputer {
  override running(key: string): boolean {
    return running.has(key);
  }

  override startWasm(key: string, run: Partial<WasmRun> & { entry: string }): void {
    if (this.running(key)) return;
    let started!: () => void;
    let failed!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      started = resolve;
      failed = reject;
    });
    ready.then(() => run.ready?.()).catch(() => {});
    running.set(key, { run, ready, started, failed, next: 1, waiting: new Map() });
    // Its folders, as a computer's runtime makes them: what answers its calls writes there (a verifier's log; without
    // the folder the first line of it failed the whole call: ENOENT, martl's iPhone, 14.12.2026).
    try {
      if (run.log) mkdirSync(dirname(run.log), { recursive: true });
      if (run.data) mkdirSync(run.data, { recursive: true });
    } catch {
      // Said by whatever needs the folder.
    }
    // Every component here asks at the app's address: one with no host to call is told so there, and one that may
    // reach no host is refused there (serviceHost).
    const calls = true;
    if (!toScreen) return failed(new Error('no screen to run it on'));
    if (run.entry.startsWith(SHIPPED)) toScreen({ service: { key, base: `services/${run.entry.slice(SHIPPED.length)}`, net: run.net ?? [], calls } });
    else {
      // Where it is, not its bytes: a widget of 12 MB as one message took the app's bridge two minutes, the node had
      // given the call up after one ("fold took too long"), and the screen stood still meanwhile (martl's iPhone,
      // 9.12.2026). The screen reads the file itself (the app serves its own files to its page).
      files.set(key, run.entry);
      toScreen({ service: { key, file: run.entry, net: run.net ?? [], calls } });
    }
  }

  override callWasm(key: string, fn: string, args: unknown[]): Promise<unknown> {
    const entry = running.get(key);
    if (!entry) return Promise.reject(new Error('not running'));
    return new Promise((resolve, reject) => {
      const id = entry.next++;
      const timer = setTimeout(() => {
        reject(new Error(`${fn} took too long`));
        this.stop(key);
      }, CALL_MS);
      const finished = () => {
        clearTimeout(timer);
        entry.waiting.delete(id);
      };
      entry.waiting.set(id, {
        resolve: (value) => (finished(), resolve(value)),
        reject: (error) => (finished(), reject(error)),
      });
      entry.ready.then(
        () => toScreen?.({ serviceCall: { key, id, fn, args } }),
        (error: Error) => entry.waiting.get(id)?.reject(error),
      );
    });
  }

  /** An event for a service: its on-event, after what it was handed before; then whoever started it hears how it went. */
  override deliver(key: string, item: string): void {
    const entry = running.get(key);
    if (!entry) return;
    this.callWasm(key, 'on-event', [item]).then(
      () => entry.run.handled?.(item),
      (error: Error) => entry.run.handled?.(item, error.message),
    );
  }

  override stop(key: string): void {
    stopRunning(key);
  }
}
