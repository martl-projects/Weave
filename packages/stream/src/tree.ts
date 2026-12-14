import { EventEmitter } from 'node:events';
import type { KeyObject } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { checkChunk, INIT, KEYFRAME, openChunk, sealChunk, type Chunk, type StreamKeys } from './chunk.ts';
import { TcpTransport, type Transport } from './transport.ts';
import { CHUNK, CONTROL, control, frame, readFrames } from './wire.ts';

/*
 * A live stream as a tree of relays, first stage: one tree, pushed, cut through.
 *
 * The streamer's node is the root and the coordinator. A node joining asks it
 * for a parent; the coordinator places it breadth-first under the shallowest
 * node with a free slot (each forwards to at most `fanout` children; a node
 * that only watches takes none). The node connects to that parent and from
 * then on every chunk is pushed down to it: a node checks the streamer's
 * signature and writes the same bytes to its children at once, before doing
 * anything else with them. No asking, no waiting for a whole segment.
 *
 * A child gets the init segment and the chunks since the last keyframe first,
 * so it can start playing. When a parent goes away its children ask the
 * coordinator again and are placed elsewhere, away from their own subtree.
 *
 * Every node listens at one address (its transport's: a port on this computer,
 * or a public key on Weave's DHT). The first frame on a connection says what
 * it is: a child coming to be fed, or, at the streamer's node, someone joining.
 */

export interface NodeOptions {
  /** Children this node forwards to: 0 for a node that only watches. */
  fanout: number;
  /** Delay added to everything this node sends, standing in for a network hop (ms). */
  hopDelay?: number;
  /** The stream key, for a node that watches: without it a node only relays. */
  key?: Uint8Array;
  name?: string;
  /** How it reaches others; TCP on this computer by default. */
  transport?: Transport;
  /** What this node says about itself on a connection it opens (Weave: who it is, signed, bound to that connection). */
  prove?: (link: Duplex) => unknown;
  /** Whether to take a connection, from what its other end said: without it, everyone is taken. */
  admit?: (proof: unknown, link: Duplex) => boolean;
}

interface Placed {
  id: string;
  address: string;
  fanout: number;
  parent?: string;
  depth: number;
  children: Set<string>;
}

type Hello = ({ type: 'child'; id: string } | { type: 'join'; id: string; address: string; fanout: number } | { type: 'lost'; id: string }) & { proof?: unknown };

/** At most this many chunks since a keyframe are kept (10 s): if keyframes stop coming, a newcomer isn't sent the whole stream. */
export const MAX_SINCE_KEY = 50;

/** What a node keeps to start a newcomer: the init segment and everything since the last keyframe. */
class StartCache {
  init?: Buffer;
  sinceKey: Buffer[] = [];
  add(bytes: Buffer, flags: number): void {
    if (flags & INIT) {
      this.init = bytes;
      this.sinceKey = [];
    } else if (flags & KEYFRAME) this.sinceKey = [bytes];
    else if (this.sinceKey.length && this.sinceKey.length < MAX_SINCE_KEY) this.sinceKey.push(bytes);
    else if (this.sinceKey.length) this.sinceKey = [];
  }
  frames(): Buffer[] {
    return [...(this.init ? [this.init] : []), ...this.sinceKey].map((b) => frame(CHUNK, b));
  }
}

const debug = (...args: unknown[]): void => void (process.env.STREAM_DEBUG && console.error(...args));

export class StreamNode extends EventEmitter {
  readonly id: string;
  /** Where others reach this node. */
  address = '';
  depth = 0;
  parentId?: string;
  /** Bytes this node has written to its children: its upload. */
  sent = 0;
  received = 0;
  rejected = 0;
  /** The last chunk taken (its seq). */
  last?: number;
  protected children = new Map<Duplex, string>();
  protected cache = new StartCache();
  protected transport: Transport;
  protected verifying: KeyObject;
  protected options: NodeOptions;
  private parent?: Duplex;
  private coordinator?: Duplex;
  private closed = false;

  constructor(verifying: KeyObject, options: NodeOptions) {
    super();
    this.verifying = verifying;
    this.options = options;
    this.transport = options.transport ?? new TcpTransport();
    this.id = options.name ?? Math.random().toString(36).slice(2, 10);
  }

  get childCount(): number {
    return this.children.size;
  }

  async listen(): Promise<void> {
    this.address = await this.transport.listen((link) => {
      link.on('error', (e: Error) => debug('incoming', this.id, e.message));
      let first = true;
      readFrames(link, (kind, bytes) => {
        if (kind !== CONTROL) return;
        const message = JSON.parse(bytes.toString()) as Hello;
        if (first && this.options.admit && !this.options.admit(message.proof, link)) {
          debug('refused', this.id, message.type);
          return void link.destroy();
        }
        if (first) this.onHello(link, message);
        else this.onLater(link, message);
        first = false;
      });
    });
  }

  protected onHello(link: Duplex, hello: Hello): void {
    if (hello.type !== 'child') return void link.destroy();
    this.children.set(link, hello.id);
    link.on('close', () => this.children.delete(link));
    for (const f of this.cache.frames()) this.send(link, f);
  }

  /** Control frames after the first: only the coordinator takes any. */
  protected onLater(_link: Duplex, _message: Hello): void {}

  /** Join a stream through its coordinator (the streamer's node, at that address); resolves once placed. */
  async join(coordinator: string): Promise<void> {
    await this.listen();
    const link = this.transport.connect(coordinator);
    this.coordinator = link;
    const done = new Promise<void>((resolve, reject) => {
      link.once('error', (e: Error) => reject(new Error(`the stream turned this node away, or went (${e.message})`)));
      link.once('close', () => reject(new Error('the stream turned this node away, or went')));
      readFrames(link, (kind, bytes) => {
        if (kind !== CONTROL) return;
        const message = JSON.parse(bytes.toString()) as { type: string; parent?: { id: string; address: string }; depth?: number };
        if (message.type === 'place' && message.parent) {
          this.depth = message.depth!;
          this.attach(message.parent);
          resolve();
        }
      });
    });
    link.on('error', (e: Error) => debug('coordinator link', this.id, e.message));
    link.write(control({ type: 'join', id: this.id, address: this.address, fanout: this.options.fanout, proof: this.options.prove?.(link) }));
    await done;
  }

  private attach(parent: { id: string; address: string }): void {
    this.parent?.destroy();
    this.parentId = parent.id;
    const link = this.transport.connect(parent.address);
    this.parent = link;
    readFrames(link, (kind, bytes) => kind === CHUNK && this.onChunk(bytes));
    link.write(control({ type: 'child', id: this.id, proof: this.options.prove?.(link) }));
    link.on('error', (e: Error) => debug('parent link', this.id, e.message));
    link.on('close', () => {
      if (this.parent !== link || this.closed) return;
      this.parent = undefined;
      this.emit('orphaned');
      this.coordinator?.write(control({ type: 'lost', id: this.id }));
    });
  }

  protected send(link: Duplex, bytes: Buffer): void {
    this.sent += bytes.length;
    if (this.options.hopDelay) setTimeout(() => !link.destroyed && link.write(bytes), this.options.hopDelay);
    else if (!link.destroyed) link.write(bytes);
  }

  /** Pass on first, then look. */
  protected forward(bytes: Buffer, flags: number): void {
    const f = frame(CHUNK, bytes);
    for (const child of this.children.keys()) this.send(child, f);
    this.cache.add(bytes, flags);
  }

  private onChunk(bytes: Buffer): void {
    const head = checkChunk(bytes, this.verifying);
    if (!head) return void this.rejected++;
    // A new parent starts a node with what it keeps: what this node already has isn't passed on twice.
    if (this.last !== undefined && head.seq <= this.last) return;
    this.last = head.seq;
    const at = Date.now();
    this.received += bytes.length;
    this.forward(bytes, head.flags);
    this.emit('chunk', { ...head, at, depth: this.depth });
    if (this.options.key) this.emit('media', openChunk(bytes, this.options.key));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.parent?.destroy();
    this.coordinator?.destroy();
    for (const child of this.children.keys()) child.destroy();
    await this.transport.close();
  }
}

/** The streamer's node: the root of the tree, its coordinator, and where chunks are sealed. */
export class StreamSource extends StreamNode {
  private placed = new Map<string, Placed>();
  private seq = 0;
  private keys: StreamKeys;

  constructor(keys: StreamKeys, options: NodeOptions) {
    super(keys.verifying, { ...options, name: 'source' });
    this.keys = keys;
  }

  async start(): Promise<void> {
    await this.listen();
    this.placed.set(this.id, { id: this.id, address: this.address, fanout: this.options.fanout, depth: 0, children: new Set() });
  }

  protected override onHello(link: Duplex, hello: Hello): void {
    if (hello.type === 'child') return super.onHello(link, hello);
    if (hello.type !== 'join') return void link.destroy();
    const id = hello.id;
    this.placed.set(id, { id, address: hello.address, fanout: hello.fanout, depth: 0, children: new Set() });
    this.place(id, link);
    link.on('close', () => this.leave(id));
  }

  protected override onLater(link: Duplex, message: Hello): void {
    if (message.type === 'lost') this.place(message.id, link);
  }

  /** Under the shallowest node with a free slot that isn't in the newcomer's own subtree. */
  private place(id: string, link: Duplex): void {
    const node = this.placed.get(id);
    if (!node) return;
    if (node.parent) this.placed.get(node.parent)?.children.delete(id);
    const mine = this.subtree(id);
    const queue = [this.id];
    while (queue.length) {
      const candidate = this.placed.get(queue.shift()!)!;
      if (!mine.has(candidate.id) && candidate.children.size < candidate.fanout) {
        candidate.children.add(id);
        node.parent = candidate.id;
        this.setDepth(id, candidate.depth + 1);
        link.write(control({ type: 'place', parent: { id: candidate.id, address: candidate.address }, depth: node.depth }));
        this.emit('audience');
        return;
      }
      queue.push(...[...candidate.children].filter((c) => !mine.has(c) && this.placed.has(c)));
    }
    // Nowhere to go: every slot is taken. Left out until someone leaves.
  }

  private setDepth(id: string, depth: number): void {
    const node = this.placed.get(id);
    if (!node) return;
    node.depth = depth;
    for (const c of node.children) this.setDepth(c, depth + 1);
  }

  private subtree(id: string): Set<string> {
    const out = new Set<string>([id]);
    for (const c of this.placed.get(id)?.children ?? []) for (const d of this.subtree(c)) out.add(d);
    return out;
  }

  private leave(id: string): void {
    const node = this.placed.get(id);
    if (!node) return;
    if (node.parent) this.placed.get(node.parent)?.children.delete(id);
    this.placed.delete(id);
    this.emit('audience');
    // Its children find out from their broken connection and ask again.
  }

  /** The tree as the coordinator sees it: depth per node. */
  depths(): Map<string, number> {
    return new Map([...this.placed.values()].map((n) => [n.id, n.depth]));
  }

  /** Seal a piece of media and push it down the tree. */
  publish(payload: Uint8Array, flags: number, t0 = Date.now()): Chunk {
    const chunk: Chunk = { seq: this.seq++, t0, flags, payload };
    const bytes = Buffer.from(sealChunk(chunk, this.keys));
    this.forward(bytes, flags);
    this.emit('chunk', { seq: chunk.seq, t0, flags, at: t0, depth: 0 });
    // The streamer's own picture, for its preview.
    this.emit('media', chunk);
    return chunk;
  }
}
