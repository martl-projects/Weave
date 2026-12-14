import { describe, expect, it } from 'vitest';
import { checkChunk, INIT, KEYFRAME, openChunk, sealChunk, streamKeys, type Chunk } from '../src/chunk.ts';
import { bestMode } from '../src/capture.ts';
import { StreamNode, StreamSource } from '../src/tree.ts';
import { DhtTransport } from '../src/transport.ts';
import HyperDHT from 'hyperdht';
import createTestnet from 'hyperdht/testnet.js';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('chunks', () => {
  it('open for the stream key and check against the streamer', () => {
    const keys = streamKeys();
    const sealed = sealChunk({ seq: 7, t0: 1234, flags: KEYFRAME, payload: Buffer.from('frames') }, keys);
    expect(checkChunk(sealed, keys.verifying)).toEqual({ seq: 7, t0: 1234, flags: KEYFRAME });
    expect(Buffer.from(openChunk(sealed, keys.key).payload).toString()).toBe('frames');
  });

  it('are refused when changed or signed by someone else', () => {
    const keys = streamKeys();
    const other = streamKeys();
    const sealed = Buffer.from(sealChunk({ seq: 1, t0: 1, flags: 0, payload: Buffer.alloc(100, 1) }, keys));
    expect(checkChunk(sealChunk({ seq: 1, t0: 1, flags: 0, payload: Buffer.alloc(100, 1) }, other), keys.verifying)).toBeUndefined();
    const changed = Buffer.from(sealed);
    changed[40] = changed[40]! ^ 1;
    expect(checkChunk(changed, keys.verifying)).toBeUndefined();
    expect(() => openChunk(sealed, other.key)).toThrow();
  });
});

describe('the tree', () => {
  it('pushes every chunk to every node, and a node joining late starts at the last keyframe', async () => {
    const keys = streamKeys();
    const source = new StreamSource(keys, { fanout: 2 });
    await source.start();
    const nodes: StreamNode[] = [];
    for (let i = 0; i < 6; i++) {
      const n = new StreamNode(keys.verifying, { fanout: 2, name: `n${i}` });
      await n.join(source.address);
      nodes.push(n);
    }
    expect(Math.max(...nodes.map((n) => n.depth))).toBe(2);
    source.publish(Buffer.from('init'), INIT);
    for (let i = 0; i < 4; i++) source.publish(Buffer.from(`c${i}`), i === 2 ? KEYFRAME : 0);
    await wait(100);
    for (const n of nodes) expect(n.last).toBe(4);

    const late = new StreamNode(keys.verifying, { fanout: 0, key: keys.key, name: 'late' });
    const seen: Chunk[] = [];
    late.on('media', (c: Chunk) => seen.push(c));
    await late.join(source.address);
    await wait(100);
    expect(seen.map((c) => Buffer.from(c.payload).toString())).toEqual(['init', 'c2', 'c3']);
    for (const n of [...nodes, late]) n.close();
    source.close();
  });

  it('places the children of a relay that leaves elsewhere, without losing chunks', async () => {
    const keys = streamKeys();
    const source = new StreamSource(keys, { fanout: 2 });
    await source.start();
    const nodes: StreamNode[] = [];
    for (let i = 0; i < 6; i++) {
      const n = new StreamNode(keys.verifying, { fanout: 2, name: `n${i}` });
      await n.join(source.address);
      nodes.push(n);
    }
    source.publish(Buffer.from('init'), INIT);
    source.publish(Buffer.from('k'), KEYFRAME);
    await wait(50);
    nodes[0]!.close(); // a relay at depth 1 with children
    await wait(100);
    for (let i = 0; i < 3; i++) source.publish(Buffer.from(`c${i}`), 0);
    await wait(150);
    for (const n of nodes.slice(1)) expect(n.last).toBe(4);
    for (const n of nodes) n.close();
    source.close();
  });
});

describe('over Weave\'s network', () => {
  it('streams through relays on a local DHT testnet', async () => {
    const testnet = await createTestnet(3);
    const dhts: HyperDHT[] = [];
    const transport = async (): Promise<DhtTransport> => {
      const dht = new HyperDHT({ bootstrap: testnet.bootstrap });
      await dht.ready();
      dhts.push(dht);
      return new DhtTransport(dht);
    };
    const keys = streamKeys();
    const source = new StreamSource(keys, { fanout: 1, transport: await transport() });
    await source.start();
    const relay = new StreamNode(keys.verifying, { fanout: 1, transport: await transport() });
    await relay.join(source.address);
    const viewer = new StreamNode(keys.verifying, { fanout: 0, key: keys.key, transport: await transport() });
    const seen: string[] = [];
    viewer.on('media', (c: Chunk) => seen.push(Buffer.from(c.payload).toString()));
    await viewer.join(source.address);
    expect(viewer.depth).toBe(2);
    await wait(300);
    source.publish(Buffer.from('init'), INIT);
    source.publish(Buffer.from('k'), KEYFRAME);
    source.publish(Buffer.from('c'), 0);
    for (let i = 0; i < 50 && seen.length < 3; i++) await wait(100);
    expect(seen).toEqual(['init', 'k', 'c']);
    await Promise.all([viewer.close(), relay.close(), source.close()]);
    await Promise.all(dhts.map((d) => d.destroy({ force: true })));
    await testnet.destroy();
  }, 30_000);
});

describe('a camera', () => {
  it('opens in a fluent mode, not its slow default', () => {
    // This one's raw 720p is 10 frames a second; compressed it gives 30.
    const modes = [
      { pixelFormat: 'yuyv422', width: 1280, height: 720, fps: 10 },
      { pixelFormat: 'yuyv422', width: 640, height: 480, fps: 30 },
      { pixelFormat: 'yuyv422', width: 1920, height: 1080, fps: 5 },
      { vcodec: 'mjpeg', width: 1280, height: 720, fps: 30 },
      { vcodec: 'mjpeg', width: 1920, height: 1080, fps: 30 },
    ];
    expect(bestMode(modes)).toEqual({ vcodec: 'mjpeg', width: 1280, height: 720, fps: 30 });
    expect(bestMode([{ pixelFormat: 'yuyv422', width: 1920, height: 1080, fps: 5 }])).toBeUndefined();
  });
});
