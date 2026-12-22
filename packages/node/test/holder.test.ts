import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet, { type Testnet } from 'hyperdht/testnet.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeOpenStores, loadConfig, PlanStore, resolveHome, saveConfig, StorageNode, storageServer, swarmNetwork, WeaveNode } from '../src/index.ts';

/*
 * martl's iPhone test, 2.12.2026: "Granda", new, followed martl's link from a mobile network. The phone reached nine
 * peers, none of them a member's device (martl's computer was running, at home, behind his router): four were the storage
 * node's accounts of members who use Weave Web, and those give a group only to whom their browsers listed. The group
 * stayed empty. Here nobody reaches anybody directly either: martl's and Fang's own network leads nowhere (its way in
 * is an address where nothing listens), and only the storage node's accounts meet, on theirs.
 */

const dirs: string[] = [];
const temp = (what: string) => {
  const dir = mkdtempSync(join(tmpdir(), `weave-holder-${what}-`));
  dirs.push(dir);
  return dir;
};
const until = async (what: () => Promise<boolean> | boolean, ms = 20_000) => {
  const began = Date.now();
  while (Date.now() - began < ms) {
    if (await what()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

describe('a node with an account at a storage node', { timeout: 90_000 }, () => {
  const nets: Testnet[] = [];
  const nodes: WeaveNode[] = [];
  let server: Server;
  let storage: StorageNode;
  let networks: ReturnType<typeof swarmNetwork>;
  let page: string;
  let storageDir: string;
  let nowhere: Array<{ host: string; port: number }>;

  beforeAll(async () => {
    nets.push(await createTestnet(3));
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    nowhere = [{ host: '127.0.0.1', port: (closed.address() as AddressInfo).port }];
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    storageDir = temp('storage');
    networks = swarmNetwork({ bootstrap: nets[0].bootstrap });
    storage = await StorageNode.open({ dir: storageDir, network: networks });
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    page = `http://127.0.0.1:${port}`;
    server = storageServer(storage, { origins: [page] });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  });
  afterAll(async () => {
    for (const node of nodes) await node.close().catch(() => {});
    server.closeAllConnections();
    server.close();
    await storage.close();
    await networks.close?.();
    for (const net of nets) await net.destroy();
    closeOpenStores();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** Someone whose own network leads nowhere: they meet nobody there. */
  const person = (name: string, config: { holdAtLinks?: true } = {}) => {
    const dir = temp(name);
    const node = WeaveNode.init(name, dir);
    const home = resolveHome(dir);
    node.config = { ...loadConfig(home), bootstrap: nowhere, ...config };
    saveConfig(home, node.config);
    nodes.push(node);
    return node;
  };

  it('gives a group to someone new who followed its link, though the two never reach each other', async () => {
    const martl = person('martl');
    await martl.createGroup('Show');
    await martl.say({ space: 'Show', text: 'Hi everyone' });
    PlanStore.allowIn(storageDir, martl.identity.did);
    expect(martl.holder()).toBeUndefined();
    expect(await martl.useHolder({ storage: page, invite: storage.invite() })).toMatchObject({ storage: page });
    await martl.goOnline();
    expect(await until(() => !!martl.holder()?.connected)).toBe(true);
    const made = await martl.createOnboardLink({ target: { kind: 'space', space: 'Show' }, page });

    // A phone: it takes its account with the link.
    const fang = person('Fang', { holdAtLinks: true });
    await fang.goOnline();
    await fang.followOnboardLink(made.link);
    expect(fang.holder()).toMatchObject({ storage: page });
    expect(await until(() => !!fang.holder()?.connected)).toBe(true);

    expect(await until(async () => (await fang.messages('Show')).length === 1)).toBe(true);
    expect((await fang.messages('Show'))[0]).toMatchObject({ text: 'Hi everyone', by: { name: 'martl' } });
    expect((await fang.members('Show')).map((m) => m.name).sort()).toEqual(['Fang', 'martl']);
    // And back: what Fang writes reaches martl the same way.
    await fang.say({ space: 'Show', text: 'Hello from the phone' });
    expect(await until(async () => (await martl.messages('Show')).some((m) => m.text === 'Hello from the phone'))).toBe(true);

    // The account is the node's: it is there again after a restart.
    const dir = fang.home.dir;
    await fang.close();
    const again = WeaveNode.open(dir);
    nodes.push(again);
    expect(again.holder()).toMatchObject({ storage: page, connected: false });
    // Given up: the account is deleted there, and the node has none.
    expect(await again.stopHolding()).toBeNull();
    expect(await again.heldAt()).toBeNull();
    const accounts = (storage.stats() as { accounts: number }).accounts;
    expect(accounts).toBe(1);
  });

  it('gives it to them while its creator is off: the link itself lets them in at the storage node', async () => {
    const kati = person('Kati');
    await kati.createGroup('Night');
    await kati.say({ space: 'Night', text: 'See you at eight' });
    PlanStore.allowIn(storageDir, kati.identity.did);
    await kati.useHolder({ storage: page, invite: storage.invite() });
    await kati.goOnline();
    expect(await until(() => !!kati.holder()?.connected)).toBe(true);
    const made = await kati.createOnboardLink({ target: { kind: 'space', space: 'Night' }, page });
    // What the storage node holds for her by now is all a newcomer can get: she is gone.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const dir = kati.home.dir;
    await kati.close();

    const lin = person('Lin', { holdAtLinks: true });
    await lin.goOnline();
    await lin.followOnboardLink(made.link);
    expect(await until(async () => (await lin.messages('Night')).length === 1)).toBe(true);
    expect((await lin.messages('Night'))[0]).toMatchObject({ text: 'See you at eight', by: { name: 'Kati' } });
    await lin.say({ space: 'Night', text: 'I am in' });

    // Someone with the link's code and key but no use of it gets nothing: a pass comes with a use, once.
    const stranger = person('Stranger');
    const { connectStorage } = await import('../src/onboard.ts');
    const client = await connectStorage(page, page);
    await expect(client.admitPlan(stranger.identity, made.code, 'not-a-pass')).rejects.toThrow(/no pass/);
    client.close();

    // Back on, she finds Lin there and what Lin wrote, from the storage node.
    const again = WeaveNode.open(dir);
    nodes.push(again);
    await again.goOnline();
    expect(await until(async () => (await again.messages('Night')).some((m) => m.text === 'I am in'))).toBe(true);
    expect((await again.members('Night')).map((m) => m.name).sort()).toEqual(['Kati', 'Lin']);
  });

  it("keeps a phone's video for the others: it is handed to the storage node, and comes from there once the phone is off", async () => {
    const jonas = person('Jonas');
    await jonas.createGroup('Clips');
    PlanStore.allowIn(storageDir, jonas.identity.did);
    await jonas.useHolder({ storage: page, invite: storage.invite() });
    await jonas.goOnline();
    expect(await until(() => !!jonas.holder()?.connected)).toBe(true);
    // A computer hands its files nowhere: others fetch them from it.
    expect(await jonas.fileRoom(1000)).toBeNull();
    const made = await jonas.createOnboardLink({ target: { kind: 'space', space: 'Clips' }, page });

    const mira = person('Mira', { holdAtLinks: true });
    await mira.goOnline();
    await mira.followOnboardLink(made.link);
    expect(await until(() => !!mira.holder()?.connected)).toBe(true);
    expect(await until(async () => (await mira.members('Clips')).length === 2)).toBe(true);

    // Three chunks and a bit: bytes that tell where they stand.
    const size = 3 * 256 * 1024 + 1234;
    const video = new Uint8Array(size);
    for (let i = 0; i < size; i++) video[i] = (i * 31 + (i >> 8)) & 255;
    expect(await mira.fileRoom(size)).toMatchObject({ fits: true });
    expect(await mira.fileRoom(4 * 1024 * 1024 * 1024)).toMatchObject({ fits: false });
    const { id } = await mira.fileBegin({ size, type: 'video/mp4' });
    for (let at = 0; at < size; at += 300_000) await mira.fileAppend({ id, data: Buffer.from(video.subarray(at, Math.min(size, at + 300_000))).toString('base64') });
    const file = await mira.fileEnd({ id, name: 'clip.mp4' });
    const root = /^wfile:([^.]+)\./.exec(file.ref)![1];
    expect(await until(async () => {
      const sent = await mira.fileSent(root);
      return !!sent && sent.sent === sent.chunks + 1;
    })).toBe(true);
    expect(await mira.fileSent(root)).toEqual({ sent: 5, chunks: 4 });
    await mira.say({ space: 'Clips', text: '', file });
    expect(await until(async () => (await jonas.messages('Clips')).some((m) => m.file?.name === 'clip.mp4'))).toBe(true);
    // The phone goes into a pocket.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await mira.close();

    const got = await jonas.fileRange({ ref: file.ref, size, from: 0, to: size - 1 });
    expect(Buffer.from(got.data, 'base64').equals(Buffer.from(video))).toBe(true);

    // Held for a while, not for good: after the hold time its room at the storage node is free again.
    const used = (storage.stats() as { storage: { used: number } }).storage.used;
    expect(storage.expireFiles(Date.now() + 60 * 60 * 1000)).toBe(0);
    expect(storage.expireFiles(Date.now() + 3 * 24 * 60 * 60 * 1000)).toBeGreaterThan(size);
    expect((storage.stats() as { storage: { used: number } }).storage.used).toBeLessThan(used - size + 1);
  });

  it("keeps a phone's photo for the others too, though nobody asked while the phone was on", async () => {
    const ada = person('Ada');
    await ada.createGroup('Album');
    PlanStore.allowIn(storageDir, ada.identity.did);
    await ada.useHolder({ storage: page, invite: storage.invite() });
    await ada.goOnline();
    expect(await until(() => !!ada.holder()?.connected)).toBe(true);
    const made = await ada.createOnboardLink({ target: { kind: 'space', space: 'Album' }, page });
    const dir = ada.home.dir;

    const ben = person('Ben', { holdAtLinks: true });
    await ben.goOnline();
    await ben.followOnboardLink(made.link);
    expect(await until(() => !!ben.holder()?.connected)).toBe(true);
    expect(await until(async () => (await ben.members('Album')).length === 2)).toBe(true);
    expect(await until(async () => (await ada.members('Album')).length === 2)).toBe(true);
    // Ada is away when the photo is sent, and Ben is when she is back.
    await ada.close();
    const photo = new Uint8Array(40_000).map((_, i) => (i * 7) & 255);
    const file = await ben.putFile({ data: Buffer.from(photo).toString('base64'), name: 'photo.jpg', type: 'image/jpeg' });
    await ben.say({ space: 'Album', text: 'Look', file });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await ben.close();

    const again = WeaveNode.open(dir);
    nodes.push(again);
    await again.goOnline();
    expect(await until(async () => (await again.messages('Album')).some((m) => m.text === 'Look'))).toBe(true);
    const got = await again.blob(file.ref);
    expect(Buffer.from(got.data, 'base64').equals(Buffer.from(photo))).toBe(true);
  });
  it("gives one more device its account from its person's own allowance, or from the link an app brings", async () => {
    // This storage node makes links for those its operator named: a phone that comes by itself gets nothing.
    const carl = person('Carl', { holdAtLinks: true });
    await expect(carl.holdAt({ storage: page })).rejects.toThrow('makes no links for you');
    expect(carl.holder()).toBeUndefined();
    // The app's publisher is named, and the app brings a link of theirs: the account is one of the publisher's.
    const pia = person('Pia');
    await pia.createGroup('App');
    PlanStore.allowIn(storageDir, pia.identity.did);
    const made = await pia.createOnboardLink({ target: { kind: 'space', space: 'App' }, page });
    expect(await carl.holdAt({ storage: page, link: made.link })).toMatchObject({ storage: page });
    expect(await carl.spaces()).toHaveLength(0);

    // Where anyone makes links (Weave Web's storage node), the phone's account is one of its own person's twenty.
    PlanStore.allowIn(storageDir, '*');
    try {
      const dora = person('Dora', { holdAtLinks: true });
      expect(await dora.holdAt({ storage: page })).toMatchObject({ storage: page });
      // Counted on the key that made the link: the node knows nobody's person before their first account is there.
      expect(storage.allowances.of(dora.identity.did)).toMatchObject({ made: 1 });
      // A computer without an invitation asks as before, and this node takes nobody without one.
      const erik = person('Erik');
      await expect(erik.holdAt({ storage: page })).rejects.toThrow('that invitation is not valid');
    } finally {
      PlanStore.allowIn(storageDir, '*', false);
    }
  });
});
