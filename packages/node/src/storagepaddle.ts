import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Did } from '@weave/core';
import { AllowanceStore } from './storageallowances.ts';

/*
 * Paying for more room on a storage node, through Paddle (Paddle Billing; Paddle is the seller, and does the taxes).
 *
 *   paddle.json        {secret?, token?, sandbox?, offers: {<price id>: {title?, storage?, accounts?}}}
 *                      secret   the notification destination's secret (pdl_ntfset_…): what Paddle signs its word with
 *                      token    the page's client-side token for Paddle.js; not secret
 *                      offers   what a subscription to a price gives, per unit
 *   paddle-seen.json   {<subscription>: occurred_at}   the last word taken about each (they may come out of order)
 *
 * A page opens Paddle's checkout with `customData: {weave_person: <did>}`; Paddle copies it to the subscription. Every
 * word about that subscription (POST /paddle, signed) is taken as how it stands now: what its items give, added up,
 * is the person's grant from that subscription, until its paid period ends and a few days more (a renewal's word
 * moves the day on; one that doesn't come lets the grant run out by itself). Whoever pays decides whom it is for:
 * naming someone else is a gift.
 *
 * Nothing here talks to Paddle: it only listens. The checkout is the page's, the prices are made in Paddle.
 */

/** What one unit of a price gives. */
export interface PaddleOffer {
  title?: string;
  storage?: number;
  accounts?: number;
}

export interface PaddleSettings {
  secret?: string;
  token?: string;
  sandbox?: true;
  offers: Record<string, PaddleOffer>;
}

/** Paddle signs with the time; older than this, a word is not taken (a replay). */
const TOLERANCE_MS = 5 * 60_000;
/** A paid period's end, and this much more: a renewal's payment may take a few tries. */
const GRACE_MS = 3 * 86_400_000;
const PERSON = /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/;
const PRICE = /^pri_[a-z0-9]+$/;

function writeJson(path: string, value: unknown): void {
  const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, path);
}

const readJson = <T>(path: string, none: T): T => (existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : none);
const settingsFile = (dir: string) => join(dir, 'paddle.json');
const seenFile = (dir: string) => join(dir, 'paddle-seen.json');

export const paddleIn = (dir: string): PaddleSettings => readJson<PaddleSettings>(settingsFile(dir), { offers: {} });

/**
 * Change how this node listens to Paddle: its secret, the page's token, sandbox or not; an offer for a price, or (with
 * `offer: null`) no longer.
 */
export function setPaddleIn(dir: string, change: { secret?: string; token?: string; sandbox?: boolean; price?: string; offer?: PaddleOffer | null }): PaddleSettings {
  mkdirSync(dir, { recursive: true });
  const now = paddleIn(dir);
  if (change.secret !== undefined) {
    if (!change.secret.startsWith('pdl_ntfset_')) throw new Error('the secret is the notification destination\'s (pdl_ntfset_…)');
    now.secret = change.secret;
  }
  if (change.token !== undefined) now.token = change.token;
  if (change.sandbox === true) now.sandbox = true;
  if (change.sandbox === false) delete now.sandbox;
  if (change.price !== undefined) {
    if (!PRICE.test(change.price)) throw new Error('a price is Paddle\'s id of it (pri_…)');
    if (change.offer === null) delete now.offers[change.price];
    else if (change.offer) {
      const { title, storage, accounts } = change.offer;
      if (storage !== undefined && (!Number.isSafeInteger(storage) || storage <= 0)) throw new Error('storage is a number of bytes above 0');
      if (accounts !== undefined && (!Number.isSafeInteger(accounts) || accounts <= 0)) throw new Error('accounts is a whole number above 0');
      if (storage === undefined && accounts === undefined) throw new Error('an offer gives storage, accounts, or both');
      now.offers[change.price] = { ...(title ? { title } : {}), ...(storage !== undefined ? { storage } : {}), ...(accounts !== undefined ? { accounts } : {}) };
    }
  }
  writeJson(settingsFile(dir), now);
  return now;
}

/** Is this body Paddle's, signed with the secret: `ts=<seconds>;h1=<hex>` over `<ts>:<body>` (HMAC-SHA256). */
function signed(secret: string, header: string, body: string, now: number): boolean {
  const parts = header.split(';').map((part) => part.split('='));
  const ts = parts.find(([name]) => name === 'ts')?.[1];
  if (!ts || !/^\d+$/.test(ts) || Math.abs(now - Number(ts) * 1000) > TOLERANCE_MS) return false;
  const want = createHmac('sha256', secret).update(`${ts}:${body}`).digest();
  // More than one while a secret is being changed: any of them will do.
  return parts.filter(([name]) => name === 'h1').some(([, hex]) => {
    const given = Buffer.from(hex ?? '', 'hex');
    return given.length === want.length && timingSafeEqual(given, want);
  });
}

type Item = { price?: { id?: unknown }; quantity?: unknown; status?: unknown };
type Subscription = { id?: unknown; status?: unknown; custom_data?: Record<string, unknown> | null; items?: Item[]; current_billing_period?: { ends_at?: unknown } | null; canceled_at?: unknown; paused_at?: unknown };

/**
 * Take Paddle's word (the body as it came, and its signature). `taken`: a person's grant changed. `ignored`: signed,
 * but nothing for this node (another kind of event, nobody named, an older word than one taken already). `unsigned`:
 * not Paddle's. `off`: this node has no secret, so it listens to nobody.
 */
export function takePaddle(dir: string, signature: string, body: string, now = Date.now()): 'taken' | 'ignored' | 'unsigned' | 'off' {
  const settings = paddleIn(dir);
  if (!settings.secret) return 'off';
  if (!signed(settings.secret, signature, body, now)) return 'unsigned';
  const event = JSON.parse(body) as { event_type?: unknown; occurred_at?: unknown; data?: Subscription };
  if (typeof event.event_type !== 'string' || !event.event_type.startsWith('subscription.') || !event.data) return 'ignored';
  const { id, status, custom_data, items, current_billing_period, canceled_at, paused_at } = event.data;
  const person = custom_data?.weave_person;
  if (typeof id !== 'string' || !/^sub_[a-z0-9]+$/.test(id) || typeof person !== 'string' || !PERSON.test(person)) return 'ignored';
  // Words come in any order, and twice: only one newer than the last taken counts.
  const at = typeof event.occurred_at === 'string' ? event.occurred_at : new Date(now).toISOString();
  const seen = readJson<Record<string, string>>(seenFile(dir), {});
  if (seen[id] && Date.parse(seen[id]) >= Date.parse(at)) return 'ignored';

  // What its items give, added up: so many units of each price that is an offer here.
  let storage = 0;
  let accounts = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const offer = typeof item.price?.id === 'string' ? settings.offers[item.price.id] : undefined;
    const units = Number.isInteger(item.quantity) && (item.quantity as number) > 0 ? (item.quantity as number) : 0;
    if (!offer || item.status === 'inactive') continue;
    storage += (offer.storage ?? 0) * units;
    accounts += (offer.accounts ?? 0) * units;
  }
  const day = (value: unknown): number | undefined => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : undefined);
  const paid = day(current_billing_period?.ends_at);
  // Running (or late with a payment): until the period it paid for ends, and the grace. Ended or paused: until what
  // was paid for ends, and no longer.
  const running = status === 'active' || status === 'trialing' || status === 'past_due';
  const until = running ? (paid ?? now) + GRACE_MS : (paid ?? day(canceled_at) ?? day(paused_at) ?? now);
  const grant = storage || accounts ? { ...(storage ? { storage } : {}), ...(accounts ? { accounts } : {}), until: new Date(until).toISOString() } : undefined;
  AllowanceStore.grantIn(dir, person as Did, grant, `paddle:${id}`);
  writeJson(seenFile(dir), { ...seen, [id]: at });
  return 'taken';
}
