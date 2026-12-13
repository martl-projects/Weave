import { describe, expect, it } from 'vitest';
import { b64u, fileKey, formatBlobRef, formatFileRef, parseBlobRef, parseFileRef } from '@weave/core';
import { saveAttachment } from '../src/renderer/saving.ts';

describe('saving a file from a chat', () => {
  const large = formatFileRef({ root: b64u.encode(new Uint8Array(32).fill(7)), key: b64u.encode(fileKey()) });
  const ways = (fetched: unknown) => {
    const done: string[] = [];
    return { done, fetchBlob: async () => (done.push('fetch'), fetched), save: async () => void done.push('save') };
  };

  it('saves a large file by its own address, without asking the blob store for it', async () => {
    expect(parseFileRef(large)).toBeTruthy();
    const w = ways(undefined);
    await saveAttachment({ ref: large }, w);
    expect(w.done).toEqual(['save']);
  });

  it('fetches a small file first, and saves it once it is here', async () => {
    const small = formatBlobRef({ hash: b64u.encode(new Uint8Array(32).fill(1)), key: b64u.encode(new Uint8Array(32).fill(2)) });
    expect(parseBlobRef(small)).toBeTruthy();
    expect(parseFileRef(small)).toBeFalsy();
    const w = ways('blob:here');
    await saveAttachment({ ref: small }, w);
    expect(w.done).toEqual(['fetch', 'save']);
  });

  it('saves nothing of a small file that could not be fetched', async () => {
    const small = formatBlobRef({ hash: b64u.encode(new Uint8Array(32).fill(1)), key: b64u.encode(new Uint8Array(32).fill(2)) });
    const w = ways(undefined);
    await saveAttachment({ ref: small }, w);
    expect(w.done).toEqual(['fetch']);
  });
});
