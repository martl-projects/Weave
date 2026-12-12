import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createIdentity } from '@weave/core';
import { AllowanceStore, FREE_ACCOUNTS, setPaddleIn, StorageNode, storageServer, type StorageNetwork } from '../src/index.ts';

/*
 * Paying for more room through Paddle: its signed word about a subscription (POST /paddle) gives the person it names
 * what the subscription's prices give, until the paid period ends. Over real HTTP, signed as Paddle signs.
 */

const dirs: string[] = [];
const servers: Server[] = [];
const nodes: StorageNode[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  for (const node of nodes.splice(0)) await node.close();
});
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));

const SECRET = 'pdl_ntfset_test';
const GB = 1024 ** 3;
const DAY = 86_400_000;

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'weave-paddle-'));
  dirs.push(dir);
  const network = (): StorageNetwork => ({ join: async () => {}, leave: async () => {}, announce: () => {}, destroy: async () => {} });
  const node = await StorageNode.open({ dir, network });
  nodes.push(node);
  const server = storageServer(node, { origins: ['https://web.example'] });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const http = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** Paddle's word, signed with `secret` at `at`. */
  const say = (event: unknown, secret = SECRET, at = Date.now()) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(at / 1000);
    return fetch(`${http}/paddle`, { method: 'POST', headers: { 'content-type': 'application/json', 'paddle-signature': `ts=${ts};h1=${createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex')}` }, body });
  };
  return { node, dir, http, say };
}

const subscription = (person: string, change: Record<string, unknown> = {}, occurred = new Date().toISOString(), type = 'subscription.updated') => ({
  event_id: 'evt_1',
  event_type: type,
  occurred_at: occurred,
  data: {
    id: 'sub_01abc',
    status: 'active',
    custom_data: { weave_person: person },
    items: [
      { price: { id: 'pri_storage' }, quantity: 2, status: 'active' },
      { price: { id: 'pri_links' }, quantity: 1, status: 'active' },
      { price: { id: 'pri_unknown' }, quantity: 9, status: 'active' },
    ],
    current_billing_period: { starts_at: new Date().toISOString(), ends_at: new Date(Date.now() + 30 * DAY).toISOString() },
    ...change,
  },
});

describe('paying through Paddle', { timeout: 60_000 }, () => {
  it('listens to nobody without a secret, and only to what the secret signed', async () => {
    const { node, dir, say } = await start();
    const lena = createIdentity();
    expect((await say(subscription(lena.did))).status).toBe(404);
    setPaddleIn(dir, { secret: SECRET });
    setPaddleIn(dir, { price: 'pri_storage', offer: { storage: 10 * GB } });
    expect((await say(subscription(lena.did), 'pdl_ntfset_other')).status).toBe(401);
    // Signed long ago: a replay.
    expect((await say(subscription(lena.did), SECRET, Date.now() - 3600_000)).status).toBe(401);
    expect(node.allowances.of(lena.did)).toEqual({ accounts: FREE_ACCOUNTS, made: 0 });
    expect(() => setPaddleIn(dir, { secret: 'something else' })).toThrow(/pdl_ntfset_/);
  });

  it('gives the person a subscription names what its prices give, until the paid period ends', async () => {
    const { node, dir, http, say } = await start();
    const lena = createIdentity();
    setPaddleIn(dir, { secret: SECRET, token: 'test_abc', sandbox: true });
    setPaddleIn(dir, { price: 'pri_storage', offer: { title: '10 GB', storage: 10 * GB } });
    setPaddleIn(dir, { price: 'pri_links', offer: { title: '500 people', accounts: 500 } });

    // What a page may offer: the prices and its token, never the secret.
    const offers = (await (await fetch(`${http}/offers`)).json()) as Record<string, unknown>;
    expect(offers).toEqual({ token: 'test_abc', sandbox: true, offers: { pri_storage: { title: '10 GB', storage: 10 * GB }, pri_links: { title: '500 people', accounts: 500 } } });

    // The page where it is bought: a page of its own, which no other may frame, with Paddle's script from Paddle only.
    const page = await fetch(`${http}/buy`);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    const html = await page.text();
    expect(html).toContain('weave_person');
    expect(html.match(/https:\/\/[a-z.]+\//g)).toEqual(['https://cdn.paddle.com/']);

    // Two units of storage and one of links; a price that is no offer here gives nothing.
    expect((await say(subscription(lena.did), SECRET)).status).toBe(200);
    const now = node.allowances.of(lena.did);
    expect(now).toMatchObject({ storage: 20 * GB, accounts: 500 });
    // Until the period ends, and a few days more for a renewal's payment.
    expect(Date.parse(now.until!)).toBeGreaterThan(Date.now() + 32 * DAY);
    expect(Date.parse(now.until!)).toBeLessThan(Date.now() + 34 * DAY);

    // An older word that comes late changes nothing.
    const before = new Date(Date.now() - 60_000).toISOString();
    expect((await say(subscription(lena.did, { items: [] }, before))).status).toBe(200);
    expect(node.allowances.of(lena.did)).toMatchObject({ storage: 20 * GB, accounts: 500 });

    // Canceled: what was paid for stays until the period ends, without the grace.
    const later = new Date(Date.now() + 1000).toISOString();
    expect((await say(subscription(lena.did, { status: 'canceled', canceled_at: later }, later, 'subscription.canceled'))).status).toBe(200);
    const ending = node.allowances.of(lena.did);
    expect(ending).toMatchObject({ storage: 20 * GB, accounts: 500 });
    expect(Date.parse(ending.until!)).toBeLessThan(Date.now() + 31 * DAY);
    // And then it is the free allowance again.
    expect(node.allowances.of(lena.did, Date.now() + 31 * DAY)).toEqual({ accounts: FREE_ACCOUNTS, made: 0 });

    // The operator's own grant stands beside a subscription's.
    AllowanceStore.grantIn(dir, lena.did, { accounts: 50 });
    expect(node.allowances.of(lena.did)).toMatchObject({ storage: 20 * GB, accounts: 550 });
  });

  it('takes nothing from a word that names nobody, or is about something else', async () => {
    const { dir, say } = await start();
    setPaddleIn(dir, { secret: SECRET, price: 'pri_storage', offer: { storage: 10 * GB } });
    expect((await say(subscription('someone'))).status).toBe(200);
    expect((await say({ event_type: 'transaction.completed', data: { id: 'txn_1' } })).status).toBe(200);
    expect((await say(subscription(createIdentity().did, { custom_data: null }))).status).toBe(200);
    expect(AllowanceStore.grantsIn(dir)).toEqual({});
  });
});
