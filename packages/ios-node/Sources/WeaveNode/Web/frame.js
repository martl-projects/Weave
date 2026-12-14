/*
 * What a view talks to in an app on WeaveNode (WeaveFrameView.swift): the lens protocol of the desktop's LensFrame
 * (apps/desktop/src/renderer/lens.tsx, whose head lists every message), as far as this app answers it. The view is in
 * a sandboxed frame, served by the node on this phone; only that frame is listened to.
 *
 *   answered here   view, act → acted, loaded, picture, attach, fullscreen (a view here always fills its screen),
 *                   open (a post), save (the phone's own sheet offers the file), tilt (where the app says the view's
 *                   manifest asks for it: `can` names it then)
 *   refused         locate, tickets (each with an error, so a view doesn't wait)
 *
 *   from the app    weaveFrame.view(message)             what the view sees, whenever it changes
 *                   weaveFrame.answer(id, result, error) to something asked
 *                   weaveFrame.tilt(x, y)                how the phone is held, while the view asked
 *   to the app      {ask: id, what: 'act', name, input} | {ask: id, what: 'blob', ref} | {ask: id, what: 'attach', type, data}
 *                   {ask: id, what: 'save', name, type, data}
 *                   {open: post}                         the view asked to open a post
 *                   {tilt: on}                           the view wants to hear how the phone is held (or no longer)
 *                   {close: true}                        the view asked to leave the full screen
 *                   {ready: true}                        this page is there: the app sends the view message (again)
 */
const ATTACH = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const ATTACH_BYTES = 2 * 1024 * 1024;
const ATTACH_COUNT = 60;
const SAVE = ['application/pdf', 'image/png', 'image/jpeg', 'text/plain', 'text/csv'];
// Less than a computer takes (LENS_FILES.saveBytes): the file crosses to the app as text.
const SAVE_BYTES = 16 * 1024 * 1024;

const frame = document.querySelector('iframe');
const app = (message) => window.webkit.messageHandlers.frame.postMessage(JSON.stringify(message));
const send = (message, transfer) => frame.contentWindow?.postMessage(message, '*', transfer ?? []);

let view = null;
let next = 1;
let attached = 0;
const waiting = new Map();
const ask = (what, fields) =>
  new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    app({ ask: id, what, ...fields });
  });

const toBase64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};
const full = () => send({ weave: 'fullscreen', on: true, corner: 0, inset: { top: 0, right: 0, bottom: 0, left: 0 } });

window.weaveFrame = {
  view(message) {
    view = message;
    send(view);
  },
  tilt(x, y) {
    // Only what the view message offered: a view whose manifest doesn't say "tilt" hears nothing.
    if (view?.can?.includes('tilt')) send({ weave: 'tilt', x, y });
  },
  answer(id, result, error) {
    const call = waiting.get(id);
    waiting.delete(id);
    if (error != null) call?.reject(new Error(error));
    else call?.resolve(result);
  },
};

window.addEventListener('message', (event) => {
  if (event.source !== frame.contentWindow) return;
  const m = event.data;
  if (!m || typeof m.weave !== 'string') return;
  const not = (kind) => send({ weave: kind, id: m.id, error: "this app can't do that yet" });
  switch (m.weave) {
    case 'act':
      if (typeof m.name !== 'string') return;
      ask('act', { name: m.name, input: m.input ?? null }).then(
        () => send({ weave: 'acted', id: m.id }),
        (e) => send({ weave: 'acted', id: m.id, error: e.message }),
      );
      return;
    case 'loaded':
      if (view) send(view);
      full();
      return;
    case 'fullscreen':
      if (m.on === false) app({ close: true });
      else full();
      return;
    case 'picture':
      // Only a picture its own view names: it sees nothing its member doesn't see here anyway.
      if (typeof m.ref !== 'string' || !/^wblob:[\w.-]{20,200}$/.test(m.ref) || !JSON.stringify(view ?? null).includes(JSON.stringify(m.ref))) return not('picture');
      ask('blob', { ref: m.ref }).then(
        ({ data, type }) => {
          if (!String(type).startsWith('image/')) return not('picture');
          const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
          send({ weave: 'picture', id: m.id, type, data: bytes.buffer }, [bytes.buffer]);
        },
        (e) => send({ weave: 'picture', id: m.id, error: e.message }),
      );
      return;
    case 'attach': {
      const fits = m.data instanceof ArrayBuffer && m.data.byteLength > 0 && m.data.byteLength <= ATTACH_BYTES && ATTACH.includes(m.type);
      if (!fits || attached >= ATTACH_COUNT) return send({ weave: 'attached', id: m.id, error: 'only pictures, each up to 2 MB' });
      attached++;
      ask('attach', { type: m.type, data: toBase64(new Uint8Array(m.data)) }).then(
        (ref) => send({ weave: 'attached', id: m.id, ref }),
        (e) => send({ weave: 'attached', id: m.id, error: e.message }),
      );
      return;
    }
    case 'open':
      if (typeof m.post === 'string') app({ open: m.post });
      return;
    case 'tilt':
      if (view?.can?.includes('tilt')) app({ tilt: m.on !== false });
      return;
    case 'save': {
      const fits = m.data instanceof ArrayBuffer && m.data.byteLength > 0 && m.data.byteLength <= SAVE_BYTES && SAVE.includes(m.type);
      if (!fits) return send({ weave: 'saved', id: m.id, error: 'only a PDF, a picture or text, up to 16 MB' });
      ask('save', { name: typeof m.name === 'string' ? m.name : '', type: m.type, data: toBase64(new Uint8Array(m.data)) }).then(
        () => send({ weave: 'saved', id: m.id }),
        (e) => send({ weave: 'saved', id: m.id, error: e.message }),
      );
      return;
    }
    case 'locate':
      return not('location');
    case 'tickets':
      return not('tickets');
  }
});

frame.addEventListener('load', () => {
  if (view) send(view);
  full();
});
frame.src = new URLSearchParams(location.search).get('src');
// From here on the app is heard: what it said of the view before this page was there, it says again now.
app({ ready: true });
