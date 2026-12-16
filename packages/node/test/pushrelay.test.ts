import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createIdentity } from '@weave/core';
import { StorageClient } from '@weave/net';
import { filePushHost } from '../src/pushfile.ts';
import { forwardPush, publicAddress, relayOrigin, type PushForward } from '../src/pushrelay.ts';
import { PushAccount } from '../src/pushaccount.ts';
import { storageSocket } from '../src/onboard.ts';
import { PUSH_FORWARDS, StorageNode, type StorageNetwork } from '../src/storagenode.ts';
import { storageServer } from '../src/storageserver.ts';
import { people, sync } from './helpers/people.ts';

/*
 * Pushes between storage nodes (docs/push-protocol.md): the maker of an app has Apple's key for it, and a storage node
 * of their own; who writes may be on Weave Web, whose page reaches only its own storage node.
 */

const { person } = people('pushrelay');
const dirs: string[] = [];
const servers: Server[] = [];
const nodes: StorageNode[] = [];
afterAll(async () => {
  for (const server of servers) (server.closeAllConnections(), server.close());
  for (const node of nodes) await node.close();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-pushrelay-'));
  dirs.push(dir);
  return dir;
};
const VENDOR = 'https://push.vendor.example';
const TOKEN = 'ab'.repeat(32);

/** A storage node with its server; `apple`: one that has Apple's key for an app, and what it handed to Apple. */
async function storage(options: { topic?: string; forward?: PushForward } = {}) {
  const dir = folder();
  const apple: Array<{ topic: string; body: { to: string; from: string; sealed: unknown } }> = [];
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  StorageNode.openIn(dir, { perDay: 10, perAddress: 10 });
  const node = await StorageNode.open({
    dir,
    network: (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} }),
    push: {
      subject: 'https://web.example',
      ...(options.topic ? { apns: { key, keyId: 'KEY1234567', teamId: 'TEAM123456', topic: options.topic } } : {}),
      apnsPost: async (_host, _path, headers, body) => (apple.push({ topic: headers['apns-topic'], body: JSON.parse(body.toString('utf8')) }), { status: 200, body: '' }),
      ...(options.forward ? { forward: options.forward } : {}),
    },
  });
  nodes.push(node);
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const server = storageServer(node, { origins: [url] });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(Number(new URL(url).port), '127.0.0.1', resolve));
  return { node, url, apple };
}

/** The public network between them: the vendor's name leads to the vendor's server, as `POST /push/<address>`. */
const wayTo = (url: () => string): PushForward => async (relay, address, message) => {
  expect(relay).toBe(VENDOR);
  return (await fetch(`${url()}/push/${address}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message) })).status;
};

describe('pushes between storage nodes', { timeout: 30_000 }, () => {
  it("brings what someone writes on Weave Web to a vendor's own app, through the vendor's node and key", async () => {
    let vendorUrl = '';
    const vendor = await storage({ topic: 'com.vendor.app' });
    vendorUrl = vendor.url;
    // Weave Web's storage node has no key for the vendor's app, and needs none.
    const weave = await storage({ forward: wayTo(() => vendorUrl) });

    const maker = person('Vendor');
    const web = person('Wanda');
    const group = await maker.createGroup('Support');
    await web.joinSpace(await maker.invite('Support'));
    sync(web, maker);
    sync(maker, web);

    // The vendor's app: an account at the vendor's node, made with the first address.
    const dir = folder();
    const file = join(dir, 'push.json');
    const kept = join(dir, 'push-account.json');
    const account = new PushAccount({ home: () => maker.home, file: () => kept, forget: () => rmSync(kept, { force: true }), socket: () => storageSocket(vendorUrl, vendorUrl) });
    const host = filePushHost({ read: () => (existsSync(file) ? readFileSync(file, 'utf8') : undefined), write: (text) => writeFileSync(file, text), ask: (act) => account.ask(VENDOR, act), relay: () => VENDOR, token: TOKEN });
    await maker.pushTargets.setHost(host);
    await maker.pushTargets.reconcile();
    sync(maker, web);
    expect(web.pushTargets.targetsIn(group.id).map((t) => t.target.relay)).toEqual([VENDOR]);
    expect(maker.holder()).toBeUndefined();

    // Wanda's page asks its own storage node, the only one it reaches.
    const page = await StorageClient.connect(await storageSocket(weave.url, weave.url));
    const wanda = createIdentity();
    await page.register(wanda, 'open');
    web.pushTargets.setSender((target, message) => page.pushForward(target.address, message.sealed, target.relay));
    await web.say({ space: group.id, text: 'My export fails' });
    await expect.poll(() => vendor.apple.length).toBe(1);
    expect(vendor.apple[0].topic).toBe('com.vendor.app');
    expect(weave.apple).toEqual([]);
    // The vendor's node learns an account of the page's storage node, not who Wanda is, and nothing of what she wrote.
    expect(vendor.apple[0].body.from).toBe(wanda.did);
    expect(JSON.stringify(vendor.apple[0].body)).not.toContain('export');

    // Taken back: the vendor's node knows the address no more, and says so through the other.
    const { address } = web.pushTargets.targetsIn(group.id)[0].target;
    await maker.pushTargets.setHost(undefined);
    await expect(page.pushForward(address, { ct: 'x' }, VENDOR)).rejects.toThrow('no such push address there');
    await account.leave();
    expect(existsSync(kept)).toBe(false);
    page.close();
  });

  it("both ways in a vendor's project, between members who run nothing there: the vendor's app and the Weave Chat app", async () => {
    let vendorUrl = '';
    let weaveUrl = '';
    const ways: PushForward = async (relay, address, message) => (await fetch(`${relay === VENDOR ? vendorUrl : weaveUrl}/push/${address}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message) })).status;
    const vendor = await storage({ topic: 'com.vendor.app', forward: ways });
    const weave = await storage({ topic: 'app.weave.chat', forward: ways });
    vendorUrl = vendor.url;
    weaveUrl = weave.url;
    const WEAVE = 'https://storage.weave.example';

    const maker = person('Vendor');
    const anna = person('Anna');
    const wanda = person('Wanda');
    const everybody = [maker, anna, wanda];
    const syncAll = () => { for (let i = 0; i < 2; i++) for (const a of everybody) for (const b of everybody) if (a !== b) sync(a, b); };
    const project = await maker.createProject({ name: 'Product' });
    await anna.joinSpace(await maker.invite('Product'));
    await wanda.joinSpace(await maker.invite('Product'));
    syncAll();

    // Anna has the vendor's app, Wanda only Weave Chat: each registered at their own app's node.
    const app = async (who: typeof maker, relay: string, url: string) => {
      const dir = folder();
      const file = join(dir, 'push.json');
      const kept = join(dir, 'push-account.json');
      const account = new PushAccount({ home: () => who.home, file: () => kept, forget: () => rmSync(kept, { force: true }), socket: () => storageSocket(url, url) });
      await who.pushTargets.setHost(filePushHost({ read: () => (existsSync(file) ? readFileSync(file, 'utf8') : undefined), write: (text) => writeFileSync(file, text), ask: (act) => account.ask(relay, act), relay: () => relay, token: TOKEN }));
      await who.pushTargets.reconcile();
    };
    await app(anna, VENDOR, vendorUrl);
    await app(wanda, WEAVE, weaveUrl);
    syncAll();
    // Apps post directly.
    for (const who of everybody) who.pushTargets.setSender(async (target, message) => void (await ways(target.relay, target.address, message)));

    await wanda.say({ space: project.id, text: 'My export fails' });
    await expect.poll(() => vendor.apple.length).toBe(1);
    expect(vendor.apple[0].topic).toBe('com.vendor.app');
    expect(weave.apple).toEqual([]);

    await anna.say({ space: project.id, text: 'Same here' });
    await expect.poll(() => weave.apple.length).toBe(1);
    expect(weave.apple[0].topic).toBe('app.weave.chat');

    await maker.say({ space: project.id, text: 'Fixed in 2.1' });
    await expect.poll(() => [vendor.apple.length, weave.apple.length]).toEqual([2, 2]);
  });

  it('hands a push to no other place than a storage node on the public network, and not without end', async () => {
    let asked = 0;
    const weave = await storage({ forward: async () => (asked++, 202) });
    const page = await StorageClient.connect(await storageSocket(weave.url, weave.url));
    await page.register(createIdentity(), 'open');
    await expect(page.pushForward('a1', {}, 'http://push.vendor.example')).rejects.toThrow(/storage node a push can be handed to/);
    for (let i = 0; i < PUSH_FORWARDS; i++) await page.pushForward('a1', {}, VENDOR);
    expect(asked).toBe(PUSH_FORWARDS);
    await expect(page.pushForward('a1', {}, VENDOR)).rejects.toThrow('too many pushes');
    page.close();

    expect(relayOrigin('https://push.vendor.example/anything?x=1')).toBe(VENDOR);
    for (const bad of ['https://127.0.0.1', 'https://2130706433', 'https://[::1]', 'https://localhost', 'https://push.vendor.example:8443', 'https://a:b@push.vendor.example', 'file:///etc/passwd', 'nonsense']) expect(relayOrigin(bad), bad).toBeUndefined();
    for (const inside of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.178.1', '169.254.169.254', '100.100.1.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::1']) expect(publicAddress(inside), inside).toBe(false);
    for (const outside of ['1.1.1.1', '188.245.26.230', '2606:4700:4700::1111']) expect(publicAddress(outside), outside).toBe(true);
  });

  it("doesn't connect to a name that leads to the machine itself", async () => {
    // localhost has a name's form with a dot too, and always leads here.
    await expect(forwardPush('https://weave.localhost', 'a1', { from: 'x', sealed: {} })).rejects.toThrow(/no public address|ENOTFOUND/);
  });
});
