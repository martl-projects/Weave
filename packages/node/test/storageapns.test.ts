import { generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createIdentity } from '@weave/core';
import { StorageClient } from '@weave/net';
import type { ApnsPost } from '../src/apns.ts';
import { filePushHost, type PushFile } from '../src/pushfile.ts';
import { StorageNode, type StorageNetwork } from '../src/storagenode.ts';
import { textSocket } from '../src/websocket.ts';

/*
 * The relay for the phone app (docs/web-push.md, stage 5): the app's device token from Apple in, an address out, and
 * what senders push to it handed to Apple with the developer team's word on it, the sealed notice untouched. Apple
 * here is a stand-in that keeps what it gets.
 */

const dirs: string[] = [];
const servers: Server[] = [];
const nodes: StorageNode[] = [];
afterAll(async () => {
  for (const server of servers) server.close();
  for (const node of nodes) await node.close();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const TOKEN = 'ab'.repeat(32);
const team = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

async function start(options: { key?: boolean; answer?: { status: number; body: string } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'weave-apns-'));
  dirs.push(dir);
  const got: Array<{ host: string; path: string; headers: Record<string, string>; body: unknown }> = [];
  const apnsPost: ApnsPost = async (host, path, headers, body) => {
    got.push({ host, path, headers, body: JSON.parse(body.toString('utf8')) });
    return options.answer ?? { status: 200, body: '' };
  };
  const apns = options.key === false ? undefined : { key: team.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, keyId: 'KEY1234567', teamId: 'TEAM123456', topic: 'app.weave.companion' };
  const network = (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} });
  const node = await StorageNode.open({ dir, network, push: { subject: 'https://web.example', ...(apns ? { apns } : {}), apnsPost } });
  nodes.push(node);
  const server = createServer((_req, res) => res.end());
  servers.push(server);
  server.on('upgrade', (req, socket, head) => void node.accept(textSocket(req, socket, head)!).catch(() => {}));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
  const client = await StorageClient.connect({ send: (t) => ws.send(t), close: () => ws.close(), onMessage: (h) => ws.addEventListener('message', (e) => h(String(e.data))), onClose: (h) => ws.addEventListener('close', () => h()) });
  await client.register(createIdentity(), node.invite());
  return { node, client, got, dir };
}

describe('the push relay for the phone app', { timeout: 30_000 }, () => {
  it("takes the app's device token, gives each place an address, and hands Apple what a sender sealed, with the team's word on it", async () => {
    const { node, client, got } = await start();
    const first = await client.pushSubscribeApns(TOKEN);
    const second = await client.pushSubscribeApns(TOKEN, true);
    expect(second).not.toBe(first);
    const sealed = { epk: 'e', nonce: 'n', ct: 'sealed by the sender' };
    expect(await node.push(first, { from: 'did:key:sender', sealed })).toBe('sent');
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ host: 'api.push.apple.com', path: `/3/device/${TOKEN}` });
    expect(got[0].headers).toMatchObject({ 'apns-topic': 'app.weave.companion', 'apns-push-type': 'alert' });
    // Apple's own alert says nothing of what came; the app's extension opens the notice (`mutable-content`).
    expect(got[0].body).toEqual({ aps: { alert: { title: 'Weave', body: 'New message' }, sound: 'default', 'mutable-content': 1 }, from: 'did:key:sender', to: first, sealed });
    // The team's word: a JWT signed with its key, naming the key and the team.
    const [head, claims, signature] = got[0].headers.authorization.replace(/^bearer /, '').split('.');
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEY1234567' });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({ iss: 'TEAM123456' });
    expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key: team.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true);
    // A development build's token goes to Apple's sandbox.
    expect(await node.push(second, { from: 'did:key:sender', sealed })).toBe('sent');
    expect(got[1].host).toBe('api.sandbox.push.apple.com');
    await client.pushDrop(first);
    expect(await node.push(first, { from: 'did:key:sender', sealed })).toBe('unknown');
  });

  it('forgets an address whose app Apple says is gone, and takes no token that is none', async () => {
    const { node, client } = await start({ answer: { status: 410, body: '{"reason":"Unregistered"}' } });
    await expect(client.pushSubscribeApns('not a token')).rejects.toThrow(/phone app's registration/);
    const address = await client.pushSubscribeApns(TOKEN);
    expect(await node.push(address, { from: 'did:key:sender', sealed: {} })).toBe('failed');
    expect(await node.push(address, { from: 'did:key:sender', sealed: {} })).toBe('unknown');
  });

  it('keeps a key for each address in a file the notification extension reads, and takes one back with its key first', async () => {
    const { node, client, dir } = await start();
    const file = join(dir, 'push.json');
    const onDisk = { read: () => (existsSync(file) ? readFileSync(file, 'utf8') : undefined), write: (text: string) => writeFileSync(file, text) };
    const host = filePushHost({ ...onDisk, ask: (act) => act(client, 'https://storage.example'), relay: () => 'https://storage.example', token: TOKEN });
    const lena = 'did:key:zLena' as const;
    const target = await host.make('group:room', lena);
    expect(target).toMatchObject({ relay: 'https://storage.example', key: expect.stringMatching(/^did:key:z/) });
    expect(await host.targetFor('group:room', lena)).toEqual(target);
    expect(await host.givenIn('group:room')).toEqual([lena]);
    const kept = JSON.parse(readFileSync(file, 'utf8')) as PushFile;
    // What the extension opens a notice with: the X25519 pair, 32 bytes each, and nothing else of the account.
    expect(kept.keys[target.address]).toMatchObject({ did: target.key });
    expect(Buffer.from(kept.keys[target.address].x, 'base64url')).toHaveLength(32);
    expect(Buffer.from(kept.keys[target.address].xp, 'base64url')).toHaveLength(32);
    expect(await node.push(target.address, { from: 'did:key:sender', sealed: {} })).toBe('sent');
    // The same phone again (the app started anew): what it gave stays.
    const again = filePushHost({ ...onDisk, ask: (act) => act(client, 'https://storage.example'), relay: () => 'https://storage.example', token: TOKEN });
    expect(again.device).toBe(host.device);
    expect(await again.targetFor('group:room', lena)).toEqual(target);
    await again.drop('group:room', lena);
    expect((JSON.parse(readFileSync(file, 'utf8')) as PushFile).keys).toEqual({});
    expect(await node.push(target.address, { from: 'did:key:sender', sealed: {} })).toBe('unknown');
  });

  it('gives the places new addresses when Apple gave the app a new token, and when the relay lost one', async () => {
    const { node, client, dir } = await start();
    const file = join(dir, 'push.json');
    const starts = (token: string) =>
      filePushHost({ read: () => (existsSync(file) ? readFileSync(file, 'utf8') : undefined), write: (text) => writeFileSync(file, text), ask: (act) => act(client, 'https://storage.example'), relay: () => 'https://storage.example', token });
    const lena = 'did:key:zLena' as const;
    const nic = 'did:key:zNic' as const;
    const first = starts(TOKEN);
    await first.ready!();
    const made = await first.makeAll!('group:room', [lena, nic]);
    expect(made.get(lena)!.address).not.toBe(made.get(nic)!.address);
    expect((await client.pushList()).sort()).toEqual([made.get(lena)!.address, made.get(nic)!.address].sort());

    // The same token at the next start: all of it stays.
    const same = starts(TOKEN);
    await same.ready!();
    expect(await same.targetFor('group:room', lena)).toEqual(made.get(lena));

    // The relay has one no more (Apple called it gone): that one is missing, the other stays.
    await client.pushDrop(made.get(nic)!.address);
    const lost = starts(TOKEN);
    await lost.ready!();
    expect(await lost.givenIn('group:room')).toEqual([lena]);

    // Another token: nothing given out before reaches the app, so nothing of it is kept, here or at the relay.
    const renewed = starts('cd'.repeat(32));
    await renewed.ready!();
    expect(await renewed.targetFor('group:room', lena)).toBeUndefined();
    expect(await client.pushList()).toEqual([]);
    expect(await node.push(made.get(lena)!.address, { from: 'did:key:sender', sealed: {} })).toBe('unknown');
    expect(renewed.device).toBe(first.device);
  });

  it("takes no phone app's registration without a key for Apple", async () => {
    const { client } = await start({ key: false });
    await expect(client.pushSubscribeApns(TOKEN)).rejects.toThrow(/no pushes to the phone app/);
  });
});
