/**
 * ONDC / Beckn cryptographic signing.
 *
 *  Signature scheme (ONDC core v1.2.0):
 *    1. digest    = base64( BLAKE2b-512( raw_request_body ) )
 *    2. signing_string =
 *           (created): <created>\n
 *           (expires): <expires>\n
 *           digest: BLAKE-512=<digest>
 *    3. signature = base64( Ed25519_sign( signing_string ) )
 *    4. Authorization header value:
 *         Signature keyId="<sub_id>|<key_id>|ed25519",
 *                   algorithm="ed25519",
 *                   created="<created>",
 *                   expires="<expires>",
 *                   headers="(created) (expires) digest",
 *                   signature="<signature>"
 *
 *  Notes:
 *    - The signing string MUST be byte-stable. We construct it manually rather
 *      than pretty-printing JSON (because the digest is over the *raw* body).
 *    - @noble/ed25519 v2 is sync if `etc.sha512Sync` is wired up. We do that
 *      once at module load.
 */

import * as ed25519 from "@noble/ed25519";
import { blake2b } from "@noble/hashes/blake2b";
import { sha512 } from "@noble/hashes/sha512";

// One-time wiring required by @noble/ed25519 v2 to enable synchronous APIs.
ed25519.etc.sha512Sync = (...messages: Uint8Array[]): Uint8Array =>
  sha512(ed25519.etc.concatBytes(...messages));

// -----------------------------------------------------------------------------
// Encoding helpers
// -----------------------------------------------------------------------------
const textEncoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromBase64(input: string): Uint8Array {
  return new Uint8Array(Buffer.from(input, "base64"));
}

// -----------------------------------------------------------------------------
// Digest
// -----------------------------------------------------------------------------
export function blake2b512Digest(rawBody: string): string {
  const hash = blake2b(textEncoder.encode(rawBody), { dkLen: 64 });
  return toBase64(hash);
}

// -----------------------------------------------------------------------------
// Signing string assembly
// -----------------------------------------------------------------------------
export function buildSigningString(params: {
  created: number;
  expires: number;
  digest: string;
}): string {
  return [
    `(created): ${params.created}`,
    `(expires): ${params.expires}`,
    `digest: BLAKE-512=${params.digest}`,
  ].join("\n");
}

// -----------------------------------------------------------------------------
// Sign — produce an Authorization header for an outbound Beckn request.
// -----------------------------------------------------------------------------
export interface SignAuthInput {
  /** Raw, un-pretty-printed JSON string of the request body. */
  rawBody: string;
  /** Base64-encoded raw 32-byte Ed25519 private key (as issued by ONDC tooling). */
  privateKeyBase64: string;
  subscriberId: string;
  uniqueKeyId: string;
  /** Validity window for the signature, in seconds. Default 5 minutes. */
  ttlSeconds?: number;
}

export function buildAuthorizationHeader(input: SignAuthInput): string {
  const ttl = input.ttlSeconds ?? 300;
  const created = Math.floor(Date.now() / 1000);
  const expires = created + ttl;

  const digest = blake2b512Digest(input.rawBody);
  const signingString = buildSigningString({ created, expires, digest });

  const privateKey = fromBase64(input.privateKeyBase64);
  if (privateKey.length !== 32) {
    throw new Error(
      `Ed25519 private key must be 32 raw bytes (got ${privateKey.length}). ` +
        "Decode it from the base64 form issued by the ONDC registry tooling.",
    );
  }

  const signatureBytes = ed25519.sign(textEncoder.encode(signingString), privateKey);
  const signature = toBase64(signatureBytes);

  return [
    `Signature keyId="${input.subscriberId}|${input.uniqueKeyId}|ed25519"`,
    `algorithm="ed25519"`,
    `created="${created}"`,
    `expires="${expires}"`,
    `headers="(created) (expires) digest"`,
    `signature="${signature}"`,
  ].join(",");
}
