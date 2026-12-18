import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { randomBytes } from '@noble/ciphers/utils.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { b64u, canonicalJson, utf8, type Json } from './bytes.ts';
import { didFromPublicKey, isDid, publicKeyFromDid, sign, verify, type Did } from './keys.ts';
import type { Preopened } from './preopen.ts';

export { randomBytes };

/** A fresh X25519 key pair for one connection (wspeer.ts). */
export const ephemeralKeys = (): { secretKey: Uint8Array; publicKey: Uint8Array } => x25519.keygen();

/** What two such keys agree on. */
export const sharedSecret = (secretKey: Uint8Array, theirPublicKey: Uint8Array): Uint8Array => x25519.getSharedSecret(secretKey, theirPublicKey);

/** Symmetrically encrypted JSON, as stored in an event body. */
export interface Sealed {
  nonce: string;
  ct: string;
  [key: string]: Json;
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

/** Encrypt a JSON value with a 32-byte key (XChaCha20-Poly1305). `context` is authenticated, not encrypted. */
export function seal(key: Uint8Array, value: Json, context: string): Sealed {
  const nonce = randomBytes(24);
  const ct = xchacha20poly1305(key, nonce, utf8(context)).encrypt(utf8(canonicalJson(value)));
  return { nonce: b64u.encode(nonce), ct: b64u.encode(ct) };
}

/**
 * Bodies opened ahead of time (preopen.ts), by their ciphertext: `open` gives what is here for the same body, key and
 * context, and decrypts as ever for anything else. Undefined (as a rule): everything is decrypted here.
 */
let preopened: Map<string, { nonce: string; key: Uint8Array; context: string; plain: string }> | undefined;
/** How often `open` took what was opened ahead of time, since usePreopened. */
let preopenedTaken = 0;

/** Use these from now on, in place of decrypting the same bodies again; nothing: stop, and let go of them. Says how many were taken since the last call. */
export function usePreopened(items?: Preopened[]): number {
  const taken = preopenedTaken;
  preopenedTaken = 0;
  if (!items) {
    preopened = undefined;
    return taken;
  }
  const keys = new Map<string, Uint8Array>();
  preopened = new Map();
  for (const item of items) {
    let key = keys.get(item.key);
    if (!key) keys.set(item.key, (key = b64u.decode(item.key)));
    preopened.set(item.ct, { nonce: item.nonce, key, context: item.context, plain: item.plain });
  }
  return taken;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/**
 * The same opening, done by the machine's own cipher where there is one that is faster than this JavaScript (a phone's
 * libsodium: apps/mobile fastopen.ts): the nonce and the sealed bytes as they are kept (base64url), the plain text
 * back. It throws where `open` throws. Nothing: opened here.
 */
let nativeOpen: ((key: Uint8Array, nonce: string, ct: string, context: string) => string) | undefined;
export function useNativeOpen(opener?: typeof nativeOpen): void {
  nativeOpen = opener;
}

/** Decrypt what `seal` produced; throws if the key or context is wrong or the data was altered. */
export function open(key: Uint8Array, sealed: Sealed, context: string): Json {
  const ahead = preopened?.get(sealed.ct);
  if (ahead && ahead.nonce === sealed.nonce && ahead.context === context && sameBytes(ahead.key, key)) {
    preopenedTaken++;
    return JSON.parse(ahead.plain) as Json;
  }
  if (nativeOpen) return JSON.parse(nativeOpen(key, sealed.nonce, sealed.ct, context)) as Json;
  const plain = xchacha20poly1305(key, b64u.decode(sealed.nonce), utf8(context)).decrypt(b64u.decode(sealed.ct));
  return JSON.parse(new TextDecoder().decode(plain)) as Json;
}

export interface Box {
  epk: string;
  nonce: string;
  ct: string;
  /**
   * Also `v`: 2 for a hybrid box (docs/post-quantum.md), absent for X25519 alone as before 3.12.2026; and with 2,
   * `kct`: the ML-KEM-768 ciphertext for the recipient's KEM key.
   */
  [key: string]: Json;
}

/*
 * Post-quantum, step 1 (docs/post-quantum.md): what is sealed to an identity sits in replicated logs, and X25519 alone
 * falls to whoever keeps those logs until a quantum computer (or better cryptanalysis) breaks it. A box is hybrid
 * where the recipient has an ML-KEM-768 key: its key comes from the X25519 secret and the ML-KEM secret together, so
 * it holds while either does.
 *
 * A KEM key belongs to an Ed25519 key and is made from that key's seed, so every device that holds the one has the
 * other, with nothing more to keep or hand on. Breaking the curve yields the scalar, not the seed: the KEM key
 * doesn't fall with it. Its public half is said in the open, signed by the Ed25519 key (KemAnnouncement).
 */

/** A public event in which someone says the ML-KEM key of one of their encryption keys (its body: a KemAnnouncement). */
export const KIND_KEM = 'weave.kem';

/** An ML-KEM-768 public key is this long; its ciphertext is 1088 bytes, the shared secret 32. */
export const KEM_PUBLIC_BYTES = 1184;

const kemKeysMade = new Map<string, { publicKey: Uint8Array; secretKey: Uint8Array }>();

/** The ML-KEM-768 key pair of an Ed25519 key, from its seed (`secretKey`): the same wherever that key is held. */
export function kemKeys(secretKey: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const id = b64u.encode(sha256(concat(utf8('weave/kem-id/v1'), secretKey)));
  let keys = kemKeysMade.get(id);
  if (!keys) {
    const seed = concat(sha256(concat(utf8('weave/kem-seed/v1/d'), secretKey)), sha256(concat(utf8('weave/kem-seed/v1/z'), secretKey)));
    kemKeysMade.set(id, (keys = ml_kem768.keygen(seed)));
  }
  return keys;
}

/** An Ed25519 key saying which ML-KEM key is its own: `sig` is its signature over "weave/kem/v1" and the KEM key. */
export interface KemAnnouncement {
  key: Did;
  kem: string;
  sig: string;
  /**
   * The key's signature over "weave/kem-chats/v1" and the KEM key: this Weave also takes a direct chat's key handed out
   * in a box (docs/post-quantum.md, step 2). One that only knows hybrid boxes (0.42, 0.43) doesn't say it, and gets none.
   */
  chats: string;
  [key: string]: Json;
}

const kemMessage = (kem: Uint8Array): Uint8Array => concat(utf8('weave/kem/v1'), kem);
const kemChatsMessage = (kem: Uint8Array): Uint8Array => concat(utf8('weave/kem-chats/v1'), kem);

/** What a key's holder publishes so that others seal to it hybrid. */
export function announceKem(keys: { publicKey: Uint8Array; secretKey: Uint8Array }): KemAnnouncement {
  const kem = kemKeys(keys.secretKey).publicKey;
  return { key: didFromPublicKey(keys.publicKey), kem: b64u.encode(kem), sig: b64u.encode(sign(kemMessage(kem), keys.secretKey)), chats: b64u.encode(sign(kemChatsMessage(kem), keys.secretKey)) };
}

/** KEM keys known here, by the Ed25519 key each belongs to: public, checked, the same for every node in this process. */
const kemKnown = new Map<Did, Uint8Array>();
/** Those of them whose holder also takes a direct chat's key handed out (KemAnnouncement.chats). */
const kemChats = new Set<Did>();

/** Take a key's announcement if it is what it says; from then on boxes to that key are hybrid. A key's first word stands. */
export function learnKem(announcement: unknown): boolean {
  const a = announcement as Partial<KemAnnouncement> | null;
  if (!a || !isDid(a.key) || typeof a.kem !== 'string' || typeof a.sig !== 'string') return false;
  try {
    const kem = b64u.decode(a.kem);
    if (kem.length !== KEM_PUBLIC_BYTES || !verify(b64u.decode(a.sig), kemMessage(kem), publicKeyFromDid(a.key))) return false;
    if (!kemKnown.has(a.key)) kemKnown.set(a.key, kem);
    if (typeof a.chats === 'string' && sameBytes(kemKnown.get(a.key)!, kem) && verify(b64u.decode(a.chats), kemChatsMessage(kem), publicKeyFromDid(a.key))) kemChats.add(a.key);
    return true;
  } catch {
    return false;
  }
}

/** The ML-KEM key announced for an Ed25519 key, if one is known here. */
export const kemKeyOf = (key: Did): Uint8Array | undefined => kemKnown.get(key);

/** Does the holder of this encryption key take a direct chat's key handed out? */
export const takesChatKeys = (key: Did): boolean => kemChats.has(key);

/**
 * Encrypt to one identity: an ephemeral X25519 key agreed with the recipient's
 * Ed25519 key converted to X25519, and, where the recipient's ML-KEM key is known
 * (or given), a secret encapsulated to that as well. Used to hand out new group keys.
 * `kem: false` seals as before, for a recipient known to read nothing else.
 */
export function boxTo(recipient: Did, value: Json, options: { kem?: Uint8Array | false } = {}): Box {
  const recipientX = ed25519.utils.toMontgomery(publicKeyFromDid(recipient));
  const ephemeral = x25519.keygen();
  const shared = x25519.getSharedSecret(ephemeral.secretKey, recipientX);
  const kem = options.kem === false ? undefined : (options.kem ?? kemKnown.get(recipient));
  if (!kem) return { epk: b64u.encode(ephemeral.publicKey), ...seal(boxKey(shared, ephemeral.publicKey, recipientX), value, 'weave/box/v1') };
  const { cipherText, sharedSecret: quantumSafe } = ml_kem768.encapsulate(kem);
  const key = boxKey2(shared, quantumSafe, ephemeral.publicKey, recipientX, kem, cipherText);
  return { v: 2, epk: b64u.encode(ephemeral.publicKey), kct: b64u.encode(cipherText), ...seal(key, value, 'weave/box/v2') };
}

/**
 * A box to a key only if it can be hybrid: undefined while the key's ML-KEM key isn't known here. For a space's keys,
 * which no longer go out sealed with X25519 alone (docs/post-quantum.md): one such box in a replicated log gives the
 * key to whoever breaks the curve, however the others were sealed.
 */
export const boxHybrid = (recipient: Did, value: Json): Box | undefined => (kemKnown.has(recipient) ? boxTo(recipient, value) : undefined);

/** Is this a hybrid box (as far as it says)? */
export const isHybridBox = (box: unknown): boolean => !!box && typeof box === 'object' && (box as { v?: unknown }).v === 2 && typeof (box as { kct?: unknown }).kct === 'string';

export function openBox(secretKey: Uint8Array, publicKey: Uint8Array, box: Box): Json {
  const myX = ed25519.utils.toMontgomery(publicKey);
  const epk = b64u.decode(box.epk);
  const shared = x25519.getSharedSecret(ed25519.utils.toMontgomerySecret(secretKey), epk);
  // A box says which it is; one that says 2 is never opened as 1 (no way back to the curve alone).
  if (box.v === undefined && box.kct === undefined) return open(boxKey(shared, epk, myX), box as Sealed, 'weave/box/v1');
  if (box.v !== 2 || typeof box.kct !== 'string') throw new Error('a box of a kind this Weave does not know');
  const mine = kemKeys(secretKey);
  const cipherText = b64u.decode(box.kct);
  const key = boxKey2(shared, ml_kem768.decapsulate(cipherText, mine.secretKey), epk, myX, mine.publicKey, cipherText);
  return open(key, box as Sealed, 'weave/box/v2');
}

/**
 * The X25519 pair a box to this key is opened with (X25519 alone, as push notices are sealed): for something that opens
 * boxes without the rest of Weave, like the phone app's notification extension, which is given these two and no more.
 */
export const boxKeys = (secretKey: Uint8Array, publicKey: Uint8Array): { secretKey: Uint8Array; publicKey: Uint8Array } => ({ secretKey: ed25519.utils.toMontgomerySecret(secretKey), publicKey: ed25519.utils.toMontgomery(publicKey) });

const boxKey = (shared: Uint8Array, epk: Uint8Array, recipientX: Uint8Array): Uint8Array =>
  sha256(concat(utf8('weave/box-key/v1'), shared, epk, recipientX));

/** v2: both secrets, and everything the two sides saw (the X25519 keys, the KEM key by its hash, the KEM ciphertext). */
const boxKey2 = (shared: Uint8Array, quantumSafe: Uint8Array, epk: Uint8Array, recipientX: Uint8Array, kem: Uint8Array, cipherText: Uint8Array): Uint8Array =>
  sha256(concat(utf8('weave/box-key/v2'), shared, quantumSafe, epk, recipientX, sha256(kem), sha256(cipherText)));

/**
 * A key two identities share without ever exchanging it: each side combines its
 * own secret key with the other's public key (X25519), so both arrive at the
 * same value. It gives a direct chat its id, its meeting points and what
 * proves it to a peer; what is said there is sealed with a key handed out
 * hybrid (handDirectKey in spaces.ts) as soon as both sides take one, since
 * X25519 alone falls to a quantum computer.
 */
export function pairKey(secretKey: Uint8Array, publicKey: Uint8Array, peer: Did): Uint8Array {
  const mine = ed25519.utils.toMontgomery(publicKey);
  const theirs = ed25519.utils.toMontgomery(publicKeyFromDid(peer));
  const shared = x25519.getSharedSecret(ed25519.utils.toMontgomerySecret(secretKey), theirs);
  const [a, b] = [mine, theirs].sort((x, y) => b64u.encode(x).localeCompare(b64u.encode(y)));
  return sha256(concat(utf8('weave/pair-key/v1'), shared, a, b));
}

/** Key for encrypting things only your own nodes may read (private follows, blocks, mutes). */
export const selfKey = (secretKey: Uint8Array): Uint8Array => sha256(concat(utf8('weave/self-key/v1'), secretKey));
