import { parseArgs } from 'node:util';
import { capture } from './capture.ts';
import { streamKeys } from './chunk.ts';
import { StreamNode, StreamSource } from './tree.ts';
import { serveViewer, viewerUrl } from './viewer.ts';
import { DhtTransport, type Transport } from './transport.ts';
import HyperDHT from 'hyperdht';
import createTestnet from 'hyperdht/testnet.js';

/*
 * The whole thing to look at: a streamer (ffmpeg's test picture), a tree of
 * relays that can't open what they pass on, and one viewer at the bottom whose
 * picture plays in the browser with how late it is.
 *
 *   node packages/stream/src/demo.ts --relays 80 --fanout 3 --hop 40 --port 8870
 */

const { values } = parseArgs({
  options: {
    relays: { type: 'string', default: '80' },
    fanout: { type: 'string', default: '3' },
    hop: { type: 'string', default: '40' },
    port: { type: 'string', default: '8870' },
    /** tcp, or dht: Weave's network on a local testnet, one DHT node per stream node. */
    net: { type: 'string', default: 'tcp' },
  },
});
const dhts: HyperDHT[] = [];
const testnet = values.net === 'dht' ? await createTestnet(3) : undefined;
const transport = async (): Promise<Transport | undefined> => {
  if (!testnet) return undefined;
  const dht = new HyperDHT({ bootstrap: testnet.bootstrap });
  await dht.ready();
  dhts.push(dht);
  return new DhtTransport(dht);
};
const keys = streamKeys();
const fanout = Number(values.fanout);
const hopDelay = Number(values.hop);
const source = new StreamSource(keys, { fanout, hopDelay, transport: await transport() });
await source.start();
const relays: StreamNode[] = [];
for (let i = 0; i < Number(values.relays); i++) {
  const relay = new StreamNode(keys.verifying, { fanout, hopDelay, name: `r${i}`, transport: await transport() });
  await relay.join(source.address);
  relays.push(relay);
}
// The viewer takes the first free slot: with the relays full, at the bottom of the tree.
const viewer = new StreamNode(keys.verifying, { fanout: 0, key: keys.key, name: 'viewer', transport: await transport() });
await viewer.join(source.address);
const server = await serveViewer(viewer, Number(values.port));
const ffmpeg = capture(source);
console.log(`${relays.length} relays over ${values.net}, fanout ${fanout}, ${hopDelay} ms per hop; the viewer is ${viewer.depth} hops below the streamer`);
console.log(`watch: ${viewerUrl(server)}`);
const shutdown = async (): Promise<void> => {
  ffmpeg.kill();
  server.close();
  await Promise.all([...relays.map((r) => r.close()), viewer.close(), source.close()]);
  await Promise.all(dhts.map((d) => d.destroy({ force: true })));
  await testnet?.destroy();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
