import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { CapacitorBarcodeScanner, CapacitorBarcodeScannerTypeHint } from '@capacitor/barcode-scanner';
import { Device } from '@capacitor/device';
import { errorFromWire, errorToWire, type ErrorAnswer } from '@weave/core';
import type { FeedItem } from '@weave/node/client';
import type { Bridge } from '../../desktop/src/renderer/bridge.ts';

/*
 * The phone app's bridge (window.weave), in place of Electron's preload: the
 * desktop's screens call it the same way, and it passes each call to the
 * worker (worklet/phone.ts), which holds the connection to your computer.
 * The native WeaveWorker plugin starts the worker and carries the lines
 * between it and this WebView.
 *
 * Built with a node of its own (build.ts --own), the worker is the phone's
 * own node (worklet/own.ts): no computer, no pairing, and the screens start
 * as on a computer, with a new account or the words of one.
 */

/** Whether the worker holds a node of its own (build.ts). */
declare const WEAVE_OWN_NODE: boolean;

interface WorkerPlugin {
  post(options: { message: string }): Promise<void>;
  /** Keep the worker running while the app is paused (Android: a room's app is open in a browser tab over it). */
  hold(options: { on: boolean }): Promise<void>;
  addListener(event: 'message', listener: (data: { message: string }) => void): Promise<PluginListenerHandle>;
  /** A weave: link the app was opened with, from another app (the plugin keeps one that came before anyone listened). */
  addListener(event: 'link', listener: (data: { url: string }) => void): Promise<PluginListenerHandle>;
}

const Worker = registerPlugin<WorkerPlugin>('WeaveWorker', { web: () => import('./web-worker.ts').then((m) => new m.WeaveWorkerWeb()) });

const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
const listeners = new Set<(item: FeedItem) => void>();
let next = 1;
/** How far an account from a link is (the worker says so while it works). */
type RestoreProgress = { stage: 'fetch' | 'take'; done?: number; total?: number };
const restoring = new Set<(progress: RestoreProgress) => void>();

void Worker.addListener('message', ({ message }) => {
  const m = JSON.parse(message) as Record<string, unknown>;
  if (typeof m.id === 'number') {
    const call = pending.get(m.id);
    pending.delete(m.id);
    // A named error is a WeaveError again, so the screens show it in the reader's language (errorText).
    if (typeof m.error === 'string') call?.reject(errorFromWire(m as Partial<ErrorAnswer>, m.error));
    else call?.resolve(m.result);
  } else if ('event' in m) {
    for (const listener of listeners) listener(m.event as FeedItem);
  } else if (m.log) {
    // The worker's own lines, where a phone's log is read.
    const { level, text } = m.log as { level: 'log' | 'warn' | 'error'; text: string };
    console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](`worker: ${text}`);
  } else if (m.restoring) {
    for (const listener of restoring) listener(m.restoring as RestoreProgress);
  } else if (typeof m.fatal === 'string') {
    console.error('Weave worker:', m.fatal);
  } else if (m.service) {
    startService(m.service as StartService);
  } else if (m.serviceCall) {
    const { key, ...call } = m.serviceCall as { key: string; id: number; fn: string; args: unknown[] };
    services.get(key)?.port.postMessage(call);
  } else if (typeof m.serviceStop === 'string') {
    services.get(m.serviceStop)?.worker.terminate();
    services.delete(m.serviceStop);
  }
});

/*
 * Links from outside (weave:contact:…, an invitation, a post, weave:join:…): tapped in another app, the phone opens
 * Weave with them, as a computer does. One that opened the app waits until the screens are there to take it.
 */
const linkListeners = new Set<(link: string) => void>();
let linksWaiting: string[] | undefined = [];
void Worker.addListener('link', ({ url }) => {
  // weave: links, and the website's links to join (https://web.martl.io/j/…), which the phone gives the app too.
  if (typeof url !== 'string' || !(url.startsWith('weave:') || /^https:\/\/[^/#?]+\/j\//.test(url))) return;
  if (linksWaiting) linksWaiting.push(url);
  else for (const listener of linkListeners) listener(url);
});
const onLink = (listener: (link: string) => void): void => {
  linkListeners.add(listener);
  // The screens say they listen while they are still being put up: what waited goes to them a moment later.
  setTimeout(() => {
    const waited = linksWaiting ?? [];
    linksWaiting = undefined;
    for (const link of waited) listener(link);
  }, 1000);
};

const post = (message: unknown) => Worker.post({ message: JSON.stringify(message) });

/*
 * WebAssembly components of a node of the phone's own (a board's lens, a chat's widget) run here, each in a Worker of
 * its own: the screen runs WebAssembly wherever the app is, which the worker's engine may not (worklet/host/runtime.ts).
 * The Worker is Weave Web's (service.js): it transpiles the component from its bytes and gives it no network and no
 * host calls. One of Weave's own services is in the app already transpiled (build.ts): it comes as where it is.
 * What it says goes back to the node over the worker's line.
 */
type StartService = { key: string; component?: string; file?: string; base?: string; net: string[] };
const services = new Map<string, { worker: globalThis.Worker; port: MessagePort }>();

function startService({ key, component, file, base, net }: StartService): void {
  services.get(key)?.worker.terminate();
  const began = Date.now();
  const said = (data: Record<string, unknown>) => {
    // Whether a component came up, and why not, where a phone's log is read: a widget that stays empty says nothing else.
    if (data.type === 'failed') console.error(`weave: ${key.slice(0, 16)} didn't start after ${Date.now() - began} ms: ${String(data.error).slice(0, 300)}`);
    else if (data.type === 'ready') console.log(`weave: ${key.slice(0, 16)} is up after ${Date.now() - began} ms`);
    void post({ op: 'service', key, ...data }).catch(() => {});
  };
  console.log(`weave: starting ${key.slice(0, 16)} (${file ? 'from its file' : component === undefined ? 'shipped' : `${Math.round((component.length * 3) / 4 / 1024)} KB to transpile`})`);
  try {
    const worker = new globalThis.Worker('service.js', { type: 'module' });
    const { port1: port, port2: theirs } = new MessageChannel();
    port.onmessage = ({ data }: MessageEvent<Record<string, unknown>>) => said(data);
    worker.onerror = (event) => said({ type: 'failed', error: event.message || "its Worker didn't start" });
    // What the Worker says of itself (its steps, its memory), where a phone's log is read.
    worker.onmessage = ({ data }: MessageEvent<{ event?: string; text?: unknown }>) => data?.event === 'log' && console.log(`weave: ${key.slice(0, 16)}: ${String(data.text).slice(0, 300)}`);
    services.set(key, { worker, port });
    // A release's component is a file of the app's: its Worker reads it from the app itself. In a browser (the preview)
    // there is no such address, and the bytes come over the line as they did.
    if (file && Capacitor.isNativePlatform()) worker.postMessage({ from: Capacitor.convertFileSrc(file), net, port: theirs }, [theirs]);
    else if (file)
      void ask<string>('component', { key }).then(
        (bytes) => worker.postMessage({ component: Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)), net, port: theirs }, [theirs]),
        (error: Error) => said({ type: 'failed', error: error.message }),
      );
    else if (component === undefined) worker.postMessage({ base: new URL(base!, document.baseURI).href, net, port: theirs }, [theirs]);
    else worker.postMessage({ component: Uint8Array.from(atob(component), (c) => c.charCodeAt(0)), net, port: theirs }, [theirs]);
  } catch (error) {
    said({ type: 'failed', error: String((error as Error)?.message ?? error) });
  }
}
const ask = <T>(op: string, fields: Record<string, unknown> = {}) =>
  new Promise<T>((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    post({ id, op, ...fields }).catch(reject);
  });

// The room's app was closed: the worker may be suspended with the app again.
void Browser.addListener('browserFinished', () => void Worker.hold({ on: false }).catch(() => {}));

// Back in front: reconnect at once rather than at the next retry.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) post({ op: 'wake' }).catch(() => {});
});

/** A QR code on a computer's screen, read with the camera; undefined if the person closes the scanner. */
async function scan(): Promise<string | undefined> {
  try {
    const { ScanResult } = await CapacitorBarcodeScanner.scanBarcode({ hint: CapacitorBarcodeScannerTypeHint.QR_CODE });
    return ScanResult || undefined;
  } catch (error) {
    // Closing the scanner rejects; that's not an error to show.
    if (/cancel/i.test(String((error as Error)?.message ?? error))) return undefined;
    throw error;
  }
}

/** With a node of its own: the account is the phone's, made here or brought with its words. */
let fileBase: string | undefined;
/**
 * The worker's local port for large files: asked at the start, and again in front (a worker started anew has another).
 * An answer to a question asked before the line to the worker stood is lost: asked again until one came.
 */
function askFileBase(tries = 20): void {
  let answered = false;
  void ask<string>('fileBase').then(
    (base) => {
      if (typeof base !== 'string') return;
      answered = true;
      fileBase = base;
    },
    () => {}, // not started yet: asked again
  );
  if (tries > 1) setTimeout(() => !answered && askFileBase(tries - 1), 500);
}

const own: Pick<Bridge, 'state' | 'init' | 'restore' | 'call' | 'ownPhone' | 'leavePhone' | 'scanLink' | 'onRestoring' | 'fileBase' | 'openApp'> = {
  ownPhone: true,
  scanLink: scan,
  onRestoring: (listener) => {
    restoring.add(listener);
    return () => void restoring.delete(listener);
  },
  // The screens start again as on a phone that never had an account.
  leavePhone: () => ask<void>('leave').then(() => location.reload()),
  // A website the node visits is on a local port of the worker's, which tunnels it to its host: it opens in a browser
  // inside the app, which stays in front (iOS suspends the worker of an app in the background), as with a computer's node.
  async openApp(url) {
    // The node names the port <website>.weave.localhost, which a computer's browser finds and a phone's may not.
    const at = new URL(url);
    if (at.hostname === 'localhost' || at.hostname.endsWith('.localhost')) at.hostname = '127.0.0.1';
    await Worker.hold({ on: true });
    await Browser.open({ url: at.href, presentationStyle: 'fullscreen' });
  },
  fileBase: () => fileBase,
  async state() {
    const s = await ask<{ hasIdentity: boolean; name?: string; connected: boolean }>('state');
    // No account yet: the screens ask for one, which needs no connection to anything.
    return { home: s.name ?? '', hasIdentity: s.hasIdentity, connected: s.connected || !s.hasIdentity };
  },
  init: (name) => ask<string>('init', { name }),
  restore: (words) => ask<void>('restore', { words }),
  // Without `phone` the screens take this bridge for a computer's, whose calls answer {result} or {error, name?, values?}
  // instead of throwing (the desktop's renderer/bridge.ts): answered that way here.
  call: (method, ...args) => ask('call', { method, args }).then((result) => ({ result }), (error: unknown) => errorToWire(error)),
};

window.weave = {
  async state() {
    const s = await ask<{ paired: boolean; name?: string; connected: boolean }>('state');
    // "home" names whose computer this is, for the screen that says it can't be reached.
    return { home: s.name ?? '', hasIdentity: s.paired, connected: s.connected };
  },
  init: async () => {
    throw new Error('the phone app uses your computer’s identity: pair with it');
  },
  restore: async () => {
    throw new Error('the phone app uses your computer’s identity: pair with it');
  },
  enroll: async () => {
    throw new Error('the phone app uses your computer’s account: pair with it');
  },
  openApp: async (url) => void window.open(url, '_blank'),
  // A phone has no folders to give a project's app.
  pickFolder: async () => undefined,
  show: async () => {},
  attention: async () => {},
  // Served by the worker, which asks your computer for each file.
  lensBase: (release) => ask<string>('lensBase', { release }),
  call: (method, ...args) => ask('call', { method, args }),
  onEvent: (listener) => void listeners.add(listener),
  onLink,
  phone: {
    async pair(link) {
      const device = await Device.getInfo();
      await ask('pair', { link, phoneName: device.name || device.model });
    },
    scan,
    forget: () => ask('forget'),
    async openRoom(room, url) {
      // The worker serves the room's app on this phone, through your computer; it opens in a browser inside the
      // app, which stays in front (iOS suspends the worker of an app in the background).
      const local = await ask<string>('openRoom', { room, url });
      await Worker.hold({ on: true });
      await Browser.open({ url: local, presentationStyle: 'fullscreen' });
    },
  },
};

// A phone with its own node pairs with nothing: without `phone` the screens are a computer's.
if (WEAVE_OWN_NODE) {
  Object.assign(window.weave, own);
  delete window.weave.phone;
  askFileBase();
  document.addEventListener('visibilitychange', () => !document.hidden && askFileBase(1));
  // One short line of how the node is doing, where a phone's log is read (Xcode, logcat): shortly after the start, when
  // the app comes to the front, and every half minute while it is there. Nothing of what the account holds is in it.
  const sayStatus = () =>
    void ask<Record<string, unknown>>('call', { method: 'status', args: [] }).then(
      (s) => console.log(`weave: online ${s.online}, peers ${s.peers}, groups ${s.groups}, projects ${s.projects}, logs ${s.logs}, events ${s.events}, pending ${s.pending}, keys in ${s.keystore}${s.keystoreWarning ? ' (unprotected)' : ''}`),
      () => {}, // no account yet
    );
  setTimeout(sayStatus, 8000);
  setInterval(() => !document.hidden && sayStatus(), 30_000);
  document.addEventListener('visibilitychange', () => !document.hidden && setTimeout(sayStatus, 3000));
}
