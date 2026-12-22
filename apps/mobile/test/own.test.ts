import { spawn } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import createTestnet from 'hyperdht/testnet.js';
import { PlanStore, StorageNode, storageServer, swarmNetwork, WeaveNode, type StorageNetwork } from '@weave/node';
import { people } from '../../../packages/node/test/helpers/people.ts';
import { buildOwnWorker } from '../build-node.ts';

const { person } = people('own-worker');

/*
 * The phone app's worker with a node of its own (worklet/own.ts), packed and run on real Bare, spoken to as the screen
 * speaks to it: from no account to one, the node's calls and events, and the same account after the app starts again.
 * Its DHT is one nobody answers at, so it stays off the public one.
 */

const app = join(import.meta.dirname, '..');
const bare = (createRequire(join(app, 'package.json'))('bare-runtime') as () => string)();
if (process.platform !== 'win32') chmodSync(bare, 0o755);
const dir = mkdtempSync(join(tmpdir(), 'weave-own-worker-'));
let packed: string;

async function worker(home = dir, more: Record<string, unknown> = {}) {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const child = spawn(bare, [packed, String((server.address() as AddressInfo).port)], { stdio: ['ignore', 'inherit', 'inherit'] });
  const socket = await new Promise<Socket>((resolve) => server.once('connection', resolve));
  server.close();
  // Stopping the worker breaks the line off.
  socket.on('error', () => {});
  const said: Array<Record<string, unknown>> = [];
  const waiting = new Map<number, (message: Record<string, unknown>) => void>();
  let next = 1;
  let buffer = '';
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)) as Record<string, unknown>;
      buffer = buffer.slice(end + 1);
      if (typeof message.id === 'number') waiting.get(message.id)?.(message);
      else said.push(message);
    }
  });
  const write = (message: unknown) => socket.write(`${JSON.stringify(message)}\n`);
  write({ op: 'start', dir: home, bootstrap: [{ host: '127.0.0.1', port: 9 }], ...more });
  return {
    said,
    /** Something that gets no answer (Apple's token, say). */
    tell: write,
    ask: <T = unknown>(op: string, fields: Record<string, unknown> = {}) =>
      new Promise<T>((resolve, reject) => {
        const id = next++;
        waiting.set(id, (message) => (typeof message.error === 'string' ? reject(new Error(message.error)) : resolve(message.result as T)));
        write({ id, op, ...fields });
      }),
    stop: () =>
      new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill();
      }),
  };
}

describe("the phone app's worker with a node of its own, on Bare", () => {
  beforeAll(async () => {
    packed = await buildOwnWorker({ test: true });
  }, 120_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  it('makes an account, answers the screens, and has the account when the app starts again', async () => {
    let phone = await worker();
    expect(await phone.ask('state')).toEqual({ hasIdentity: false, connected: false });
    await expect(phone.ask('call', { method: 'whoami', args: [] })).rejects.toThrow(/no account yet/);
    await expect(phone.ask('call', { method: 'pairPhone', args: [] })).rejects.toThrow(/isn't on a phone/);

    const words = await phone.ask<string>('init', { name: 'Phone' });
    expect(words.trim().split(/\s+/)).toHaveLength(24);
    expect(await phone.ask('state')).toEqual({ hasIdentity: true, name: 'Phone', connected: true });
    await expect(phone.ask('init', { name: 'Again' })).rejects.toThrow(/has an account already/);
    expect(await phone.ask('call', { method: 'whoami', args: [] })).toMatchObject({ name: 'Phone' });
    expect(await phone.ask('call', { method: 'preferences', args: [] })).toEqual({});
    // No agent apps to add Weave to on a phone, whatever is on the computer the test runs on.
    expect(await phone.ask('call', { method: 'harnesses', args: [] })).toEqual({ offered: true, harnesses: [] });

    await phone.ask('call', { method: 'createGroup', args: ['Friends'] });
    await phone.ask('call', { method: 'say', args: [{ space: 'Friends', text: 'hello' }] });
    expect((await phone.ask<Array<{ text: string }>>('call', { method: 'messages', args: ['Friends'] })).map((m) => m.text)).toEqual(['hello']);
    // What the screens of a computer ask and a phone's own node can answer by itself (martl, 8.12.2026: these said "isn't on a phone").
    for (const method of ['shippedServices', 'setupPacks', 'mentions', 'lensKinds', 'gumroad', 'wallet', 'labels']) await expect(phone.ask('call', { method, args: [] }), method).resolves.toBeDefined();
    expect(await phone.ask('call', { method: 'serviceRequests', args: [{ space: 'Friends' }] })).toEqual([]);
    expect(await phone.ask('call', { method: 'setReach', args: [{ anyone: true }] })).toMatchObject({ anyone: true });
    // What happens on the node reaches the screen by itself.
    expect(phone.said.some((m) => (m.event as { kind?: string } | undefined)?.kind === 'weave.msg')).toBe(true);

    // A large file (a video) goes to the screen's players from the worker's local port: all of it, or the range asked for.
    const bytes = Buffer.from(Array.from({ length: 700_000 }, (_, i) => (i * 31 + (i >> 8)) & 255));
    const { id } = await phone.ask<{ id: string }>('call', { method: 'fileBegin', args: [{ size: bytes.length, type: 'video/mp4' }] });
    for (let at = 0; at < bytes.length; at += 500_000) await phone.ask('call', { method: 'fileAppend', args: [{ id, data: bytes.subarray(at, at + 500_000).toString('base64') }] });
    const file = await phone.ask<{ ref: string; size: number; type: string }>('call', { method: 'fileEnd', args: [{ id, name: 'film.mp4' }] });
    const [root, key] = file.ref.slice('wfile:'.length).split('.');
    const base = await phone.ask<string>('fileBase');
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/f\/$/);
    const address = `${base}${root}?k=${key}&s=${file.size}&t=${encodeURIComponent(file.type)}`;
    const whole = await fetch(address);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(Buffer.from(await whole.arrayBuffer()).equals(bytes)).toBe(true);
    const part = await fetch(address, { headers: { range: 'bytes=262000-600123' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 262000-600123/${bytes.length}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(262000, 600124))).toBe(true);
    expect((await fetch(address, { headers: { range: `bytes=${bytes.length}-` } })).status).toBe(416);
    // Without its key nothing of a file leaves the port.
    expect((await fetch(`${base}${root}?k=${'A'.repeat(43)}&s=${file.size}&t=video%2Fmp4`)).status).toBe(504);

    // A link to join that someone sent (https://…/j/<code>#…): the phone's node asks the link's storage node what it
    // is, over a WebSocket and by the address's origin, neither of which Bare has by itself.
    const store = mkdtempSync(join(tmpdir(), 'weave-own-storage-'));
    const network = (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} });
    const storage = await StorageNode.open({ dir: store, network });
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const page = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const served = storageServer(storage, { origins: [page] });
    await new Promise<void>((resolve) => served.listen(Number(new URL(page).port), '127.0.0.1', resolve));
    try {
      const martl = person('martl');
      await martl.createProject({ name: 'Pferderennen' });
      PlanStore.allowIn(store, martl.identity.did);
      const made = await martl.createOnboardLink({ project: 'Pferderennen', page, welcome: 'Komm rein' });
      const look = await phone.ask('call', { method: 'lookAtOnboardLink', args: [made.link] });
      expect(look).toMatchObject({ by: { name: 'martl' }, title: 'Pferderennen', welcome: 'Komm rein', mine: false, spaces: [{ name: 'Pferderennen', member: false }] });
      // Each time over a connection of its own: the storage node's first words are heard every time, also when they
      // come in with the answer that opens the connection.
      for (let i = 0; i < 12; i++) expect(await phone.ask('call', { method: 'lookAtOnboardLink', args: [made.link] })).toMatchObject({ title: 'Pferderennen' });
    } finally {
      served.closeAllConnections();
      served.close();
      await storage.close();
      rmSync(store, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    await phone.stop();

    phone = await worker();
    expect(await phone.ask('state')).toEqual({ hasIdentity: true, name: 'Phone', connected: true });
    expect((await phone.ask<Array<{ text: string }>>('call', { method: 'messages', args: ['Friends'] })).map((m) => m.text)).toEqual(['hello']);

    // Leaving the phone: nothing of the account is here any more, now and when the app starts again, and a new one can be made.
    await phone.ask('leave');
    expect(await phone.ask('state')).toEqual({ hasIdentity: false, connected: false });
    await expect(phone.ask('leave')).rejects.toThrow(/no account yet/);
    expect(readdirSync(join(dir, 'home'))).toEqual([]);
    await phone.stop();
    phone = await worker();
    expect(await phone.ask('state')).toEqual({ hasIdentity: false, connected: false });
    await phone.ask<string>('init', { name: 'Someone else' });
    expect(await phone.ask('state')).toMatchObject({ hasIdentity: true, name: 'Someone else' });
    expect(await phone.ask('call', { method: 'spaces', args: [] })).not.toContainEqual(expect.objectContaining({ name: 'Friends' }));
    await phone.stop();
  }, 120_000);

  it('takes an account from a computer with a link, as a browser does', async () => {
    const home = mkdtempSync(join(tmpdir(), 'weave-own-linked-'));
    const store = mkdtempSync(join(tmpdir(), 'weave-own-storage-'));
    const network = (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} });
    const storage = await StorageNode.open({ dir: store, network });
    // Its own address is the page it lets in: a free port, found first.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const served = storageServer(storage, { origins: [url] });
    await new Promise<void>((resolve) => served.listen(Number(new URL(url).port), '127.0.0.1', resolve));
    const phone = await worker(home);
    try {
      const lena = person('lena');
      await lena.createProject({ name: 'Garten' });
      for (let i = 0; i < 40; i++) await lena.say({ space: 'Garten', text: 'Beet ' + i + ' ' + 'x'.repeat(2000) });
      const linked = await lena.linkBrowser({ url, name: 'iphone' });
      const began = Date.now();
      await phone.ask('restore', { words: 'Scanned: ' + linked.link });
      console.log('the link was followed in ' + (Date.now() - began) + ' ms');
      expect(await phone.ask('state')).toEqual({ hasIdentity: true, name: 'lena', connected: true });
      // The screen heard how far it was: fetching, then taking, up to all of it.
      const heard = phone.said.flatMap((m) => (m.restoring ? [m.restoring as { stage: string; done?: number; total?: number }] : []));
      expect(heard[0]).toEqual({ stage: 'fetch' });
      expect(heard.at(-1)).toMatchObject({ stage: 'take', done: heard.at(-1)!.total });
      expect(heard.at(-1)!.total).toBeGreaterThan(40);
      expect((await phone.ask<Array<{ text: string }>>('call', { method: 'messages', args: ['Garten'] })).at(-1)?.text).toMatch(/^Beet 39 /);
      // The link opens once.
      await phone.ask('leave');
      await expect(phone.ask('restore', { words: linked.link })).rejects.toThrow(/opened already/);
    } finally {
      await phone.stop();
      served.closeAllConnections();
      served.close();
      await storage.close();
      for (const folder of [home, store]) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 120_000);

  it('syncs with a computer through a relay when it reaches nobody itself, as from a mobile network', async () => {
    const testnet = await createTestnet(3);
    const home = mkdtempSync(join(tmpdir(), 'weave-own-relayed-'));
    const store = mkdtempSync(join(tmpdir(), 'weave-own-relay-'));
    const pcDir = mkdtempSync(join(tmpdir(), 'weave-own-pc-'));
    // A storage node on the DHT that relays for anyone, and takes a link's handover.
    StorageNode.relayIn(store, { atOnce: 5, perAddress: 2 });
    const storage = await StorageNode.open({ dir: store, network: swarmNetwork({ bootstrap: testnet.bootstrap }) });
    const served = storageServer(storage, { origins: [] });
    await new Promise<void>((resolve) => served.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (served.address() as AddressInfo).port;
    // The computer, on the same DHT.
    const pc = WeaveNode.init('martl', pcDir);
    pc.config = { ...pc.config, bootstrap: testnet.bootstrap };
    // The phone's own DHT is one nobody answers at: it reaches no peer, as from a mobile network.
    const phone = await worker(home, { relay: url, relayAfterMs: 1500 });
    try {
      await pc.createProject({ name: 'Garten' });
      await pc.say({ space: 'Garten', text: 'im Paket' });
      await pc.goOnline();
      const linked = await pc.linkBrowser({ url, name: 'iphone' });
      await phone.ask('restore', { words: linked.link });
      // Said after the link was made: it comes over the relay, or not at all.
      await pc.say({ space: 'Garten', text: 'nach dem Link' });
      let texts: string[] = [];
      for (let i = 0; i < 300 && !texts.includes('nach dem Link'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        texts = (await phone.ask<Array<{ text: string }>>('call', { method: 'messages', args: ['Garten'] })).map((m) => m.text);
      }
      expect(texts).toContain('nach dem Link');
      expect((await phone.ask<{ peers: number }>('call', { method: 'status', args: [] })).peers).toBeGreaterThan(0);
      // A picture the computer has (as large as a photo): the phone gets it from there, through the relay.
      const photo = Buffer.from(Array.from({ length: 900_000 }, (_, i) => (i * 7 + (i >> 9)) & 255));
      const file = await pc.putFile({ data: photo.toString('base64'), name: 'photo.jpg', type: 'image/jpeg' });
      await pc.say({ space: 'Garten', text: 'ein Foto', file });
      const began = Date.now();
      const got = await phone.ask<{ data: string; type: string }>('call', { method: 'blob', args: [file.ref] });
      console.log('the photo came through the relay in ' + (Date.now() - began) + ' ms');
      expect(got.type).toBe('image/jpeg');
      expect(Buffer.from(got.data, 'base64').equals(photo)).toBe(true);
    } finally {
      await phone.stop();
      await pc.close().catch(() => {});
      served.closeAllConnections();
      served.close();
      await storage.close();
      await testnet.destroy();
      for (const folder of [home, store, pcDir]) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 180_000);

  it('takes an account at the storage node for its pushes, and what someone else writes in a group reaches it through Apple', async () => {
    const testnet = await createTestnet(3);
    const folders = ['home', 'shared', 'store', 'pc', 'kati'].map((name) => mkdtempSync(join(tmpdir(), `weave-own-push-${name}-`)));
    const [home, shared, store, pcDir, katiDir] = folders;
    const network = (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} });
    // Apple, as far as the storage node knows: it keeps what it gets.
    const apple: Array<{ path: string; body: { to: string; sealed: { epk: string; nonce: string; ct: string } } }> = [];
    const team = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const apns = { key: team.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, keyId: 'KEY1234567', teamId: 'TEAM123456', topic: 'app.weave.chat' };
    const apnsPost = async (_host: string, path: string, _headers: Record<string, string>, body: Buffer) => (apple.push({ path, body: JSON.parse(body.toString('utf8')) }), { status: 200, body: '' });
    // As Weave Web's storage node is: anyone makes links, within their allowance. The phone's account is one of its own.
    PlanStore.allowIn(store, '*');
    const storage = await StorageNode.open({ dir: store, network, push: { subject: 'https://web.example', apns, apnsPost } });
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const served = storageServer(storage, { origins: [url] });
    await new Promise<void>((resolve) => served.listen(Number(new URL(url).port), '127.0.0.1', resolve));
    const pc = WeaveNode.init('martl', pcDir);
    const kati = WeaveNode.init('Kati', katiDir);
    for (const node of [pc, kati]) node.config = { ...node.config, bootstrap: testnet.bootstrap };
    const start = { bootstrap: testnet.bootstrap, storage: url, shared };
    let phone = await worker(home, start);
    const file = join(shared, 'push.json');
    type Kept = { places: Record<string, Record<string, string>>; keys: Record<string, { x: string; xp: string }> };
    const kept = (): Kept => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Kept) : { places: {}, keys: {} });
    const until = async (there: () => unknown, what: string) => {
      for (let i = 0; i < 300; i++) {
        if (await there()) return;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error(what);
    };
    /** As the notification extension opens it (apps/ios-chat/Notify/Box.swift): the pair of the address, and the cipher. */
    const open = (push: (typeof apple)[number]): unknown => {
      const { x, xp } = kept().keys[push.body.to];
      const [epk, nonce, ct] = [push.body.sealed.epk, push.body.sealed.nonce, push.body.sealed.ct].map((v) => Buffer.from(v, 'base64url'));
      const privateKey = createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: x, x: xp }, format: 'jwk' });
      const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: epk.toString('base64url') }, format: 'jwk' });
      const key = createHash('sha256').update('weave/box-key/v1').update(diffieHellman({ privateKey, publicKey })).update(epk).update(Buffer.from(xp, 'base64url')).digest();
      return JSON.parse(Buffer.from(xchacha20poly1305(key, nonce, Buffer.from('weave/box/v1')).decrypt(ct)).toString('utf8'));
    };
    try {
      const group = await pc.createGroup('Familie');
      await pc.goOnline();
      await kati.goOnline();
      await kati.joinSpace(await pc.invite('Familie'));
      await until(async () => (await pc.members('Familie')).length === 2, "Kati didn't come into the group");
      await phone.ask('restore', { words: (await pc.linkBrowser({ url, name: 'iphone' })).link });
      // No token from Apple yet: no account at the storage node, and no address.
      expect(await phone.ask('call', { method: 'heldAt', args: [] })).toBeNull();
      phone.tell({ op: 'push', token: 'ab'.repeat(32), sandbox: true });
      await until(() => kept().places[group.id]?.everyone, 'the phone made no address for the group');
      expect(await phone.ask('call', { method: 'heldAt', args: [] })).toMatchObject({ storage: url });
      await until(() => kati.pushTargets.targetsIn(group.id).length, "the phone's address didn't reach Kati");
      await kati.say({ space: 'Familie', text: 'Wer kommt zum Essen?' });
      await until(() => apple.length, 'nothing went to Apple');
      expect(apple[0].path).toBe(`/3/device/${'ab'.repeat(32)}`);
      expect(open(apple[0])).toMatchObject({ title: 'Kati · Familie', text: 'Wer kommt zum Essen?', tag: group.id, open: { space: { id: group.id, kind: 'group' } } });

      // The app starts again with a new token from Apple: new addresses, and the next message goes there.
      const before = kept().places[group.id].everyone;
      await phone.stop();
      phone = await worker(home, start);
      phone.tell({ op: 'push', token: 'cd'.repeat(32), sandbox: true });
      await until(() => kept().places[group.id]?.everyone && kept().places[group.id].everyone !== before, 'the new token got no address');
      const now = kept().places[group.id].everyone;
      await until(() => kati.pushTargets.targetsIn(group.id).some((t) => t.target.address === now), "the new address didn't reach Kati");
      await kati.say({ space: 'Familie', text: 'Es gibt Lasagne' });
      await until(() => apple.length > 1, 'nothing went to Apple after the new token');
      expect(apple[1].path).toBe(`/3/device/${'cd'.repeat(32)}`);
      expect(open(apple[1])).toMatchObject({ text: 'Es gibt Lasagne' });

      // Turned off in iOS's settings while the app was closed: taken back, though this start never had a token.
      await phone.stop();
      phone = await worker(home, start);
      phone.tell({ op: 'push', sandbox: true });
      await until(() => !Object.keys(kept().keys).length, 'the addresses were not taken back');
      await until(() => !kati.pushTargets.targetsIn(group.id).length, "Kati wasn't told that the address is gone");
    } finally {
      await phone.stop();
      await pc.close().catch(() => {});
      await kati.close().catch(() => {});
      served.closeAllConnections();
      served.close();
      await storage.close();
      await testnet.destroy();
      for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 240_000);

  it('syncs with a computer it reaches directly, both ways', async () => {
    const testnet = await createTestnet(3);
    const home = mkdtempSync(join(tmpdir(), 'weave-own-direct-'));
    const store = mkdtempSync(join(tmpdir(), 'weave-own-direct-storage-'));
    const pcDir = mkdtempSync(join(tmpdir(), 'weave-own-direct-pc-'));
    // The storage node only takes the link's handover.
    const network = (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} });
    const storage = await StorageNode.open({ dir: store, network });
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const served = storageServer(storage, { origins: [url] });
    await new Promise<void>((resolve) => served.listen(Number(new URL(url).port), '127.0.0.1', resolve));
    const pc = WeaveNode.init('martl', pcDir);
    pc.config = { ...pc.config, bootstrap: testnet.bootstrap };
    const phone = await worker(home, { bootstrap: testnet.bootstrap });
    try {
      await pc.createGroup('Familie');
      await pc.say({ space: 'Familie', text: 'im Paket' });
      await pc.goOnline();
      const linked = await pc.linkBrowser({ url, name: 'iphone' });
      await phone.ask('restore', { words: linked.link });
      await phone.ask('call', { method: 'say', args: [{ space: 'Familie', text: 'vom Telefon' }] });
      let texts: string[] = [];
      for (let i = 0; i < 300 && !texts.includes('vom Telefon'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        texts = (await pc.messages('Familie')).map((m) => m.text);
      }
      expect(texts).toContain('vom Telefon');
      await pc.say({ space: 'Familie', text: 'vom Computer' });
      for (let i = 0; i < 300 && !texts.includes('vom Computer'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        texts = (await phone.ask<Array<{ text: string }>>('call', { method: 'messages', args: ['Familie'] })).map((m) => m.text);
      }
      expect(texts).toContain('vom Computer');
    } finally {
      await phone.stop();
      await pc.close().catch(() => {});
      served.closeAllConnections();
      served.close();
      await storage.close();
      await testnet.destroy();
      for (const folder of [home, store, pcDir]) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 180_000);
});
