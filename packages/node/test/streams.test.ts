import { mkdtempSync, rmSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import createTestnet, { type Testnet } from 'hyperdht/testnet.js';
import { closeOpenStores, loadConfig, resolveHome, saveConfig, WeaveNode } from '../src/index.ts';

const dirs: string[] = [];
afterAll(() => {
  closeOpenStores();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

async function until<T>(get: () => Promise<T> | T, timeoutMs = 30_000): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const value = await get();
    if (value) return value as NonNullable<T>;
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The first bytes the local viewer page streams: chunks have arrived and opened. */
const firstBytes = (url: string) =>
  new Promise<number>((resolve, reject) => {
    const req = httpGet(`${url}stream`, (res) => {
      res.once('data', (chunk: Buffer) => {
        resolve(chunk.length);
        req.destroy();
      });
    });
    req.on('error', reject);
  });

describe('live streams in a group', () => {
  let testnet: Testnet;
  const nodes: WeaveNode[] = [];

  beforeAll(async () => {
    testnet = await createTestnet(3);
  });

  afterAll(async () => {
    for (const node of nodes) await node.close();
    await testnet.destroy();
  });

  function person(name: string): WeaveNode {
    const dir = mkdtempSync(join(tmpdir(), 'weave-streams-'));
    dirs.push(dir);
    const node = WeaveNode.init(name, dir);
    const home = resolveHome(dir);
    node.config = { ...loadConfig(home), bootstrap: testnet.bootstrap };
    saveConfig(home, node.config);
    nodes.push(node);
    return node;
  }

  it("reaches the group's members through each other, and nobody else", async () => {
    const martin = person('Martin');
    const lena = person('Lena');
    const noah = person('Noah');
    const kofi = person('Kofi');
    await martin.createGroup('Familie');
    await lena.joinSpace(await martin.invite('Familie'));
    await noah.joinSpace(await martin.invite('Familie'));
    const sync = async () => {
      for (let round = 0; round < 3; round++) {
        for (const a of [martin, lena, noah, kofi]) for (const b of [martin, lena, noah, kofi]) if (a !== b) a.replica.events().forEach((e) => b.replica.ingest(e));
        for (const n of [martin, lena, noah, kofi]) await n.reconcile();
      }
    };
    await sync();
    for (const n of [martin, lena, noah, kofi]) await n.goOnline();

    const started = await martin.startStream({ space: 'Familie', name: 'Weihnachten', synthetic: true });
    expect(started.hosting).toBe(true);
    await sync();

    // Kofi isn't in the group: he can't read the announcement, so he doesn't even know the stream is there.
    expect(await kofi.streams()).toEqual([]);

    const forLena = await until(async () => (await lena.streams('Familie')).find((s) => s.id === started.id));
    expect(forLena.host.did).toBe(martin.identity.author);
    // It came into the group's chat as a message carrying the stream: Weave shows it there as the stream's card.
    const said = await lena.messages('Familie');
    expect(said.some((m) => m.announce?.kind === 'stream' && m.announce.id === started.id)).toBe(true);
    const watching = await lena.watchStream(forLena.id);
    expect(watching.watching?.depth).toBe(1);
    expect(await firstBytes(watching.watching!.url)).toBeGreaterThan(0);

    const noahWatching = await noah.watchStream(started.id);
    expect(noahWatching.watching!.depth).toBeGreaterThanOrEqual(1);
    expect(await firstBytes(noahWatching.watching!.url)).toBeGreaterThan(0);

    const mine = await until(async () => (await martin.streams()).find((s) => s.id === started.id && (s.audience?.watching ?? 0) >= 2));
    expect(mine.audience!.watching).toBe(2);

    // Noah leaves the group: he still knows the stream, but neither Martin's node nor a relay takes him any more.
    await noah.leaveStream(started.id);
    await martin.removeMember('Familie', noah.identity.author);
    await sync();
    await expect(noah.watchStream(started.id)).rejects.toThrow(/turned this node away/);

    await martin.stopStream(started.id);
    await sync();
    await until(async () => !(await lena.streams('Familie')).find((s) => s.id === started.id && s.open));
  }, 60_000);

  it('takes members onto the stage with their own picture: whoever watches sees them all', async () => {
    const martin = person('Martin');
    const noah = person('Noah');
    const ida = person('Ida');
    const all = [martin, noah, ida];
    await martin.createGroup('Band');
    await noah.joinSpace(await martin.invite('Band'));
    await ida.joinSpace(await martin.invite('Band'));
    const sync = async () => {
      for (let round = 0; round < 3; round++) {
        for (const a of all) for (const b of all) if (a !== b) a.replica.events().forEach((e) => b.replica.ingest(e));
        for (const n of all) await n.reconcile();
      }
    };
    await sync();
    for (const n of all) await n.goOnline();

    const started = await martin.startStream({ space: 'Band', name: 'Probe', synthetic: true });
    await sync();
    // Ida watches before Noah comes on: his part follows by itself.
    await until(async () => (await ida.streams('Band')).find((s) => s.id === started.id));
    await ida.watchStream(started.id);

    const part = await noah.joinStream({ stream: started.id, synthetic: true });
    expect(part.stage).toBe(started.id);
    expect(part.hosting).toBe(true);
    // Only the stream itself is in the chat; a guest's part shows in its card.
    await sync();
    expect((await ida.messages('Band')).filter((m) => m.announce?.kind === 'stream').map((m) => m.announce!.id)).toEqual([started.id]);

    const forIda = await until(async () => (await ida.streams('Band')).find((s) => s.id === part.id && s.watching));
    expect(forIda.stage).toBe(started.id);
    expect(await firstBytes(forIda.watching!.url)).toBeGreaterThan(0);
    // The streamer sees the guest, and the guest sees the streamer.
    const forMartin = await until(async () => (await martin.streams('Band')).find((s) => s.id === part.id && s.watching));
    expect(await firstBytes(forMartin.watching!.url)).toBeGreaterThan(0);
    await until(async () => (await noah.streams('Band')).find((s) => s.id === started.id && s.watching));

    // Leaving the stream is leaving all of its stage.
    await ida.leaveStream(started.id);
    expect((await ida.streams('Band')).filter((s) => s.watching)).toEqual([]);

    // The stream ends: the guest's part ends with it.
    await martin.stopStream(started.id);
    await sync();
    await until(async () => !(await noah.streams('Band')).find((s) => s.id === part.id && s.hosting));
    await sync();
    await until(async () => !(await martin.streams('Band')).find((s) => s.open));
  }, 60_000);
});
