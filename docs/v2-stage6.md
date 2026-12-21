# v2 stage 6: companies (key providers, split keys, SSO)

Built on stages 1–5. Spec: change 19 (managed spaces); the detail post "Key management in detail" (sections 4–5); Julian's "Business Version" (SSO and corporate data retention); Work board item "v2 stage 6".

For a company, the question is: who can read our spaces, and how do we make sure ex-employees, the cloud provider and Weave's developers can't? Answer: the company's own key service holds half of every key, and its identity provider decides who gets it.

## 1. Key providers

```ts
interface KeyProvider {
  wrap(key, context): Promise<string>;     // context: {space, epoch, did}
  unwrap(wrapped, context): Promise<key>;  // may be refused (policy, offboarded, offline)
  destroy(): Promise<void>;                // shred every epoch it ever wrapped
  describe(): {kind, keyRef}
}
```

- `local`: the home's vault (stage 2); for personal use and tests.
- `vault`: HashiCorp Vault's **Transit** engine (`/v1/transit/encrypt|decrypt/<key>`), with the context as Transit's derivation context, so every unwrap is bound to its space and epoch and lands in Vault's audit log. Auth: a Vault token, or the employee's SSO token through Vault's JWT/OIDC auth (`/v1/auth/jwt/login`), so no cloud secret is stored on laptops.
- Cloud KMSs (AWS, Azure, GCP) and PKCS#11 come when a company asks; they fit the same interface.

## 2. Managed spaces: split keys

A space becomes **managed** with `weave.space.managed {provider: {kind, address, key}, ttlMinutes, graceHours, attestor?}`, set by its owner. From the next epoch on:

```
epochKey = HKDF(weavePart ‖ kmsPart, "weave/managed-epoch/v1:" + space + ":" + epoch)
```

- `weavePart` is the epoch key Weave hands out as always (rekeys, invites, gifts); on its own it opens nothing.
- `kmsPart` is random, wrapped by the provider; the wrapped part rides in the rekey event (`kms`), readable by members, useless without the provider.
- A node unwraps `kmsPart` when it needs the epoch and keeps the result **in memory for `ttlMinutes`** (default 15). With `graceHours` > 0 (default 8) it also keeps it on disk, sealed at rest, until the grace runs out, for working offline. Grace 0: strict.
- Epochs from before the space was managed stay as they were (the company can shred them).

Consequences: an ex-employee's `weavePart` reads nothing new once the provider refuses them; the provider's operator never sees content or `weavePart`; Weave's developers aren't involved at all. Destroying the provider's key shreds every copy of every managed epoch.

Writing in a managed space needs the current epoch unlocked: the node unlocks managed epochs ahead (on start, on reconcile, when keys change), and says so plainly when the provider refuses.

## 3. SSO: attestations and offboarding

- A company runs an **attestor**: a Weave identity (a service) that checks employees' sign-ins with the company's OIDC provider (Entra ID, Okta, Google…): the ID token's signature against the issuer's keys (JWKS), audience, expiry.
- For a valid sign-in it signs `weave.org.attest {did, subject, email, groups, until}` in the managed space: "this Weave person is employee X, in these groups, until then" (default: 24 hours, renewed while the employee signs in).
- A managed space with an `attestor` admits only attested members: their events count while their attestation holds. A manager's node removes people whose attestation lapsed (with the usual rekey); the provider refuses them anyway.
- Employees: `weave sso <space> <id-token>` hands a token to the attestor (sealed to it, in the space). Getting the token is the IdP's sign-in (the app opens it; the CLI takes one obtained by the company's own tooling).

## 4. Retention: legal hold and archive nodes

- `weave.space.hold {until, reason}` by the owner: while it stands, shredding is refused (by whoever tries, and by every member's node), and nothing is forgotten by rule.
- **Archive nodes**: a node with `archive: true` in its config keeps everything of its spaces: it never forgets (stage 3), never releases bodies (stage 4). The company runs them as service members with their own provider access.

## Order of work

1. Providers: interface, `local`, `vault` (Transit + token or JWT auth); tests against a local Transit stand-in.
2. Managed spaces: the setting, split keys at rekey, unwrap with TTL and grace, sealing and opening through it; tests: a member reads, an ex-member doesn't, destroying the key shreds.
3. SSO: the attestor (OIDC check, attestations), membership by attestation, offboarding; tests against a local OIDC issuer.
4. Hold and archive nodes; tests.
5. CLI; release v0.9.

Tested here without a real Vault or identity provider: the stand-ins follow Vault's Transit and JWT-auth HTTP APIs and OIDC's ID tokens and JWKS. A first company pilot is where these get tried for real.

## As built

- **Providers:** `local` and HashiCorp Vault Transit (token, or the person's SSO token through Vault's JWT auth). Cloud KMSs and PKCS#11 fit the same interface when a company asks.
- **The setting and the company halves are sealed with the Weave half alone** and read straight from the events, so unlocking a space never needs it unlocked; everything else in a managed epoch needs both halves.
- **Unlocking ahead:** on start and reconcile, and in the background when something locked is met; an unlock in progress is waited for, not repeated. The views decoded with a managed key run out with it (TTL or grace), so an offboarded person's screen empties too.
- **The setting is the original owner's** (the one who created the space): a space handed over keeps its first owner's setting until a later version reads handovers here too.
- **Attestor** checks RS256 ID tokens (the common case: Entra ID, Okta, Google); attestations last 24 hours. The app has no sign-in screen yet: `weave sso <space> <token>` with a token from the company's sign-in.
- **Hold** stops shredding (by anyone), destroying the company key, forgetting and letting go; **archive nodes** (`"archive": true`) never forget or let go.
- **Not tried against a real Vault or identity provider:** tested against stand-ins that follow Vault's Transit and JWT-auth APIs and OIDC (test/helpers/stubs.ts). A first company pilot is where these get tried for real.
- Measured: opening a busy home and reading are close to stage 1 (feed again 165 ms, posts 49 ms on 10k events); the first feed after start is slower (584 ms) from per-post lifetimes and holding.

## Through the company's node (since 21.12.2026)

martl, 21.12.2026: only the company's node talks to the key service, so no tokens are handed around.

Until then every member's node signed in to the key service itself, with the person's company sign-in. The space's maker
names that service's address, and a node didn't check whose space it was: a sign-in could go to an address the company
never chose. Now nothing of a member's goes to any key service.

- **Who signs in there:** the node of whoever put the space under a key service (a company's spaces: the company's node),
  with its own credentials, from its environment. Only to an https address (or this computer), and never on to where that
  redirects.
- **Everyone else asks that node** (`keydesk.ts`), on the connection between the two (`ask`/`answer` in session2.ts), to wrap
  or unwrap a company half. Nothing of it is written to a log.
- **Who gets an answer:** a member of the space, by the key their connection proved. An agent's or a service's key, a
  storage node and someone frozen or removed get none. Nobody else, the holder of an invite link included.
- **A new company account asks to be let in** the same way. Its identity has to name this company, its sign-in has to be
  made for that identity, and its enrollment link has to be live and its own. The company's node then puts it in the
  company group, and gives it the group's keys as they are now. (Before, it was to write its own join, once it had the
  group's setting. But since sync protocol 4 a space goes only to its members, so over a real network that never came
  and no new company account got in. The tests handed events over by hand and didn't see it; one now goes over a network.)
- **The sign-in:** where the company vouches for its people, its node wants to see a current sign-in once an hour. The ID
  token goes there boxed to the company, only when asked for, and only to the company the account belongs to. Someone
  blocked at the sign-in gets no keys once their last token ran out, an hour at most, and reads nothing once the
  offline allowance (`graceHours`) is over too.
- **The answer** is boxed, hybrid, to a key made for that one question and thrown away.
- **A company account that is out** (frozen, or out of the company group) deletes its sign-in from its computer.

**What changes for a company.**

- **Update the company's server first.** Members on this version ask it, and one from before doesn't answer: they work on
  within the offline allowance. Members on an older version go on signing in to the key service themselves, so leave
  their access there until everyone has updated.
- **Then take the employees' access to the key service away:** Vault's JWT role, Key Vault's "Crypto User" for the
  employees and the delegated `user_impersonation`, the AWS role, Google's workload identity pool. Only the server needs
  any. `jwt`, `role` and `workload` in a space's setting are still read, and mean nothing.
- **The server has to be reachable** more than before: while it is down, members work on for the offline allowance (8
  hours as a rule). A standby answers too.
- **The key service's log** now names only the server. Who was given keys, and who was refused and why, is in the server's
  own log, once an hour per person and space.
- **A space put under a key service by a person** (`weave manage`, no company): their node answers, with `WEAVE_VAULT_TOKEN`
  and the like in its environment.
