/*
 * The node's WebAssembly components (a chat's widget, a board's lens, Weave's own services), each in a Worker of its
 * own: what apps/mobile/src/bridge.ts does on the phone app's screen, for an app that has no such screen. The node runs
 * no WebAssembly itself on an iPhone (apps/mobile/worklet/host/runtime.ts); a web view does, so the app keeps one that
 * nobody sees (ComponentHost.swift) with this page in it.
 *
 *   from the app  weaveHost.take({service: {key, file | base, net}})     start it
 *                 weaveHost.take({serviceCall: {key, id, fn, args}})     call one of its functions
 *                 weaveHost.take({serviceStop: key})                     end its Worker
 *   to the app    {op: 'service', key, type: 'ready' | 'failed' | 'done', …}   for the node, as it is
 *                 {log: text}                                            for the app's log
 *
 * The Worker is Weave Web's (service.js, put next to this page by build.ts). A component that calls its host (a
 * service, a fetcher, a keyvault) asks at an address of the app's own and waits there: the app asks the node. A release's component is a file of the node's: the Worker reads it through this page's own address.
 */
const app = (message) => window.webkit.messageHandlers.host.postMessage(JSON.stringify(message));
const log = (text) => app({ log: String(text).slice(0, 400) });
const services = new Map();

function start({ key, file, base, net, calls }) {
  services.get(key)?.worker.terminate();
  const began = Date.now();
  const name = key.slice(0, 16);
  const said = (data) => {
    if (data.type === 'failed') log(`${name} didn't start after ${Date.now() - began} ms: ${data.error}`);
    else if (data.type === 'ready') log(`${name} is up after ${Date.now() - began} ms`);
    app({ op: 'service', key, ...data });
  };
  try {
    const worker = new Worker('service.js', { type: 'module' });
    const { port1: port, port2: theirs } = new MessageChannel();
    port.onmessage = ({ data }) => said(data);
    worker.onerror = (event) => said({ type: 'failed', error: event.message || "its Worker didn't start" });
    worker.onmessage = ({ data }) => data?.event === 'log' && log(`${name}: ${data.text}`);
    services.set(key, { worker, port });
    // Where its calls to the host go: an address of the app's own, which asks the node (WebFiles.swift).
    const at = calls ? new URL('_call?key=' + encodeURIComponent(key), document.baseURI).href : undefined;
    if (file) worker.postMessage({ from: new URL('_component?file=' + encodeURIComponent(file), document.baseURI).href, net, calls: at, port: theirs }, [theirs]);
    else worker.postMessage({ base: new URL(base, document.baseURI).href, net, calls: at, port: theirs }, [theirs]);
  } catch (error) {
    said({ type: 'failed', error: String(error?.message ?? error) });
  }
}

window.weaveHost = {
  take(message) {
    if (message.service) start(message.service);
    else if (message.serviceCall) {
      const { key, ...call } = message.serviceCall;
      services.get(key)?.port.postMessage(call);
    } else if (typeof message.serviceStop === 'string') {
      services.get(message.serviceStop)?.worker.terminate();
      services.delete(message.serviceStop);
    }
  },
};
app({ loaded: true });
