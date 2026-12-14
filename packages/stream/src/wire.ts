import type { Duplex } from 'node:stream';

/*
 * Frames on a stream connection: 1 byte kind, 4 bytes length, the bytes.
 * Kind 0 is a JSON control message, kind 1 a sealed chunk.
 */

export const CONTROL = 0;
export const CHUNK = 1;

export function frame(kind: number, bytes: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([head, bytes]);
}

export const control = (message: object): Buffer => frame(CONTROL, Buffer.from(JSON.stringify(message)));

/** Call onFrame for every whole frame that arrives on the socket. */
export function readFrames(socket: Duplex, onFrame: (kind: number, bytes: Buffer) => void): void {
  let buf: Buffer = Buffer.alloc(0);
  socket.on('data', (data: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, data]) : data;
    while (buf.length >= 5) {
      const length = buf.readUInt32BE(1);
      if (length > 16 * 1024 * 1024) return void socket.destroy(new Error('frame too large'));
      if (buf.length < 5 + length) break;
      const kind = buf[0]!;
      const bytes = buf.subarray(5, 5 + length);
      buf = buf.subarray(5 + length);
      onFrame(kind, bytes);
    }
  });
}
