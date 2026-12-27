import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';

/** A new Ed25519 key pair. The private key stays on this Mac. */
export function generateDeviceKey(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    /** base64 DER (SPKI): what the relay stores. */
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    /** PEM (PKCS#8): what the daemon keeps in daemon.json. */
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}

/** base64 Ed25519 signature of `message`. */
export function signMessage(privateKeyPem: string, message: string): string {
  return sign(null, Buffer.from(message), createPrivateKey(privateKeyPem)).toString('base64');
}
