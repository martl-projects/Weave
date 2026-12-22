import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorToWire } from '@weave/core';
import { filePushHost, keepReconciling, linkToken, loadConfig, openLink, PHONE_METHODS, readBrowserLink, resolveHome, saveConfig, useDeviceKey, WEAVE_WEB, WeaveNode, type BrowserHandover } from '@weave/node';
import { webMethods } from '../../web/src/methods.ts';
import { componentBytes, serviceHost, serviceSaid, useShipped } from './host/runtime.ts';
import { serveLensRequest, type LensFile } from './lens-http.ts';
import type { Listener, Pipe } from './phone.ts';
/** What Weave ships with for newcomers (martl's contact, through martl's front door). */
import bundle from '../../../weave.bundle.json' with { type: 'json' };

/*
 * The phone app's worker with a node of its own: the whole WeaveNode runs here, on Bare, with its home in the app's
 * private storage and its own connections to peers (build-node.ts packs it). Nothing goes through a computer. The
 * app's screen talks to it as it talks to the worker that uses a computer's node (phone.ts), one JSON message per line:
 *
 *   screen → worker  {id, op: 'state'}                    → {hasIdentity, name?, connected}
 *                    {id, op: 'init', name}               → the new person's recovery words
 *                    {id, op: 'restore', words}           this person, from their words and their other devices
 *                    {id, op: 'call', method, args}       → the node's answer
 *                    {id, op: 'leave'}                    leave this phone: the account's copy here goes
 *                    {id, op: 'lensBase', release}        → where a board's client service's view is served here
 *                    {id, op: 'fileBase'}                 → where a large file is served here, by range
 *                    {op: 'wake'}                        the app is in front again
 *                    {op: 'push', token, sandbox?}        the app's registration at Apple (nothing: pushes are off)
 *                    {op: 'service', key, …}              what a component running on the screen said
 *                    {id, op: 'component', key}           → a component's bytes, where the screen can't read its file
 *   worker → screen  {id, result} | {id, error, name?, values?}
 *                    {event}                              the node's live events
 *                    {restoring: {stage, done?, total?}}  how far an account from a link is
 *                    {log: {level, text}}                 what the worker wrote to its console (own-main.ts)
 *                    {service} | {serviceCall} | {serviceStop}   a WebAssembly component to run there (host/runtime.ts)
 *
 * The native side sends {op: 'start', dir} first: where the home is (`bootstrap` with it: a test network's DHT).
 * What a screen may call is what a page may in Weave Web (methods.ts).
 */

/** Weave's own services that are in the app, as build.ts listed them (shipped-web.json). */
declare const WEAVE_PHONE_SHIPPED: string;

/** What a computer left at the storage node for the link it made: there once, for 15 minutes. */
async function handoverAt(storage: string, secret: Uint8Array): Promise<BrowserHandover> {
  const res = await fetch(`${storage}/link/${linkToken(secret)}`).catch((error: Error) => {
    throw new Error(`the link's storage node wasn't reached: ${error.message}`);
  });
  if (res.status === 404) throw new Error('this link was opened already, or is older than 15 minutes: make a new one on your computer');
  if (!res.ok) throw new Error(`the storage node didn't answer (${res.status})`);
  // How big it is and how long each step takes, where a phone's log is read: a big account's takes a phone a while.
  const began = Date.now();
  const sealed = await res.text();
  console.log(`weave: the link's handover came, ${(sealed.length / 1024 / 1024).toFixed(1)} MB in ${Date.now() - began} ms`);
  try {
    return openLink<BrowserHandover>(secret, sealed);
  } catch {
    throw new Error("that link doesn't open what's there: make a new one on your computer");
  }
}

/**
 * Where the node finds what Weave ships: the list, and for each service a small file that stands in for its component,
 * which is in the app's screen (the node checks a shipped component's digest by reading its file, as in Weave Web).
 */
function shippedIn(dir: string): string | undefined {
  const services = JSON.parse(WEAVE_PHONE_SHIPPED) as Record<string, { component: string }>;
  if (!Object.keys(services).length) return undefined;
  const folder = join(dir, 'shipped');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'shipped.json'), WEAVE_PHONE_SHIPPED);
  for (const [name, { component }] of Object.entries(services)) writeFileSync(join(folder, component), `web:${name}`);
  useShipped(Object.keys(services));
  return folder;
}

/**
 * What the phone's own node may be asked beyond a page's list (martl, 8.12.2026: the phone's screens are a computer's,
 * and their buttons answered "isn't on a phone"). All of it is the node's own work on its logs: no program, no folder,
 * no tunnel. Listed one by one, as a phone's and a page's are. Still off: agent apps and sessions, the desk and
 * routines, backups and keystores, pairing, updates, publishing and running apps, serving a website, and paying.
 */
const OWN_MORE = [
  // Keys, devices and what the node keeps
  'revokeKey', 'rotateRoot', 'linkBrowser', 'linkNode', 'lensKinds', 'setReach', 'letCopiesGo', 'dropKept', 'releaseKeeping', 'setReleaseKeeping', 'setDevicesOnly', 'join',
  // Agents that work elsewhere: what they may do, and what they ask for
  'agentScope', 'setAgentScope', 'updateAgent', 'answerPermission', 'approveAgent', 'setVisitors',
  // Accounts elsewhere
  'startAccountProof', 'finishAccountProof',
  // A space's services and boards
  'setBoardLens', 'addService', 'setService', 'removeService', 'shippedServices', 'serviceLists', 'setServicePolicy', 'listInCatalog', 'unlistFromCatalog', 'serviceSettings', 'setServiceSetting', 'serviceRequests', 'askService', 'setupPacks', 'setArtifactAccess', 'withdrawArtifact',
  // Websites someone else serves: the node visits them itself, on a local port of its own (host/net.ts)
  'visitWebsite', 'leaveWebsite', 'websiteChat', 'sayOnWebsite',
  // Marks, hints, labels, mentions
  'addMarks', 'removeMarks', 'addHints', 'setHints', 'removeHints', 'label', 'labels', 'mentions',
  // What is there to see of money: nothing is paid or signed from a phone yet
  'wallet', 'tickets', 'treasury', 'safeProposals', 'gumroad',
  // A video from the phone goes to where its places are held: whether there is room for it
  'fileRoom',
];

export interface OwnDeps {
  send(message: unknown): void;
  /** Listen on 127.0.0.1, on this port if it's free (else any). */
  listen(port: number, onConnection: (socket: Pipe) => void): Promise<Listener>;
}

export class Own {
  #deps: OwnDeps;
  /** The app sends the node's own requests to a platform itself, over the phone's network (it said so at the start). */
  #appNet = false;
  #asked = new Map<number, { resolve(answer: Response): void; reject(error: Error): void }>();
  #nextAsked = 1;

  /**
   * A request of the node's own, sent by the app: this worker's own HTTPS reached github.com on one network and timed
   * out on another (martl's iPhone on a mobile network, 14.12.2026), and the phone's own gets through wherever the
   * phone does. Answered with as much of a Response as the node reads (ok, status, headers.get, json, text).
   */
  #viaApp(input: unknown, init?: { method?: string; headers?: unknown; body?: unknown }): Promise<Response> {
    const url = typeof input === 'string' ? input : ((input as { url?: string }).url ?? String(input));
    const given = init?.headers;
    const headers: Array<[string, string]> = !given ? [] : Array.isArray(given) ? (given as Array<[string, string]>) : typeof (given as { entries?: unknown }).entries === 'function' ? [...(given as { entries(): Iterable<[string, string]> }).entries()] : Object.entries(given as Record<string, string>);
    const body = init?.body;
    const sent = body === undefined || body === null ? undefined : body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(String(body));
    // A form's fields say what they are, as fetch would for them.
    if (body instanceof URLSearchParams && !headers.some(([name]) => name.toLowerCase() === 'content-type')) headers.push(['content-type', 'application/x-www-form-urlencoded;charset=UTF-8']);
    return new Promise((resolve, reject) => {
      const nid = this.#nextAsked++;
      this.#asked.set(nid, { resolve, reject });
      this.#deps.send({ net: { nid, method: (init?.method ?? 'GET').toUpperCase(), url, headers, ...(sent?.length ? { body: sent.toString('base64') } : {}) } });
    });
  }

  /** From the app: how a request of the node's went. */
  #answered(message: Record<string, unknown>): void {
    const asked = this.#asked.get(Number(message.nid));
    if (!asked) return;
    this.#asked.delete(Number(message.nid));
    if (typeof message.error === 'string') return asked.reject(new Error(message.error));
    const status = Number(message.status);
    const bytes = Buffer.from(String(message.body ?? ''), 'base64');
    const fields = new Map(((message.headers as Array<[string, string]>) ?? []).map(([name, value]) => [name.toLowerCase(), value]));
    asked.resolve({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => fields.get(name.toLowerCase()) ?? null },
      text: async () => bytes.toString('utf8'),
      json: async () => JSON.parse(bytes.toString('utf8')) as unknown,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    } as unknown as Response);
  }
  #dir?: string;
  #bootstrap?: Array<{ host: string; port: number }>;
  /** The storage node whose relay the node goes through when it reaches no peer: Weave Web's, or a check's own. */
  #relay?: string;
  /** The storage node whose account the phone takes for its pushes: Weave Web's, or a check's own. */
  #storage?: string;
  /**
   * The app's own notification node (docs/push-protocol.md): whoever makes an app of their own with WeaveNode has
   * Apple's key for it, and runs the storage node that has it. Without one: the one that holds the phone's places.
   */
  #pushNode?: string;
  #shipped?: string;
  #node?: WeaveNode;
  #stopReconciling?: () => void;
  #watching?: AbortController;
  /** Where the app's notification extension reads the push keys: a folder the two share, or the app's own. */
  #shared?: string;
  /** The app's registration at Apple, once it said so. */
  #apple?: { token: string; sandbox: boolean };
  /** The app said that the person wants no pushes (not just: nothing said yet). */
  #refused = false;
  /** One look at the pushes after the other. */
  #pushing?: Promise<void>;
  // A node of its own has its own account at a storage node (a browser's has one from the start, a paired phone none).
  #allowed: ReadonlySet<string> = new Set([...webMethods(PHONE_METHODS), 'heldAt', 'holdAt', 'stopHolding', ...OWN_MORE]);
  /** Where boards' client services' views are served on this phone, and the screen's connections to it. */
  #lenses?: Promise<Listener>;
  #open = new Set<Pipe>();

  constructor(deps: OwnDeps) {
    this.#deps = deps;
  }

  async handle(message: { id?: number; op?: string; [key: string]: unknown }): Promise<void> {
    const { op } = message;
    // What a component on the screen says carries its own id (the call it answers): not a question of the screen's,
    // so it gets no answer, which the screen would take for the answer to a question of its own with that number.
    const id = op === 'service' ? undefined : message.id;
    try {
      const result = await this.#do(op, message);
      if (id !== undefined) this.#deps.send({ id, result: result ?? null });
    } catch (error) {
      if (id !== undefined) this.#deps.send({ id, ...errorToWire(error) });
    }
  }

  async close(): Promise<void> {
    void this.#lenses?.then((l) => l.close(), () => {});
    this.#lenses = undefined;
    for (const socket of this.#open) socket.destroy();
    this.#watching?.abort();
    this.#stopReconciling?.();
    await this.#node?.close();
    this.#node = undefined;
  }

  /** The home's node is this worker's from now on: its events go to the screen, its duties are kept, and it looks for peers. */
  #adopt(node: WeaveNode): void {
    this.#node = node;
    if (this.#shipped) node.wasmSetup.shippedDir = this.#shipped;
    // The node's own requests to a platform (a sign-in with a code): each with an end, and said when it fails. One
    // that never came back left a sign-in waiting for good, with nothing said (martl's iPhone, 14.12.2026).
    node.oauthSetup.fetch = async (input, init) => {
      const to = (() => {
        try {
          return new URL(typeof input === 'string' ? input : ((input as { url?: string }).url ?? String(input))).host;
        } catch {
          return 'somewhere';
        }
      })();
      const began = Date.now();
      try {
        // A plain timer: not every engine's fetch can be told to stop.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('no answer in 45 s')), 45_000)));
        const going = this.#appNet ? this.#viaApp(input, init as { method?: string; headers?: unknown; body?: unknown }) : fetch(input, init);
        const answer = await Promise.race([going, late]).finally(() => clearTimeout(timer));
        console.log(`weave: ${to} answered ${answer.status} after ${Date.now() - began} ms${this.#appNet ? ', through the app' : ''}`);
        return answer;
      } catch (error) {
        console.error(`weave: a request to ${to} failed after ${Date.now() - began} ms: ${(error as Error)?.message ?? String(error)}`);
        throw new Error(`${to} wasn't reached (${(error as Error)?.message ?? String(error)})`);
      }
    };
    // A phone is rarely there and often reaches no computer from a mobile network: with the first link it follows, it
    // has its places held at that link's storage node (packages/node holder.ts).
    if (!node.config.holdAtLinks) {
      node.config = { ...loadConfig(resolveHome(this.#dir!)), holdAtLinks: true };
      saveConfig(resolveHome(this.#dir!), node.config);
    }
    if (this.#bootstrap?.length) {
      node.config = { ...loadConfig(resolveHome(this.#dir!)), bootstrap: this.#bootstrap };
      saveConfig(resolveHome(this.#dir!), node.config);
    }
    // From a mobile network a phone reaches the DHT and nobody on it: then it goes through a relay (packages/node
    // relayed.ts), which needs no account. Weave Web's storage node has one; a check names its own, or none.
    const relay = this.#relay ?? (this.#bootstrap?.length ? undefined : WEAVE_WEB.storage);
    if (node.config.relay !== relay) {
      const { relay: _before, ...rest } = loadConfig(resolveHome(this.#dir!));
      node.config = { ...rest, ...(relay ? { relay } : {}) };
      saveConfig(resolveHome(this.#dir!), node.config);
    }
    this.#watching = new AbortController();
    void node.watch((item) => this.#deps.send({ event: item }), this.#watching.signal);
    this.#stopReconciling = keepReconciling(node);
    this.#pushesSoon();
    // Without a network the screens work on what the phone has; it looks again when the app comes to the front.
    void node.goOnline().catch((error: Error) => console.error(`weave: not online: ${error.message}`));
  }

  /**
   * Pushes while the app is closed (docs/web-push.md, stage 5): with the app's registration at Apple, the node keeps an
   * address and a key for each place, in a file the notification extension reads (packages/node pushfile.ts). Without
   * one, every address is taken back. The addresses are at the storage node that holds this phone's places: one that
   * has none yet takes an account there, which also keeps what is said while the phone is away.
   */
  async #pushes(): Promise<void> {
    const node = this.#node;
    if (!node) return;
    const apple = this.#apple;
    // A check on a network of its own takes an account only where it says.
    if (apple && !this.#pushNode && !node.holder() && (this.#storage || !this.#bootstrap?.length)) {
      // On its person's own allowance of new accounts; where that storage node makes no links for them, with the link
      // the app's publisher put in what it ships with (weave.bundle.json, `account`).
      const link = (bundle as { account?: string }).account;
      const held = await node.holdAt(this.#storage ? { storage: this.#storage } : link ? { link } : {});
      console.log(`weave: [pushes] this phone's places are held at ${new URL(held.storage).host} now`);
      if (this.#node !== node || this.#apple !== apple) return;
    }
    const file = join(this.#shared ?? this.#dir!, 'push.json');
    // Written whole or not at all: the extension may read while this writes.
    const write = (text: string) => {
      writeFileSync(file + '.part', text);
      renameSync(file + '.part', file);
    };
    const read = () => (existsSync(file) ? String(readFileSync(file, 'utf8')) : undefined);
    const own = this.#pushNode;
    const hostFor = (at: { token: string; sandbox: boolean }) => filePushHost({ read, write, ...(own ? { ask: (act) => node.pushAccount.ask(own, act), relay: () => own } : { ask: (act) => node.atHolder(act), relay: () => node.holder()?.storage }), token: at.token, sandbox: at.sandbox });
    if (apple) return node.pushTargets.setHost(hostFor(apple));
    // Turned off in iOS's settings while the app was closed: what an earlier start gave out is taken back too.
    const given = this.#refused && !node.pushTargets.on ? this.#givenBefore(read()) : undefined;
    if (given) await node.pushTargets.setHost(hostFor(given));
    await node.pushTargets.setHost(undefined);
  }

  /** The registration a file's addresses were made for, if it has any. */
  #givenBefore(text: string | undefined): { token: string; sandbox: boolean } | undefined {
    try {
      const kept = JSON.parse(text ?? '{}') as { keys?: object; at?: { token: string; sandbox: boolean } };
      return kept.at && Object.keys(kept.keys ?? {}).length ? kept.at : undefined;
    } catch {
      return undefined;
    }
  }

  /** Again from the start: a phone without a network, say, gets there when the app is in front the next time. */
  #pushesSoon(): void {
    this.#pushing = (this.#pushing ?? Promise.resolve()).then(() => this.#pushes()).catch((error: Error) => console.error('weave: [pushes] ' + error.message));
  }

  async #do(op: unknown, message: Record<string, unknown>): Promise<unknown> {
    if (op === 'start') {
      this.#dir = join(String(message.dir), 'home');
      this.#bootstrap = message.bootstrap as Array<{ host: string; port: number }> | undefined;
      this.#appNet = message.appNet === true;
      if (typeof message.shared === 'string' && message.shared) this.#shared = message.shared;
      if (typeof message.relay === 'string' && message.relay) this.#relay = message.relay;
      if (typeof message.storage === 'string' && message.storage) this.#storage = message.storage;
      if (typeof message.pushNode === 'string' && message.pushNode) this.#pushNode = new URL(message.pushNode).origin;
      // A check doesn't wait as long as a phone does before it takes the relay.
      if (typeof message.relayAfterMs === 'number') WeaveNode.relayAfterMs = message.relayAfterMs;
      mkdirSync(this.#dir, { recursive: true });
      this.#shipped = shippedIn(String(message.dir));
      // The key the app keeps in the phone's keystore seals the home's key; without one the home says it isn't protected.
      const deviceKey = typeof message.deviceKey === 'string' ? new Uint8Array(Buffer.from(message.deviceKey, 'base64')) : undefined;
      useDeviceKey('keychain', deviceKey?.length === 32 ? deviceKey : undefined);
      if (existsSync(resolveHome(this.#dir).identity)) {
        // How long the account took to open and how much of the log it holds, where a phone's log is read.
        const began = Date.now();
        const node = WeaveNode.open(this.#dir, { keepEvents: true });
        console.log(`weave: the account opened in ${Date.now() - began} ms, with ${node.replica.events().length} events held`);
        this.#adopt(node);
      }
      return;
    }
    // From the native side, whenever Apple gave the app a token (or took the permission away): no question, no answer.
    if (op === 'push') {
      const token = typeof message.token === 'string' && /^[0-9a-f]{64,200}$/.test(message.token) ? message.token : undefined;
      this.#apple = token ? { token, sandbox: message.sandbox === true } : undefined;
      this.#refused = !token;
      this.#pushesSoon();
      return;
    }
    const dir = this.#dir;
    if (!dir) throw new Error('the worker has not started');
    switch (op) {
      case 'state': {
        const name = this.#node ? (await this.#node.whoami()).name : undefined;
        return { hasIdentity: !!this.#node, ...(name ? { name } : {}), connected: !!this.#node };
      }
      case 'init': {
        if (this.#node) throw new Error('this phone has an account already');
        const made = WeaveNode.create(String(message.name ?? ''), dir);
        this.#adopt(made.node);
        // A new account knows the contacts Weave ships with, as `weave init` gives them; not on a check's own network.
        if (!this.#bootstrap?.length) void made.node.applyBundle(bundle).catch((error: Error) => console.error(`weave: the contacts Weave ships with: ${error.message}`));
        return made.words;
      }
      case 'restore': {
        if (this.#node) throw new Error('this phone has an account already');
        // A link from one of the person's computers (Keys & devices, Link a browser) instead of the words: this phone
        // gets the key that computer made for it, and the words stay where they are.
        const link = readBrowserLink(String(message.words ?? ''));
        if (link) {
          // The screen says how far it is: fetching, then taking, with how much of how much.
          this.#deps.send({ restoring: { stage: 'fetch' } });
          const handover = await handoverAt(link.storage, link.secret);
          const began = Date.now();
          console.log(`weave: the handover is open: ${handover.events.length} events of the account, ${handover.spaces.length} places, ${handover.recent?.length ?? 0} events of theirs`);
          this.#adopt(await WeaveNode.fromBrowserLink(handover, dir, (done, total) => this.#deps.send({ restoring: { stage: 'take', done, total } })));
          console.log(`weave: the account from the link was taken in ${Date.now() - began} ms`);
          return;
        }
        const bootstrap = this.#bootstrap;
        const shipped = this.#shipped;
        const beforeOnline = (node: WeaveNode) => {
          if (shipped) node.wasmSetup.shippedDir = shipped;
          if (bootstrap?.length) node.config = { ...node.config, bootstrap };
        };
        this.#adopt(await WeaveNode.restore(String(message.words ?? ''), dir, { online: true, beforeOnline }));
        return;
      }
      case 'leave': {
        // Leave this phone: everything of the account here goes, and the app is where it was when first opened. The
        // account stays with the person's other devices and wherever its places are held; this phone's key stays
        // among the person's keys until they revoke it there.
        const node = this.#node;
        if (!node) throw new Error('this phone has no account yet');
        // The places' push addresses are taken back at the relay, if it answers in time; their keys go with the file.
        await Promise.race([node.pushTargets.setHost(undefined).then(() => node.pushAccount.leave()).catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
        await this.close();
        rmSync(join(this.#shared ?? dir, 'push.json'), { force: true });
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        return;
      }
      case 'call': {
        const method = String(message.method);
        if (!this.#allowed.has(method)) throw new Error(`${method} isn't on a phone`);
        if (!this.#node) throw new Error('this phone has no account yet');
        // A phone has no agent apps whose settings Weave could add itself to: none are offered.
        if (method === 'harnesses') return { offered: true, harnesses: [] };
        const call = (this.#node as unknown as Record<string, (...args: unknown[]) => unknown>)[method];
        return call.apply(this.#node, (message.args as unknown[]) ?? []);
      }
      case 'lensBase': {
        const release = String(message.release ?? '');
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(release)) throw new Error('which client service?');
        return `http://127.0.0.1:${(await this.#local()).port}/lens/${release}/`;
      }
      case 'fileBase':
        // Where the screen's players get a large file by range: the address continues <root>?k=<key>&s=<size>&t=<type>.
        return `http://127.0.0.1:${(await this.#local()).port}/f/`;
      case 'component':
        // A screen that can't read the app's files (the browser preview) asks for a component's bytes.
        return componentBytes(String(message.key));
      case 'netAnswer':
        return void this.#answered(message);
      case 'serviceHost':
        // A component's call to its host, from its Worker in the app's page: answered as JSON.
        return serviceHost(String(message.key), String(message.call));
      case 'service': {
        serviceSaid(message);
        return;
      }
      case 'wake': {
        // iOS stopped the app in the background and took its sockets: what the node held of peers is dead without
        // saying so, and nothing came any more. So online anew.
        void this.#node?.reconnect();
        // The phone may have had no network when it wanted its account at the storage node.
        if (this.#apple && this.#node && !this.#node.pushTargets.on) this.#pushesSoon();
        return;
      }
      default:
        throw new Error(`unknown request: ${String(op)}`);
    }
  }

  /** The worker's local port: boards' client services' views, and large files for the screen's players. */
  #local(): Promise<Listener> {
    this.#lenses ??= this.#deps.listen(0, (local) => serveLensRequest(local, this.#open, (r, path) => this.#file(r, path), (ref, size, from, to) => this.#bytes(ref, size, from, to)));
    this.#lenses.catch(() => (this.#lenses = undefined));
    return this.#lenses;
  }

  async #bytes(ref: string, size: number, from: number, to: number): Promise<Buffer> {
    if (!this.#node) throw new Error('this phone has no account yet');
    return Buffer.from((await this.#node.fileRange({ ref, size, from, to })).data, 'base64');
  }

  async #file(release: string, path: string): Promise<LensFile> {
    if (!this.#node) throw new Error('this phone has no account yet');
    return this.#node.lensFile({ release, path });
  }
}
