import sodiumNative from 'sodium-native';
import { Buffer } from 'bare-buffer';
import { useNativeOpen } from '@weave/core';

/*
 * Opening sealed events with the phone's own libsodium (which Bare has for the network's Noise anyway) instead of the
 * JavaScript cipher: a phone runs JavaScript without a compiler, and opening martl's 66,000 events took its node 50 s
 * at every start of the app (9.12.2026), a group stayed empty for that long, and iOS ended the app. The format is the
 * same (XChaCha20-Poly1305, the context as associated data, the tag after the ciphertext): what one seals the other opens.
 */

const sodium = sodiumNative as unknown as {
  crypto_aead_xchacha20poly1305_ietf_ABYTES: number;
  crypto_aead_xchacha20poly1305_ietf_decrypt(plain: Uint8Array, nsec: null, sealed: Uint8Array, ad: Uint8Array, nonce: Uint8Array, key: Uint8Array): number;
};
const TAG = sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES;

export function useSodium(): void {
  useNativeOpen((key, nonce, ct, context) => {
    const sealed = Buffer.from(ct, 'base64url' as never);
    if (sealed.length < TAG) throw new Error('nothing sealed');
    const plain = Buffer.alloc(sealed.length - TAG);
    // Throws when the key or the context is another, or a byte was changed: as the JavaScript cipher does.
    sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(plain, null, sealed, Buffer.from(context, 'utf8'), Buffer.from(nonce, 'base64url' as never), Buffer.from(key));
    return plain.toString('utf8');
  });
}
