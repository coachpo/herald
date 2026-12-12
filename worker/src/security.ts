import { Buffer } from "node:buffer";
import { ApiError } from "./errors.ts";
import type { TargetConfig } from "./target-config.ts";

const textEncoder = new TextEncoder();
const nonceBytes = 12;

export async function requireToken(request: Request, expected: string | undefined): Promise<void> {
  if (!expected) throw new ApiError("auth_not_configured", 503);
  const authorization = request.headers.get("authorization") ?? "";
  const separator = authorization.indexOf(" ");
  if (separator < 0 || authorization.slice(0, separator).toLowerCase() !== "bearer") {
    throw new ApiError("invalid_token", 401);
  }
  const [actualDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(authorization.slice(separator + 1))),
    crypto.subtle.digest("SHA-256", textEncoder.encode(expected)),
  ]);
  if (!crypto.subtle.timingSafeEqual(actualDigest, expectedDigest)) throw new ApiError("invalid_token", 401);
}

function configKeyBytes(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[\w-]{43}$/.test(value)) throw new ApiError("service_not_configured", 503);
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== value) {
    throw new ApiError("service_not_configured", 503);
  }
  return Uint8Array.from(bytes);
}

export async function configKeyFingerprint(value: string): Promise<string> {
  configKeyBytes(value);
  const hash = await crypto.subtle.digest("SHA-256", textEncoder.encode(`herald-target-config-v1:${value}`));
  return Buffer.from(hash).toString("base64url");
}

function configKey(value: string, use: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", configKeyBytes(value), "AES-GCM", false, [use]);
}

export async function encryptConfig(config: TargetConfig, key: string): Promise<string> {
  const imported = await configKey(key, "encrypt");
  const nonce = crypto.getRandomValues(new Uint8Array(nonceBytes));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, imported,
    textEncoder.encode(JSON.stringify(config)));
  return Buffer.concat([nonce, new Uint8Array(encrypted)]).toString("base64url");
}

export async function decryptConfig(ciphertext: string, key: string): Promise<TargetConfig> {
  const imported = await configKey(key, "decrypt");
  const bytes = Uint8Array.from(Buffer.from(ciphertext, "base64url"));
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, nonceBytes) }, imported, bytes.subarray(nonceBytes),
    );
    return JSON.parse(new TextDecoder().decode(plaintext)) as TargetConfig;
  } catch {
    throw new ApiError("storage_unavailable", 503);
  }
}
