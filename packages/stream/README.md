# @weave/stream: live streams through a tree of viewers (prototype)

A streamer's picture reaches its viewers through the viewers themselves, about a second behind, with no server in between.

- **Chunks of 200 ms.** ffmpeg encodes fragmented MP4 (H.264, no B-frames, a keyframe a second); every fragment is one chunk.
- **Sealed and signed.** A chunk is encrypted with the stream key (ChaCha20-Poly1305) and signed by the streamer (Ed25519). Relays check the signature and pass the bytes on unopened; only viewers holding the key decrypt.
- **Pushed and cut through.** The streamer's node places every node joining under the shallowest node with a free slot (`fanout` children each). A node passes each chunk on the moment it has checked it: no asking, no waiting for a whole segment.
- **Late joiners and leaving relays.** A parent starts a new child with the init segment and the chunks since the last keyframe; when a relay leaves, its children are placed again elsewhere (away from their own subtree), and what they already have isn't passed on twice.

Not yet: the swarm (it runs over TCP on one computer, with a delay per hop standing in for the network), Weave's keys and groups, stripes over several trees, forward error correction, unreliable channels.

```bash
node packages/stream/src/demo.ts --relays 120 --fanout 3 --hop 40     # watch at http://127.0.0.1:8870/
node packages/stream/src/bench.ts --nodes 300 --fanout 4 --hop 40 --seconds 20 --churn 5
```

## Measured (14.12.2026, one computer, 40 ms per hop standing in for the network)

| | depth 1 | depth 2 | depth 3 | depth 4 |
| --- | --- | --- | --- | --- |
| 300 nodes, fanout 4, real video 2.5 Mbit/s, 5 relays leaving halfway: p50 / p95 ms | 50 / 71 | 100 / 118 | 153 / 174 | 214 / 244 |

- About 52 ms a hop of which 40 are the stand-in network: checking and passing on costs about 10 ms.
- The streamer uploads what 4 viewers get (its fanout), however many watch: 25.7 MB in 20 s here, against 6.2 MB on average for a relay.
- With 5 relays leaving: no chunk missing, longest gap 278 ms.
- 1,000 nodes stay at about 55 ms a hop at low bitrate; at 2.5 Mbit/s the one process (2.5 Gbit/s through one JavaScript thread) becomes the limit, not the tree.
- The demo's viewer at depth 5: about 250 ms through the tree plus about 330 ms in the player's buffer, about 0.6 s behind the encoder (0.8 s from the camera with the fragment's 200 ms).
