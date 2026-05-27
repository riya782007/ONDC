/**
 * Verification of inbound ONDC `Authorization` headers on webhook callbacks.
 *
 * Flow:
 *   1. Parse the `Signature ...` header into structured params.
 *   2. Recompute the BLAKE2b-512 digest over the raw request body.
 *   3. Reconstruct the signing string and verify the Ed25519 signature against
 *      the public key resolved for `subscriber_id|unique_key_id`.
 *   4. Reject if `created` / `expires` are stale or in the future.
 *
 *  Public-key resolution is delegated to a pluggable `KeyResolver`. In
 *  production, this should hit the ONDC registry `/v2.0/lookup` endpoint and
 *  cache results in a fast in-memory LRU. For tests/dev, a static map works.
 */

import * as ed25519 from "@noble/ed25519";
import "@/lib/crypto/signing"; // ensures sha512Sync wiring is loaded
import { blake2b512Digest, buildSigningString } from "./signing";

const textEncoder = new TextEncoder();

// -----------------------------------------------------------------------------
// Header parsing
// -----------------------------------------------------------------------------
export interface ParsedAuthHeader {
  scheme: "Signature";
  subscriberId: string;
  uniqueKeyId: string;
  algorithm: "ed25519";
  created: number;
  expires: number;
  headers: string;
  signature: string;
}

const KV_PATTERN = /([a-zA-Z]+)="([^"]*)"/g;

export function parseAuthHeader(header: string): ParsedAuthHeader {
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("signature ")) {
    throw new AuthVerificationError("malformed_header", "Authorization scheme must be 'Signature'");
  }

  const params: Record<string, string> = {};
  let match: RegExpExecArray | null;
  // Reset lastIndex on the shared regex to avoid cross-call state leaks.
  KV_PATTERN.lastIndex = 0;
  while ((match = KV_PATTERN.exec(trimmed)) !== null) {
    const key = match[1];
    const value = match[2];
    if (key !== undefined && value !== undefined) {
      params[key] = value;
    }
  }

  const keyId      = params["keyId"];
  const algorithm  = params["algorithm"];
  const created    = params["created"];
  const expires    = params["expires"];
  const headers    = params["headers"];
  const signature  = params["signature"];

  if (!keyId || !algorithm || !created || !expires || !headers || !signature) {
    throw new AuthVerificationError(
      "malformed_header",
      "Authorization header missing required parameters",
    );
  }

  if (algorithm.toLowerCase() !== "ed25519") {
    throw new AuthVerificationError("unsupported_algorithm", `Algorithm '${algorithm}' is not supported`);
  }

  const keyParts = keyId.split("|");
  if (keyParts.length !== 3) {
    throw new AuthVerificationError(
      "malformed_keyId",
      "keyId must be of the form '<subscriber_id>|<unique_key_id>|ed25519'",
    );
  }
  const [subscriberId, uniqueKeyId] = keyParts;
  if (!subscriberId || !uniqueKeyId) {
    throw new AuthVerificationError("malformed_keyId", "keyId components cannot be empty");
  }

  const createdInt = Number.parseInt(created, 10);
  const expiresInt = Number.parseInt(expires, 10);
  if (!Number.isFinite(createdInt) || !Number.isFinite(expiresInt)) {
    throw new AuthVerificationError("malformed_header", "created/expires must be unix timestamps");
  }

  return {
    scheme: "Signature",
    subscriberId,
    uniqueKeyId,
    algorithm: "ed25519",
    created: createdInt,
    expires: expiresInt,
    headers,
    signature,
  };
}

// -----------------------------------------------------------------------------
// Public key resolution
// -----------------------------------------------------------------------------
export interface KeyResolver {
  /** Returns base64 raw 32-byte Ed25519 public key for the given keyId triplet. */
  resolve(subscriberId: string, uniqueKeyId: string): Promise<string | null>;
}

export class StaticKeyResolver implements KeyResolver {
  constructor(private readonly map: Map<string, string>) {}

  async resolve(subscriberId: string, uniqueKeyId: string): Promise<string | null> {
    return this.map.get(`${subscriberId}|${uniqueKeyId}`) ?? null;
  }

  static fromObject(entries: Record<string, string>): StaticKeyResolver {
    return new StaticKeyResolver(new Map(Object.entries(entries)));
  }
}

/**
 * ONDC registry-backed resolver. Issues a POST to the lookup endpoint and
 * caches results for a short TTL. Falls back to `null` on any error so the
 * caller treats it as an authentication failure (NEVER as a success).
 */
export class OndcRegistryKeyResolver implements KeyResolver {
  private readonly cache = new Map<string, { key: string; expiresAt: number }>();

  constructor(
    private readonly registryUrl: string,
    private readonly cacheTtlMs: number = 5 * 60 * 1000,
  ) {}

  async resolve(subscriberId: string, uniqueKeyId: string): Promise<string | null> {
    const cacheKey = `${subscriberId}|${uniqueKeyId}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.key;

    try {
      const response = await fetch(this.registryUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscriber_id: subscriberId, ukId: uniqueKeyId }),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as Array<{ signing_public_key?: string }>;
      const first = body[0];
      const key = first?.signing_public_key;
      if (!key) return null;
      this.cache.set(cacheKey, { key, expiresAt: now + this.cacheTtlMs });
      return key;
    } catch {
      return null;
    }
  }
}

// -----------------------------------------------------------------------------
// Verifier
// -----------------------------------------------------------------------------
export class AuthVerificationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "AuthVerificationError";
  }
}

export interface VerifyAuthInput {
  authorizationHeader: string;
  rawBody: string;
  resolver: KeyResolver;
  /** Allowed clock skew when validating created/expires. Default 60s. */
  clockSkewSeconds?: number;
}

export interface VerifyAuthSuccess {
  ok: true;
  subscriberId: string;
  uniqueKeyId: string;
}

export interface VerifyAuthFailure {
  ok: false;
  code: string;
  reason: string;
}

export type VerifyAuthResult = VerifyAuthSuccess | VerifyAuthFailure;

export async function verifyAuthHeader(input: VerifyAuthInput): Promise<VerifyAuthResult> {
  let parsed: ParsedAuthHeader;
  try {
    parsed = parseAuthHeader(input.authorizationHeader);
  } catch (err) {
    if (err instanceof AuthVerificationError) {
      return { ok: false, code: err.code, reason: err.message };
    }
    return { ok: false, code: "malformed_header", reason: "Failed to parse Authorization header" };
  }

  // Freshness check — reject expired or far-future timestamps.
  const skew = input.clockSkewSeconds ?? 60;
  const nowSec = Math.floor(Date.now() / 1000);
  if (parsed.created > nowSec + skew) {
    return { ok: false, code: "future_signature", reason: "created timestamp is in the future" };
  }
  if (parsed.expires + skew < nowSec) {
    return { ok: false, code: "expired_signature", reason: "Signature has expired" };
  }

  // Resolve the signer's public key.
  const publicKeyB64 = await input.resolver.resolve(parsed.subscriberId, parsed.uniqueKeyId);
  if (!publicKeyB64) {
    return {
      ok: false,
      code: "unknown_signer",
      reason: `No public key found for ${parsed.subscriberId}|${parsed.uniqueKeyId}`,
    };
  }

  // Recompute digest + verify signature.
  const digest = blake2b512Digest(input.rawBody);
  const signingString = buildSigningString({
    created: parsed.created,
    expires: parsed.expires,
    digest,
  });

  const signatureBytes = new Uint8Array(Buffer.from(parsed.signature, "base64"));
  const publicKeyBytes = new Uint8Array(Buffer.from(publicKeyB64, "base64"));

  if (publicKeyBytes.length !== 32) {
    return { ok: false, code: "bad_public_key", reason: "Resolved public key is not 32 bytes" };
  }

  let valid = false;
  try {
    valid = ed25519.verify(signatureBytes, textEncoder.encode(signingString), publicKeyBytes);
  } catch {
    valid = false;
  }

  if (!valid) {
    return { ok: false, code: "invalid_signature", reason: "Ed25519 signature verification failed" };
  }

  return { ok: true, subscriberId: parsed.subscriberId, uniqueKeyId: parsed.uniqueKeyId };
}

// -----------------------------------------------------------------------------
// Default resolver factory — wired from environment.
// -----------------------------------------------------------------------------
export function defaultKeyResolver(): KeyResolver {
  const url = process.env["ONDC_REGISTRY_LOOKUP_URL"];
  if (!url) {
    return StaticKeyResolver.fromObject({});
  }
  return new OndcRegistryKeyResolver(url);
}
