import { createPublicKey, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DhtSocket, HyperDHT } from 'hyperswarm';
import { b64u, canonicalJson, isDid, publicKeyFromDid, sign, utf8, verify, type Did, type Json, type SigningIdentity } from '@weave/core';
import { cameraInput, capture, DhtTransport, listCameras, listMicrophones, serveViewer, StreamNode, StreamSource, streamKeys, synthetic, viewerUrl } from '@weave/stream';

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
 *
 * Every connection in the tree starts with a proof: who this is, signed by
 * their device key, bound to that very connection's DHT key, so it can't be
 * used on another. The streamer's node and every relay take only members of
 * the stream's space. The picture never touches the logs.
 */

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
    streams.set(id, { id, space, host: e.event.author, name: text(b.name, 80) || 'Live', key, verify: verifyKey, secret, ...(device ? { device } : {}), open: true, time: e.event.time });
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
  async start(input: { space: string; name: string; camera?: string; microphone?: string; bitrateKbps?: number; fanout?: number; synthetic?: boolean; channel?: string }): Promise<StreamInfo> {
    const dht = this.#need();
    const id = randomUUID();
    const keys = streamKeys();
    const transport = new DhtTransport(dht);
    const stream: Stream = { id, space: input.space, host: this.#host.signer().author, name: input.name.slice(0, 80) || 'Live', key: '', verify: '', secret: b64u.encode(keys.key), open: true, time: new Date().toISOString() };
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
    this.#host.announce(input.space, { stream: id, name: stream.name, key: stream.key, verify: stream.verify, secret: stream.secret, device: this.#host.signer().did, open: true });
    // In the chat as a message carrying the stream: Weave shows it as the stream's card, to watch right there.
    await this.#host.tell(input.space, id, `🔴 ${stream.name}`, input.channel);
    this.#host.changed();
    return this.#info(stream);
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
  cameras(): Promise<string[]> {
    return listCameras();
  }

  /** The microphones this computer can stream the sound of. */
  microphones(): Promise<string[]> {
    return listMicrophones();
  }

  // ---------------------------------------------------------------- the viewers

  /** Watch a stream: join its tree (passing it on to up to `fanout` others) and play it on a local page. */
  async watch(ref: string, options: { fanout?: number } = {}): Promise<StreamInfo> {
    const stream = this.#find(ref);
    if (!stream.open) throw new Error(`"${stream.name}" has ended`);
    const already = this.#watching.get(stream.id);
    if (already) return this.#info(stream);
    if (this.#hosting.has(stream.id)) throw new Error('you are streaming it');
    const transport = new DhtTransport(this.#need());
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
    return this.#info(stream);
  }

  async leave(ref: string): Promise<void> {
    const id = this.#watching.has(ref) ? ref : this.#find(ref).id;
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
    for (const id of [...this.#watching.keys()]) await this.leave(id);
    for (const id of [...this.#hosting.keys()]) await this.stop(id).catch(() => {});
  }
}
