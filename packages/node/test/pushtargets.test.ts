import { didFromPublicKey, generateKeyPair, openBox, type Box, type Did, type Json } from '@weave/core';
import { describe, expect, it } from 'vitest';
import { KIND_PUSH_TARGET, notifies, PushTargets, type PushHost, type PushNotice, type PushTarget, type PushTo } from '../src/index.ts';
import { people, sync } from './helpers/people.ts';

const { person } = people('pushtargets');

/** A browser with pushes on, as the node sees it: an address and a key per place and per one who may push there. */
function browser(device: string) {
  const targets = new Map<string, PushTarget>();
  const keys = new Map<string, { secretKey: Uint8Array; publicKey: Uint8Array }>();
  let n = 0;
  const dropped: string[] = [];
  const host: PushHost = {
    device,
    targetFor: async (space, to) => targets.get(`${space} ${to}`),
    givenIn: async (space) => [...targets.keys()].filter((k) => k.startsWith(`${space} `)).map((k) => k.split(' ')[1] as PushTo),
    make: async (space, to) => {
      const pair = generateKeyPair();
      const target = { relay: 'https://storage.example', address: `${device}-${++n}`, key: didFromPublicKey(pair.publicKey) };
      targets.set(`${space} ${to}`, target);
      keys.set(target.address, pair);
      return target;
    },
    drop: async (space, to) => {
      const t = targets.get(`${space} ${to}`);
      if (t) dropped.push(t.address);
      targets.delete(`${space} ${to}`);
    },
  };
  const at = (space: string, to: { identity: { author: Did } } | 'everyone') => targets.get(`${space} ${to === 'everyone' ? to : to.identity.author}`);
  const open = (address: string, sealed: Json) => {
    const pair = keys.get(address)!;
    return openBox(pair.secretKey, pair.publicKey, sealed as unknown as Box) as unknown as PushNotice;
  };
  return { host, targets, dropped, open, at };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

describe('pushes to a closed browser (docs/web-push.md, stage 3)', () => {
  it('in a project what anyone writes reaches everyone, and whoever leaves loses the address', async () => {
    const martl = person('martl');
    const lena = person('Lena');
    const nic = person('Nic');
    const everybody = [martl, lena, nic];
    const syncAll = () => { for (let i = 0; i < 2; i++) for (const a of everybody) for (const b of everybody) if (a !== b) sync(a, b); };
    const studio = await martl.createProject({ name: 'Studio' });
    await lena.joinSpace(await martl.invite('Studio'));
    await nic.joinSpace(await martl.invite('Studio'));
    syncAll();
    await martl.setEdge({ edge: 'follow', who: lena.identity.author, on: true });
    await lena.setEdge({ edge: 'follow', who: martl.identity.author, on: true });
    syncAll();
    const chat = await lena.openChat(martl.identity.author);
    syncAll();

    // Lena's phone: one address for everyone in Studio, one for martl in their chat.
    const phone = browser('phone');
    await lena.pushTargets.setHost(phone.host);
    await lena.pushTargets.reconcile();
    const first = phone.at(studio.id, 'everyone')!.address;
    expect(phone.at(studio.id, martl)).toBeUndefined();
    expect(phone.at(chat.id, martl)).toBeDefined();
    expect(phone.at(chat.id, 'everyone')).toBeUndefined();
    // Nothing new to say a second time.
    const said = async () => (await lena.feed({ kinds: [KIND_PUSH_TARGET], limit: 0 })).length;
    const before = await said();
    await lena.pushTargets.reconcile();
    expect(await said()).toBe(before);
    syncAll();

    const sent: Array<{ target: PushTarget; from: Did; sealed: Json }> = [];
    for (const n of [martl, nic]) n.pushTargets.setSender(async (target, message) => void sent.push({ target, ...message }));
    const told = async () => {
      await settle();
      return sent.splice(0).map((s) => ({ from: s.from, ...phone.open(s.target.address, s.sealed) }));
    };
    await martl.say({ space: chat.id, text: 'are you coming tonight?' });
    expect(await told()).toMatchObject([{ title: 'martl', text: 'are you coming tonight?', open: { space: { id: chat.id, kind: 'direct' } }, tag: chat.id }]);
    await martl.say({ space: studio.id, text: 'release is out' });
    expect(await told()).toMatchObject([{ title: 'martl · Studio', text: 'release is out', open: { space: { id: studio.id, kind: 'project' } } }]);
    // Nic runs nothing here: a member like her.
    await nic.say({ space: studio.id, text: 'nice' });
    expect(await told()).toMatchObject([{ from: nic.identity.author, title: 'Nic · Studio', text: 'nice' }]);
    // Posts, and what is said under them.
    const post = await nic.submit({ space: studio.id, board: 'ideas', title: 'Dark mode' });
    expect(await told()).toMatchObject([{ title: 'Nic · Studio', text: 'Dark mode', open: { post: post.id } }]);
    // A vote or a reaction tells nobody.
    await nic.upvote({ target: post.id, value: 1 });
    expect(await told()).toEqual([]);

    // A board only some may read: what is written there goes to nobody else's phone.
    await martl.setBoardAccess({ project: studio.id, board: 'ideas', read: [], write: [] });
    syncAll();
    await martl.submit({ space: studio.id, board: 'ideas', title: 'For maintainers only' });
    expect(await told()).toEqual([]);

    // Nic is removed: the address he knew goes, and the new one is sealed with a key he hasn't.
    await martl.removeMember(studio.id, nic.identity.author);
    for (let i = 0; i < 3; i++) { await martl.reconcile(); syncAll(); }
    await lena.pushTargets.reconcile();
    syncAll();
    const second = phone.at(studio.id, 'everyone')!.address;
    expect(second).not.toBe(first);
    expect(phone.dropped).toContain(first);
    expect(martl.pushTargets.targetsIn(studio.id).map((x) => x.target.address)).toEqual([second]);
    expect(nic.pushTargets.targetsIn(studio.id).map((x) => x.target.address)).not.toContain(second);

    // Pushes off: every address goes back.
    await lena.pushTargets.setHost(undefined);
    expect(phone.targets.size).toBe(0);
    syncAll();
    expect(martl.pushTargets.targetsIn(studio.id)).toEqual([]);
  });

  it('whom I blocked gets no address: then each of the others has one of their own', async () => {
    const martl = person('martl');
    const lena = person('Lena');
    const nic = person('Nic');
    const everybody = [martl, lena, nic];
    const syncAll = () => { for (let i = 0; i < 2; i++) for (const a of everybody) for (const b of everybody) if (a !== b) sync(a, b); };
    const family = await martl.createGroup('Family');
    await lena.joinSpace(await martl.invite('Family'));
    await nic.joinSpace(await martl.invite('Family'));
    syncAll();
    const phone = browser('phone');
    await lena.pushTargets.setHost(phone.host);
    await lena.pushTargets.reconcile();
    const open = phone.at(family.id, 'everyone')!.address;
    await lena.setEdge({ edge: 'block', who: nic.identity.author, on: true });
    await lena.pushTargets.reconcile();
    syncAll();
    expect(phone.dropped).toContain(open);
    expect(phone.at(family.id, nic)).toBeUndefined();
    expect(martl.pushTargets.targetsIn(family.id).map((x) => x.target.address)).toEqual([phone.at(family.id, martl)!.address]);
    expect(nic.pushTargets.targetsIn(family.id)).toEqual([]);
  });

  it('in a large place everyone hears those who run it, and those who run it hear everyone', async () => {
    const people = Array.from({ length: 150 }, () => didFromPublicKey(generateKeyPair().publicKey));
    const [founder, member] = people;
    const space = { id: 'S', kind: 'project', name: 'Product', keys: { 0: 'k' } } as never;
    const said = async (me: Did, rules: unknown[] = []) => {
      const published: Json[] = [];
      const targets = new PushTargets({
        me: () => me, places: () => [{ space }], entries: () => [], nameOf: () => 'x', spaceName: () => 'Product', encryptionKeyOf: (d) => d, tryOpen: () => undefined,
        state: () => ({ founder, maintainers: new Set([founder]), members: new Map(people.map((did) => [did, { did }])) }) as never,
        publish: async (input) => void published.push(input.body), rules: async () => rules as never, unwanted: () => new Set(), boardOf: () => undefined, mayRead: () => true, limited: () => false,
      });
      await targets.setHost(browser('phone').host);
      await targets.reconcile();
      await targets.setHost(undefined);
      return published[0] as { target?: Json; boxes?: Record<string, Json>; quiet?: string[] };
    };
    expect(Object.keys((await said(member)).boxes!)).toEqual([founder]);
    expect((await said(member)).target).toBeUndefined();
    expect((await said(founder)).target).toBeDefined();
    // Boards whose posts this person wants no pushes of, for those who send.
    expect((await said(founder, [{ space: 'S', board: 'ideas', notify: false }, { space: 'T', board: 'bugs', notify: false }])).quiet).toEqual(['ideas']);
  });

  it('a quiet place or person has no address (the most specific rule wins)', () => {
    const peer = 'did:key:zPeer' as Did;
    expect(notifies([], 'S')).toBe(true);
    expect(notifies([{ space: 'S', notify: false }], 'S')).toBe(false);
    expect(notifies([{ space: 'S', notify: false }], 'T')).toBe(true);
    expect(notifies([{ notify: false }, { space: 'S', notify: true }], 'S')).toBe(true);
    expect(notifies([{ who: peer, notify: false }], 'D', peer)).toBe(false);
    expect(notifies([{ who: peer, notify: false }], 'S')).toBe(true);
    expect(notifies([{ space: 'S', board: 'ideas', notify: false }], 'S')).toBe(true);
  });
});
