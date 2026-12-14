import { parseArgs } from 'node:util';
import { capture, synthetic } from './capture.ts';
import { streamKeys } from './chunk.ts';
import { StreamNode, StreamSource } from './tree.ts';
import { DhtTransport, type Transport } from './transport.ts';
import HyperDHT from 'hyperdht';
import createTestnet from 'hyperdht/testnet.js';

/*
 * How long a chunk takes to reach every depth of the tree, and what the
 * streamer uploads compared with everyone else. All nodes in this one process
 * over TCP on this machine, each hop delayed by --hop ms to stand in for the
 * network. With --churn some relays leave halfway and their subtrees are
 * placed again; the gap it leaves is measured.
 *
 *   node packages/stream/src/bench.ts --nodes 300 --fanout 4 --hop 40 --seconds 20 --churn 5
 */

const { values } = parseArgs({
  options: {
    nodes: { type: 'string', default: '100' },
    fanout: { type: 'string', default: '4' },
    hop: { type: 'string', default: '40' },
    seconds: { type: 'string', default: '15' },
    churn: { type: 'string', default: '0' },
    synthetic: { type: 'boolean', default: false },
    /** tcp: on this computer; dht: Weave's network (HyperDHT) on a local testnet, one DHT node per stream node. */
    net: { type: 'string', default: 'tcp' },
  },
});
const N = Number(values.nodes);
const FANOUT = Number(values.fanout);
const HOP = Number(values.hop);
const SECONDS = Number(values.seconds);
const CHURN = Number(values.churn);

const dhts: HyperDHT[] = [];
let testnet: Awaited<ReturnType<typeof createTestnet>> | undefined;
if (values.net === 'dht') testnet = await createTestnet(3);
const transport = async (): Promise<Transport | undefined> => {
  if (!testnet) return undefined;
  const dht = new HyperDHT({ bootstrap: testnet.bootstrap });
  await dht.ready();
  dhts.push(dht);
  return new DhtTransport(dht);
};

const keys = streamKeys();
const source = new StreamSource(keys, { fanout: FANOUT, hopDelay: HOP, transport: await transport() });
await source.start();

const nodes: StreamNode[] = [];
for (let i = 0; i < N; i++) {
  const node = new StreamNode(keys.verifying, { fanout: FANOUT, hopDelay: HOP, name: `n${i}`, transport: await transport() });
  await node.join(source.address);
  nodes.push(node);
}
await new Promise((r) => setTimeout(r, 300));

const started = Date.now();
const warmup = started + 2000;
const samples = new Map<number, number[]>(); // depth -> latencies
const arrivals = new Map<string, number[]>(); // node -> arrival times after warmup
const seqs = new Map<string, Set<number>>();
for (const node of nodes) {
  arrivals.set(node.id, []);
  seqs.set(node.id, new Set());
  node.on('chunk', (c: { seq: number; t0: number; at: number; depth: number }) => {
    seqs.get(node.id)!.add(c.seq);
    if (c.at < warmup) return;
    arrivals.get(node.id)!.push(c.at);
    if (!samples.has(c.depth)) samples.set(c.depth, []);
    samples.get(c.depth)!.push(c.at - c.t0);
  });
}

const stop = values.synthetic ? synthetic(source, { bitrateKbps: Number(process.env.KBPS ?? 2500) }) : ((p) => () => p.kill())(capture(source));

let churned: StreamNode[] = [];
if (CHURN) {
  setTimeout(() => {
    const relays = nodes.filter((n) => n.childCount > 0);
    churned = relays.sort(() => Math.random() - 0.5).slice(0, CHURN);
    for (const n of churned) n.close();
    console.log(`churn: ${churned.length} relays left at ${((Date.now() - started) / 1000).toFixed(1)} s`);
  }, (SECONDS * 1000) / 2);
}

await new Promise((r) => setTimeout(r, SECONDS * 1000));
stop();
await new Promise((r) => setTimeout(r, 500));

const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? NaN;
};

const depths = source.depths();
const perDepth = new Map<number, number>();
for (const [id, d] of depths) if (id !== source.id) perDepth.set(d, (perDepth.get(d) ?? 0) + 1);

console.log(`\n${N} nodes over ${values.net}, fanout ${FANOUT}, ${HOP} ms per hop, ${SECONDS} s, ${values.synthetic ? 'synthetic' : 'ffmpeg'} chunks`);
console.log('depth  nodes  p50 ms  p95 ms  max ms');
for (const d of [...samples.keys()].sort((a, b) => a - b)) {
  const xs = samples.get(d)!;
  console.log(`${String(d).padStart(5)}  ${String(perDepth.get(d) ?? '').padStart(5)}  ${String(pct(xs, 50)).padStart(6)}  ${String(pct(xs, 95)).padStart(6)}  ${String(Math.max(...xs)).padStart(6)}`);
}

const alive = nodes.filter((n) => !churned.includes(n));
const mb = (b: number): string => (b / 1e6).toFixed(1);
const relayUp = alive.map((n) => n.sent);
console.log(`\nupload: streamer ${mb(source.sent)} MB, relays avg ${mb(relayUp.reduce((a, b) => a + b, 0) / alive.length)} MB, max ${mb(Math.max(...relayUp))} MB`);
console.log(`received per viewer: ${mb(alive.reduce((a, n) => a + n.received, 0) / alive.length)} MB; rejected chunks: ${alive.reduce((a, n) => a + n.rejected, 0)}`);

const last = Math.max(...alive.map((n) => n.last ?? 0));
let missing = 0;
let worstGap = 0;
let hit = 0;
for (const n of alive) {
  const got = seqs.get(n.id)!;
  if (!got.size) continue;
  const first = Math.min(...got);
  let m = 0;
  for (let s = first; s <= last; s++) if (!got.has(s)) m++;
  missing += m;
  const times = arrivals.get(n.id)!;
  let gap = 0;
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i]! - times[i - 1]!);
  if (gap > 600) hit++;
  worstGap = Math.max(worstGap, gap);
}
console.log(`viewers that got nothing: ${alive.filter((n) => n.last === undefined).length}`);
console.log(`missing chunks: ${missing} across ${alive.length} viewers; nodes with a gap over 600 ms: ${hit}; longest gap ${worstGap} ms`);

await Promise.all([...nodes.map((n) => n.close()), source.close()]);
await Promise.all(dhts.map((d) => d.destroy({ force: true })));
await testnet?.destroy();
process.exit(0);
