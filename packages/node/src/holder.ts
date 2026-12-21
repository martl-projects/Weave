import { b64u, createIdentity, deliverTag, holdMessage, isWireItemV2, type Did, type Replica, type SigningIdentity } from '@weave/core';
import { authKey, StorageClient, type BlobSource, type FileSource, type HeldByNode, type PeerSession2, type SpaceAccess, type TextSocket } from '@weave/net';
import { readSecretJson, writeSecretJson } from './vault.ts';
import type { Home } from './home.ts';

/*
 * A node's account at a storage node (2.12.2026): what a browser's node has had from the start (apps/web/src/host/net.ts),
 * for a node with a network of its own. A phone is rarely there: iOS stops it in the background, and from a mobile
 * network it often reaches no computer at home (both behind address translation, nothing to pass the connection on).
 * Someone who followed a link from such a phone found the group empty though its creator's computer was running. The
 * storage node is always there and reachable by anyone: it holds the node's spaces for it, unread, at their meeting
 * points, and gives them to whom the node lists (the members), as it does for a browser.
 *
 * The node stays on its own network as well: what it reaches directly, it syncs directly.
 */

/** What is kept of the account (sealed at rest): where it is, and its key (a key of its own, not the person's). */
interface StoredHolder {
  storage: string;
  page: string;
  account: { did: Did; publicKey: string; secretKey: string };
  /** Blobs handed to it (releases kept here, releasekeep.ts), by hash: each once. */
  handed?: string[];
  /** Large files made here that aren't all handed to it yet, by root: they go on after a restart. */
  files?: string[];
  /** Pictures and small files made here that didn't go to it yet (it wasn't connected), by hash. */
  waiting?: string[];
}

/** Blobs remembered as handed over: the oldest are forgotten past this (handed again once, if still kept). */
const MAX_HANDED = 4000;

/** What this needs of the node. */
export interface HolderCore {
  home(): Home;
  /** Where the account is kept. */
  file(): string;
  /** The account is gone: nothing of it is kept. */
  forget(): void;
  replica(): Replica;
  blobs(): BlobSource;
  files(): FileSource & { outboard(root: string): Uint8Array | undefined; chunk(root: string, i: number): Uint8Array | undefined; held(root: string): { chunks: number; have: number[] } | undefined };
  access(): SpaceAccess;
  /** The meeting points the node is at, and whether it only looks one up. */
  topics(): string[];
  looksOnly(topic: string): boolean;
  socket(storage: string, page: string): Promise<TextSocket>;
}

/** A large file goes to the storage node a few chunks at a time, while the lane takes them. */
const FILE_LANE = 4;
/** After a connection broke, this many chunks are sent again: what was on its way may not have arrived. */
const FILE_AGAIN = 16;

const RETRY_MS = 3000;
const RETRY_MAX_MS = 60_000;
/** Several changes in a row are one new list. */
const SETTLE_MS = 150;

const accountOf = (record: StoredHolder['account']): SigningIdentity => ({ author: record.did, did: record.did, keys: { publicKey: b64u.decode(record.publicKey), secretKey: b64u.decode(record.secretKey) } });

export class Holder {
  readonly #core: HolderCore;
  #stored?: StoredHolder | null;
  #session?: PeerSession2;
  #running = false;
  #connecting = false;
  #retry?: ReturnType<typeof setTimeout>;
  #settling?: ReturnType<typeof setTimeout>;
  #wait = RETRY_MS;
  #sent = '';
  #why?: string;
  #unsubscribe?: () => void;

  constructor(core: HolderCore) {
    this.#core = core;
  }

  get #file(): string {
    return this.#core.file();
  }

  #record(): StoredHolder | undefined {
    if (this.#stored === undefined) this.#stored = readSecretJson<StoredHolder>(this.#core.home(), this.#file) ?? null;
    return this.#stored ?? undefined;
  }

  /** Where this node's spaces are held for it, if anywhere, and whether it is connected there now. */
  info(): { storage: string; connected: boolean; why?: string } | undefined {
    const record = this.#record();
    return record && { storage: record.storage, connected: !!this.#session, ...(this.#why && !this.#session ? { why: this.#why } : {}) };
  }

  /**
   * Ask the storage node something as this node's account, over a connection of its own (push addresses: pushfile.ts).
   * `storage` is where it is, which is the relay its addresses are at.
   */
  async ask<T>(act: (client: StorageClient, storage: string) => Promise<T>): Promise<T> {
    const record = this.#record();
    if (!record) throw new Error("this Weave's places are held nowhere yet");
    const client = await StorageClient.connect(await this.#core.socket(record.storage, record.page));
    try {
      await client.signIn(accountOf(record.account));
      return await act(client, record.storage);
    } finally {
      client.close();
    }
  }

  /** The session with the storage node, while there is one (counted with the node's peers). */
  get session(): PeerSession2 | undefined {
    return this.#session;
  }

  /**
   * Ask the storage node for blobs, as the node asks its peers: it has them, or looks for them on the network (where
   * it meets the accounts of whoever handed them over). A node that reaches nobody else still gets them this way.
   */
  want(hashes: string[]): void {
    if (hashes.length) this.#session?.want(hashes);
  }

  /**
   * Hand the storage node blobs to keep (a release's files this node keeps): it doesn't ask its own node for blobs,
   * and can't know which are worth keeping (it reads nothing). Each once, while connected; the rest next time.
   * Returns how many went.
   */
  hand(blobs: Array<{ hash: string; data: () => Uint8Array | undefined }>): number {
    const record = this.#record();
    const session = this.#session;
    if (!record || !session) return 0;
    const handed = new Set(record.handed ?? []);
    let sent = 0;
    for (const blob of blobs) {
      if (handed.has(blob.hash)) continue;
      const data = blob.data();
      if (!data) continue;
      session.pushBlob(blob.hash, data);
      handed.add(blob.hash);
      sent++;
    }
    if (sent) {
      record.handed = [...handed].slice(-MAX_HANDED);
      writeSecretJson(this.#core.home(), this.#file, record);
    }
    return sent;
  }

  /**
   * Hand the storage node what was made here (a phone's photo, a voice message): nobody can ask a phone in a pocket
   * for it, and the storage node can't know what a message points to. At once while connected, else with the next
   * connection.
   */
  handMade(hash: string): void {
    const record = this.#record();
    if (!record) return;
    if (this.hand([{ hash, data: () => this.#core.blobs().get(hash) }])) return;
    if (record.handed?.includes(hash) || record.waiting?.includes(hash)) return;
    record.waiting = [...(record.waiting ?? []), hash];
    writeSecretJson(this.#core.home(), this.#file, record);
  }

  /** What waited for a connection goes now. */
  #handWaiting(): void {
    const record = this.#record();
    if (!record?.waiting?.length) return;
    const waiting = record.waiting;
    delete record.waiting;
    // What is gone from here meanwhile is forgotten: `hand` skips it, and writes the record if anything went.
    if (!this.hand(waiting.map((hash) => ({ hash, data: () => this.#core.blobs().get(hash) })))) writeSecretJson(this.#core.home(), this.#file, record);
  }

  /** How far each large file made here got: root → parts sent (the leaves first, then the chunks). */
  #files = new Map<string, { sent: number; chunks: number }>();
  #sendingFiles = false;

  /**
   * Hand the storage node a large file made here (a video from a phone): nobody can ask a phone in a pocket for it.
   * The leaves go first, then the chunks; what didn't go while connected goes on with the next connection, and after a
   * restart. On the account's quota there: over it, the storage node takes nothing (ask `usage` before).
   */
  handFile(root: string): void {
    const record = this.#record();
    const held = this.#core.files().held(root);
    if (!record || !held) return;
    this.#files.set(root, { sent: 0, chunks: held.chunks });
    if (!record.files?.includes(root)) {
      record.files = [...(record.files ?? []), root];
      writeSecretJson(this.#core.home(), this.#file, record);
    }
    void this.#sendFiles();
  }

  /** How far a large file made here got to the storage node (parts of chunks + 1); null for one that was never on its way. */
  fileSent(root: string): { sent: number; chunks: number } | null {
    const state = this.#files.get(root);
    return state ? { ...state } : null;
  }

  /** What the account uses of its room at the storage node. */
  usage(): Promise<{ used: number; quota: number }> {
    return this.ask(async (client) => {
      const { used, quota } = await client.usage();
      return { used, quota };
    });
  }

  /** The files not all handed over yet, as a new connection finds them: what was on its way goes again. */
  #filesAgain(): void {
    const record = this.#record();
    for (const root of record?.files ?? []) {
      const state = this.#files.get(root);
      const held = this.#core.files().held(root);
      if (!held) continue;
      this.#files.set(root, { sent: Math.max(0, (state?.sent ?? 0) - FILE_AGAIN), chunks: held.chunks });
    }
    void this.#sendFiles();
  }

  async #sendFiles(): Promise<void> {
    if (this.#sendingFiles) return;
    this.#sendingFiles = true;
    try {
      const files = this.#core.files();
      for (const [root, state] of this.#files) {
        if (state.sent > state.chunks) continue;
        // The leaves first, each time: a chunk without them is nothing to the storage node.
        let first = true;
        while (state.sent < state.chunks + 1) {
          const session = this.#session;
          if (!session || !this.#running) return;
          if (session.bulkWaiting >= FILE_LANE) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            continue;
          }
          const packed = first || state.sent === 0 ? files.outboard(root) : undefined;
          const chunk = state.sent > 0 ? files.chunk(root, state.sent - 1) : undefined;
          // Gone from here (the caches were cleared): there is nothing to hand over any more.
          if ((first || state.sent === 0) && !packed) break;
          if (state.sent > 0 && !chunk) break;
          if (packed) session.pushOutboard(root, packed);
          if (chunk) session.pushChunk(root, state.sent - 1, chunk);
          first = false;
          state.sent++;
        }
        // All of it left: once the lane is empty too, it counts as handed over.
        while (this.#session && this.#session.bulkWaiting > 0) await new Promise((resolve) => setTimeout(resolve, 20));
        if (!this.#session) return;
        state.sent = state.chunks + 1;
        const record = this.#record();
        if (record?.files?.includes(root)) {
          record.files = record.files.filter((r) => r !== root);
          if (!record.files.length) delete record.files;
          writeSecretJson(this.#core.home(), this.#file, record);
        }
      }
    } finally {
      this.#sendingFiles = false;
    }
  }

  /** Take an account at a storage node, with its invitation (or, where it takes anyone, "open"). One per node. */
  async register(input: { storage: string; page?: string; invite: string }): Promise<void> {
    const had = this.#record();
    if (had) {
      if (new URL(had.storage).host === new URL(input.storage).host) return;
      throw new Error(`this Weave's places are held at ${new URL(had.storage).host} already`);
    }
    const page = input.page ?? input.storage;
    const client = await StorageClient.connect(await this.#core.socket(input.storage, page));
    try {
      const fresh = createIdentity();
      await client.register(fresh, input.invite);
      this.#stored = { storage: input.storage, page, account: { did: fresh.did, publicKey: b64u.encode(fresh.keys.publicKey), secretKey: b64u.encode(fresh.keys.secretKey) } };
      writeSecretJson(this.#core.home(), this.#file, this.#stored);
    } finally {
      client.close();
    }
    if (this.#running) void this.#connect();
  }

  /** Give the account up: it and what it holds are deleted at the storage node, and nothing of it is kept here. */
  async leave(): Promise<void> {
    const record = this.#record();
    if (!record) return;
    this.#session?.close();
    this.#session = undefined;
    // Forgotten first: a session that closes must not connect again while the account goes.
    this.#stored = null;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    try {
      const client = await StorageClient.connect(await this.#core.socket(record.storage, record.page));
      try {
        await client.signIn(accountOf(record.account));
        await client.deleteAccount();
      } finally {
        client.close();
      }
    } catch (error) {
      // Not reached: the account stays ours, to give up once the storage node is there again.
      this.#stored = record;
      if (this.#running) void this.#connect();
      throw new Error(`the account at ${new URL(record.storage).host} couldn't be deleted (${(error as Error).message}): try again when it can be reached`);
    }
    this.#core.forget();
    this.#sent = '';
    this.#why = undefined;
  }

  /** Online: connect, and stay connected. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    // Who gets a space from the storage node follows its members: a join, an admission, a removal, a new device.
    this.#unsubscribe = this.#core.replica().onAppend((record) => {
      if (!isWireItemV2(record.wire) || record.wire.e.class === 'control') this.changed();
    });
    void this.#connect();
  }

  stop(): void {
    this.#running = false;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    clearTimeout(this.#retry);
    clearTimeout(this.#settling);
    this.#retry = this.#settling = undefined;
    this.#session?.close();
    this.#session = undefined;
  }

  /** What the node holds, where it meets or who may have it may have changed: the storage node hears, once it settled. */
  changed(): void {
    if (!this.#running || !this.#record()) return;
    clearTimeout(this.#settling);
    this.#settling = setTimeout(() => void this.#handOn(), SETTLE_MS);
    (this.#settling as { unref?: () => void }).unref?.();
    // Its session hears which spaces this node holds now, as the node's other peers do (a space joined since it began).
    this.#session?.announce();
  }

  /** What the storage node should hold: the auth keys of every space, who may have it, and the meeting points (on the first). */
  #held(): HeldByNode[] {
    const access = this.#core.access();
    const held: HeldByNode[] = access.spaces().map((s) => {
      const auths = s.keys.map((key) => (s.blind ? key : authKey(key)));
      const to = s.proof || !auths[0] ? undefined : access.deliverTo?.(s.space);
      return { space: s.space, auths, topics: [], ...(s.proof ? { proof: true as const } : {}), ...(to ? { deliver: to.map((key) => deliverTag(auths[0], key)) } : {}) };
    });
    if (held.length) {
      const topics = this.#core.topics();
      held[0].topics = topics.filter((t) => !this.#core.looksOnly(t));
      held[0].looks = topics.filter((t) => this.#core.looksOnly(t));
    }
    return held;
  }

  /** Our word that the storage node's holder key holds for us: signed with this node's key, which the others know as ours. */
  #vouch(client: StorageClient): { key: Did; sig: string } | undefined {
    const me = this.#core.access().identity?.();
    if (!client.holder || !me) return undefined;
    return { key: me.key, sig: b64u.encode(me.sign(holdMessage(client.holder))) };
  }

  async #connect(): Promise<void> {
    const record = this.#record();
    if (!this.#running || !record || this.#session || this.#connecting) return;
    this.#connecting = true;
    let socket: TextSocket | undefined;
    try {
      socket = await this.#core.socket(record.storage, record.page);
      let open = true;
      socket.onClose(() => {
        if (!open) return;
        open = false;
        this.#session?.close();
        this.#session = undefined;
        this.#later('the connection closed');
      });
      const client = await StorageClient.connect(socket);
      await client.signIn(accountOf(record.account));
      const held = this.#held();
      await client.hold(held, this.#vouch(client));
      this.#sent = JSON.stringify(held);
      // Our own storage node, signed in as our account: it may have everything we hold (it can't read it).
      const own: SpaceAccess = Object.create(this.#core.access(), { mayReceive: { value: undefined } });
      const session = await client.sync(this.#core.replica(), own, this.#core.blobs(), this.#core.files());
      if (!open || !this.#running) return session.close();
      this.#session = session;
      this.#wait = RETRY_MS;
      this.#why = undefined;
      this.#handWaiting();
      this.#filesAgain();
      // What changed while connecting.
      this.changed();
    } catch (error) {
      socket?.close();
      this.#later((error as Error).message);
    } finally {
      this.#connecting = false;
    }
  }

  #later(why: string): void {
    this.#why = why;
    if (!this.#running || this.#retry) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      void this.#connect();
    }, this.#wait);
    (this.#retry as { unref?: () => void }).unref?.();
    this.#wait = Math.min(this.#wait * 2, RETRY_MAX_MS);
  }

  /** After `sync` a connection takes no more requests: a new list goes over a second, short one. */
  async #handOn(): Promise<void> {
    const record = this.#record();
    if (!this.#running || !record || !this.#session) return;
    const held = this.#held();
    const text = JSON.stringify(held);
    if (text === this.#sent) return;
    try {
      const client = await StorageClient.connect(await this.#core.socket(record.storage, record.page));
      try {
        await client.signIn(accountOf(record.account));
        await client.hold(held, this.#vouch(client));
        this.#sent = text;
      } finally {
        client.close();
      }
    } catch (error) {
      this.#why = (error as Error).message;
    }
  }
}
