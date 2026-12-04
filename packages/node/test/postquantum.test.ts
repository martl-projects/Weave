import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalKind, isHybridBox, KIND_KEM, KIND_REKEY } from '@weave/core';
import { duplexPair, PeerSession2 } from '@weave/net';
import { WeaveNode } from '../src/index.ts';
import { people } from './helpers/people.ts';

/*
 * Post-quantum, step 1 (docs/post-quantum.md): a node says the ML-KEM key of its encryption key once, in public. A
 * space's key goes out hybrid only, X25519 and ML-KEM together: every space gets a new one at once, and a member
 * whose Weave hasn't said an ML-KEM key gets no box until it has.
 */

const { person, nodes, home } = people('postquantum');
/** Someone on a Weave from before: it says no ML-KEM key (until the test has it say one, as an update would). */
const before = (name: string) => {
  const { node } = WeaveNode.create(name, home(), { kem: false });
  nodes.push(node);
  return node;
};

function link(a: WeaveNode, b: WeaveNode) {
  const [sa, sb] = duplexPair();
  const left = new PeerSession2(a.replica, sa, { access: a.sessionAccess() });
  const right = new PeerSession2(b.replica, sb, { access: b.sessionAccess() });
  return { hello: () => (left.announce(), right.announce()), close: () => (left.close(), right.close()) };
}
const settle = (ms = 1200) => new Promise((resolve) => setTimeout(resolve, ms));
/** The keys handed out in a node's spaces, oldest first: for which epoch, and to whom. */
const handouts = (node: WeaveNode) =>
  node.replica.events((e) => canonicalKind(e.kind) === KIND_REKEY).map((e) => {
    const body = e.body as { epoch: number; boxes: Record<string, unknown> };
    return { epoch: body.epoch, to: Object.keys(body.boxes).sort(), hybrid: Object.values(body.boxes).every(isHybridBox) };
  });
const texts = async (node: WeaveNode) => (await node.messages('Home')).map((m) => m.text);

describe("a space's keys, post-quantum", () => {
  it('says its ML-KEM key once', () => {
    const martl = person('martl');
    martl.announceKem();
    martl.announceKem();
    expect(martl.replica.events((e) => e.kind === KIND_KEM)).toHaveLength(1);
  });

  it('gives a space a new key at once, hybrid, to those who said their ML-KEM key; the others get it when they have', async () => {
    const [martl, kati, old] = [person('martl'), person('kati'), before('old')];
    await martl.createGroup('Home');
    await kati.joinSpace(await martl.invite('Home'));
    await old.joinSpace(await martl.invite('Home'));
    const links = [link(martl, kati), link(martl, old), link(kati, old)];
    const hello = () => links.forEach((l) => l.hello());
    try {
      await settle();
      expect((await martl.members('Home')).map((m) => m.name).sort()).toEqual(['kati', 'martl', 'old']);
      await martl.say({ space: 'Home', text: 'as it was' });
      await settle();
      expect(await texts(old)).toContain('as it was');

      // The space's key so far came with the invite links. Its first new key: hybrid, and not for the one from before.
      expect(await martl.reconcile()).toBeGreaterThan(0);
      const first = handouts(martl).at(-1)!;
      expect(first).toMatchObject({ hybrid: true, to: [martl.identity.author, kati.identity.author].sort() });
      await settle();
      hello();
      await settle();
      // Nobody makes another one: the newest key went out hybrid.
      expect(await kati.reconcile()).toBe(0);
      expect(await martl.reconcile()).toBe(0);

      await martl.say({ space: 'Home', text: 'under the new key' });
      await settle();
      expect(await texts(kati)).toContain('under the new key');
      expect(await texts(old)).not.toContain('under the new key');
      // Nor is what the one from before writes taken meanwhile: a peer that shows only an earlier key of a space is
      // behind in it, as someone removed would be, and gets its new keys and nothing else.
      await old.say({ space: 'Home', text: 'still here' });
      await settle();
      expect(await texts(martl)).not.toContain('still here');

      // Updated: it says its ML-KEM key, and someone who may hands it the key it missed, hybrid.
      old.announceKem();
      await settle();
      expect(await martl.reconcile()).toBeGreaterThan(0);
      expect(handouts(martl).at(-1)).toMatchObject({ epoch: first.epoch, hybrid: true, to: [old.identity.author] });
      // It takes the key, then says hello with it (over the network the swarm does this; here by hand).
      for (let round = 0; round < 2; round++) {
        await settle();
        hello();
      }
      await settle();
      expect(await texts(old)).toContain('under the new key');
      // And what it wrote meanwhile arrives.
      expect(await texts(martl)).toContain('still here');
      // No key of this space went out sealed with X25519 alone.
      expect(handouts(martl).every((h) => h.hybrid)).toBe(true);
    } finally {
      links.forEach((l) => l.close());
    }
  });

  it('leaves a notice under the key so far, which someone on a Weave from before still gets after the new key is out', async () => {
    const [martl, late] = [person('martl2'), before('late')];
    await martl.createGroup('Late');
    await late.joinSpace(await martl.invite('Late'));
    const first = link(martl, late);
    await settle();
    expect((await martl.members('Late')).map((m) => m.name).sort()).toEqual(['late', 'martl2']);
    first.close();

    // The new key is made while they aren't connected.
    expect(await martl.reconcile()).toBeGreaterThan(0);
    const notice = (JSON.parse(readFileSync(join(martl.home.dir, 'quantum-notices.json'), 'utf8')) as { notices: Record<string, string> }).notices;
    const id = Object.values(notice)[0];
    expect(id).toBeTruthy();
    await martl.say({ space: 'Late', text: 'under the new key' });
    // A Weave that knows hybrid keys doesn't show the notice.
    expect((await martl.messages('Late')).map((m) => m.text)).toEqual(['under the new key']);

    const again = link(martl, late);
    try {
      await settle();
      // Behind in the space now, it gets the notice (sealed with the key it holds) and nothing else of it.
      expect(late.replica.record2(id)).toBeDefined();
      expect(late.replica.events((e) => e.scope.startsWith('group:') && e.author === martl.identity.author).some((e) => e.id !== id && e.time > late.replica.record2(id)!.time && e.kind === 'weave.sealed')).toBe(false);
      // Written once.
      expect(await martl.reconcile()).toBe(0);
    } finally {
      again.close();
    }
  });
});
