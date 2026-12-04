import assert from "node:assert/strict";
import test from "node:test";
import { generateTotpUri, getTotpLogoUrl, TOTP_ISSUER } from "../src/replit_integrations/auth/totp-uri";

test("TOTP enrollment URI carries the same-origin MentorsWorld logo URL experimentally", () => {
  const baseUrl = "https://preview.example.test";
  const uri = new URL(generateTotpUri("admin@example.test", "JBSWY3DPEHPK3PXP", baseUrl));

  assert.equal(uri.protocol, "otpauth:");
  assert.equal(uri.searchParams.get("issuer"), TOTP_ISSUER);
  assert.equal(uri.searchParams.get("image"), "https://preview.example.test/mw-logo.png");
  assert.equal(uri.searchParams.get("secret"), "JBSWY3DPEHPK3PXP");
});

test("a test-only issuer override changes the label without changing the logo URL", () => {
  const uri = new URL(
    generateTotpUri("logo-preview-only", "JBSWY3DPEHPK3PXP", "https://preview.example.test", "mentorsworld.org"),
  );

  assert.equal(uri.searchParams.get("issuer"), "mentorsworld.org");
  assert.equal(uri.searchParams.get("image"), "https://preview.example.test/mw-logo.png");
  assert.equal(uri.searchParams.get("secret"), "JBSWY3DPEHPK3PXP");
});

test("TOTP logo URL allows local HTTP only in Development", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  try {
    assert.equal(getTotpLogoUrl("http://127.0.0.1:18772"), "http://127.0.0.1:18772/mw-logo.png");
    assert.throws(() => getTotpLogoUrl("http://example.test"), /must use HTTPS/);
  } finally {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  }
});
