import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendBrokerAuditHistory, validateBrokerTaskDraft } from "./broker-reference-audit.js";

const kotakFixture = `# Synthetic Kotak task fixture

## What & Why
Review the fictional test endpoint only.

## Broker Reference Audit
- Checked at (Asia/Kolkata): 2026-12-03T12:00:00+05:30
- Broker(s) and API area(s): Kotak Neo — synthetic order-report fixture
- Stored official documents reviewed (filename, title, version/update date): kotak-test.pdf — synthetic v3 guide; date not stated
- Current official documentation (title, version/update date, link): Synthetic test-only source, update date not stated — https://docs.example.invalid/kotak
- Official repository/SDK (URL, branch, full commit, latest commit time; or not available): https://github.com/example/kotak; branch=main; commit=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; latest commit time=synthetic
- User mirror/fork comparison (URL, branch, full commit, relevant differences; or none): https://github.com/example/mirror; branch=main; commit=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; no material divergence asserted in synthetic fixture
- Task-relevant requirements and how they affect scope: Synthetic fixture only; no API behavior is asserted.
- Conflicts, unavailable sources, and unresolved questions: None identified in this synthetic fixture.
`;

const binanceFixture = `# Synthetic Binance task fixture

## What & Why
Review the fictional test endpoint only.

## Broker Reference Audit
- Checked at (Asia/Kolkata): 2026-12-03T12:00:00+05:30
- Broker(s) and API area(s): Binance — synthetic market-data fixture
- Stored official documents reviewed (filename, title, version/update date): None: not found in this synthetic fixture; workspace search not performed.
- Current official documentation (title, version/update date, link): Synthetic test-only source, update date not stated — https://docs.example.invalid/binance
- Official repository/SDK (URL, branch, full commit, latest commit time; or not available): https://github.com/example/binance; branch=main; commit=cccccccccccccccccccccccccccccccccccccccc; latest commit time=synthetic
- User mirror/fork comparison (URL, branch, full commit, relevant differences; or none): None: no user mirror is represented in this synthetic fixture.
- Task-relevant requirements and how they affect scope: Synthetic fixture only; no API behavior is asserted.
- Conflicts, unavailable sources, and unresolved questions: No real source review was performed in this format test.
`;

test("accepts complete Kotak audit fixture with mirror comparison", () => {
  const result = validateBrokerTaskDraft(kotakFixture);
  assert.equal(result.applicable, true);
  assert.equal(result.valid, true, result.errors.join("\n"));
});

test("accepts complete Binance audit fixture without a user mirror", () => {
  const result = validateBrokerTaskDraft(binanceFixture);
  assert.equal(result.applicable, true);
  assert.equal(result.valid, true, result.errors.join("\n"));
});

test("rejects a broker task with a missing timestamp", () => {
  const result = validateBrokerTaskDraft(
    kotakFixture.replace("- Checked at (Asia/Kolkata): 2026-12-03T12:00:00+05:30", "- Checked at (Asia/Kolkata):"),
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("Checked at")));
});

test("rejects an unavailable current document without a reason", () => {
  const result = validateBrokerTaskDraft(
    binanceFixture.replace(
      "Synthetic test-only source, update date not stated — https://docs.example.invalid/binance",
      "Unavailable",
    ),
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("source URL or an explicit unavailable reason")));
});

test("rejects a current document entry without a source link", () => {
  const result = validateBrokerTaskDraft(
    binanceFixture.replace(
      "Synthetic test-only source, update date not stated — https://docs.example.invalid/binance",
      "Synthetic test-only source, update date not stated",
    ),
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("source URL")));
});

test("does not flag an unrelated non-broker task", () => {
  const result = validateBrokerTaskDraft("# Improve report filters\n\nAdd a date range to reports.");
  assert.equal(result.applicable, false);
  assert.equal(result.valid, true);
});

test("appends history metadata without modifying the task draft", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "broker-audit-history-"));
  const taskFile = path.join(tempDir, "task.md");
  const historyFile = path.join(tempDir, "history.jsonl");
  writeFileSync(taskFile, kotakFixture, "utf8");

  try {
    appendBrokerAuditHistory("#369", taskFile, kotakFixture, historyFile);
    appendBrokerAuditHistory("#369", taskFile, kotakFixture, historyFile);
    const rows = readFileSync(historyFile, "utf8").trim().split("\n");
    assert.equal(rows.length, 2);
    assert.equal(JSON.parse(rows[0]).taskRef, "#369");
    assert.equal(JSON.parse(rows[0]).checkedAt, "2026-12-03T12:00:00+05:30");
    assert.equal(readFileSync(taskFile, "utf8"), kotakFixture);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("refuses to append credential-like values to the private history", () => {
  const unsafeDraft = kotakFixture.replace(
    "Synthetic test-only source, update date not stated — https://docs.example.invalid/kotak",
    "Synthetic test-only source; access_token=do-not-store-this-value",
  );
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "broker-audit-sensitive-"));
  const historyFile = path.join(tempDir, "history.jsonl");
  try {
    assert.throws(
      () => appendBrokerAuditHistory("#369", "task.md", unsafeDraft, historyFile),
      /credentials, token values/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("accepts a Kotak mirror that is explicitly unavailable with a reason", () => {
  const result = validateBrokerTaskDraft(
    kotakFixture.replace(
      "https://github.com/example/mirror; branch=main; commit=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; no material divergence asserted in synthetic fixture",
      "Unavailable: mirror could not be reached in this synthetic fixture",
    ),
  );
  assert.equal(result.valid, true, result.errors.join("\n"));
});
