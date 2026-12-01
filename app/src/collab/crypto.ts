// End-to-end encryption helpers for live collaboration sessions.
// Works identically in browsers (Web Crypto API) and Node 24/26 (globalThis.crypto.subtle).
//
// From a shared room secret (the URL fragment key), HKDF-SHA256 derives two independent keys:
// - authKey: sent to the relay in hello.key so the relay never learns the room secret or encKey.
// - encKey:  AES-256-GCM key used by clients to encrypt/decrypt binary sync and awareness frames.

const textEncoder = new TextEncoder();

const CRYPTO_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

function getCrypto(): Crypto {
  const c = globalThis.crypto;
  if (!c?.subtle) {
    throw new Error("Web Crypto API (crypto.subtle) is unavailable in this environment.");
  }
  return c;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function asBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export interface RoomKeys {
  authKey: string;
  encKey: CryptoKey;
}

/**
 * Derives independent authentication and encryption keys from a room ID and room secret
 * using HKDF-SHA256.
 */
export async function deriveRoomKeys(room: string, secret: string): Promise<RoomKeys> {
  const { subtle } = getCrypto();
  const ikm = await subtle.importKey("raw", asBufferSource(textEncoder.encode(secret)), "HKDF", false, ["deriveBits", "deriveKey"]);
  const salt = asBufferSource(textEncoder.encode(`latchworks:e2ee:v1:${room}`));

  const authBits = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: asBufferSource(textEncoder.encode("latchworks:auth")) },
    ikm,
    256,
  );
  const authKey = toBase64Url(new Uint8Array(authBits));

  const encKey = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: asBufferSource(textEncoder.encode("latchworks:enc")) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );

  return { authKey, encKey };
}

/** Builds domain-separated AAD binding ciphertext to its room and binary message type. */
export function frameAad(room: string, messageType: number): Uint8Array {
  return textEncoder.encode(`latchworks:e2ee:v1:${room}:${messageType}`);
}

/** Encrypts `plaintext` with AES-256-GCM and a fresh random 96-bit IV. */
export async function encryptPayload(encKey: CryptoKey, plaintext: Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
  const c = getCrypto();
  const iv = new Uint8Array(IV_BYTES);
  c.getRandomValues(iv);
  const algo: AesGcmParams = aad
    ? { name: "AES-GCM", iv, additionalData: asBufferSource(aad) }
    : { name: "AES-GCM", iv };
  const ciphertext = new Uint8Array(await c.subtle.encrypt(algo, encKey, asBufferSource(plaintext)));
  const out = new Uint8Array(1 + IV_BYTES + ciphertext.byteLength);
  out[0] = CRYPTO_VERSION;
  out.set(iv, 1);
  out.set(ciphertext, 1 + IV_BYTES);
  return out;
}

/** Decrypts and authenticates an AES-256-GCM packet produced by `encryptPayload`. */
export async function decryptPayload(encKey: CryptoKey, packet: Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
  if (packet.byteLength < 1 + IV_BYTES + TAG_BYTES) {
    throw new Error("Encrypted payload is too short.");
  }
  if (packet[0] !== CRYPTO_VERSION) {
    throw new Error(`Unsupported encrypted payload version: ${packet[0]}.`);
  }
  const { subtle } = getCrypto();
  const iv = asBufferSource(packet.subarray(1, 1 + IV_BYTES));
  const ciphertext = asBufferSource(packet.subarray(1 + IV_BYTES));
  const algo: AesGcmParams = aad
    ? { name: "AES-GCM", iv, additionalData: asBufferSource(aad) }
    : { name: "AES-GCM", iv };
  const plain = await subtle.decrypt(algo, encKey, ciphertext);
  return new Uint8Array(plain);
}
