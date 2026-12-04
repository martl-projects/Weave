import type { EventFields } from './events.ts';

/*
 * A sealed event says only "weave.sealed" on the outside. Readers drop one whose signer wasn't granted the kind
 * inside (a delegated key carries sealed events only of kinds it may sign), so a key that writes one it may not sign
 * writes something nobody counts, itself included. An always-on node did that for three days (4.12.2026): its key
 * signs rooms and nothing else, its routines told two contacts "I follow you" in their direct chats, didn't see their
 * own words among what counts, and said it again, an event every second and a half.
 *
 * So whoever seals an event notes its inner kind here, for the replica to look at before it signs (Replica.write).
 * Never part of the event: kept beside the fields, and gone with them.
 */
const kinds = new WeakMap<EventFields, string>();

/** Note what kind a sealed event holds. Returns the fields. */
export function sealedAs<T extends EventFields>(fields: T, inner: string): T {
  kinds.set(fields, inner);
  return fields;
}

/** The kind inside a sealed event about to be written, if its maker noted it. */
export const sealedKind = (fields: EventFields): string | undefined => kinds.get(fields);
