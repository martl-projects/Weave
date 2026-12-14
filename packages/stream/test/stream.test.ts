import { describe, expect, it } from 'vitest';
import { checkChunk, INIT, KEYFRAME, openChunk, sealChunk, streamKeys, type Chunk } from '../src/chunk.ts';
import { StreamNode, StreamSource } from '../src/tree.ts';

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
      await n.join(source.controlPort);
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
    await late.join(source.controlPort);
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
      await n.join(source.controlPort);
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
