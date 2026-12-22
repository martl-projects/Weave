import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import createTestnet, { type Testnet } from 'hyperdht/testnet.js';
import { closeOpenStores, loadConfig, resolveHome, saveConfig, WeaveNode } from '../src/index.ts';

/*
 * A phone's app comes back from the background: iOS took its sockets, and the node's lines to its peers are dead
 * without saying so. `reconnect` goes online anew, and what is said after reaches it again.
 */

describe('online anew after sleeping', { timeout: 120_000 }, () => {
  let testnet: Testnet;
  const closing: Array<() => unknown> = [];
  const dirs: string[] = [];
  const temp = (name: string) => {
    const dir = mkdtempSync(join(tmpdir(), `weave-reconnect-${name}-`));
    dirs.push(dir);
    return dir;
  };

  beforeAll(async () => {
    testnet = await createTestnet(3);
  });
  afterAll(async () => {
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

  it('gets what is said after it came back, several wakes at once included', async () => {
    const on = (name: string) => {
      const node = WeaveNode.init(name, temp(name));
      closing.push(() => node.close());
      node.config = { ...loadConfig(resolveHome(node.home.dir)), bootstrap: testnet.bootstrap };
      saveConfig(resolveHome(node.home.dir), node.config);
      return node;
    };
    const pc = on('martl');
    const phone = on('Lena');
    await pc.createProject({ name: 'Garten' });
    await phone.joinSpace(await pc.invite('Garten'));
    await pc.goOnline();
    await phone.goOnline();
    await pc.say({ space: 'Garten', text: 'vorher' });
    const has = async (text: string) => (await phone.messages('Garten')).some((m) => m.text === text);
    expect(await until(() => has('vorher'))).toBe(true);

    // Back in front, twice in a row (the app's wake can come while the first is still at work).
    void phone.reconnect();
    await phone.reconnect();
    await pc.say({ space: 'Garten', text: 'nachher' });
    expect(await until(() => has('nachher'))).toBe(true);

    // A node that wasn't online simply goes online.
    await phone.goOffline();
    await phone.reconnect();
    await pc.say({ space: 'Garten', text: 'noch einmal' });
    expect(await until(() => has('noch einmal'))).toBe(true);
  });
});
