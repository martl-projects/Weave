import { spawn, type ChildProcess } from 'node:child_process';
import { Fmp4Cutter } from './fmp4.ts';
import { INIT, KEYFRAME } from './chunk.ts';
import type { StreamSource } from './tree.ts';

/*
 * What the streamer sends: ffmpeg encodes (a test picture for now, a camera or
 * OBS later) as fragmented MP4 in 200 ms fragments, a keyframe every second,
 * tuned for latency (no B-frames, no lookahead); each fragment is published as
 * it comes out of the encoder.
 */

export interface CaptureOptions {
  /** ffmpeg input arguments; a moving test picture with a clock by default. */
  input?: string[];
  fragmentMs?: number;
  bitrateKbps?: number;
  fps?: number;
}

/** The codec a viewer's player is set up with (H.264 Constrained Baseline, level 3.1). */
export const CODEC = 'video/mp4; codecs="avc1.42c01f"';

export function capture(source: StreamSource, options: CaptureOptions = {}): ChildProcess {
  const fps = options.fps ?? 30;
  const kbps = options.bitrateKbps ?? 2500;
  const input = options.input ?? ['-re', '-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=${fps}`];
  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-hide_banner', '-loglevel', 'error',
      ...input,
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
      '-profile:v', 'baseline', '-level', '3.1', '-pix_fmt', 'yuv420p',
      '-g', String(fps), '-keyint_min', String(fps), '-sc_threshold', '0',
      '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${Math.round(kbps / 4)}k`,
      '-an',
      '-f', 'mp4', '-movflags', 'empty_moov+default_base_moof', '-frag_duration', String((options.fragmentMs ?? 200) * 1000),
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const cutter = new Fmp4Cutter();
  ffmpeg.stdout!.on('data', (data: Buffer) => {
    for (const piece of cutter.push(data)) source.publish(piece.bytes, piece.init ? INIT : piece.keyframe ? KEYFRAME : 0);
  });
  return ffmpeg;
}

/** Without ffmpeg: chunks of the right size and rhythm, for tests and quick runs. */
export function synthetic(source: StreamSource, options: { fragmentMs?: number; bitrateKbps?: number } = {}): () => void {
  const ms = options.fragmentMs ?? 200;
  const bytes = Math.round(((options.bitrateKbps ?? 2500) * 1000 * ms) / 8000);
  source.publish(Buffer.alloc(800), INIT);
  let n = 0;
  const timer = setInterval(() => source.publish(Buffer.alloc(bytes, n), n++ % Math.round(1000 / ms) === 0 ? KEYFRAME : 0), ms);
  return () => clearInterval(timer);
}
