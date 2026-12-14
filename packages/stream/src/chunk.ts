import { createCipheriv, createDecipheriv, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';

/*
 * A chunk of a live stream: a few frames (about 200 ms), sealed for the
 * stream's viewers and signed by the streamer. Relays check the signature and
 * pass the bytes on as they are, without opening them: only a viewer, who holds
 * the stream key, decrypts.
 *
 *   0      1      2..5   6..13   14..25   26..       last 64
 *   ver    flags  seq    t0 ms   nonce    sealed     Ed25519 signature over all before it
 *
 * flags: 1 = init segment (the stream's codec setup), 2 = starts with a keyframe.
 * Sealed: ChaCha20-Poly1305 with the stream key, the header as associated data.
 */

export const VERSION = 1;
export const INIT = 1;
export const KEYFRAME = 2;
const HEADER = 26;
const SIG = 64;
const TAG = 16;

export interface Chunk {
  seq: number;
  /** When the streamer captured it (ms since epoch): what latency is measured against. */
  t0: number;
  flags: number;
  payload: Uint8Array;
}

export interface StreamKeys {
  /** Shared with viewers: opens the chunks. */
  key: Uint8Array;
  /** The streamer's: signs every chunk. */
  signing: KeyObject;
  /** Everyone's, relays included: checks every chunk. */
  verifying: KeyObject;
}

export function streamKeys(): StreamKeys {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { key: randomBytes(32), signing: privateKey, verifying: publicKey };
}

export function sealChunk(chunk: Chunk, keys: Pick<StreamKeys, 'key' | 'signing'>): Uint8Array {
  const header = Buffer.alloc(HEADER);
  header[0] = VERSION;
  header[1] = chunk.flags;
  header.writeUInt32BE(chunk.seq, 2);
  header.writeBigUInt64BE(BigInt(chunk.t0), 6);
  randomBytes(12).copy(header, 14);
  const cipher = createCipheriv('chacha20-poly1305', keys.key, header.subarray(14, 26), { authTagLength: TAG });
  cipher.setAAD(header);
  const body = Buffer.concat([header, cipher.update(chunk.payload), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([body, sign(null, body, keys.signing)]);
}

/** The header, if the streamer signed these bytes; undefined for anything else. What a relay checks before passing a chunk on. */
export function checkChunk(bytes: Uint8Array, verifying: KeyObject): Omit<Chunk, 'payload'> | undefined {
  if (bytes.length < HEADER + TAG + SIG || bytes[0] !== VERSION) return undefined;
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  const body = b.subarray(0, b.length - SIG);
  if (!verify(null, body, verifying, b.subarray(b.length - SIG))) return undefined;
  return { flags: b[1]!, seq: b.readUInt32BE(2), t0: Number(b.readBigUInt64BE(6)) };
}

/** Open a chunk already checked: the viewer's side. Throws if it doesn't open with this key. */
export function openChunk(bytes: Uint8Array, key: Uint8Array): Chunk {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  const header = b.subarray(0, HEADER);
  const sealed = b.subarray(HEADER, b.length - SIG);
  const decipher = createDecipheriv('chacha20-poly1305', key, header.subarray(14, 26), { authTagLength: TAG });
  decipher.setAAD(header);
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
  const payload = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG)), decipher.final()]);
  return { flags: b[1]!, seq: b.readUInt32BE(2), t0: Number(b.readBigUInt64BE(6)), payload };
}

export const OVERHEAD = HEADER + TAG + SIG;
