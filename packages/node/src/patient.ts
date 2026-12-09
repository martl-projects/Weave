/*
 * A relayed line's patience (relayed.ts, storageserver.ts): on its own, with nothing imported, because the storage
 * node's server is in a browser's bundle too, where the relay's parts don't load.
 */

/**
 * How long a relay's line may be silent before either end gives it up. The relay's own protocol says 45 s (three of its
 * pings), and a phone with a big account is busy for longer than that in one go: decoding everything takes it 7 s and
 * more, several times over when a peer brings news (martl's iPhone, 9.12.2026: five peers through the relay, and half a
 * minute later the line was given up, again and again). A line that really ended is heard of by its WebSocket.
 */
export const RELAY_SILENT_MS = 4 * 60_000;

/** Give a relay's protocol (either end's) that patience: its own is three pings. */
export function patient(protocol: unknown): void {
  const p = protocol as { _failsafe?: ReturnType<typeof setTimeout>; _stream: { destroy(): void }; alive(): unknown };
  p.alive = function alive() {
    if (p._failsafe) clearTimeout(p._failsafe);
    p._failsafe = setTimeout(() => p._stream.destroy(), RELAY_SILENT_MS);
    (p._failsafe as { unref?(): void }).unref?.();
    return p;
  };
  p.alive();
}
