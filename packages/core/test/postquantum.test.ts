import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { announceKem, b64u, boardKeyFor, boxTo, createIdentity, didFromPublicKey, gift, isHybridBox, KEM_PUBLIC_BYTES, kemKeyOf, kemKeys, learnKem, newSpace, openBox, rekey, weakBoardKeys, type Box, type Entry } from '../src/index.ts';

/*
 * Post-quantum, step 1 (docs/post-quantum.md): a box to someone whose ML-KEM-768 key is known is hybrid. Its key
 * needs the X25519 secret and the ML-KEM secret both, so whoever breaks the curve alone opens nothing.
 */

describe('hybrid boxes', () => {
  it('seals with X25519 and ML-KEM together once the recipient said its KEM key, and as before until then', () => {
    const me = createIdentity();
    const before = boxTo(me.did, { key: 'k1' });
    expect(before.v).toBeUndefined();
    expect(before.kct).toBeUndefined();
    expect(openBox(me.keys.secretKey, me.keys.publicKey, before)).toEqual({ key: 'k1' });

    expect(kemKeyOf(me.did)).toBeUndefined();
    expect(learnKem(announceKem(me.keys))).toBe(true);
    expect(kemKeyOf(me.did)?.length).toBe(KEM_PUBLIC_BYTES);
    const after = boxTo(me.did, { key: 'k2' });
    expect(after.v).toBe(2);
    expect(b64u.decode(after.kct as string).length).toBe(1088);
    expect(openBox(me.keys.secretKey, me.keys.publicKey, after)).toEqual({ key: 'k2' });
    // A box from before still opens: readers take both.
    expect(openBox(me.keys.secretKey, me.keys.publicKey, before)).toEqual({ key: 'k1' });
    // And one may still seal the old way, to a recipient known to read nothing else.
    expect(boxTo(me.did, { key: 'k3' }, { kem: false }).v).toBeUndefined();
  });

  it('opens a hybrid box only with both secrets, and never as a box of the old kind', () => {
    const me = createIdentity();
    const other = createIdentity();
    const box = boxTo(me.did, { key: 'k' }, { kem: kemKeys(me.keys.secretKey).publicKey });
    expect(() => openBox(other.keys.secretKey, other.keys.publicKey, box)).toThrow();
    // The X25519 half alone: stripped of what makes it hybrid, it is not the box that was sealed.
    const { v: _v, kct: _kct, ...stripped } = box;
    expect(() => openBox(me.keys.secretKey, me.keys.publicKey, stripped as Box)).toThrow();
    // Another KEM ciphertext (ML-KEM answers with a secret of its own, never an error): the box stays shut.
    const elsewhere = boxTo(me.did, { key: 'x' }, { kem: kemKeys(me.keys.secretKey).publicKey });
    expect(() => openBox(me.keys.secretKey, me.keys.publicKey, { ...box, kct: elsewhere.kct })).toThrow();
    // Sealed to a KEM key that isn't the recipient's: the recipient can't open it.
    const wrong = boxTo(me.did, { key: 'k' }, { kem: kemKeys(other.keys.secretKey).publicKey });
    expect(() => openBox(me.keys.secretKey, me.keys.publicKey, wrong)).toThrow();
    // A kind this Weave doesn't know is refused, not tried as an older one.
    expect(() => openBox(me.keys.secretKey, me.keys.publicKey, { ...box, v: 3 })).toThrow(/does not know/);
  });

  it("takes a key's KEM key only on that key's word, and keeps to the first", () => {
    const me = createIdentity();
    const other = createIdentity();
    const mine = announceKem(me.keys);
    // Someone else's KEM key under my name, signed by them; a changed key; one of the wrong length.
    expect(learnKem({ ...announceKem(other.keys), key: me.did })).toBe(false);
    expect(learnKem({ ...mine, kem: announceKem(other.keys).kem })).toBe(false);
    expect(learnKem({ ...mine, kem: b64u.encode(new Uint8Array(32)) })).toBe(false);
    expect(learnKem(null)).toBe(false);
    expect(kemKeyOf(me.did)).toBeUndefined();
    expect(learnKem(mine)).toBe(true);
    expect(b64u.encode(kemKeyOf(me.did)!)).toBe(mine.kem);
    // The KEM key comes from the key's seed: the same on every device that holds it.
    expect(announceKem(me.keys).kem).toBe(mine.kem);
  });

  it('agrees with the vector: the KEM key of a known seed, its announcement, and a box sealed to it', () => {
    const vector = JSON.parse(readFileSync(join(import.meta.dirname, 'postquantum.vector.json'), 'utf8')) as { did: string; kemHash: string; sig: string; box: Box };
    const seed = new Uint8Array(32).map((_, i) => i);
    const publicKey = ed25519.getPublicKey(seed);
    expect(didFromPublicKey(publicKey)).toBe(vector.did);
    expect(b64u.encode(sha256(kemKeys(seed).publicKey))).toBe(vector.kemHash);
    expect(announceKem({ publicKey, secretKey: seed }).sig).toBe(vector.sig);
    expect(openBox(seed, publicKey, vector.box)).toEqual({ hello: 'weave' });
  });

  it("hands a space's keys out hybrid only: a new key, a gift and a board's key give no box to a key that said no ML-KEM key", () => {
    const [ready, old] = [createIdentity(), createIdentity()];
    learnKem(announceKem(ready.keys));
    const space = newSpace('project', 'Race', ready.did);
    const same = (did: typeof ready.did) => did;
    const boxesOf = (body: unknown) => (body as { boxes: Record<string, Box> }).boxes;

    const rotated = boxesOf(rekey(space, [ready.did, old.did]).fields.body);
    expect(Object.keys(rotated)).toEqual([ready.did]);
    expect(isHybridBox(rotated[ready.did])).toBe(true);
    expect(Object.keys(boxesOf(gift(space, [ready.did, old.did], 'group:g', { topics: [], bootstrap: [] }).body))).toEqual([ready.did]);
    const board = boardKeyFor(space, 'plans', 0, 'k', [ready.did, old.did], same);
    expect(Object.keys(boxesOf(board.body))).toEqual([ready.did]);

    // A board's key that went out before, in a box sealed with X25519 alone, is known as such: it gets a new one.
    const before = { kind: board.kind, body: { board: 'plans', epoch: 0, boxes: { [old.did]: boxTo(old.did, { key: 'k' }) } } } as unknown as Entry;
    expect(weakBoardKeys([before]).get('plans')).toEqual(new Set([0]));
    expect(weakBoardKeys([{ kind: board.kind, body: board.body } as unknown as Entry]).size).toBe(0);
  });
});
