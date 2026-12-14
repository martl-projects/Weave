import { createPublicKey, type KeyObject } from 'node:crypto';
import { parseArgs } from 'node:util';
import HyperDHT from 'hyperdht';
import { capture } from './capture.ts';
import { streamKeys } from './chunk.ts';
import { DhtTransport } from './transport.ts';
import { StreamNode, StreamSource } from './tree.ts';
import { serveViewer, viewerUrl } from './viewer.ts';

/*
 * A stream between real computers, over Weave's network (HyperDHT): no ports
 * to open, holepunched through home routers.
 *
 *   node packages/stream/src/cli.ts stream                       # a test picture; prints a ticket
 *   node packages/stream/src/cli.ts stream --camera "HD Webcam"  # a camera (Windows: its DirectShow name)
 *   node packages/stream/src/cli.ts watch <ticket>               # watch in the browser and pass it on
 *
 * The ticket carries where to join, the streamer's public key and the stream
 * key: whoever has it can watch. (In Weave the key will come with the group.)
 * --bootstrap host:port uses another DHT, a local testnet for instance.
 */

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    fanout: { type: 'string', default: '4' },
    port: { type: 'string', default: '8870' },
    camera: { type: 'string' },
    bitrate: { type: 'string', default: '2500' },
    bootstrap: { type: 'string' },
  },
});
const [mode, ticket] = positionals;

interface Ticket {
  address: string;
  verifying: KeyObject;
  key: Uint8Array;
}

const writeTicket = (t: Ticket): string =>
  Buffer.from(JSON.stringify({ a: t.address, v: (t.verifying.export({ format: 'jwk' }) as { x: string }).x, k: Buffer.from(t.key).toString('base64url') })).toString('base64url');

function readTicket(text: string): Ticket {
  const { a, v, k } = JSON.parse(Buffer.from(text, 'base64url').toString()) as { a: string; v: string; k: string };
  return { address: a, verifying: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: v }, format: 'jwk' }), key: Buffer.from(k, 'base64url') };
}

const bootstrap = values.bootstrap?.split(',').map((b) => ({ host: b.split(':')[0]!, port: Number(b.split(':')[1]) }));
const dht = new HyperDHT(bootstrap ? { bootstrap } : {});
await dht.ready();
const transport = new DhtTransport(dht);
const fanout = Number(values.fanout);
let shutdown: () => Promise<void>;

if (mode === 'stream') {
  const keys = streamKeys();
  const source = new StreamSource(keys, { fanout, transport });
  await source.start();
  const input = values.camera ? ['-f', 'dshow', '-rtbufsize', '64M', '-i', `video=${values.camera}`] : undefined;
  const ffmpeg = capture(source, { bitrateKbps: Number(values.bitrate), ...(input ? { input } : {}) });
  console.log('streaming. Others watch with:\n');
  console.log(`  node packages/stream/src/cli.ts watch ${writeTicket({ address: source.address, verifying: keys.verifying, key: keys.key })}${values.bootstrap ? ` --bootstrap ${values.bootstrap}` : ''}\n`);
  const status = setInterval(() => console.log(`${source.childCount} directly, ${source.depths().size - 1} watching; sent ${(source.sent / 1e6).toFixed(1)} MB`), 5000);
  shutdown = async () => {
    clearInterval(status);
    ffmpeg.kill();
    await source.close();
  };
} else if (mode === 'watch' && ticket) {
  const t = readTicket(ticket);
  const node = new StreamNode(t.verifying, { fanout, key: t.key, transport });
  let latest = 0;
  node.on('chunk', (c: { t0: number; at: number }) => void (latest = c.at - c.t0));
  await node.join(t.address);
  const server = await serveViewer(node, Number(values.port));
  console.log(`watching, ${node.depth} hops below the streamer: ${viewerUrl(server)}`);
  const status = setInterval(() => console.log(`depth ${node.depth}, ${node.childCount} fed by this computer, ${latest} ms behind (if both clocks agree)`), 5000);
  shutdown = async () => {
    clearInterval(status);
    server.close();
    await node.close();
  };
} else {
  console.error('usage: cli.ts stream [--camera <name>] | cli.ts watch <ticket>   [--fanout n] [--port p] [--bootstrap host:port]');
  process.exit(2);
}

const stop = async (): Promise<void> => {
  await shutdown();
  await dht.destroy();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
