import { parseFileRef } from '@weave/core';

/**
 * Save a file from a chat. A small one (wblob:) is fetched whole first, and saved once it is here. A large one (wfile:)
 * is saved by its own address, in ranges, and never asked of the blob store: that knows no such reference, so it waited
 * a minute and said nobody online had the file, and the file was never saved, not even on the computer it was sent from.
 */
export async function saveAttachment(file: { ref: string }, ways: { fetchBlob(): Promise<unknown>; save(): Promise<void> }): Promise<void> {
  if (!parseFileRef(file.ref) && !(await ways.fetchBlob())) return; // The card's state says what went wrong.
  await ways.save();
}
