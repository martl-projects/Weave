// Prints the test vector of packages/core/test/postquantum.test.ts: node packages/core/test/postquantum.vector.ts
import { sha256 } from '@noble/hashes/sha2.js';
import { announceKem, b64u, boxTo, didFromPublicKey, kemKeys } from '../src/index.ts';
import { ed25519 } from '@noble/curves/ed25519.js';

const seed = new Uint8Array(32).map((_, i) => i);
const publicKey = ed25519.getPublicKey(seed);
const kem = kemKeys(seed);
console.log(JSON.stringify({ did: didFromPublicKey(publicKey), kemHash: b64u.encode(sha256(kem.publicKey)), sig: announceKem({ publicKey, secretKey: seed }).sig, box: boxTo(didFromPublicKey(publicKey), { hello: 'weave' }, { kem: kem.publicKey }) }));
