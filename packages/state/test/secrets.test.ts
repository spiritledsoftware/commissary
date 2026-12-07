// Secrets encryption (`SecretCipher`: AES-256-GCM + AAD context binding) and key-rotation / fail-closed invariants.
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vite-plus/test";
import {
  deploymentSecretsKeys,
  DEV_SECRETS_KEY,
  isSealed,
  SealedValueError,
  SecretCipher,
  SecretsKeyError,
} from "../src/index.ts";

const API_KEY = "sk-ant-api-plain-key-77ab";

const raw = () => crypto.getRandomValues(new Uint8Array(32));

describe("SecretCipher", () => {
  it("seals with a fresh nonce using AES-256-GCM with AAD context binding and copies the key", async () => {
    const key = raw();
    const copy = key.slice();
    const cipher = SecretCipher.fromRawKey(key);

    key.fill(0);

    const first = cipher.seal(API_KEY, "config_provider_keys/k1");
    const second = cipher.seal(API_KEY, "config_provider_keys/k1");

    expect(isSealed(first)).toBe(true);
    expect(first).not.toBe(second);
    expect(first).not.toContain(API_KEY);
    expect(cipher.open(first, "config_provider_keys/k1")).toBe(API_KEY);

    // Independently decrypt via WebCrypto to lock down wire format & AAD.
    const bytes = Buffer.from(first.slice("enc:v1:".length), "base64url");
    const imported = await crypto.subtle.importKey("raw", copy, "AES-GCM", false, ["decrypt"]);

    const opened = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.subarray(0, 12),
        additionalData: new TextEncoder().encode("enc:v1\u0000config_provider_keys/k1"),
        tagLength: 128,
      },
      imported,
      bytes.subarray(12),
    );

    expect(new TextDecoder().decode(opened)).toBe(API_KEY);
  });

  it("refuses wrong key, wrong context, tampered ciphertext, and plaintext without leaking the secret", () => {
    const cipher = SecretCipher.fromRawKey(raw());
    const sealed = cipher.seal(API_KEY, "credentials/a");
    const bytes = Buffer.from(sealed.slice("enc:v1:".length), "base64url");

    bytes[20] = (bytes[20] ?? 0) ^ 1;
    const tampered = `enc:v1:${bytes.toString("base64url")}`;

    expect(() => SecretCipher.fromRawKey(raw()).open(sealed, "credentials/a")).toThrow(
      SealedValueError,
    );
    expect(() => cipher.open(sealed, "credentials/b")).toThrow(SealedValueError);
    expect(() => cipher.open(tampered, "credentials/a")).toThrow(SealedValueError);
    expect(() => cipher.open(API_KEY, "credentials/a")).toThrow(SealedValueError);
    expect(() => cipher.open(API_KEY, "credentials/a")).not.toThrow(API_KEY);
  });
});

describe("deploymentSecretsKeys", () => {
  const minted = "a".repeat(64);
  const deployed = { ACCESS_TEAM_DOMAIN: "team", ACCESS_AUD: "aud" };

  it("supports rotation via SECRETS_KEY_PREVIOUS and ignores empty or duplicate previous keys", () => {
    expect(
      deploymentSecretsKeys({
        ...deployed,
        SECRETS_KEY: minted,
        SECRETS_KEY_PREVIOUS: "b".repeat(64),
      }),
    ).toEqual({ current: minted, previous: "b".repeat(64) });
    expect(deploymentSecretsKeys({ SECRETS_KEY: minted, SECRETS_KEY_PREVIOUS: "" })).toEqual({
      current: minted,
    });
    expect(deploymentSecretsKeys({ SECRETS_KEY: minted, SECRETS_KEY_PREVIOUS: minted })).toEqual({
      current: minted,
    });
  });

  it("fails closed on missing, short, or dev keys in deployed stages without leaking keys in errors", () => {
    for (const SECRETS_KEY of [undefined, "", "short-key"])
      expect(() => deploymentSecretsKeys({ ...deployed, SECRETS_KEY })).toThrow(SecretsKeyError);

    expect(() =>
      deploymentSecretsKeys({ SECRETS_KEY: minted, SECRETS_KEY_PREVIOUS: "short" }),
    ).toThrow(SecretsKeyError);

    // Dev key allowed locally, refused when Access is configured (as current or previous).
    expect(deploymentSecretsKeys({ SECRETS_KEY: DEV_SECRETS_KEY })).toEqual({
      current: DEV_SECRETS_KEY,
    });

    for (const access of [{ ACCESS_TEAM_DOMAIN: "team" }, { ACCESS_AUD: "aud" }]) {
      expect(() => deploymentSecretsKeys({ ...access, SECRETS_KEY: DEV_SECRETS_KEY })).toThrow(
        SecretsKeyError,
      );
      expect(() => deploymentSecretsKeys({ ...access, SECRETS_KEY: "c".repeat(63) })).toThrow(
        SecretsKeyError,
      );
      expect(() =>
        deploymentSecretsKeys({
          ...access,
          SECRETS_KEY: minted,
          SECRETS_KEY_PREVIOUS: DEV_SECRETS_KEY,
        }),
      ).toThrow(SecretsKeyError);
    }

    expect(() => deploymentSecretsKeys({ ...deployed, SECRETS_KEY: "c".repeat(40) })).not.toThrow(
      "c".repeat(40),
    );
  });
});
