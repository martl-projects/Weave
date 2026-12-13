import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import createTestnet from 'hyperdht/testnet.js';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { closeOpenStores, keepReconciling, StorageNode, swarmNetwork, textSocket, WeaveNode } from '@weave/node';
import { createAccount, storageLink } from '../src/account.ts';
import { useStorage } from '../src/host/net.ts';
import { openingFrom } from '../src/lock.ts';

/*
 * Someone new joins a project by its invitation link, from a browser, and the only other node online is the inviter's
 * computer (13.12.2026: the project's page showed its members after half a minute, and its chat and boards stayed
 * empty for a hundred seconds more, with nothing saying that anything was still to come).
 *
 * The browser is on no DHT: its storage node meets the inviter for it. A project gets a new key as soon as it has two
 * members, so the inviter's computer changes the key the moment the join arrives. Before fe80425 the storage node went
 * on showing the key of the link, was behind from then on, and got nothing but the new key, which it dropped. Here the
 * same over a line that takes its time, as a browser's does: the join is at the inviter and the key changed before
 * anything of the project is on its way back.
 */

const throughStorage = new Set<unknown>();

vi.mock('@weave/net', async (original) => {
  const net = await original<typeof import('@weave/net')>();
  const { SwarmNode: ThroughStorage } = await import('../src/host/net.ts');
  class Either {
    constructor(...args: ConstructorParameters<typeof net.SwarmNode>) {
      return (throughStorage.has(args[0]) ? new ThroughStorage(...(args as ConstructorParameters<typeof ThroughStorage>)) : new net.SwarmNode(...args)) as unknown as Either;
    }
  }
  return { ...net, SwarmNode: Either };
});

const dirs: string[] = [];
const temp = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `weave-web-${name}-`));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  closeOpenStores();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
});

async function until(what: string, ready: () => boolean | Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (!(await ready())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A line that takes this long each way, as from a browser to its storage node. */
const LAG_MS = 100;
const slow = (socket: NonNullable<ReturnType<typeof textSocket>>): NonNullable<ReturnType<typeof textSocket>> => ({
  ...socket,
  send: (text) => void setTimeout(() => socket.send(text), LAG_MS),
  onMessage: (handle) => socket.onMessage((text) => void setTimeout(() => handle(text), LAG_MS)),
});

describe('joining a project by its link, from a browser', { timeout: 120_000 }, () => {
  it('reads what was there within seconds, with only the inviter online, and says meanwhile that it is on its way', async () => {
    const testnet = await createTestnet(3);
    const storage = await StorageNode.open({ dir: temp('storage'), network: swarmNetwork({ bootstrap: testnet.bootstrap }) });
    const server = createServer((_req, res) => res.end());
    server.on('upgrade', (req, socket, head) => void storage.accept(slow(textSocket(req, socket, head)!)).catch(() => {}));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const martl = WeaveNode.init('martl', temp('martl'));
    martl.config = { ...martl.config, bootstrap: testnet.bootstrap };
    const dir = temp('web');
    const { node: web } = createAccount(dir, 'Webby', { id: 'passkey', opening: openingFrom(new Uint8Array(32).fill(1)) });
    web.config = { ...web.config, bootstrap: testnet.bootstrap };
    throughStorage.add(web.replica);
    // Both do by themselves what a running Weave does; martl's computer the moment something arrives, so the new key is
    // made before anything else of the project went to the newcomer.
    const stops = [keepReconciling(martl, () => {}), keepReconciling(web, () => {}), martl.replica.onAppend(() => void martl.reconcile().catch(() => {}))];
    const race = async (node: WeaveNode) => (await node.spaces()).find((s) => s.name === 'Race');
    try {
      await martl.createProject({ name: 'Race' });
      for (let i = 0; i < 5; i++) await martl.submit({ space: 'Race', board: 'ideas', title: `Idea ${i}` });
      for (let i = 0; i < 5; i++) await martl.say({ space: 'Race', text: `hello ${i}` });
      await martl.goOnline();
      const link = await martl.invite('Race');
      const epoch = (await race(martl))!.epoch;

      // The page of an invitation makes the account, joins, and goes online with the join written.
      await web.joinSpace(link);
      // Nothing of the project is here yet, and the app can say so: an empty chat isn't its start.
      expect((await race(web))!.arriving).toBe(true);
      useStorage(storageLink(dir, web, url, { invite: storage.invite() }));
      await web.goOnline();

      await until('martl seeing Webby as a member', async () => (await martl.members('Race')).some((m) => m.did === web.identity.author), 30_000);
      await until('the new key at martl', async () => (await race(martl))!.epoch > epoch, 30_000);
      await until('the posts', async () => (await web.posts({ space: 'Race', board: 'ideas' })).length === 5, 20_000);
      await until('the chat', async () => (await web.messages('Race')).length === 5, 20_000);
      expect((await race(web))!.arriving).toBeUndefined();
      // And what is said after the key changed.
      await martl.say({ space: 'Race', text: 'welcome' });
      await until('what was said after', async () => (await web.messages('Race')).length === 6, 20_000);
    } finally {
      stops.forEach((stop) => stop());
      await web.close();
      await martl.close();
      server.closeAllConnections();
      server.close();
      await storage.close();
      await testnet.destroy();
    }
  });
});
