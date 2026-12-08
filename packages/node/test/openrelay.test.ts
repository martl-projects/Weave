import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import createTestnet, { type Testnet } from 'hyperdht/testnet.js';
import { b64u } from '@weave/core';
import { closeOpenStores, linkToken, loadConfig, openLink, resolveHome, saveConfig, WeaveNode, type BrowserHandover } from '../src/index.ts';
import { StorageNode, swarmNetwork } from '../src/storagenode.ts';
import { storageServer } from '../src/storageserver.ts';

/*
 * The relay for anyone (relayed.ts, storageserver.ts): a node that reaches the DHT and no peer on it (a phone on a
 * mobile network) goes through a storage node's relay, without an account there, and syncs with its person's computer.
 * Here the phone's own DHT is one nobody answers at, which is what "reaches no peer" comes to.
 */

describe('the relay for anyone', { timeout: 120_000 }, () => {
  let testnet: Testnet;
  const closing: Array<() => unknown> = [];
  const dirs: string[] = [];
  const temp = (name: string) => {
    const dir = mkdtempSync(join(tmpdir(), `weave-openrelay-${name}-`));
    dirs.push(dir);
    return dir;
  };
  const before = WeaveNode.relayAfterMs;

  beforeAll(async () => {
    testnet = await createTestnet(3);
    WeaveNode.relayAfterMs = 1500;
  });
  afterAll(async () => {
    WeaveNode.relayAfterMs = before;
    for (const close of closing.reverse()) await Promise.resolve(close()).catch(() => {});
    await testnet.destroy();
    closeOpenStores();
    dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  });

  const until = async (what: () => Promise<boolean> | boolean, ms = 40_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await what()) return true;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  };

  it('brings a node that reaches no peer to its person’s computer, and is closed unless the storage node opens it', async () => {
    // The storage node, on the DHT, with nobody's account.
    const store = temp('storage');
    const network = swarmNetwork({ bootstrap: testnet.bootstrap });
    const storage = await StorageNode.open({ dir: store, network });
    closing.push(() => storage.close());
    const served = storageServer(storage, { origins: [] });
    await new Promise<void>((resolve) => served.listen(0, '127.0.0.1', resolve));
    closing.push(() => (served.closeAllConnections(), served.close()));
    const url = `http://127.0.0.1:${(served.address() as AddressInfo).port}`;

    // A computer, on the DHT, with a place and something in it.
    const pcDir = temp('pc');
    const pc = WeaveNode.init('martl', pcDir);
    closing.push(() => pc.close());
    pc.config = { ...loadConfig(resolveHome(pcDir)), bootstrap: testnet.bootstrap };
    saveConfig(resolveHome(pcDir), pc.config);
    await pc.createProject({ name: 'Garten' });
    await pc.say({ space: 'Garten', text: 'vor dem Verbinden' });
    await pc.goOnline();

    // The phone: the same person, linked by hand (the link's handover is another test's), on a DHT nobody answers at.
    const lena = WeaveNode.init('Lena', temp('phone'));
    closing.push(() => lena.close());
    const phoneHome = resolveHome(lena.home.dir);
    lena.config = { ...loadConfig(phoneHome), bootstrap: testnet.bootstrap, relay: url };
    saveConfig(phoneHome, lena.config);
    await lena.joinSpace(await pc.invite('Garten'));
    lena.config = { ...lena.config, bootstrap: [{ host: '127.0.0.1', port: 9 }] };

    // Closed: the storage node relays for accounts only, and the phone stays alone.
    await lena.goOnline();
    expect(await until(() => lena.relayed, 6000)).toBe(false);

    // Opened for anyone, two at once from one address.
    StorageNode.relayIn(store, { atOnce: 5, perAddress: 2 });
    expect(await until(() => lena.relayed)).toBe(true);
    expect(await until(async () => (await lena.messages('Garten').catch(() => [])).some((m) => m.text === 'vor dem Verbinden'))).toBe(true);
    // And the other way: what the phone says reaches the computer over the same connection.
    await pc.reconcile();
    await lena.say({ space: 'Garten', text: 'vom Telefon' });
    expect(await until(async () => (await pc.messages('Garten')).some((m) => m.text === 'vom Telefon'))).toBe(true);
  });

  it('brings a phone linked with a code to the computer that linked it', async () => {
    const store = temp('storage2');
    StorageNode.relayIn(store, { atOnce: 5, perAddress: 2 });
    const network2 = swarmNetwork({ bootstrap: testnet.bootstrap });
    const storage = await StorageNode.open({ dir: store, network: network2 });
    closing.push(() => storage.close());
    const served = storageServer(storage, { origins: [] });
    await new Promise<void>((resolve) => served.listen(0, '127.0.0.1', resolve));
    closing.push(() => (served.closeAllConnections(), served.close()));
    const url = 'http://127.0.0.1:' + (served.address() as AddressInfo).port;
    const pcDir = temp('pc2');
    const pc = WeaveNode.init('martl', pcDir);
    closing.push(() => pc.close());
    pc.config = { ...pc.config, bootstrap: testnet.bootstrap };
    await pc.createProject({ name: 'Garten' });
    await pc.say({ space: 'Garten', text: 'im Paket' });
    await pc.goOnline();
    const linked = await pc.linkBrowser({ url, name: 'iphone' });
    const secret = b64u.decode(new URL(linked.link).hash.slice('#link='.length));
    const handover = openLink<BrowserHandover>(secret, await (await fetch(url + '/link/' + linkToken(secret))).text());
    const phoneDir = temp('phone2');
    const phone = await WeaveNode.fromBrowserLink(handover, phoneDir);
    closing.push(() => phone.close());
    phone.config = { ...phone.config, bootstrap: [{ host: '127.0.0.1', port: 9 }], relay: url };
    await phone.goOnline();
    await pc.say({ space: 'Garten', text: 'nach dem Link' });
    expect(await until(() => phone.relayed)).toBe(true);
    expect(await until(async () => (await phone.messages('Garten')).some((m) => m.text === 'nach dem Link'))).toBe(true);
  });
});
