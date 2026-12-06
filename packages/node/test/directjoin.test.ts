import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet, { type Testnet } from 'hyperdht/testnet.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SwarmNode } from '@weave/net';
import { closeOpenStores, loadConfig, PlanStore, resolveHome, saveConfig, StorageNode, storageServer, swarmNetwork, WeaveNode } from '../src/index.ts';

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
});
