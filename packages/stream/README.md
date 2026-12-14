# @weave/stream: live streams through a tree of viewers (prototype)

A streamer's picture reaches its viewers through the viewers themselves, about a second behind, with no server in between.

- **Chunks of 200 ms.** ffmpeg encodes fragmented MP4 (H.264, no B-frames, a keyframe a second); every fragment is one chunk.
- **Sealed and signed.** A chunk is encrypted with the stream key (ChaCha20-Poly1305) and signed by the streamer (Ed25519). Relays check the signature and pass the bytes on unopened; only viewers holding the key decrypt.
- **Pushed and cut through.** The streamer's node places every node joining under the shallowest node with a free slot (`fanout` children each). A node passes each chunk on the moment it has checked it: no asking, no waiting for a whole segment.
- **Late joiners and leaving relays.** A parent starts a new child with the init segment and the chunks since the last keyframe; when a relay leaves, its children are placed again elsewhere (away from their own subtree), and what they already have isn't passed on twice.

- **Over Weave's network.** Nodes reach each other over TCP on one computer (tests, benchmark) or over HyperDHT, as Weave's rooms do: a node's address is the public key it listens on, connections are Noise-encrypted UDX streams, holepunched through home routers.

- **In a group.** `weave stream start <group>` announces the stream in the group, sealed for its members (`weave.stream`: where to join, the streamer's signing key, the stream key: packages/node/src/streams.ts). Every connection in the tree opens with a proof (who this is, signed by their device key, bound to that connection's DHT key); the streamer's node and every relay take only members of the group. Someone removed from the group is turned away, though they still know the stream.

```bash
weave stream start Familie Weihnachten          # a test picture; --camera "<name>" for a camera
weave streams                                   # on another member's computer
weave stream watch <stream>                     # prints the page to open
```

Not yet: stripes over several trees, forward error correction, unreliable channels, a page in the app, a measurement between computers in different places.

```bash
node packages/stream/src/demo.ts --relays 60 --fanout 3 --hop 40 --net dht   # watch at http://127.0.0.1:8870/
node packages/stream/src/bench.ts --nodes 300 --fanout 4 --hop 40 --seconds 20 --churn 5            # over TCP
node packages/stream/src/bench.ts --nodes 100 --fanout 4 --hop 40 --seconds 20 --churn 4 --net dht  # over a local DHT testnet
```

## Between computers

On the streamer's computer (with ffmpeg; `--camera` takes a DirectShow name on Windows, `ffmpeg -list_devices true -f dshow -i dummy` lists them):

```bash
node packages/stream/src/cli.ts stream                         # a test picture
node packages/stream/src/cli.ts stream --camera "HD Webcam"
```

It prints a `watch` command with a ticket. On every other computer, from a checkout with `npm install`:

```bash
node packages/stream/src/cli.ts watch <ticket>                 # then open http://127.0.0.1:8870/
```

Each watcher passes the stream on to up to 4 others (`--fanout`, 0 to only watch). Both print every 5 s how deep they are, how many they feed and how far behind they are (that number needs both clocks to agree). `--bootstrap host:port` uses a local testnet (`npm run dev:testnet`) instead of the public DHT.

## Measured (14.12.2026, one computer)

Over TCP, 40 ms per hop standing in for the network:

| | depth 1 | depth 2 | depth 3 | depth 4 |
| --- | --- | --- | --- | --- |
| 300 nodes, fanout 4, real video 2.5 Mbit/s, 5 relays leaving halfway: p50 / p95 ms | 50 / 71 | 100 / 118 | 153 / 174 | 214 / 244 |

- About 52 ms a hop of which 40 are the stand-in network: checking and passing on costs about 10 ms.
- The streamer uploads what 4 viewers get (its fanout), however many watch: 25.7 MB in 20 s here, against 6.2 MB on average for a relay.
- With 5 relays leaving: no chunk missing, longest gap 278 ms.
- 1,000 nodes stay at about 55 ms a hop at low bitrate; at 2.5 Mbit/s the one process (2.5 Gbit/s through one JavaScript thread) becomes the limit, not the tree.
- The demo's viewer at depth 5: about 250 ms through the tree plus about 330 ms in the player's buffer, about 0.6 s behind the encoder (0.8 s from the camera with the fragment's 200 ms).

Over Weave's network (HyperDHT on a local testnet, one DHT node per stream node), 40 ms per hop added:

| | depth 1 | depth 2 | depth 3 | depth 4 |
| --- | --- | --- | --- | --- |
| 100 nodes, fanout 4, real video, 4 relays leaving halfway: p50 / p95 ms | 50 / 65 | 108 / 129 | 185 / 234 | 237 / 281 |

- Without the added delay a hop over the DHT costs 4 to 5 ms on one computer (Noise, UDX, the check).
- With 4 relays leaving: no chunk missing, longest gap 332 ms. Between real computers placing a node again takes longer: a new connection is holepunched first.
- Streamer and two watchers as three processes with the CLI: 3 to 6 ms behind.
