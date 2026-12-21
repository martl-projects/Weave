import { type Box, type Did, type Json, type SpaceState, b64u, boxTo, didFromPublicKey, generateKeyPair, isDid, kemKeys, openBox, parseScope } from '@weave/core';
import type { PeerIdentity } from '@weave/net';
import type { KeyContext, KeyProvider } from './keyproviders.ts';

/*
 * The company's node is the only one that signs in to the company's key service (docs/v2-stage6.md, "Through the
 * company's node"). A member's node asks it, on the connection between the two, to wrap or unwrap the company half of a
 * key. It proves who it is with its Weave key (the connection's `id`); no sign-in token ever goes to a key service.
 *
 * A new company account asks the same way to be let into the company group, showing its sign-in and its enrollment link:
 * a space goes only to its members, so before that it can't even read which key service the group is under.
 *
 * What goes back is boxed, hybrid, to a key made for that one question and thrown away: neither the recorded
 * connection nor anything in a log opens it later, so someone who left can't go back to what they once got.
 */

/** What the company's node says when it wants to see the person's current company sign-in first. */
export const SIGN_IN_FIRST = 'show your company sign-in first';
/** How long one checked sign-in is good for here: never past the token itself. */
const SIGN_IN_HOLDS_MS = 60 * 60_000;
/** Questions one person may ask in a minute: opening many spaces with many keys takes a few hundred. */
const PER_MINUTE = 1200;

interface Question {
  keys: 1;
  op: 'wrap' | 'unwrap' | 'enter';
  /** What the key service binds it to (KeyContext). */
  space: string;
  epoch: number;
  /** Unwrap: the wrapped half, as the space has it. */
  wrapped?: string;
  /** Wrap: the half, boxed to the company. */
  half?: Box;
  /** Enter: the enrollment link's invite, and the proof that this person holds the link (joinProof). */
  invite?: string;
  proof?: string;
  /** The key the answer is boxed to, for this question only. */
  to: { key: Did; kem: string };
  /** The company sign-in, boxed to the company: only when it asked for it. */
  signIn?: Box;
}

function questionOf(q: Json): Question | undefined {
  const x = q as Partial<Question> | null;
  if (!x || typeof x !== 'object' || x.keys !== 1 || (x.op !== 'wrap' && x.op !== 'unwrap' && x.op !== 'enter')) return undefined;
  if (typeof x.space !== 'string' || x.space.length > 400 || !Number.isSafeInteger(x.epoch)) return undefined;
  if (!x.to || !isDid(x.to.key) || typeof x.to.kem !== 'string') return undefined;
  if (x.op === 'unwrap' && (typeof x.wrapped !== 'string' || x.wrapped.length > 20_000)) return undefined;
  if (x.op === 'wrap' && (!x.half || typeof x.half !== 'object')) return undefined;
  if (x.op === 'enter' && (typeof x.invite !== 'string' || x.invite.length > 200 || typeof x.proof !== 'string' || x.proof.length > 200)) return undefined;
  return x as Question;
}

/** What asking the company's node needs of ours. */
export interface AskHost {
  /** A question to one of a person's nodes, on a live connection. */
  ask(person: Did, q: Json): Promise<Json>;
  encryptionKeyOf(person: Did): Did;
  /** Our current company sign-in, boxed to our company; nothing for anyone else. */
  signIn(company: Did): Box | undefined;
  nameOf(person: Did): string | undefined;
}

/** The key service as a member's node reaches it: through the company's node. */
export class ThroughCompany implements KeyProvider {
  readonly #company: Did;
  readonly #h: AskHost;

  constructor(company: Did, h: AskHost) {
    this.#company = company;
    this.#h = h;
  }

  describe() {
    return { kind: 'company', keyRef: `${this.#h.nameOf(this.#company) ?? 'the company'}'s node` };
  }

  async wrap(key: Uint8Array, context: KeyContext): Promise<string> {
    const { wrapped } = await this.#ask({ op: 'wrap', ...context, half: boxTo(this.#h.encryptionKeyOf(this.#company), b64u.encode(key)) });
    if (typeof wrapped !== 'string') throw new Error("the company's node gave no wrapped key");
    return wrapped;
  }

  async unwrap(wrapped: string, context: KeyContext): Promise<Uint8Array> {
    const { half } = await this.#ask({ op: 'unwrap', ...context, wrapped });
    if (typeof half !== 'string') throw new Error("the company's node gave no key");
    return b64u.decode(half);
  }

  async destroy(): Promise<void> {
    throw new Error("only the company's node destroys its key");
  }

  /** Ask to be let into the company group, with the enrollment link's invite: the group's keys as they are now. */
  async enter(space: string, invite: string, proof: string): Promise<Record<string, string>> {
    const { keys } = await this.#ask({ op: 'enter', space, epoch: 0, invite, proof });
    if (!keys || typeof keys !== 'object') throw new Error("the company's node didn't let this account in");
    return Object.fromEntries(Object.entries(keys).filter((k): k is [string, string] => /^\d+$/.test(k[0]) && typeof k[1] === 'string'));
  }

  async #ask(q: Pick<Question, 'op' | 'space' | 'epoch' | 'wrapped' | 'half' | 'invite' | 'proof'>): Promise<{ wrapped?: unknown; half?: unknown; keys?: unknown }> {
    const once = generateKeyPair();
    const question: Question = { keys: 1, ...q, to: { key: didFromPublicKey(once.publicKey), kem: b64u.encode(kemKeys(once.secretKey).publicKey) } };
    let answer: Json;
    try {
      answer = await this.#h.ask(this.#company, question as unknown as Json);
    } catch (error) {
      if ((error as Error).message !== SIGN_IN_FIRST) throw error;
      const signIn = this.#h.signIn(this.#company);
      if (!signIn) throw new Error('sign in again with your company account: the company wants to see a current sign-in');
      answer = await this.#h.ask(this.#company, { ...question, signIn } as unknown as Json);
    }
    const opened = openBox(once.secretKey, once.publicKey, answer as unknown as Box) as { space?: unknown; epoch?: unknown; wrapped?: unknown; half?: unknown; keys?: unknown };
    if (opened.space !== q.space || opened.epoch !== q.epoch) throw new Error("the company's node answered another question");
    return opened;
  }
}

/** What the desk needs of the node that runs it. */
export interface DeskHost {
  me(): Did;
  now(): number;
  /** The person a peer acts for (kernel.peerPerson), and whether it is an agent's or a service's key. */
  personOf(peer: PeerIdentity | undefined): Did | undefined;
  isAgent(key: Did): boolean;
  /** The company this identity names, and whether it was frozen. */
  orgOf(person: Did): Did | undefined;
  frozen(person: Did): boolean;
  /** A space whose key service this node named itself, with who vouches for its people. */
  ours(id: string): Promise<{ state: SpaceState; attestor?: Did; company?: string; provider: KeyProvider } | undefined>;
  /** Until when another attestor's word on this person in this space holds. */
  vouchedUntil(space: string, person: Did): number;
  /** Check a sign-in handed in by this person: until when its token holds, or why it doesn't count. */
  checkSignIn(space: string, person: Did, signIn: unknown): Promise<{ until: number } | { problem: string }>;
  /** The company's directory says this person is out. */
  deactivated(space: string, person: Did): boolean;
  /** Let a new company account into the company group, if this invite and proof hold: the group's keys, or nothing. */
  enter(space: string, person: Did, invite: string, proof: string): Record<string, string> | undefined;
  openBox(box: unknown): Json | undefined;
  /** For the server's log: who was given keys of which space, or why not. */
  log(line: string): void;
}

/** The company's node, answering its members. */
export class KeyDesk {
  readonly #h: DeskHost;
  /** People whose sign-in was checked here, and until when that is good. */
  #checked = new Map<Did, number>();
  #asked = new Map<Did, { since: number; n: number }>();
  #logged = new Map<string, number>();

  constructor(h: DeskHost) {
    this.#h = h;
  }

  async answer(q: Json, peer: PeerIdentity | undefined): Promise<Json> {
    const question = questionOf(q);
    const person = peer && !peer.by && !this.#h.isAgent(peer.key) ? this.#h.personOf(peer) : undefined;
    // `group:<id>`, or an escrow's (`group:<id>/escrow/<person>`): who left their words with the company (escrowRecovery).
    const [scope, what, whose] = (question?.space ?? '').split('/');
    const id = parseScope(scope)?.id;
    if (person) this.#count(person);
    const ours = id && person ? await this.#h.ours(id) : undefined;
    // The same words for a space that isn't here and one that isn't theirs: who asks learns neither.
    const no = () => new Error('this node has no keys for you there');
    if (!question || !person || !ours) throw no();
    // Of an escrow, a person hands in their own; it is opened by the company, here, never through a question.
    if (what !== undefined && (what !== 'escrow' || whose !== person || question.op !== 'wrap')) throw no();
    await this.#admit(id!, person, ours, question, no);
    const context = { space: question.space, epoch: question.epoch };
    let said: Json;
    if (question.op === 'enter') {
      const keys = this.#h.enter(id!, person, question.invite!, question.proof!);
      if (!keys) throw new Error("this enrollment link doesn't work any more: ask your company for a new one");
      said = { ...context, keys };
    } else if (question.op === 'wrap') {
      const half = this.#h.openBox(question.half);
      if (typeof half !== 'string' || b64u.decode(half).length !== 32) throw new Error('that is no key');
      said = { ...context, wrapped: await ours.provider.wrap(b64u.decode(half), context) };
    } else said = { ...context, half: b64u.encode(await ours.provider.unwrap(question.wrapped!, context)) };
    this.#log(person, id!);
    return boxTo(question.to.key, said, { kem: b64u.decode(question.to.kem) }) as unknown as Json;
  }

  async #admit(id: string, person: Did, ours: NonNullable<Awaited<ReturnType<DeskHost['ours']>>>, question: Question, no: () => Error): Promise<void> {
    const me = this.#h.me();
    if (person === me) return;
    const { state, attestor } = ours;
    if (this.#h.frozen(person)) throw no();
    // Keys are for members. Asking to be let in is for a new account of this company, into its group: its identity names
    // this company, and its sign-in, made for that identity, has to hold.
    if (question.op === 'enter') {
      if (state.removed.has(person) || state.left.has(person) || ours.company !== id || attestor !== me || this.#h.orgOf(person) !== me) throw no();
    } else if (!state.members.has(person)) throw no();
    if (!attestor) return;
    if (attestor !== me) {
      if (this.#h.vouchedUntil(id, person) > this.#h.now()) return;
      throw new Error("the company doesn't vouch for you now: sign in again");
    }
    if (this.#h.deactivated(id, person)) throw no();
    if ((this.#checked.get(person) ?? 0) > this.#h.now()) return;
    // The company decides by a sign-in that holds now, not by yesterday's word: someone blocked there is out within the hour.
    if (!question.signIn) throw new Error(SIGN_IN_FIRST);
    const checked = await this.#h.checkSignIn(id, person, this.#h.openBox(question.signIn));
    if ('problem' in checked) {
      this.#log(person, id, `not given to ${person}: ${checked.problem}`);
      throw new Error(checked.problem);
    }
    this.#checked.set(person, Math.min(checked.until, this.#h.now() + SIGN_IN_HOLDS_MS));
  }

  #count(person: Did): void {
    const now = Date.now();
    const asked = this.#asked.get(person);
    if (!asked || now - asked.since > 60_000) return void this.#asked.set(person, { since: now, n: 1 });
    if (++asked.n > PER_MINUTE) throw new Error('too many questions: try again in a minute');
  }

  /** Once an hour per person and space: the key service's own log only knows this node. */
  #log(person: Did, space: string, what = `given to ${person}`): void {
    const key = `${space} ${what}`;
    const now = Date.now();
    if (now - (this.#logged.get(key) ?? 0) < 60 * 60_000) return;
    this.#logged.set(key, now);
    this.#h.log(`keys of ${space} ${what}`);
  }
}
