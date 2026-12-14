import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readdirSync } from 'node:fs';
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
  /** The input brings no sound (a camera without a microphone): silence goes in its place, so every stream has a sound track. */
  silent?: boolean;
}

/** The codecs a viewer's player is set up with: H.264 Constrained Baseline (level 3.1), and AAC-LC sound. */
export const CODEC = 'video/mp4; codecs="avc1.42c01f,mp4a.40.2"';

export function capture(source: StreamSource, options: CaptureOptions = {}): ChildProcess {
  const fps = options.fps ?? 30;
  const kbps = options.bitrateKbps ?? 2500;
  // The test picture comes with silence; so does an input without sound of its own. ffmpeg takes the one picture
  // and the one sound there is, whichever input brings it.
  const silence = ['-re', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono'];
  const input = options.input ? [...options.input, ...(options.silent ? silence : [])] : ['-re', '-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=${fps}`, ...silence];
  // A camera gives what it gives: at most 720p, at the stream's frame rate (what the codec setup is for).
  const fit = options.input ? ['-vf', `scale=-2:'min(720,ih)',fps=${fps}`] : [];
  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-hide_banner', '-loglevel', 'error',
      ...input,
      ...fit,
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
      '-profile:v', 'baseline', '-level', '3.1', '-pix_fmt', 'yuv420p',
      '-g', String(fps), '-keyint_min', String(fps), '-sc_threshold', '0',
      '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${Math.round(kbps / 4)}k`,
      '-c:a', 'aac', '-b:a', '96k', '-ar', '48000', '-ac', '1',
      // A fragment every 200 ms, and a new one at every keyframe: a camera's frames don't line up with 200 ms, and a
      // keyframe inside a fragment is one a viewer joining can't start at.
      '-f', 'mp4', '-movflags', 'empty_moov+default_base_moof+frag_keyframe', '-frag_duration', String((options.fragmentMs ?? 200) * 1000),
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

/** The cameras ffmpeg can open on this computer, by the names it takes (DirectShow's on Windows, AVFoundation's on a Mac, /dev/video* on Linux). */
export function listCameras(): Promise<string[]> {
  if (process.platform === 'linux') {
    try {
      return Promise.resolve(readdirSync('/dev').filter((f) => /^video\d+$/.test(f)).map((f) => `/dev/${f}`));
    } catch {
      return Promise.resolve([]);
    }
  }
  const args = process.platform === 'win32' ? ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'] : ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''];
  return new Promise((resolve) =>
    execFile('ffmpeg', args, { timeout: 10_000, windowsHide: true }, (_error, stdout, stderr) => {
      const text = `${stdout}${stderr}`;
      if (process.platform === 'win32') return resolve([...text.matchAll(/"([^"]+)" \(video\)/g)].map((m) => m[1]!));
      // AVFoundation: the video devices come first, as "[n] Name", until the audio ones.
      const video = text.split(/audio devices/i)[0] ?? '';
      resolve([...video.matchAll(/\[(\d+)\] (.+)/g)].map((m) => m[2]!.trim()).filter((n) => !/^Capture screen/i.test(n)));
    }),
  );
}

/** The microphones ffmpeg can open on this computer (Windows and Mac; on Linux the default one is taken). */
export function listMicrophones(): Promise<string[]> {
  if (process.platform === 'linux') return Promise.resolve([]);
  const args = process.platform === 'win32' ? ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'] : ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''];
  return new Promise((resolve) =>
    execFile('ffmpeg', args, { timeout: 10_000, windowsHide: true }, (_error, stdout, stderr) => {
      const text = `${stdout}${stderr}`;
      if (process.platform === 'win32') return resolve([...text.matchAll(/"([^"]+)" \(audio\)/g)].map((m) => m[1]!));
      const audio = text.split(/audio devices/i)[1] ?? '';
      resolve([...audio.matchAll(/\[(\d+)\] (.+)/g)].map((m) => m[2]!.trim()));
    }),
  );
}

export interface CameraMode {
  /** Compressed by the camera (mjpeg), or raw in this pixel format. */
  vcodec?: string;
  pixelFormat?: string;
  width: number;
  height: number;
  fps: number;
}

/**
 * The mode to open a camera in: up to 720p at 25 frames a second or more, the largest such. A camera's own default is
 * often its largest raw picture at 5 or 10 frames a second (USB can't carry more), which plays as a slow slideshow.
 */
export function bestMode(modes: CameraMode[]): CameraMode | undefined {
  const fluent = modes.filter((m) => m.fps >= 25 && m.height <= 720);
  // Larger first; at the same size a raw picture (nothing to unpack) before a compressed one.
  return fluent.sort((a, b) => b.width * b.height - a.width * a.height || Number(!!a.vcodec) - Number(!!b.vcodec))[0];
}

/** A DirectShow camera's modes, as ffmpeg lists them. */
export function cameraModes(name: string): Promise<CameraMode[]> {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) =>
    execFile('ffmpeg', ['-hide_banner', '-f', 'dshow', '-list_options', 'true', '-i', `video=${name}`], { timeout: 10_000, windowsHide: true }, (_error, stdout, stderr) => {
      const modes: CameraMode[] = [];
      for (const m of `${stdout}${stderr}`.matchAll(/(vcodec|pixel_format)=(\S+)\s+min s=(\d+)x(\d+) fps=([\d.]+)\s+max s=(\d+)x(\d+) fps=([\d.]+)/g)) {
        modes.push({ ...(m[1] === 'vcodec' ? { vcodec: m[2]! } : { pixelFormat: m[2]! }), width: Number(m[6]), height: Number(m[7]), fps: Number(m[8]) });
      }
      resolve(modes);
    }),
  );
}

/** ffmpeg's input arguments for a camera (in its best mode) and, if given, a microphone (by the names listCameras and listMicrophones give). */
export async function cameraInput(name: string, microphone?: string): Promise<string[]> {
  if (process.platform === 'win32') {
    const mode = bestMode(await cameraModes(name));
    const asked = mode ? [...(mode.vcodec ? ['-vcodec', mode.vcodec] : ['-pixel_format', mode.pixelFormat!]), '-video_size', `${mode.width}x${mode.height}`, '-framerate', String(mode.fps)] : [];
    return ['-f', 'dshow', '-rtbufsize', '128M', ...asked, '-i', `video=${name}${microphone ? `:audio=${microphone}` : ''}`];
  }
  if (process.platform === 'darwin') return ['-f', 'avfoundation', '-framerate', '30', '-i', `${name}:${microphone ?? 'none'}`];
  return ['-f', 'v4l2', '-i', name, ...(microphone ? ['-f', 'pulse', '-i', 'default'] : [])];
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
