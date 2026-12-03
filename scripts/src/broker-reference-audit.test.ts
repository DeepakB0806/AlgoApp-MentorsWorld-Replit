import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  appendBrokerAuditHistory,
  searchBrokerAuditHistory,
  validateBrokerTaskDraft,
} from "./broker-reference-audit.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REGRESSION_RUNNER = path.join(ROOT_DIR, "scripts/run-regression-gates.mjs");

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

const historyEntry = {
  taskRef: "#321",
  taskFile: ".local/tasks/synthetic.md",
  checkedAt: "2026-12-03T12:00:00+05:30",
  brokersAndApiAreas: "Kotak Neo — synthetic market feed",
  storedOfficialDocuments: "Kotak feed guide, synthetic v3; update date not stated",
  currentOfficialDocumentation: "Market Feed API docs, synthetic v3; update date not stated — https://docs.example.invalid/feed",
  officialRepository: "https://github.com/example/kotak; branch=main; commit=dddddddddddddddddddddddddddddddddddddddd; latest commit time=synthetic",
  userMirrorComparison: "None: no user mirror in this fixture",
  taskRelevantRequirements: "Synthetic test record only.",
  conflictsAndGaps: "None identified in synthetic data.",
};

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

test("finds audit entries by task reference, broker, source title, and commit", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "broker-audit-search-"));
  const historyFile = path.join(tempDir, "history.jsonl");
  writeFileSync(historyFile, `${JSON.stringify(historyEntry)}\n`, "utf8");
  try {
    for (const query of ["#321", "kotak", "Market Feed API", "dddddddddddddddddddddddddddddddddddddddd"]) {
      const result = searchBrokerAuditHistory(query, historyFile);
      assert.equal(result.matches.length, 1, `expected a match for ${query}`);
      assert.equal(result.matches[0].taskRef, "#321");
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("returns no matches for an unrelated search", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "broker-audit-no-match-"));
  const historyFile = path.join(tempDir, "history.jsonl");
  writeFileSync(historyFile, `${JSON.stringify(historyEntry)}\n`, "utf8");
  try {
    const result = searchBrokerAuditHistory("nonexistent-broker", historyFile);
    assert.equal(result.historyAvailable, true);
    assert.deepEqual(result.matches, []);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("handles a missing or empty history file without errors", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "broker-audit-empty-"));
  const missing = path.join(tempDir, "missing.jsonl");
  const empty = path.join(tempDir, "empty.jsonl");
  writeFileSync(empty, "", "utf8");
  try {
    assert.deepEqual(searchBrokerAuditHistory("Kotak", missing), {
      historyAvailable: false,
      matches: [],
      malformedLines: [],
    });
    assert.deepEqual(searchBrokerAuditHistory("Kotak", empty), {
      historyAvailable: true,
      matches: [],
      malformedLines: [],
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("reports malformed lines and leaves the history file unchanged", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "broker-audit-malformed-"));
  const historyFile = path.join(tempDir, "history.jsonl");
  const original = `not-json\n${JSON.stringify(historyEntry)}\n${JSON.stringify({ taskRef: "#bad" })}\n`;
  writeFileSync(historyFile, original, "utf8");
  try {
    const result = searchBrokerAuditHistory("Kotak", historyFile);
    assert.equal(result.matches.length, 1);
    assert.deepEqual(result.malformedLines, [1, 3]);
    assert.equal(readFileSync(historyFile, "utf8"), original);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("redacts credential-like URLs and omits private task paths from search results", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "broker-audit-redaction-"));
  const historyFile = path.join(tempDir, "history.jsonl");
  const unsafeLegacyEntry = {
    ...historyEntry,
    officialRepository: "https://example.invalid/repo?access_token=secret-value-123",
  };
  writeFileSync(historyFile, `${JSON.stringify(unsafeLegacyEntry)}\n`, "utf8");
  try {
    const result = searchBrokerAuditHistory("secret-value-123", historyFile);
    assert.equal(result.matches.length, 1);
    assert.match(result.matches[0].officialRepository, /\[REDACTED\]/);
    assert.doesNotMatch(result.matches[0].officialRepository, /secret-value-123/);
    assert.equal("taskFile" in result.matches[0], false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("the standard regression runner executes audit tests and propagates failure", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "broker-audit-gate-"));
  const fakeBin = path.join(tempDir, "bin");
  const fakePnpm = path.join(fakeBin, "pnpm");
  const callLog = path.join(tempDir, "pnpm-calls.txt");
  const failureStub = `#!/bin/sh
printf '%s\\n' "$*" >> "$BROKER_AUDIT_TEST_PNPM_LOG"
case "$*" in
  *"@workspace/scripts run test:broker-audit"*) exit 23 ;;
  *) exit 0 ;;
esac
`;
  mkdirSync(fakeBin);
  writeFileSync(fakePnpm, failureStub, "utf8");
  chmodSync(fakePnpm, 0o755);
  try {
    const result = spawnSync(process.execPath, [REGRESSION_RUNNER], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        BROKER_AUDIT_TEST_PNPM_LOG: callLog,
        REGRESSION_GATE_BROWSER: "",
      },
    });
    assert.equal(result.status, 23, result.stderr);
    assert.match(result.stdout, /broker audit workflow/);
    assert.match(result.stderr, /failed with exit code 23/);
    assert.match(readFileSync(callLog, "utf8"), /@workspace\/scripts run test:broker-audit/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
