import CryptoKit
import Foundation

/// Opens what a sender sealed to one of this phone's push keys (packages/core crypto.ts: boxTo, X25519 alone): the
/// only piece of Weave the notification extension has. The worker wrote the X25519 pair for each address into the
/// folder the app shares with it (packages/node pushfile.ts); nothing else of the account is there.
///
///   key   = SHA-256("weave/box-key/v1" ‖ X25519(mine, epk) ‖ epk ‖ my public key)
///   plain = XChaCha20-Poly1305(key, nonce, aad "weave/box/v1").open(ct)
///
/// CryptoKit has ChaCha20-Poly1305 with a 12-byte nonce; the 24-byte one is that with a key made by HChaCha20 from
/// the nonce's first 16 bytes, which is written out here.
enum Box {
    static func base64url(_ text: String) -> Data? {
        var s = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while s.count % 4 != 0 { s += "=" }
        return Data(base64Encoded: s)
    }

    /// The bytes that were sealed, or nil if this key doesn't open them.
    static func open(secret: Data, publicKey: Data, epk: Data, nonce: Data, ct: Data) -> Data? {
        guard secret.count == 32, publicKey.count == 32, epk.count == 32, nonce.count == 24, ct.count >= 16,
              let mine = try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: secret),
              let theirs = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: epk),
              let shared = try? mine.sharedSecretFromKeyAgreement(with: theirs)
        else { return nil }
        var material = Data("weave/box-key/v1".utf8)
        shared.withUnsafeBytes { material.append(contentsOf: $0) }
        material.append(epk)
        material.append(publicKey)
        let key = Data(SHA256.hash(data: material))
        let subkey = hchacha20(key: key, nonce: nonce.prefix(16))
        let short = Data(count: 4) + nonce.suffix(8)
        guard let n = try? ChaChaPoly.Nonce(data: short),
              let sealed = try? ChaChaPoly.SealedBox(nonce: n, ciphertext: ct.dropLast(16), tag: ct.suffix(16))
        else { return nil }
        return try? ChaChaPoly.open(sealed, using: SymmetricKey(data: subkey), authenticating: Data("weave/box/v1".utf8))
    }

    /// HChaCha20 (RFC draft-irtf-cfrg-xchacha): ChaCha20's 20 rounds over the key and 16 bytes of nonce, without the
    /// final addition; the first and the last row are the new key.
    static func hchacha20(key: Data, nonce: Data) -> Data {
        let k = [UInt8](key), n = [UInt8](nonce)
        func word(_ b: [UInt8], _ i: Int) -> UInt32 { UInt32(b[i]) | UInt32(b[i + 1]) << 8 | UInt32(b[i + 2]) << 16 | UInt32(b[i + 3]) << 24 }
        var s: [UInt32] = [0x6170_7865, 0x3320_646e, 0x7962_2d32, 0x6b20_6574]
        for i in 0..<8 { s.append(word(k, i * 4)) }
        for i in 0..<4 { s.append(word(n, i * 4)) }
        func rotl(_ v: UInt32, _ c: UInt32) -> UInt32 { (v << c) | (v >> (32 - c)) }
        func quarter(_ a: Int, _ b: Int, _ c: Int, _ d: Int) {
            s[a] = s[a] &+ s[b]; s[d] = rotl(s[d] ^ s[a], 16)
            s[c] = s[c] &+ s[d]; s[b] = rotl(s[b] ^ s[c], 12)
            s[a] = s[a] &+ s[b]; s[d] = rotl(s[d] ^ s[a], 8)
            s[c] = s[c] &+ s[d]; s[b] = rotl(s[b] ^ s[c], 7)
        }
        for _ in 0..<10 {
            quarter(0, 4, 8, 12); quarter(1, 5, 9, 13); quarter(2, 6, 10, 14); quarter(3, 7, 11, 15)
            quarter(0, 5, 10, 15); quarter(1, 6, 11, 12); quarter(2, 7, 8, 13); quarter(3, 4, 9, 14)
        }
        var out = Data()
        for i in [0, 1, 2, 3, 12, 13, 14, 15] {
            let w = s[i]
            out.append(contentsOf: [UInt8(w & 0xff), UInt8((w >> 8) & 0xff), UInt8((w >> 16) & 0xff), UInt8((w >> 24) & 0xff)])
        }
        return out
    }
}
