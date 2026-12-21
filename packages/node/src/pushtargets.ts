import { boxTo, canonicalKind, currentEpoch, fileLine, KIND_ISSUE, KIND_MSG, KIND_POST, KIND_PROPOSAL, KIND_REPLY, managersOf, openBox, type Box, type Did, type Entry, type Inner, type Json, type SpaceState } from '@weave/core';
import type { Notice } from './backend.ts';
import type { StoredSpace } from './spacestore.ts';

/*
 * Pushes to a closed Weave Web or phone app (docs/web-push.md, docs/push-protocol.md). Each device with pushes on has
 * addresses and push keys of its own for every place it's in, and says them in that place as a `weave.push.target`:
 * one for everyone there (the place's own seal keeps it among its members), or, in a direct chat and in a large place,
 * one for each who may push, sealed to them. A place that goes quiet takes its addresses back. When one of them writes
 * there, their node seals a short notice to each target it can open and hands it to that target's relay (a storage
 * node), which sends it on with Web Push or through Apple.
 */

export const KIND_PUSH_TARGET = 'weave.push.target';

/** Where to push for one place: the relay (a storage node's address), the address there, and the key to seal to. */
export interface PushTarget {
  relay: string;
  address: string;
  key: Did;
}

/** What a sender seals to a target's key: the notification, in short (the service worker shows it). */
export interface PushNotice {
  title: string;
  text?: string;
  /** Where a tap leads: the place, as a notice says it. */
  open?: Notice['open'];
  /** Several from one place replace each other. */
  tag?: string;
}

/** Whom an address is for: one person, or everyone in the place. */
export type PushTo = Did | 'everyone';

/**
 * A device with pushes on: its own addresses and keys, for each place one for everyone there, or one for each who may
 * push there, made and taken back there. An address taken back has no key any more: what still comes to it isn't shown.
 */
export interface PushHost {
  /** This browser, among its person's (each says its targets apart). */
  device: string;
  /** The target this browser gave someone in a place, if any. */
  targetFor(space: string, to: PushTo): Promise<PushTarget | undefined>;
  /** Everyone this browser gave a target in a place. */
  givenIn(space: string): Promise<PushTo[]>;
  /** A new address and key for someone in a place. */
  make(space: string, to: PushTo): Promise<PushTarget>;
  /** Several in a place at once, where that is cheaper than one by one (a phone: one connection for all). */
  makeAll?(space: string, to: PushTo[]): Promise<Map<PushTo, PushTarget>>;
  /** Before the places are gone through: what was given before and is worth nothing any more is forgotten. */
  ready?(): Promise<void>;
  /** Take someone's address in a place back: the relay forgets it, the key goes. */
  drop(space: string, to: PushTo): Promise<void>;
}

/** Hand a sealed notice to a target's relay. */
export type PushSend = (target: PushTarget, message: { from: Did; sealed: Json }) => Promise<void>;

/** A rule from the notification settings (Unread's): who or where, and whether it notifies. */
interface Rule {
  who?: string;
  space?: string;
  board?: string;
  notify?: boolean;
}

export interface PushTargetsHost {
  me(): Did;
  places(): Array<{ space: StoredSpace; peer?: Did }>;
  state(space: StoredSpace): SpaceState;
  entries(space: StoredSpace): Entry[];
  publish(input: { kind: string; body: Json; space: string }): Promise<unknown>;
  encryptionKeyOf(person: Did): Did;
  tryOpen<T>(open: (me: { keys: { secretKey: Uint8Array; publicKey: Uint8Array } }) => T | undefined): T | undefined;
  nameOf(did: Did): string | undefined;
  spaceName(space: StoredSpace): string;
  rules(): Promise<Rule[]>;
  /** Whom I blocked or muted: they get no address of mine. */
  unwanted(): Set<Did>;
  /** The board something written belongs to, and whether a person may read it. */
  boardOf(space: StoredSpace, inner: Inner): string | undefined;
  mayRead(space: StoredSpace, board: string, person: Did): boolean;
  /** Whether a place has boards that not everyone in it may read. */
  limited(space: StoredSpace): boolean;
}

/** What a device says of itself in a place. */
interface Said {
  /** For everyone in the place. */
  target?: PushTarget;
  /** Or for each who may push, sealed to them. */
  boxes?: Record<string, Box>;
  /** Boards whose posts this person wants no pushes of. */
  quiet?: string[];
  off?: boolean;
}

/** By default (a computer): post it to the relay. */
export const postPush: PushSend = async (target, message) => {
  const relay = new URL(target.relay);
  if (relay.protocol !== 'https:' && !(relay.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(relay.hostname))) return;
  const res = await fetch(new URL(`/push/${encodeURIComponent(target.address)}`, relay), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message), signal: AbortSignal.timeout(10_000) });
  if (!res.ok && res.status !== 404) throw new Error(`${relay.host} didn't take the push: ${res.status}`);
};

const MAX_TEXT = 160;
/** How long after a round that failed the next one is. */
const RETRY_MS = 60_000;
/**
 * Up to this many members, what anyone in a place writes reaches everyone (martl, 15.12.2026). In a larger one each
 * message would be a push to each of thousands, sent by its writer's device: there everyone hears those who run it,
 * and those who run it hear everyone.
 */
export const EVERYONE_PUSHES = 100;
/** A person's devices in a place that get pushes: nobody makes others send to hundreds. */
const MAX_DEVICES = 10;
/** Pushes sent at once. */
const AT_ONCE = 8;

const isTarget = (t: unknown): t is PushTarget => {
  const target = t as PushTarget | undefined;
  return typeof target?.relay === 'string' && typeof target.address === 'string' && typeof target.key === 'string';
};

export class PushTargets {
  #host?: PushHost;
  #send: PushSend = postPush;
  #timer?: ReturnType<typeof setTimeout>;
  #running?: Promise<void>;
  #again = false;

  readonly h: PushTargetsHost;

  constructor(h: PushTargetsHost) {
    this.h = h;
  }

  /** A browser turning pushes on (a host) or off (none: every place's address taken back first). */
  async setHost(host: PushHost | undefined): Promise<void> {
    if (!host && this.#host) {
      const before = this.#host;
      await this.#settle();
      for (const { space } of this.h.places()) await this.#takeBack(before, space).catch(() => undefined);
    }
    this.#host = host;
    if (host) this.changed(0);
  }

  get on(): boolean {
    return !!this.#host;
  }

  /** How sealed notices leave this node (a browser: through its own storage node). */
  setSender(send: PushSend): void {
    this.#send = send;
  }

  /** Something changed (a place, its managers, a rule): look again, a moment later. */
  changed(delay = 3000): void {
    if (!this.#host) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.reconcile(), delay);
    this.#timer.unref?.();
  }

  async #settle(): Promise<void> {
    clearTimeout(this.#timer);
    await this.#running?.catch(() => undefined);
  }

  /** Every place's target as it should be: there and sealed to its managers now, or taken back. */
  reconcile(): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    this.#running = this.#reconcile()
      .catch((error: Error) => {
        console.warn('weave: push targets:', error.message);
        // The relay wasn't there, say: again in a while, or those places would stay without an address.
        this.changed(RETRY_MS);
      })
      .finally(() => {
        this.#running = undefined;
        if (this.#again) {
          this.#again = false;
          this.changed(500);
        }
      });
    return this.#running;
  }

  async #reconcile(): Promise<void> {
    const host = this.#host;
    if (!host) return;
    await host.ready?.();
    const rules = await this.h.rules().catch(() => [] as Rule[]);
    const unwanted = this.h.unwanted();
    let failed: Error | undefined;
    for (const { space, peer } of this.h.places()) {
      // A big account has many places: the node answers its screens between them.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (this.#host !== host) return;
      // One place that can't have its address now (its key isn't here yet, say) keeps none of the others from theirs.
      await this.#place(host, space, peer, rules, unwanted).catch((error: Error) => (failed ??= error));
    }
    if (failed) throw failed;
  }

  async #place(host: PushHost, space: StoredSpace, peer: Did | undefined, rules: Rule[], unwanted: Set<Did>): Promise<void> {
    const state = this.h.state(space);
    const to = this.#recipients(space, state, peer, unwanted);
    if (state.closed || !to.length || !notifies(rules, space.id, peer)) return this.#takeBack(host, space);
    const before = this.#said(space, host.device);
    const said = before?.body.off ? undefined : before?.body;
    // Whoever runs it no more: their address goes, and only theirs.
    for (const given of await host.givenIn(space.id)) if (!to.includes(given)) await host.drop(space.id, given);
    // The place has a new key since (someone left or was removed): the address they knew goes too, the new one is sealed
    // with the key they don't have.
    const moved = to[0] === 'everyone' && before?.epoch !== currentEpoch(space);
    if (moved && said?.target && (await host.targetFor(space.id, 'everyone'))?.address === said.target.address) await host.drop(space.id, 'everyone');
    const targets = new Map<PushTo, PushTarget>();
    const missing: PushTo[] = [];
    for (const one of to) {
      const kept = await host.targetFor(space.id, one);
      if (kept) targets.set(one, kept);
      else missing.push(one);
    }
    if (missing.length && host.makeAll) for (const [one, target] of await host.makeAll(space.id, missing)) targets.set(one, target);
    else for (const one of missing) targets.set(one, await host.make(space.id, one));
    const quiet = [...new Set(rules.filter((r) => r.board && !r.who && r.notify === false && (!r.space || r.space === space.id)).map((r) => r.board!))].sort();
    const everyone = targets.get('everyone');
    const sealedTo = Object.keys(said?.boxes ?? {});
    const same = everyone ? !moved && said?.target?.address === everyone.address : !missing.length && sealedTo.length === to.length && to.every((d) => sealedTo.includes(d));
    if (same && JSON.stringify(said?.quiet ?? []) === JSON.stringify(quiet)) return;
    const body: Record<string, Json> = { device: host.device, ...(quiet.length ? { quiet } : {}) };
    if (everyone) body.target = everyone as unknown as Json;
    else body.boxes = Object.fromEntries([...targets].map(([did, target]) => [did, boxTo(this.h.encryptionKeyOf(did as Did), target as unknown as Json) as unknown as Json]));
    await this.h.publish({ kind: KIND_PUSH_TARGET, body, space: space.id });
  }

  /**
   * Who may push here, never me: the other one in a direct chat, everyone elsewhere; in a large place everyone to those
   * who run it, and those who run it to everyone. Someone I blocked or muted: one address for each of the others.
   */
  #recipients(space: StoredSpace, state: SpaceState, peer: Did | undefined, unwanted: Set<Did>): PushTo[] {
    const me = this.h.me();
    if (space.kind === 'direct') return peer && !unwanted.has(peer) ? [peer] : [];
    const managers = managersOf(state);
    const all = state.members.size <= EVERYONE_PUSHES || managers.has(me);
    const others = [...state.members.keys()].filter((d) => d !== me && (all || managers.has(d)));
    const wanted = others.filter((d) => !unwanted.has(d)).sort();
    if (!all || !wanted.length) return wanted;
    if (wanted.length === others.length) return ['everyone'];
    return wanted.length <= EVERYONE_PUSHES ? wanted : wanted.filter((d) => managers.has(d));
  }

  /** What this device said last in a place, and the place's key it was sealed with. */
  #said(space: StoredSpace, device: string): { body: Said; epoch?: number } | undefined {
    const me = this.h.me();
    let last: { body: Said; epoch?: number } | undefined;
    for (const e of this.h.entries(space)) {
      if (e.kind !== KIND_PUSH_TARGET || e.event.author !== me) continue;
      const body = e.body as ({ device?: string } & Said) | null;
      if (body?.device === device) last = { body, epoch: (e.event.body as { epoch?: number } | null)?.epoch };
    }
    return last;
  }

  async #takeBack(host: PushHost, space: StoredSpace): Promise<void> {
    const said = this.#said(space, host.device)?.body;
    for (const to of await host.givenIn(space.id)) await host.drop(space.id, to);
    if (said && !said.off) await this.h.publish({ kind: KIND_PUSH_TARGET, body: { device: host.device, off: true }, space: space.id });
  }

  /** The targets in a place that I may push to: each device's latest, of those still in it, for everyone or sealed to me. */
  targetsIn(place: StoredSpace | string): Array<{ person: Did; target: PushTarget; quiet?: string[] }> {
    const space = typeof place === 'string' ? this.h.places().find((p) => p.space.id === place)?.space : place;
    if (!space) return [];
    const me = this.h.me();
    const latest = new Map<Did, Map<string, Said>>();
    for (const e of this.h.entries(space)) {
      if (e.kind !== KIND_PUSH_TARGET || e.event.author === me) continue;
      const body = e.body as ({ device?: string } & Said) | null;
      if (typeof body?.device !== 'string') continue;
      const devices = latest.get(e.event.author) ?? new Map<string, Said>();
      latest.set(e.event.author, devices);
      // The newest last.
      devices.delete(body.device);
      devices.set(body.device, body);
    }
    const members = space.kind === 'direct' ? undefined : this.h.state(space).members;
    const out: Array<{ person: Did; target: PushTarget; quiet?: string[] }> = [];
    for (const [person, devices] of latest) {
      if (members && !members.has(person)) continue;
      for (const { target: open, boxes, quiet, off } of [...devices.values()].filter((d) => !d.off).slice(-MAX_DEVICES)) {
        const box = !off && boxes?.[me];
        const target = open ?? (box ? this.h.tryOpen((r) => {
          try {
            return openBox(r.keys.secretKey, r.keys.publicKey, box) as unknown as PushTarget;
          } catch {
            return undefined;
          }
        }) : undefined);
        if (isTarget(target)) out.push({ person, target, ...(Array.isArray(quiet) ? { quiet } : {}) });
      }
    }
    return out;
  }

  /** I wrote something in a place: tell those there whose devices are away (those that gave me their address), if they may read it. */
  async said(space: StoredSpace, written: { id: string; kind: string; body: Json }): Promise<number> {
    const notice = this.#notice(space, written);
    let targets = notice ? this.targetsIn(space) : [];
    if (!notice || !targets.length) return 0;
    // A post in a board only some may read, or whose posts someone wants no pushes of.
    const limited = this.h.limited(space);
    if (limited || targets.some((t) => t.quiet?.length)) {
      const board = this.h.boardOf(space, { kind: canonicalKind(written.kind), body: written.body });
      if (board) targets = targets.filter((t) => !t.quiet?.includes(board) && (!limited || this.h.mayRead(space, board, t.person)));
    }
    const me = this.h.me();
    let sent = 0;
    const next = async (): Promise<void> => {
      for (let one = targets.shift(); one; one = targets.shift()) {
        const { person, target } = one;
        try {
          await this.#send(target, { from: me, sealed: boxTo(target.key, notice as unknown as Json) as unknown as Json });
          sent++;
        } catch (error) {
          console.warn(`weave: a push to ${this.h.nameOf(person) ?? person} didn't go out:`, (error as Error).message);
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
    return sent;
  }

  /** The notice of something I wrote: a message, a post, an issue, a proposal or a reply; nothing else notifies. */
  #notice(space: StoredSpace, { id, kind, body }: { id: string; kind: string; body: Json }): PushNotice | undefined {
    const b = (body && typeof body === 'object' ? body : {}) as { text?: string; title?: string; file?: { name?: string; type?: string }; channel?: string; post?: string; target?: string };
    const what = canonicalKind(kind);
    const starts = what === KIND_POST || what === KIND_ISSUE || what === KIND_PROPOSAL;
    if (!starts && what !== KIND_MSG && what !== KIND_REPLY) return undefined;
    const post = starts ? id : what === KIND_REPLY ? b.target : b.post;
    const raw = (starts ? b.title : b.text)?.trim() || (b.file?.name ? fileLine({ name: b.file.name, type: b.file.type }) : '');
    const text = raw.length > MAX_TEXT ? `${raw.slice(0, MAX_TEXT - 1)}…` : raw;
    const name = this.h.nameOf(this.h.me()) ?? 'Someone';
    const where = space.kind === 'direct' ? undefined : this.h.spaceName(space);
    return {
      title: where ? `${name} · ${where}` : name,
      ...(text ? { text } : {}),
      open: { space: { id: space.id, kind: space.kind, name: where ?? name }, ...(b.channel ? { channel: b.channel } : {}), ...(post ? { post } : {}) },
      tag: space.id,
    };
  }
}

/** Whether a place notifies, by the most specific rule (a person's for a direct chat, then the place's, then all). */
export function notifies(rules: Rule[], space: string, peer?: Did): boolean {
  let best: Rule | undefined;
  let score = -1;
  for (const rule of rules) {
    if (rule.board) continue;
    if (rule.who && (!peer || rule.who !== peer)) continue;
    if (rule.space && rule.space !== space) continue;
    const s = (rule.who ? 4 : 0) + (rule.space ? 2 : 0);
    if (s >= score) {
      best = rule;
      score = s;
    }
  }
  return !best || best.notify !== false;
}

