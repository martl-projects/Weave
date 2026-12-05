import type { Artifact, Did } from '@weave/core';

/*
 * Releases kept ahead (proposal AuFYptKZ, 5.12.2026). A release from Weave's own files (weave-releases) is a set of
 * encrypted blobs in its project, named by hash and key in the manifest's `parts`, not as wblob: references: members'
 * Weave doesn't fetch them ahead of time, so at first only the computer that released one has its files. When that
 * one was off, nobody could start Phil's Wiki Rush.
 *
 * Each person says per project, on each of their devices, whether this one keeps its releases: the latest of each
 * artifact, all of them, or none. What a device keeps it passes on like any blob, and where its places are held at a
 * storage node, it hands them to that one too, which gives them to the members while everyone is off. A device keeps
 * the latest releases its own person published anyway: theirs to hand out.
 */

/** What a device keeps of a project's releases: unset means it wasn't asked yet. */
export type KeepReleases = 'off' | 'latest' | 'all';
export const KEEP_RELEASES: readonly KeepReleases[] = ['off', 'latest', 'all'];

/** One release a device keeps: what it is, how big, and its files' blobs. */
export interface KeptRelease {
  id: string;
  app: string;
  name: string;
  tag: string;
  bytes: number;
  /** Released by this device's own person. */
  mine: boolean;
  parts: Array<{ hash: string; key: string }>;
}

/** A release's files as blobs (only a release from Weave's own files has them), and their size. */
function partsOf(a: Artifact): { parts: KeptRelease['parts']; bytes: number } {
  const parts: KeptRelease['parts'] = [];
  let bytes = 0;
  for (const asset of Object.values(a.manifest.install?.assets ?? {})) {
    if (!asset?.parts?.length) continue;
    parts.push(...asset.parts);
    bytes += asset.size ?? 0;
  }
  return { parts, bytes };
}

/**
 * The releases of a project a device keeps, newest first: by its setting, and its own person's latest anyway.
 * `artifacts` as artifactsOf gives them (newest first). Only releases with blobs: one from GitHub is fetched there.
 */
export function releasesToKeep(artifacts: Artifact[], keep: KeepReleases | undefined, me: Did): KeptRelease[] {
  const out: KeptRelease[] = [];
  const latest = new Set<string>();
  for (const a of artifacts) {
    const first = !latest.has(a.manifest.app);
    latest.add(a.manifest.app);
    const mine = a.author === me;
    const kept = keep === 'all' || (first && (keep === 'latest' || mine));
    if (!kept) continue;
    const { parts, bytes } = partsOf(a);
    if (!parts.length) continue;
    out.push({ id: a.id, app: a.manifest.app, name: a.manifest.name, tag: a.tag, bytes, mine, parts });
  }
  return out;
}

/** What a project offers to keep: every release with blobs, by the same rule as `all`. */
export const releasesOffered = (artifacts: Artifact[], me: Did): KeptRelease[] => releasesToKeep(artifacts, 'all', me);
