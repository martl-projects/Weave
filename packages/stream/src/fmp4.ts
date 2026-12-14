/*
 * Cuts fragmented MP4 (as ffmpeg writes it with empty_moov and frag_duration)
 * into what a stream sends: the init segment (ftyp + moov) once, then one piece
 * per fragment (moof + mdat), marked when its first sample is a keyframe so a
 * viewer joining late knows where to start.
 */

export interface Piece {
  init: boolean;
  keyframe: boolean;
  bytes: Uint8Array;
}

const type = (b: Buffer, at: number): string => b.toString('latin1', at + 4, at + 8);

export class Fmp4Cutter {
  private buf = Buffer.alloc(0);
  private init: Buffer[] = [];
  private moof?: Buffer;
  private sentInit = false;
  private defaultFlags = 0;
  /** The picture's track: only its first sample says whether a fragment starts at a keyframe. */
  private videoTrack?: number;

  /** Feed bytes as they come; returns the pieces they complete. */
  push(data: Uint8Array): Piece[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : Buffer.from(data);
    const out: Piece[] = [];
    for (;;) {
      if (this.buf.length < 8) break;
      let size = this.buf.readUInt32BE(0);
      let head = 8;
      if (size === 1) {
        if (this.buf.length < 16) break;
        size = Number(this.buf.readBigUInt64BE(8));
        head = 16;
      }
      if (size < head) throw new Error(`fmp4: bad box size ${size}`);
      if (this.buf.length < size) break;
      const box = this.buf.subarray(0, size);
      this.buf = this.buf.subarray(size);
      const t = type(box, 0);
      if (t === 'ftyp' || t === 'moov') {
        this.init.push(Buffer.from(box));
        if (t === 'moov') {
          this.defaultFlags = trexFlags(box);
          this.videoTrack = videoTrackOf(box);
          out.push({ init: true, keyframe: false, bytes: Buffer.concat(this.init) });
          this.sentInit = true;
        }
      } else if (t === 'moof') {
        this.moof = Buffer.from(box);
      } else if (t === 'mdat' && this.moof && this.sentInit) {
        out.push({ init: false, keyframe: firstIsSync(this.moof, this.defaultFlags, this.videoTrack), bytes: Buffer.concat([this.moof, box]) });
        this.moof = undefined;
      }
    }
    return out;
  }
}

/** Child boxes of a container box's payload. */
function* children(b: Buffer, from: number, to: number): Generator<{ t: string; at: number; end: number }> {
  let at = from;
  while (at + 8 <= to) {
    const size = b.readUInt32BE(at);
    if (size < 8 || at + size > to) return;
    yield { t: type(b, at), at, end: at + size };
    at += size;
  }
}

/** moov/mvex/trex default_sample_flags, the fallback when a fragment says nothing. */
function trexFlags(moov: Buffer): number {
  for (const c of children(moov, 8, moov.length)) {
    if (c.t !== 'mvex') continue;
    for (const d of children(moov, c.at + 8, c.end)) if (d.t === 'trex') return moov.readUInt32BE(d.at + 8 + 4 + 16);
  }
  return 0;
}

/** The track id of the moov's video track (its handler is "vide"). */
function videoTrackOf(moov: Buffer): number | undefined {
  for (const trak of children(moov, 8, moov.length)) {
    if (trak.t !== 'trak') continue;
    let id: number | undefined;
    let video = false;
    for (const c of children(moov, trak.at + 8, trak.end)) {
      if (c.t === 'tkhd') id = moov.readUInt32BE(c.at + (moov[c.at + 8] === 1 ? 28 : 20));
      if (c.t === 'mdia') for (const d of children(moov, c.at + 8, c.end)) if (d.t === 'hdlr' && moov.toString('latin1', d.at + 16, d.at + 20) === 'vide') video = true;
    }
    if (video) return id;
  }
  return undefined;
}

const NON_SYNC = 0x00010000;

/** Whether the fragment's first video sample is a sync sample (a keyframe); a fragment without picture isn't one. */
function firstIsSync(moof: Buffer, fallback: number, videoTrack?: number): boolean {
  for (const traf of children(moof, 8, moof.length)) {
    if (traf.t !== 'traf') continue;
    let flags = fallback;
    for (const c of children(moof, traf.at + 8, traf.end)) {
      const fullFlags = moof.readUInt32BE(c.at + 8) & 0xffffff;
      if (c.t === 'tfhd' && videoTrack !== undefined && moof.readUInt32BE(c.at + 12) !== videoTrack) break;
      if (c.t === 'tfhd') {
        let p = c.at + 12 + 4; // track_ID
        if (fullFlags & 0x1) p += 8;
        if (fullFlags & 0x2) p += 4;
        if (fullFlags & 0x8) p += 4;
        if (fullFlags & 0x10) p += 4;
        if (fullFlags & 0x20) flags = moof.readUInt32BE(p);
      } else if (c.t === 'trun') {
        let p = c.at + 12 + 4; // sample_count
        if (fullFlags & 0x1) p += 4;
        if (fullFlags & 0x4) return (moof.readUInt32BE(p) & NON_SYNC) === 0;
        if (fullFlags & 0x400) {
          if (fullFlags & 0x100) p += 4;
          if (fullFlags & 0x200) p += 4;
          return (moof.readUInt32BE(p) & NON_SYNC) === 0;
        }
        return (flags & NON_SYNC) === 0;
      }
    }
  }
  return false;
}
