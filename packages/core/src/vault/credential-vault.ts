export interface Keyring {
  readonly currentKeyId: string;
  readonly keys: ReadonlyMap<string, CryptoKey>;
}

export interface EncryptedEnvelope {
  readonly keyId: string;
  readonly iv: string;
  readonly ciphertext: string;
}

export interface CredentialBinding {
  readonly owner: string;
  readonly connectionId: string;
}

export interface StoredCredential {
  readonly scheme: "bearer" | "api_key" | "basic" | "header";
  readonly value: string;
  readonly headerName?: string;
}

export type CredentialErrorCode =
  | "invalid_keyring"
  | "unknown_key"
  | "decryption_failed"
  | "invalid_envelope"
  | "credential_not_accepted";

export class CredentialError extends Error {
  readonly code: CredentialErrorCode;

  constructor(code: CredentialErrorCode, message: string) {
    super(message);
    this.name = "CredentialError";
    this.code = code;
  }
}

const KEY_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const PURPOSE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const CREDENTIAL_AAD_CONTEXT = "mekong-v7/credential/v1";
const SEALED_DATA_AAD_CONTEXT = "mekong-v7/sealed-data/v1";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  try {
    const raw = atob(value);
    const out = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === "string" ? encoder.encode(input) : input;
  const buf = new Uint8Array(new ArrayBuffer(data.byteLength));
  buf.set(data);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return toHex(new Uint8Array(digest));
}

export async function hmacHex(
  secret: string,
  payload: string,
  hash: "SHA-256" | "SHA-512" = "SHA-256",
): Promise<string> {
  if (!secret) {
    throw new Error("HMAC secret must be non-empty");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return toHex(new Uint8Array(sig));
}

export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

export function generateKeyBase64(): string {
  const bytes = new Uint8Array(KEY_BYTES);
  crypto.getRandomValues(bytes);
  return toBase64(bytes);
}

export async function parseKeyring(raw: unknown, currentKeyId?: string): Promise<Keyring> {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CredentialError("invalid_keyring", "DATA_ENCRYPTION_KEYS is not valid JSON");
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CredentialError(
      "invalid_keyring",
      "DATA_ENCRYPTION_KEYS must be a JSON object mapping keyId to base64 32-byte key",
    );
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    throw new CredentialError("invalid_keyring", "DATA_ENCRYPTION_KEYS holds no keys");
  }

  const keys = new Map<string, CryptoKey>();
  for (const [id, encoded] of entries) {
    if (!KEY_ID_RE.test(id)) {
      throw new CredentialError("invalid_keyring", `Invalid encryption key id "${id}"`);
    }
    const bytes = typeof encoded === "string" ? fromBase64(encoded) : null;
    if (!bytes || bytes.length !== KEY_BYTES) {
      throw new CredentialError(
        "invalid_keyring",
        `Encryption key "${id}" must be base64 encoding exactly ${KEY_BYTES} bytes`,
      );
    }
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
    keys.set(id, key);
  }

  const resolvedCurrent = currentKeyId ?? (entries.length === 1 ? entries[0]![0] : undefined);
  if (!resolvedCurrent || !keys.has(resolvedCurrent)) {
    throw new CredentialError(
      "invalid_keyring",
      "currentKeyId must be specified and present in DATA_ENCRYPTION_KEYS",
    );
  }

  return { currentKeyId: resolvedCurrent, keys };
}

function encodeAad(parts: readonly string[]): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(JSON.stringify(parts));
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

export class CredentialVault {
  private readonly keyring: Keyring;

  constructor(keyring: Keyring) {
    this.keyring = keyring;
  }

  async encrypt(
    credential: StoredCredential,
    binding: CredentialBinding,
  ): Promise<EncryptedEnvelope> {
    return this.encryptWithAad(credential, [
      CREDENTIAL_AAD_CONTEXT,
      binding.owner,
      binding.connectionId,
    ]);
  }

  async decrypt(
    envelope: EncryptedEnvelope,
    binding: CredentialBinding,
  ): Promise<StoredCredential> {
    const raw = await this.decryptWithAad(envelope, [
      CREDENTIAL_AAD_CONTEXT,
      binding.owner,
      binding.connectionId,
    ]);
    if (
      typeof raw !== "object" ||
      raw === null ||
      typeof (raw as StoredCredential).value !== "string"
    ) {
      throw new CredentialError("invalid_envelope", "Decrypted credential payload is malformed");
    }
    return raw as StoredCredential;
  }

  async sealData(
    data: unknown,
    binding: CredentialBinding,
    purpose: string,
  ): Promise<EncryptedEnvelope> {
    if (!PURPOSE_RE.test(purpose)) {
      throw new CredentialError("invalid_envelope", `Invalid seal purpose "${purpose}"`);
    }
    return this.encryptWithAad(data, [
      SEALED_DATA_AAD_CONTEXT,
      purpose,
      binding.owner,
      binding.connectionId,
    ]);
  }

  async openData(
    envelope: EncryptedEnvelope,
    binding: CredentialBinding,
    purpose: string,
  ): Promise<unknown> {
    if (!PURPOSE_RE.test(purpose)) {
      throw new CredentialError("invalid_envelope", `Invalid seal purpose "${purpose}"`);
    }
    return this.decryptWithAad(envelope, [
      SEALED_DATA_AAD_CONTEXT,
      purpose,
      binding.owner,
      binding.connectionId,
    ]);
  }

  needsRotation(envelope: EncryptedEnvelope): boolean {
    return envelope.keyId !== this.keyring.currentKeyId;
  }

  private async encryptWithAad(
    payload: unknown,
    aadParts: readonly string[],
  ): Promise<EncryptedEnvelope> {
    const key = this.keyring.keys.get(this.keyring.currentKeyId);
    if (!key) {
      throw new CredentialError(
        "unknown_key",
        `Missing current key "${this.keyring.currentKeyId}"`,
      );
    }
    const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
    crypto.getRandomValues(iv);
    const plaintext = encoder.encode(JSON.stringify(payload));
    const plainBuf = new Uint8Array(new ArrayBuffer(plaintext.byteLength));
    plainBuf.set(plaintext);

    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encodeAad(aadParts) },
      key,
      plainBuf,
    );

    return {
      keyId: this.keyring.currentKeyId,
      iv: toBase64(iv),
      ciphertext: toBase64(new Uint8Array(encrypted)),
    };
  }

  private async decryptWithAad(
    envelope: EncryptedEnvelope,
    aadParts: readonly string[],
  ): Promise<unknown> {
    const key = this.keyring.keys.get(envelope.keyId);
    if (!key) {
      throw new CredentialError("unknown_key", `Unknown encryption key "${envelope.keyId}"`);
    }
    const iv = fromBase64(envelope.iv);
    const ciphertext = fromBase64(envelope.ciphertext);
    if (!iv || iv.byteLength !== IV_BYTES || !ciphertext) {
      throw new CredentialError("invalid_envelope", "Malformed base64 IV or ciphertext");
    }
    try {
      const decrypted = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: encodeAad(aadParts) },
        key,
        ciphertext,
      );
      return JSON.parse(decoder.decode(decrypted));
    } catch {
      throw new CredentialError(
        "decryption_failed",
        "Failed to decrypt credential (wrong key, tampered ciphertext, or AAD mismatch)",
      );
    }
  }
}
