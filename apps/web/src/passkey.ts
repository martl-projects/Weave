import { b64u } from '@weave/core';
import { PRF_SALT } from './lock.ts';

/*
 * The passkey, in the page (a Worker has no WebAuthn). There's no server behind it: nobody checks the ceremony, what
 * counts is the value its PRF gives, which only the passkey can make. A browser that says nothing about PRF may have it
 * all the same (Safari), so this tries rather than asks.
 */

export interface PasskeySecret {
  id: string;
  secret: Uint8Array;
}

type PrfResults = { prf?: { enabled?: boolean; results?: { first?: BufferSource } } };

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const prf = { eval: { first: PRF_SALT as BufferSource } };
const value = (first: BufferSource): Uint8Array => (ArrayBuffer.isView(first) ? new Uint8Array(first.buffer as ArrayBuffer, first.byteOffset, first.byteLength) : new Uint8Array(first)).slice();

/** Ask an existing passkey: one of these (this browser's ways in), or whichever the person picks. */
export async function askPasskey(ids?: string | string[]): Promise<PasskeySecret> {
  const allowed = typeof ids === 'string' ? [ids] : (ids ?? []);
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: random(32),
      userVerification: 'required',
      ...(allowed.length ? { allowCredentials: allowed.map((id) => ({ type: 'public-key' as const, id: b64u.decode(id) as BufferSource })) } : {}),
      extensions: { prf } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  const first = (credential?.getClientExtensionResults() as PrfResults | undefined)?.prf?.results?.first;
  if (!credential || !first) throw new Error("this passkey can't open an account here: it gives no PRF value");
  return { id: b64u.encode(new Uint8Array(credential.rawId)), secret: value(first) };
}

/** What a passkey is called in the keychain: whose, where it was made, and when, so several can be told apart. */
export function passkeyLabel(who: string): string {
  const ua = navigator.userAgent;
  const where = /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Browser';
  const app = matchMedia('(display-mode: standalone)').matches ? ' App' : '';
  return `${who} · ${where}${app} · ${new Date().toLocaleDateString()}`;
}

/**
 * What kept a newcomer from a passkey: `stopped` (put away, or the browser wanted a fresh tap), `again` (made, and the
 * browser wants one more tap before it gives its value), `none` (this browser, or what keeps its passkeys, has none
 * that opens an account).
 */
export type PasskeyTrouble = 'stopped' | 'again' | 'none';

export class PasskeyError extends Error {
  trouble: PasskeyTrouble;
  /** The passkey that was made and waits for its tap (`again`). */
  id?: string;
  constructor(trouble: PasskeyTrouble, message: string, id?: string) {
    super(message);
    this.trouble = trouble;
    this.id = id;
  }
}

/** A refusal a new tap may turn around: the person put it away, it took too long, or no tap was fresh enough. */
const refused = (error: unknown): boolean => (error as { name?: string } | null)?.name === 'NotAllowedError';

/**
 * A newcomer's passkey, or a PasskeyError that says what to do next: never an account without one unasked. Call it on
 * the tap itself, before anything is awaited: Safari asks only then. `waiting`: one made before, waiting for its tap.
 */
export async function newPasskey(name: string, waiting?: string): Promise<PasskeySecret> {
  if (typeof PublicKeyCredential === 'undefined') throw new PasskeyError('none', 'this browser has no passkeys');
  try {
    return waiting ? await askPasskey(waiting) : await makePasskey(name, true);
  } catch (error) {
    if (error instanceof PasskeyError) throw error;
    const message = (error as Error).message;
    throw refused(error) ? new PasskeyError(waiting ? 'again' : 'stopped', message, waiting) : new PasskeyError('none', message);
  }
}

/** A new passkey for this site. Some give the value right away, others only when asked. `keep`: refused that, it stays and waits (PasskeyError `again`). */
export async function makePasskey(name: string, keep = false): Promise<PasskeySecret> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Weave' },
      user: { id: random(32), name, displayName: name },
      challenge: random(32),
      pubKeyCredParams: [
        { type: 'public-key', alg: -8 },
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      extensions: { prf } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error('no passkey was made');
  const id = b64u.encode(new Uint8Array(credential.rawId));
  const first = (credential.getClientExtensionResults() as PrfResults).prf?.results?.first;
  if (first) return { id, secret: value(first) };
  try {
    return await askPasskey(id);
  } catch (error) {
    if (keep && refused(error)) throw new PasskeyError('again', (error as Error).message, id);
    // Made, but it opens nothing (no PRF here): it shouldn't wait in the keychain to be picked later. Browsers that can
    // take a hint remove it.
    const signal = (PublicKeyCredential as unknown as { signalUnknownCredential?(o: { rpId: string; credentialId: string }): Promise<void> }).signalUnknownCredential;
    await signal?.call(PublicKeyCredential, { rpId: location.hostname, credentialId: id }).catch(() => {});
    throw error;
  }
}
