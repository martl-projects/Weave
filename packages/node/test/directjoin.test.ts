import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet, { type Testnet } from 'hyperdht/testnet.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SwarmNode } from '@weave/net';
import { closeOpenStores, keepReconciling, loadConfig, PlanStore, resolveHome, saveConfig, StorageNode, storageServer, swarmNetwork, WeaveNode } from '../src/index.ts';

/*
 * martl's iPhone test, 6.12.2026: "Kron", new, followed martl's link into "Hackernews", a group martl had made on his
 * computer, which has no account at the storage node: nothing there held the group, so the link's pass let Kron into
 * nothing. Both were online for twenty minutes, on a network where they could reach each other, and the group stayed
 * empty on the phone; martl never saw Kron's join. Here the same, with both on one network.
 */

const dirs: string[] = [];
const temp = (what: string) => {
  const dir = mkdtempSync(join(tmpdir(), `weave-directjoin-${what}-`));
  dirs.push(dir);
  return dir;
};
const until = async (what: () => Promise<boolean> | boolean, ms = 30_000) => {
  const began = Date.now();
  while (Date.now() - began < ms) {
    if (await what()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

/** The invite link an onboarding link's join step holds. */
const linkOf = async (node: WeaveNode, link: string): Promise<string> => {
  const look = await node.lookAtOnboardLink(link);
  const step = (look.steps as Array<{ do: string; link?: string }>).find((s) => s.do === 'join');
  return step!.link!;
};

describe('a group whose creator has no account at the storage node', { timeout: 120_000 }, () => {
  let net: Testnet;
  const nodes: WeaveNode[] = [];
  let server: Server;
  let storage: StorageNode;
  let networks: ReturnType<typeof swarmNetwork>;
  let page: string;
  let storageDir: string;

  beforeAll(async () => {
    net = await createTestnet(3);
    storageDir = temp('storage');
    networks = swarmNetwork({ bootstrap: net.bootstrap });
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
    await net.destroy();
    closeOpenStores();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const person = (name: string, config: { holdAtLinks?: true } = {}) => {
    const dir = temp(name);
    const node = WeaveNode.init(name, dir);
    const home = resolveHome(dir);
    node.config = { ...loadConfig(home), bootstrap: net.bootstrap, ...config };
    saveConfig(home, node.config);
    nodes.push(node);
    return node;
  };

  it('reaches someone new who followed its link, from the creator directly', async () => {
    const martl = person('martl');
    await martl.createGroup('Hackernews');
    await martl.say({ space: 'Hackernews', text: 'Hi everyone' });
    PlanStore.allowIn(storageDir, martl.identity.did);
    await martl.goOnline();
    expect(martl.holder()).toBeUndefined();
    const made = await martl.createOnboardLink({ target: { kind: 'space', space: 'Hackernews' }, page });

    const kron = person('Kron', { holdAtLinks: true });
    await kron.goOnline();
    await kron.followOnboardLink(made.link);
    expect(await until(async () => (await kron.messages('Hackernews')).length === 1)).toBe(true);
    expect((await martl.members('Hackernews')).map((m) => m.name).sort()).toEqual(['Kron', 'martl']);
  });

  it('joins a group it kept and never joined, when its link is followed again', async () => {
    const martl = person('martl');
    await martl.createGroup('Evening');
    await martl.say({ space: 'Evening', text: 'Hi everyone' });
    PlanStore.allowIn(storageDir, martl.identity.did);
    await martl.goOnline();
    const made = await martl.createOnboardLink({ target: { kind: 'space', space: 'Evening' }, page });

    // What a Weave closed in the middle of joining left behind, before the join was written first: the group is kept,
    // and nothing is written in it.
    const kron = person('Kron', { holdAtLinks: true });
    await kron.goOnline();
    const scope = `group:${(await martl.spaces()).find((s) => s.name === 'Evening')!.id}`;
    const guard = kron.replica.writeGuard;
    kron.replica.writeGuard = (fields) => {
      if (fields.scope === scope) throw new Error('closed');
      guard?.(fields);
    };
    await expect(kron.followOnboardLink(made.link)).rejects.toThrow('closed');
    kron.replica.writeGuard = guard;
    expect((await kron.spaces()).map((s) => s.name)).toContain('Evening');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await kron.messages('Evening')).toEqual([]);
    expect((await martl.members('Evening')).map((m) => m.name)).toEqual(['martl']);

    // The app shows the group, and what is said into it reaches nobody: it doesn't make the group joined.
    await kron.say({ space: 'Evening', text: 'Hi' });

    // Its link no longer says "you are in already", and following it joins.
    expect(await kron.lookAtInvite((await linkOf(kron, made.link)))).toMatchObject({ standing: 'open' });
    await kron.followOnboardLink(made.link);
    expect(await until(async () => (await kron.messages('Evening')).length === 2)).toBe(true);
    expect(await until(async () => (await martl.messages('Evening')).length === 2)).toBe(true);
    expect((await martl.members('Evening')).map((m) => m.name).sort()).toEqual(['Kron', 'martl']);
  });

  it("follows a link without waiting for the DHT's answer at its meeting points", async () => {
    const martl = person('martl');
    await martl.createGroup('Morning');
    await martl.say({ space: 'Morning', text: 'Hi everyone' });
    PlanStore.allowIn(storageDir, martl.identity.did);
    await martl.goOnline();
    const made = await martl.createOnboardLink({ target: { kind: 'space', space: 'Morning' }, page });

    // A mobile network, where the DHT can't be reached: going to a meeting point never comes back there.
    const kron = person('Kron', { holdAtLinks: true });
    await kron.goOnline();
    const join = SwarmNode.prototype.join;
    SwarmNode.prototype.join = function (this: SwarmNode, ...args: Parameters<SwarmNode['join']>) {
      if (this.replica !== kron.replica) return join.apply(this, args);
      void join.apply(this, args).catch(() => {});
      return new Promise<void>(() => {});
    };
    try {
      const followed = await Promise.race([kron.followOnboardLink(made.link).then(() => 'followed'), new Promise((resolve) => setTimeout(() => resolve('still waiting'), 15_000))]);
      expect(followed).toBe('followed');
    } finally {
      SwarmNode.prototype.join = join;
    }
    expect(await until(async () => (await kron.messages('Morning')).length === 1)).toBe(true);
    expect((await martl.members('Morning')).map((m) => m.name).sort()).toEqual(['Kron', 'martl']);
  });

  // martl's iPhone test, 7.12.2026: "Kron" followed the link into "TestIOS", and what martl had said there came three
  // minutes later. martl's computer had the join after seven seconds and made a new key at once (the group's first
  // with two in it); Kron's storage node, the phone's only way, showed the old one from then on.
  it('shows what was said before, in seconds, to someone who joined through their storage node alone', async () => {
    const martl = person('martl');
    await martl.createGroup('Noon');
    await martl.say({ space: 'Noon', text: 'Hi everyone' });
    PlanStore.allowIn(storageDir, martl.identity.did);
    await martl.goOnline();
    const made = await martl.createOnboardLink({ target: { kind: 'space', space: 'Noon' }, page });
    // The two know each other from a group before: Kron's storage node and martl's computer are connected already.
    await martl.createGroup('Before noon');
    const before = await martl.createOnboardLink({ target: { kind: 'space', space: 'Before noon' }, page });

    const kron = person('Kron', { holdAtLinks: true });
    const join = SwarmNode.prototype.join;
    // From then on the DHT takes its seconds, as the real one does, for the storage node to be at a new meeting point:
    // the peers it has already hear of the group without waiting for that (ten seconds on the phone, 7.12.2026).
    let slow = false;
    SwarmNode.prototype.join = async function (this: SwarmNode, ...args: Parameters<SwarmNode['join']>) {
      if (this.replica === kron.replica) return;
      if (slow && this.replica !== martl.replica) await new Promise((resolve) => setTimeout(resolve, 5000));
      return join.apply(this, args);
    };
    // Both do by themselves what a running Weave does; martl's computer the moment something arrives (the new key is
    // made before anything else of the group went to the newcomer).
    const stops = [keepReconciling(martl), keepReconciling(kron), martl.replica.onAppend(() => void martl.reconcile().catch(() => {}))];
    try {
      await kron.goOnline();
      await kron.followOnboardLink(before.link);
      expect(await until(async () => (await martl.members('Before noon')).length === 2 && (await kron.spaces()).find((s) => s.name === 'Before noon')!.epoch > 0)).toBe(true);
      slow = true;
      await kron.followOnboardLink(made.link);
      expect(await until(async () => (await kron.messages('Noon')).length === 1, 4000)).toBe(true);
      expect(await until(async () => (await martl.spaces()).find((s) => s.name === 'Noon')!.epoch > 0, 20_000)).toBe(true);
      await martl.say({ space: 'Noon', text: 'welcome' });
      expect(await until(async () => (await kron.messages('Noon')).length === 2, 20_000)).toBe(true);
    } finally {
      stops.forEach((stop) => stop());
      SwarmNode.prototype.join = join;
    }
  });

  // martl in Weave Web, 7.12.2026: a link that asks first led to "you're not in this group", with no word that the
  // request was waiting for him. The node says where its person asked, until they are let in.
  it('says where its person asked to join with a link that asks first, until they are let in', async () => {
    const martl = person('martl');
    await martl.createGroup('Room');
    await martl.say({ space: 'Room', text: 'Hi everyone' });
    PlanStore.allowIn(storageDir, martl.identity.did);
    await martl.goOnline();
    const made = await martl.createOnboardLink({ target: { kind: 'space', space: 'Room' }, page, ask: true });

    const kron = person('Kron', { holdAtLinks: true });
    await kron.goOnline();
    const followed = await kron.followOnboardLink(made.link);
    expect(followed.open).toMatchObject({ name: 'Room', waiting: true });
    expect(await kron.spaces()).toEqual([]);
    expect(await kron.asked()).toEqual([{ space: { id: followed.open!.id, kind: 'group', name: 'Room' }, inviter: martl.identity.author, inviterName: 'martl' }]);

    expect(await until(async () => (await martl.knocks()).length === 1)).toBe(true);
    await martl.answerKnock({ knock: (await martl.knocks())[0].id, accept: true });
    expect(await until(async () => (await kron.spaces()).some((s) => s.name === 'Room'))).toBe(true);
    expect(await kron.asked()).toEqual([]);
    expect(await until(async () => (await kron.messages('Room')).length === 1)).toBe(true);
    expect((await martl.members('Room')).map((m) => m.name).sort()).toEqual(['Kron', 'martl']);
  });

  // martl's iPhone test, 6.12.2026, late: "Kron" left "Hackernews", its node kept the group all the same and Kron left
  // again; martl's computer had changed the key meanwhile. Kron joined again by the link, three times, and martl's
  // computer never heard of it: Kron's only way there was its storage node.
  it('takes back, through their storage node, someone who left twice and joined again by the link', async () => {
    const martl = person('martl');
    await martl.createGroup('Night');
    await martl.say({ space: 'Night', text: 'Hi everyone' });
    PlanStore.allowIn(storageDir, martl.identity.did);
    await martl.goOnline();
    const made = await martl.createOnboardLink({ target: { kind: 'space', space: 'Night' }, page });
    const scope = `group:${(await martl.spaces()).find((s) => s.name === 'Night')!.id}`;
    const names = async () => (await martl.members('Night')).map((m) => m.name).sort().join();

    // Kron reaches nobody but its storage node (a phone on a mobile network).
    const kron = person('Kron', { holdAtLinks: true });
    const join = SwarmNode.prototype.join;
    SwarmNode.prototype.join = function (this: SwarmNode, ...args: Parameters<SwarmNode['join']>) {
      return this.replica === kron.replica ? Promise.resolve() : join.apply(this, args);
    };
    try {
      await kron.goOnline();
      await kron.followOnboardLink(made.link);
      expect(await until(async () => (await names()) === 'Kron,martl')).toBe(true);

      await kron.leave('Night');
      expect(await until(async () => (await names()) === 'martl')).toBe(true);
      await martl.reconcile();
      // The group again on Kron's node, with no join (what the lists of its spaces did), and left once more.
      const guard = kron.replica.writeGuard;
      kron.replica.writeGuard = (fields) => {
        if (fields.scope === scope) throw new Error('closed');
        guard?.(fields);
      };
      await expect(kron.followOnboardLink(made.link)).rejects.toThrow('closed');
      kron.replica.writeGuard = guard;
      await kron.leave('Night');

      await kron.followOnboardLink(made.link);
      expect(await until(async () => (await martl.reconcile(), (await names()) === 'Kron,martl'), 60_000)).toBe(true);
      await martl.say({ space: 'Night', text: 'welcome back' });
      expect(await until(async () => (await kron.reconcile(), (await kron.messages('Night')).some((m) => m.text === 'welcome back')), 60_000)).toBe(true);
    } finally {
      SwarmNode.prototype.join = join;
    }
  }, 240_000);
});
