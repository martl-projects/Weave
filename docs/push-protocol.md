# Pushes between storage nodes

Decided on 2026-12-15 (martl): pushes stay with storage nodes, and the nodes of different operators work together. The case it is for: a vendor builds an app of their own with the Weave SDK. Some of their people have that app, others use Weave Web, all in the vendor's project. Only the vendor has Apple's key for their app; the page of someone on Weave Web reaches only its own storage node.

## Who does what

| | |
|---|---|
| **The notification node** | A storage node whose operator has Apple's key for an app (`apns.json`, its `topic` is the app's bundle id). It knows each phone's token and hands out addresses for it. |
| **The app** | Registers at the notification node its maker named (`WeaveNode.start(pushNode:)`), with an account that holds push addresses and nothing else. Where the person's places are held, if anywhere, is another matter. |
| **The sender's storage node** | Hands on what its people's pages can't send themselves. A computer or a phone sends directly. |

## The way of a push

1. The app gets an address from its notification node for each place, and says it there: `{relay, address, key}` (`weave.push.target`; who gets it: below).
2. Someone in the place writes: a message, a post, an issue, a proposal or a reply. Their node seals the notice to `key`.
3. A computer or phone posts it to the relay. A page asks its own storage node: `push.forward {address, sealed, relay}`, and that one posts it.
4. Either way it arrives as `POST https://<relay>/push/<address>` with `{from, sealed}`, and the notification node hands it to Apple with its own key. The app's extension opens it.

**The address is the permission.** It is random, and only whom it was given to knows it. So two storage nodes need no account with each other, no list of partners and no key exchange: any of them can push to an address any other gave out. It is taken back by dropping it.

## What a notification node answers

`202` sent, `404` no such address (taken back), `429` over the limit, `502` the push service said no. Limits as in docs/push-relay.md; they are the receiving node's own.

## What a storage node hands on

The relay's name comes from an event someone else wrote, so handing on must not open the network the storage node stands in (packages/node pushrelay.ts): HTTPS on port 443, a name and no number, only public addresses (checked on connecting), a fixed path, no redirects, and of the answer only its status. Each account may have 3000 an hour handed on: 30 messages (what one sender may push to one address) in a place of 100.

## Who sees what

The sender's storage node sees which relay and address, the time and the size. The notification node sees the same and, as `from`, the account at the sender's storage node (for a page) or the person's key (for a computer). Nobody between the two people reads the notice.

## Who may push to whom

It works in every direction: the vendor hears the person on Weave Web, that person (in a browser, or in the Weave Chat app with its own notification node) hears the vendor, and members hear each other. Each device names its own relay, so one place can hold devices of several apps.

- **Groups, projects and communities of up to 100 members**: each device has one address for everyone there, `{device, target}`, kept among the members by the place's own seal.
- **Larger ones**: those who run the place still give such an address, so they hear everyone. Everyone else gives one only to each of those who run it, sealed to them (`{device, boxes}`): they hear those who run it, not each other. A message would otherwise be thousands of pushes from its writer's phone.
- **Direct chats**: one address, sealed to the other person.
- **Someone leaves or is removed**: the place gets a new key, and with it each device a new address. Who is gone doesn't know it.
- **Someone I blocked or muted** gets none: then each of the others has an address of their own, sealed to them.
- **Boards only some may read**: the writer's node sends nothing to those who may not read them.
- **Boards someone set to quiet**: the device says them with its address (`quiet`), and senders leave it out. The members can see that.
- **Agents**: only their messages notify, not their posts.
- At most ten devices of one person in a place.

What a shared address costs: a member who misuses it can't be shut out alone, except by blocking them. The limits (30 an hour from one sender, 120 to an address) hold for each address.

## Open

- One app per notification node (`apns.json` has one `topic`).
- Android (FCM) has no sender yet.
