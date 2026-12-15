import { createPublicKey, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DhtSocket, HyperDHT } from 'hyperswarm';
import { b64u, canonicalJson, isDid, publicKeyFromDid, sign, utf8, verify, type Did, type Json, type SigningIdentity } from '@weave/core';
import type { DhtTransport, StreamNode, StreamSource } from '@weave/stream';

/*
 * Live streams in a group (or a project): the streamer's picture reaches the
 * members through the members themselves, about a second behind.
 *
 *   weave.stream  {stream, name, key, verify, secret, open}   sealed in the space, so only its members read it
 *     key:    the DHT public key (hex) the streamer's node takes joiners at
 *     verify: the streamer's stream signing key (Ed25519, base64url): every chunk is checked against it
 *     secret: the stream key (base64url): chunks are sealed with it, relays pass them on unopened
 *     device: the device streaming it (its key): when that device comes back it ends streams it left running
 *     open: false ends it; only the streamer changes a stream
 *     stage:  set on a guest's part: the stream (its id) they came into with their own camera
 *
 * A stream is a stage: other members come onto it with their own camera
 * (joinStage). Each one's picture is a stream of its own, with its own tree,
 * marked as part of the stage; whoever watches the stage, or is on it, watches
 * every part (sync). When the stream ends, its guests' parts end with it.
 *
 * Every connection in the tree starts with a proof: who this is, signed by
 * their device key, bound to that very connection's DHT key, so it can't be
 * used on another. The streamer's node and every relay take only members of
 * the stream's space. The picture never touches the logs.
 */

/**
 * Loaded when someone streams or watches, never with the node: it stands on what only a computer has (sockets, ffmpeg),
 * and a browser's node (apps/web) runs this file too, for the streams it lists.
 */
const streaming = () => import('@weave/stream');

export const KIND_STREAM = 'weave.stream';

export interface Stream {
  id: string;
  space: string;
  host: Did;
  name: string;
  key: string;
  verify: string;
  secret: string;
  device?: string;
  /** A guest's part: the stream it is part of. */
  stage?: string;
  open: boolean;
  time: string;
}

export interface StreamInfo {
  id: string;
  space: string;
  name: string;
  host: { did: Did; name?: string };
  open: boolean;
  time: string;
  /** A guest's part of a stream (its id): shown with it, as one stage. */
  stage?: string;
  /** Yours (you may end it from any of your devices). */
  mine: boolean;
  /** This computer streams it. */
  hosting: boolean;
  /** This computer watches it: where to open it, and how deep in the tree. */
  watching?: { url: string; depth: number; feeding: number; behindMs?: number };
  /** Streaming: how many this computer feeds directly, and how many watch in all. */
  audience?: { direct: number; watching: number };
  /** Streaming: the page with your own picture, as the others see it. */
  preview?: string;
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

/** Streams from announcements in one space, the latest per stream by its streamer counting. */
export function streamsOf(space: string, entries: Array<{ event: { author: Did; time: string }; kind: string; body: Json }>): Stream[] {
  const streams = new Map<string, Stream>();
  for (const e of [...entries].filter((x) => x.kind === KIND_STREAM).sort((a, b) => a.event.time.localeCompare(b.event.time))) {
    const b = (e.body && typeof e.body === 'object' ? e.body : {}) as Record<string, unknown>;
    const id = text(b.stream, 64);
    if (!id) continue;
    const before = streams.get(id);
    if (before && before.host !== e.event.author) continue;
    if (b.open === false) {
      if (before) before.open = false;
      continue;
    }
    const key = text(b.key, 64);
    const verifyKey = text(b.verify, 64);
    const secret = text(b.secret, 64);
    if (!/^[0-9a-f]{64}$/.test(key) || !verifyKey || !secret) continue;
    const device = isDid(b.device) ? b.device : undefined;
    const stage = text(b.stage, 64);
    streams.set(id, { id, space, host: e.event.author, name: text(b.name, 80) || 'Live', key, verify: verifyKey, secret, ...(device ? { device } : {}), ...(stage && stage !== id ? { stage } : {}), open: true, time: e.event.time });
  }
  return [...streams.values()];
}

interface Proof {
  stream: string;
  person: Did;
  signer: Did;
  /** The DHT public key (hex) of the connection this proof opens: it holds on that one only. */
  key: string;
  time: string;
}

/** What the streams need from their node. */
export interface StreamsHost {
  dht(): HyperDHT | undefined;
  signer(): SigningIdentity;
  /** The person a key signs for, if it may sign for them now. */
  personOf(signer: Did): Did | undefined;
  /** Whether someone is a member of a space (by its id). */
  member(space: string, person: Did): boolean;
  /** Write a stream announcement into a space, sealed for its members. */
  announce(space: string, body: Json): void;
  /** Say in a chat of the space that a stream started: a message that shows as the stream's card. */
  tell(space: string, stream: string, text: string, channel?: string): Promise<void>;
  /** The streams this node can read, in all its spaces. */
  streams(): Stream[];
  nameOf(did: Did): string | undefined;
  changed(): void;
}

interface Hosting {
  stream: Stream;
  source: StreamSource;
  /** Ends what feeds it (ffmpeg, or the stand-in chunks of tests). */
  end: () => void;
  /** The streamer's own picture, on this computer. */
  preview: Server;
  previewUrl: string;
  transport: DhtTransport;
}

interface Watching {
  node: StreamNode;
  server: Server;
  url: string;
  transport: DhtTransport;
  behindMs?: number;
}

export class LiveStreams {
  #host: StreamsHost;
  #hosting = new Map<string, Hosting>();
  #watching = new Map<string, Watching>();
  /** Parts that couldn't be watched just now, and when: tried again a little later. */
  #missed = new Map<string, number>();
  #syncing?: Promise<void>;
  #again = false;

  constructor(host: StreamsHost) {
    this.#host = host;
  }

  list(space?: string): StreamInfo[] {
    return this.#host
      .streams()
      .filter((s) => (!space || s.space === space) && (s.open || this.#hosting.has(s.id) || this.#watching.has(s.id)))
      .map((s) => this.#info(s));
  }

  #info(s: Stream): StreamInfo {
    const hosting = this.#hosting.get(s.id);
    const watching = this.#watching.get(s.id);
    return {
      id: s.id,
      space: s.space,
      name: s.name,
      host: { did: s.host, name: this.#host.nameOf(s.host) },
      open: s.open,
      time: s.time,
      ...(s.stage ? { stage: s.stage } : {}),
      mine: s.host === this.#host.signer().author,
      hosting: !!hosting,
      ...(watching ? { watching: { url: watching.url, depth: watching.node.depth, feeding: watching.node.childCount, ...(watching.behindMs !== undefined ? { behindMs: watching.behindMs } : {}) } } : {}),
      ...(hosting ? { audience: { direct: hosting.source.childCount, watching: hosting.source.depths().size - 1 }, preview: hosting.previewUrl } : {}),
    };
  }

  #find(ref: string): Stream {
    const matches = this.#host.streams().filter((s) => s.id === ref || s.id.startsWith(ref) || s.name.toLowerCase() === ref.toLowerCase());
    const open = matches.filter((s) => s.open);
    if (!matches.length) throw new Error(`no stream "${ref}"`);
    if (open.length > 1) throw new Error(`several streams match "${ref}": use its id`);
    return open[0] ?? matches[0]!;
  }

  // ---------------------------------------------------------------- the streamer

  /** Start streaming into a space: a test picture, or a camera (its ffmpeg input, DirectShow's name on Windows). */
  async start(input: { space: string; name: string; camera?: string; microphone?: string; bitrateKbps?: number; fanout?: number; synthetic?: boolean; channel?: string; stage?: string }): Promise<StreamInfo> {
    const dht = this.#need();
    const { cameraInput, capture, DhtTransport, serveViewer, StreamSource, streamKeys, synthetic, viewerUrl } = await streaming();
    const id = randomUUID();
    const keys = streamKeys();
    const transport = new DhtTransport(dht);
    const stream: Stream = { id, space: input.space, host: this.#host.signer().author, name: input.name.slice(0, 80) || 'Live', key: '', verify: '', secret: b64u.encode(keys.key), ...(input.stage ? { stage: input.stage } : {}), open: true, time: new Date().toISOString() };
    const source = new StreamSource(keys, { fanout: input.fanout ?? 4, transport, admit: (proof, link) => this.#admit(stream, proof, link) });
    await source.start();
    source.on('audience', () => this.#host.changed());
    // Its own picture on a page of this computer, listening before the first chunk (the codec setup) comes.
    const preview = await serveViewer(source);
    stream.key = source.address;
    stream.verify = (keys.verifying.export({ format: 'jwk' }) as { x: string }).x;
    const camera = input.camera ? await cameraInput(input.camera, input.microphone) : undefined;
    let end: () => void;
    if (input.synthetic) end = synthetic(source, { bitrateKbps: input.bitrateKbps ?? 300 });
    else {
      const ffmpeg = capture(source, { bitrateKbps: input.bitrateKbps ?? 2500, ...(camera ? { input: camera, silent: !input.microphone } : {}) });
      ffmpeg.on('error', () => void this.stop(id).catch(() => {}));
      // A camera that can't be opened (or is taken away) ends the stream rather than leaving it silent.
      ffmpeg.on('exit', (code) => code && this.#hosting.has(id) && void this.stop(id).catch(() => {}));
      end = () => void ffmpeg.kill();
    }
    this.#hosting.set(id, { stream, source, end, transport, preview, previewUrl: viewerUrl(preview) });
    this.#host.announce(input.space, { stream: id, name: stream.name, key: stream.key, verify: stream.verify, secret: stream.secret, device: this.#host.signer().did, ...(input.stage ? { stage: input.stage } : {}), open: true });
    // In the chat as a message carrying the stream: Weave shows it as the stream's card, to watch right there.
    // A guest's part shows in the stage's card: no message of its own.
    if (!input.stage) await this.#host.tell(input.space, id, `🔴 ${stream.name}`, input.channel);
    this.#host.changed();
    // On a stage you see the others on it.
    if (input.stage) void this.sync();
    return this.#info(stream);
  }

  /** Come onto someone's stream with your own camera (or a test picture): a part of its stage, ending with it. */
  async joinStage(ref: string, input: { camera?: string; microphone?: string; bitrateKbps?: number; fanout?: number; synthetic?: boolean } = {}): Promise<StreamInfo> {
    const found = this.#find(ref);
    const stage = found.stage ? this.#find(found.stage) : found;
    if (!stage.open) throw new Error(`"${stage.name}" has ended`);
    const me = this.#host.signer().author;
    if (stage.host === me) throw new Error("it's your own stream: you're on it");
    const already = [...this.#hosting.values()].find((h) => h.stream.stage === stage.id);
    if (already) return this.#info(already.stream);
    return this.start({ ...input, space: stage.space, name: this.#host.nameOf(me) ?? stage.name, stage: stage.id });
  }

  /** The stage a stream belongs to (its own id for the stream itself). */
  static stageOf(s: Pick<Stream, 'id' | 'stage'>): string {
    return s.stage ?? s.id;
  }

  /** Whether sync has anything to do: this computer streams or watches something. */
  get active(): boolean {
    return this.#hosting.size + this.#watching.size > 0;
  }

  /**
   * Bring this computer in line with the stages it is on or watches: watch every open part it isn't
   * watching yet, leave parts that ended, end its own part when the stream it is part of ended.
   * Called when stream announcements may have come in (and after starting or watching).
   */
  sync(): Promise<void> {
    if (this.#syncing) {
      this.#again = true;
      return this.#syncing;
    }
    this.#syncing = (async () => {
      do {
        this.#again = false;
        await this.#syncOnce().catch(() => {});
      } while (this.#again);
    })().finally(() => (this.#syncing = undefined));
    return this.#syncing;
  }

  async #syncOnce(): Promise<void> {
    if (!this.active) return;
    const all = this.#host.streams();
    const byId = new Map(all.map((s) => [s.id, s]));
    for (const [id, h] of [...this.#hosting]) if (h.stream.stage && byId.get(h.stream.stage)?.open === false) await this.stop(id).catch(() => {});
    for (const id of [...this.#watching.keys()]) if (byId.get(id)?.open === false) await this.#leaveOne(id);
    const stages = new Set<string>();
    for (const h of this.#hosting.values()) stages.add(LiveStreams.stageOf(h.stream));
    for (const id of this.#watching.keys()) {
      const s = byId.get(id);
      if (s) stages.add(LiveStreams.stageOf(s));
    }
    const now = Date.now();
    for (const s of all) {
      if (!s.open || !stages.has(LiveStreams.stageOf(s)) || this.#hosting.has(s.id) || this.#watching.has(s.id)) continue;
      if (now - (this.#missed.get(s.id) ?? 0) < 10_000) continue;
      await this.watch(s.id, {}, false).then(
        () => this.#missed.delete(s.id),
        () => this.#missed.set(s.id, Date.now()),
      );
    }
  }

  async stop(ref: string): Promise<void> {
    const id = this.#hosting.has(ref) ? ref : this.#find(ref).id;
    const hosting = this.#hosting.get(id);
    if (!hosting) {
      // Yours, but not streaming from here (this computer stopped, say): ended all the same.
      const stream = this.#find(id);
      if (stream.host !== this.#host.signer().author) throw new Error("that stream isn't yours");
      this.#host.announce(stream.space, { stream: id, open: false });
      return this.#host.changed();
    }
    this.#hosting.delete(id);
    hosting.end();
    hosting.preview.close();
    await hosting.source.close();
    this.#host.announce(hosting.stream.space, { stream: id, open: false });
    this.#host.changed();
  }

  /** Streams this device announced and isn't streaming any more (it stopped without ending them): ended. */
  endLeftOver(): void {
    const me = this.#host.signer();
    for (const s of this.#host.streams()) if (s.open && s.host === me.author && s.device === me.did && !this.#hosting.has(s.id)) this.#host.announce(s.space, { stream: s.id, open: false });
  }

  /** The cameras this computer can stream from. */
  async cameras(): Promise<string[]> {
    return (await streaming()).listCameras();
  }

  /** The microphones this computer can stream the sound of. */
  async microphones(): Promise<string[]> {
    return (await streaming()).listMicrophones();
  }

  // ---------------------------------------------------------------- the viewers

  /** Watch a stream: join its tree (passing it on to up to `fanout` others) and play it on a local page. */
  async watch(ref: string, options: { fanout?: number } = {}, syncing = true): Promise<StreamInfo> {
    const stream = this.#find(ref);
    if (!stream.open) throw new Error(`"${stream.name}" has ended`);
    const already = this.#watching.get(stream.id);
    if (already) return this.#info(stream);
    if (this.#hosting.has(stream.id)) throw new Error('you are streaming it');
    const dht = this.#need();
    const { DhtTransport, serveViewer, StreamNode, viewerUrl } = await streaming();
    const transport = new DhtTransport(dht);
    const verifying = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: stream.verify }, format: 'jwk' });
    const node = new StreamNode(verifying, {
      fanout: options.fanout ?? 4,
      key: b64u.decode(stream.secret),
      transport,
      prove: (link) => this.#prove(stream, link),
      admit: (proof, link) => this.#admit(stream, proof, link),
    });
    const watching: Watching = { node, server: undefined as unknown as Server, url: '', transport };
    node.on('chunk', (c: { t0: number; at: number }) => void (watching.behindMs = c.at - c.t0));
    try {
      await node.join(stream.key);
    } catch (error) {
      await node.close();
      throw error;
    }
    watching.server = await serveViewer(node);
    watching.url = viewerUrl(watching.server);
    this.#watching.set(stream.id, watching);
    node.on('orphaned', () => this.#host.changed());
    this.#host.changed();
    // Watching a stage is watching all of it: its guests too.
    if (syncing) void this.sync();
    return this.#info(stream);
  }

  /** Stop watching a stream: all of its stage (the stream and its guests' parts). */
  async leave(ref: string): Promise<void> {
    const all = this.#host.streams();
    const known = all.find((s) => s.id === ref) ?? (this.#watching.has(ref) ? undefined : this.#find(ref));
    const stage = known ? LiveStreams.stageOf(known) : ref;
    const parts = new Set([ref, stage, ...all.filter((s) => LiveStreams.stageOf(s) === stage).map((s) => s.id)]);
    for (const id of parts) await this.#leaveOne(id);
  }

  async #leaveOne(id: string): Promise<void> {
    const watching = this.#watching.get(id);
    if (!watching) return;
    this.#watching.delete(id);
    watching.server.close();
    await watching.node.close();
    this.#host.changed();
  }

  // ---------------------------------------------------------------- who may connect

  #prove(stream: Stream, link: Duplex): { proof: Proof; sig: string } {
    const me = this.#host.signer();
    const proof: Proof = { stream: stream.id, person: me.author, signer: me.did, key: (link as DhtSocket).publicKey.toString('hex'), time: new Date().toISOString() };
    return { proof, sig: b64u.encode(sign(utf8(canonicalJson(proof as unknown as Json)), me.keys.secretKey)) };
  }

  /** A member of the stream's space, proving it on this very connection. */
  #admit(stream: Stream, given: unknown, link: Duplex): boolean {
    try {
      const { proof, sig } = given as { proof: Proof; sig: string };
      const remote = (link as DhtSocket).remotePublicKey?.toString('hex');
      if (!proof || proof.stream !== stream.id || !remote || proof.key !== remote || !isDid(proof.signer)) return false;
      if (!verify(b64u.decode(sig), utf8(canonicalJson(proof as unknown as Json)), publicKeyFromDid(proof.signer))) return false;
      const person = this.#host.personOf(proof.signer);
      return person === proof.person && (person === stream.host || this.#host.member(stream.space, person));
    } catch {
      return false;
    }
  }

  #need(): HyperDHT {
    const dht = this.#host.dht();
    if (!dht) throw new Error('streams need your node online: keep the app (or "weave daemon") running');
    return dht;
  }

  async close(): Promise<void> {
    for (const id of [...this.#watching.keys()]) await this.#leaveOne(id);
    for (const id of [...this.#hosting.keys()]) await this.stop(id).catch(() => {});
  }
}
