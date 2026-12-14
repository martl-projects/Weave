import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CODEC } from './capture.ts';
import { INIT, KEYFRAME, type Chunk } from './chunk.ts';
import { MAX_SINCE_KEY, type StreamNode } from './tree.ts';

/*
 * A watching node shows its stream to the browser on this computer: the page
 * reads the opened chunks from /stream (each: 4 bytes length, 8 bytes t0,
 * 1 byte flags, the media) and plays them with Media Source Extensions,
 * keeping close to the live edge. It says how late the picture is.
 */

export function serveViewer(node: StreamNode, port = 0): Promise<Server> {
  let init: Buffer | undefined;
  let sinceKey: Buffer[] = [];
  const watchers = new Set<ServerResponse>();
  node.on('media', (chunk: Chunk) => {
    const head = Buffer.alloc(13);
    head.writeUInt32BE(chunk.payload.length, 0);
    head.writeBigUInt64BE(BigInt(chunk.t0), 4);
    head[12] = chunk.flags;
    const bytes = Buffer.concat([head, chunk.payload]);
    if (chunk.flags & INIT) [init, sinceKey] = [bytes, []];
    else if (chunk.flags & KEYFRAME) sinceKey = [bytes];
    else if (sinceKey.length && sinceKey.length < MAX_SINCE_KEY) sinceKey.push(bytes);
    else sinceKey = [];
    for (const w of watchers) w.write(bytes);
  });
  const server = createServer((req, res) => {
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
      if (init) res.write(init);
      for (const b of sinceKey) res.write(b);
      watchers.add(res);
      req.on('close', () => watchers.delete(res));
      return;
    }
    if (req.url === '/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ depth: node.depth, id: node.id }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

export const viewerUrl = (server: Server): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const PAGE = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><title>Weave Live: Prototyp</title>
<style>
  body { margin: 0; background: #111; color: #eee; font: 15px system-ui, sans-serif; }
  main { max-width: 960px; margin: 24px auto; padding: 0 16px; }
  video { width: 100%; background: #000; border-radius: 8px; }
  .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-top: 12px; }
  .stat { background: #1d1d1d; border-radius: 8px; padding: 10px 12px; }
  .stat b { display: block; font-size: 24px; font-variant-numeric: tabular-nums; }
  .stat span { color: #999; font-size: 13px; }
  h1 { font-size: 18px; font-weight: 600; }
  /* Inside Weave's page (?embed): just the picture and the numbers. */
  body.embed { background: transparent; overflow: hidden; }
  body.embed main { margin: 0; padding: 0; max-width: none; }
  body.embed h1 { display: none; }
  body.embed .stats { gap: 8px; margin-top: 8px; }
  body.embed .stat { padding: 6px 10px; }
  body.embed .stat b { font-size: 18px; }
  .sound { position: absolute; left: 12px; bottom: 12px; padding: 6px 12px; border: 0; border-radius: 6px; background: rgba(0,0,0,.65); color: #fff; font: inherit; cursor: pointer; }
  .picture { position: relative; }
</style></head>
<body><main>
<h1>Weave Live: Prototyp <span id="where" style="color:#999;font-weight:400"></span></h1>
<div class="picture"><video id="v" muted autoplay playsinline></video><button id="sound" class="sound" hidden>🔈</button></div>
<div class="stats">
  <div class="stat"><b id="net">–</b><span>durch den Baum (ms)</span></div>
  <div class="stat"><b id="buf">–</b><span>Puffer im Player (ms)</span></div>
  <div class="stat"><b id="total">–</b><span>Verzögerung ab Encoder (ms)</span></div>
  <div class="stat"><b id="count">0</b><span>Häppchen empfangen</span></div>
</div>
</main>
<script>
const params = new URLSearchParams(location.search);
if (params.has('embed')) document.body.classList.add('embed');
// Muted to start (a page may only play sound after a click); the button turns it on. Your own picture stays muted.
const soundButton = document.getElementById('sound');
if (!params.has('self')) {
  soundButton.hidden = false;
  const label = () => (soundButton.textContent = document.getElementById('v').muted ? '🔈 ' + (params.get('on') || 'Sound on') : '🔊');
  label();
  soundButton.onclick = () => { const v = document.getElementById('v'); v.muted = !v.muted; v.play().catch(() => {}); label(); };
}
const CODEC = ${JSON.stringify(CODEC)};
const v = document.getElementById('v');
const $ = (id) => document.getElementById(id);
fetch('/info').then(r => r.json()).then(i => $('where').textContent = '· Zuschauer auf Ebene ' + i.depth);
const ms = new MediaSource();
v.src = URL.createObjectURL(ms);
ms.addEventListener('sourceopen', async () => {
  const sb = ms.addSourceBuffer(CODEC);
  const queue = [];
  const pump = () => { if (!sb.updating && queue.length) sb.appendBuffer(queue.shift()); };
  sb.addEventListener('updateend', () => {
    if (!started && sb.buffered.length) { v.currentTime = sb.buffered.start(0); started = true; v.play().catch(() => {}); }
    pump();
  });
  let started = false, net = 0, count = 0;
  const reader = (await fetch('/stream')).body.getReader();
  let buf = new Uint8Array(0);
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const joined = new Uint8Array(buf.length + value.length); joined.set(buf); joined.set(value, buf.length); buf = joined;
    while (buf.length >= 13) {
      const dv = new DataView(buf.buffer, buf.byteOffset);
      const len = dv.getUint32(0); if (buf.length < 13 + len) break;
      const t0 = Number(dv.getBigUint64(4));
      queue.push(buf.slice(13, 13 + len)); buf = buf.slice(13 + len);
      net = Date.now() - t0; count++;
    }
    pump();
    $('net').textContent = net; $('count').textContent = count;
  }
});
setInterval(() => {
  if (!v.buffered.length) return;
  const ahead = (v.buffered.end(v.buffered.length - 1) - v.currentTime) * 1000;
  if (ahead > 1500) v.currentTime = v.buffered.end(v.buffered.length - 1) - 0.3;
  v.playbackRate = ahead > 500 ? 1.08 : ahead < 150 ? 0.97 : 1;
  const net = Number($('net').textContent) || 0;
  $('buf').textContent = Math.round(ahead);
  $('total').textContent = Math.round(net + ahead);
}, 250);
</script>
</body></html>`;
