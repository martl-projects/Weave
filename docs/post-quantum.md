# Post-quantum: Weave's key exchange, hybrid

Work item: "Post-quantum: move Weave's key exchange to hybrid ML-KEM now, signatures next" (Weave, ideas, tU-hq4KG).
Started 3.12.2026, after the NSA's "Immediate Actions to Push Toward Post-Quantum" of 2.12.2026.

## What is at risk

Weave's logs are replicated: whoever is in a space, and every storage node that holds it, keeps its sealed events for
good. What protects them is symmetric (XChaCha20-Poly1305, 256 bit) and holds. What hands out the symmetric keys is
X25519, and that falls to a quantum computer or to better cryptanalysis. Whoever keeps the logs today opens them then
("harvest now, decrypt later").

| Where | Today | Step |
|---|---|---|
| A box to an identity (`boxTo`: a space's key to each member, invites, knocks, requests, settings) | ephemeral X25519 to the recipient's key | 1, built |
| Direct chats (`pairKey`) | static X25519 between two identities, no forward secrecy | 2, built |
| A connection to a storage node (`wspeer.ts`) | ephemeral X25519 | 3 |
| Identity and every signature | Ed25519 | 4 |

Until 3.12.2026 a key's v1 log went to everyone who shared a space with its person, with the sealed events of the
person's other places in it (ec2faea closed that). Those copies are out, and what they hold is sealed with keys
handed out by X25519: the reason step 1 ends with new keys for every space.

## Step 1: hybrid boxes (built)

**The KEM key.** Every Ed25519 key that boxes are sealed to has an ML-KEM-768 key beside it, made from the Ed25519
key's 32-byte seed:

    d = SHA-256("weave/kem-seed/v1/d" ‖ seed)      z = SHA-256("weave/kem-seed/v1/z" ‖ seed)
    (ek, dk) = ML-KEM-768.KeyGen(d ‖ z)

So every device that holds the encryption key has the KEM key, with nothing new to keep, back up or hand to another
device. Breaking the curve yields the key's scalar, not its seed (the scalar is a hash of the seed), so the KEM key
does not fall with the X25519 one.

**Saying it.** A node publishes, once per encryption key, a public event `weave.kem` with

    { key: <the Ed25519 key>, kem: <ek, 1184 bytes>, sig: Ed25519(key, "weave/kem/v1" ‖ ek) }

The inner signature is the encryption key's own, so it doesn't matter which device or agent signed the event. A node
takes an announcement only if that signature holds, and keeps to the first one it saw for a key. A person's
encryption key is named in their identity event by the root key (which is not on disk); the KEM key hangs on the
encryption key, so no root key is needed to add it.

**The box.** Where the recipient's KEM key is known, `boxTo` makes

    { v: 2, epk, kct, nonce, ct }
    x  = X25519(ephemeral, recipient)                (as before)
    (kct, k) = ML-KEM-768.Encaps(ek)
    key = SHA-256("weave/box-key/v2" ‖ x ‖ k ‖ epk ‖ recipientX ‖ SHA-256(ek) ‖ SHA-256(kct))
    ct  = XChaCha20-Poly1305(key, nonce, aad "weave/box/v2")

The key needs both secrets and binds everything the two sides saw. A box without `v` is the old kind and opens as
before; a box that says 2 is never tried as 1, and a `v` this Weave doesn't know is refused.

**Sizes.** A KEM key is 1184 bytes (1579 characters in an event), said once per encryption key. A hybrid box carries
1088 bytes more (1451 characters): a new key for a space of 10 members grows by about 14.5 KB, of 100 members by
145 KB. Making the KEM key takes a fraction of a millisecond once per key and process; sealing and opening a box
likewise.

**Old and new together.** A node says its KEM key only when it can open hybrid boxes, so nobody gets one they can't
open, with one exception: a person with a device still on an older Weave. Their new device says the KEM key, and
from then on that old device can't open what is sealed to them. It shows as "waiting for the key" there until it is
updated. Older nodes ignore `weave.kem` (an unknown public kind).

**What a quantum attacker can still do.** Forge an Ed25519 signature later and announce a KEM key of their own for
someone who never said one: an active attack on the future, not a reading of what was recorded, and closed by the
first-word rule for every key that has spoken. Step 4 closes it for good.

### Groups and projects move at once (built)

martl, 3.12.2026: migrate at once, latecomers get no box.

- **A space's key goes out hybrid only** (`rekey`, and the keys handed to someone who missed one): to members whose
  ML-KEM key is known. One box sealed with X25519 alone in a replicated log would give the key to whoever breaks the
  curve, however the others were sealed.
- **Every space gets a new key at once.** At its next round of duties, a node that may rotate a space's key, has said
  its own ML-KEM key and whose key may sign new keys (not an always-on node's or an agent's, as a rule) looks at the
  space's newest key: if that wasn't handed out by a rekey whose boxes are all hybrid, it makes a new one
  (`rotateForQuantum`). A space of one is left alone. After that the newest key is hybrid, so nobody makes another.
- **A member whose Weave is from before** gets no box. To the others' nodes they are then behind in that space, like
  someone who missed a key: they read nothing new there, and what they write isn't taken, until their Weave is
  updated. It then says its ML-KEM key, and at the next round a node that may rotate the key hands them the key they
  missed (`handMissedKeys`: who was a member when a key was made was meant to get it). What they wrote meanwhile
  arrives then. Until someone who holds the key and may hand it on is running, they wait.
- What was written before stays as it is: it was sealed with keys that are already out.
- **A notice first.** Right before a space's first hybrid key, the node that makes it writes a message there under the
  key so far, in German and English, if anyone in the space hasn't said an ML-KEM key: the space is sealed against
  quantum computers from now on, and a Weave before 0.42 has to be updated to go on reading and being read. A peer
  behind in the space gets that message with the keys it can't open, and nothing else of the space. A Weave that
  knows hybrid keys doesn't show it.
- **Keys handed over in other ways are hybrid only too** (4.12.2026; Weave has few members yet, so the strict cut
  over machinery for older ones). A space's keys given to someone let in (`gift`: through a group, a knock answered,
  a membership, a company's sign-in group, a release channel's maintainers) go only to a Weave that said its ML-KEM
  key. Letting in by itself waits and looks again at the next round; by hand (a knock, a membership) it says that
  the person needs a newer Weave first. The keys of boards only some may read (`boardKeyFor`) likewise, and a board
  whose current key went out sealed with X25519 alone gets a new one, once.

### Still to do in step 1

- **In the app:** nothing says yet that a space has moved, or who in it is waiting for an update.
- **Other recipients.** Services, nodes, agents and push keys are sealed to by their own Ed25519 keys. The same
  derivation gives them a KEM key; each needs its announcement where its key is published (a service's profile, a
  node's link, a push subscription).
- **Invite links and knocks.** A knock is boxed to the link's `enc` key: the link should carry the KEM key too, or
  the knocker reads the announcement first.
- **A browser's and a phone's bundle** with `@noble/post-quantum` in it: built and checked on a device.

## Step 2: direct chats (built)

martl, 18.12.2026: direct chats have to be safe from quantum computers too.

`pairKey` is X25519 between two long-lived keys, and both sides arrive at it without a message, so there is nothing in
it to make hybrid. It now gives a direct chat only its id, its meeting points and what proves it to a peer. What is said
is sealed with a key one of the two made:

- **The handout.** A random key, boxed hybrid (v2) to the two and nobody else, as a `weave.space.rekey` in the chat's
  own space. Its epoch is 1,000,000,000 plus the epoch of the pair of encryption keys it was boxed to (`handDirectKey`,
  `takeDirectKeys` in `spaces.ts`). It isn't stored: a node takes it from the log whenever it derives the chat.
- **Who makes it, and when.** Whoever writes first, before the first thing sealed there (`publish`). And at a node's
  rounds, for every friend, the one of the two whose key sorts first. Both at once: all read both, and everyone seals
  with the one whose event has the lowest id, as in a group.
- **What counts.** Only a handout by one of the two, from a key that may sign one, with a hybrid box for each of them.
- **A replaced encryption key** makes a new pair, and so a new handout. One made for an older pair is never sealed with
  again. The new encryption key's ML-KEM key is said right when it is made (before, only at the next start).
- **Meeting doesn't change.** The derived keys still prove the chat, so two nodes sync whether or not the handout has
  arrived, and nobody is "behind" in a direct chat.

**Older Weaves.** 0.42 and 0.43 open hybrid boxes but ignore a handout in a direct chat: they would show nothing of
what comes next. So a Weave that takes one says so, in `chats` of its `weave.kem`: the encryption key's signature over
"weave/kem-chats/v1" and the KEM key. One that said its KEM key without it says it once more. Until **both** have said
it, the chat goes on under the derived key, X25519 alone, rather than falling silent.

**In the app.** A line above a direct chat says which it is (`ChatInfo.quantum`): safe, safe from the next message on, or
not yet, and whose Weave it waits for. It speaks of what is said next; the line's explanation says that older messages may
be sealed the previous way.

**What stays open.**

- What was said before the handout is in the logs under the derived key and stays readable to whoever breaks X25519.
- A person with a device still on an older Weave: once their updated one has said `chats`, the old one can't read new
  direct messages until it is updated.
- An always-on node hands out no keys. An agent there that writes first in a chat writes under the derived key, until one
  of the two people's computers has handed one out.
- No forward secrecy: whoever gets a person's encryption key opens the handouts too. That takes a ratchet, which is a
  larger change and not needed against recorded logs.

## Step 3: the connection to a storage node

`wspeer.ts` agrees on its keys with ephemeral X25519, each side sending 32 bytes. Hybrid as in TLS 1.3's
X25519MLKEM768: the side that dials sends an ML-KEM encapsulation key with its X25519 key (1184 bytes more), the
other answers with a ciphertext (1088 bytes more), and the handshake hash takes both secrets and the whole
transcript. A version byte in the first message; a storage node that answers the old way gets the old handshake
until a date after which it is refused. Peer-to-peer connections go over Hyperswarm's Noise handshake (X25519),
which is not ours to change: what travels there is sealed already, so its risk is who talked to whom and when.

## Step 4: signatures (sketch)

Ed25519 signatures can be forged once the curve falls; what was signed before stays what it was, so this is less
urgent, and it is the largest change: the identity *is* the key. The path that exists: an identity event commits to
the next root key by its SHA-256 hash, which a quantum computer doesn't break. A rotation can therefore move a person
to a hybrid root (Ed25519 + ML-DSA-65) safely, as long as the commitment was made before the curve fell. Needed: a
key type in the did, hybrid signatures on identity, rotation and delegation events first (a few per person; an
ML-DSA-65 signature is 3309 bytes, its key 1952), then on every event or on checkpoints over them. Sizes and sync
costs decide which.

## Step 5: agility and tests

Every sealed format says which it is (`v` in a box); a reader refuses what it doesn't know rather than guessing.
Test vectors: `packages/core/test/postquantum.vector.json` (a known seed's KEM key, its announcement and a box sealed
to it), made by `postquantum.vector.ts`. ML-KEM itself is `@noble/post-quantum` (FIPS 203), by the author of the
@noble libraries Weave uses already; it has not had an audit of its own, which is one more reason the box is hybrid.

Not in scope: the Ethereum treasury (secp256k1), which follows its chain.
