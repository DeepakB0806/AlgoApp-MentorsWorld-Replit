import { Storage } from "@google-cloud/storage";

const REPOSITORY = "Kotak-Neo/kotak-neo-python";
const BASELINE_COMMIT = "6e1bfb5b460b49c1023f841c1e3a906c7a41ed53";
const PRIVATE_DIR = process.env.PRIVATE_OBJECT_DIR;
const SIDECAR_ENDPOINT = "http://127.0.0.1:1106";
const GITHUB_API = "https://api.github.com";
const MAX_REPORT_FILES = 250;

interface StoredState {
  schemaVersion: 1;
  lastKnownCommitSha: string;
  checkedAt: string;
  reportObject: string;
  sourceArchiveObject: string;
}

interface GithubCommit {
  sha: string;
  commit?: { message?: string };
  html_url?: string;
}

interface GithubComparison {
  status: string;
  ahead_by: number;
  total_commits: number;
  commits: Array<{ sha: string; commit?: { message?: string }; html_url?: string }>;
  files?: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    changes: number;
  }>;
}

function getPrivatePrefix(): { bucketName: string; prefix: string } {
  if (!PRIVATE_DIR) {
    throw new Error("PRIVATE_OBJECT_DIR is not configured for the SDK reference store.");
  }

  const normalized = PRIVATE_DIR.replace(/^\/+|\/+$/g, "");
  const separator = normalized.indexOf("/");
  if (separator <= 0 || separator === normalized.length - 1) {
    throw new Error("PRIVATE_OBJECT_DIR must include a bucket and private directory.");
  }

  return {
    bucketName: normalized.slice(0, separator),
    prefix: `${normalized.slice(separator + 1)}/kotak-neo-python`,
  };
}

function createStorageClient(): Storage {
  return new Storage({
    credentials: {
      audience: "replit",
      subject_token_type: "access_token",
      token_url: `${SIDECAR_ENDPOINT}/token`,
      type: "external_account",
      credential_source: {
        url: `${SIDECAR_ENDPOINT}/credential`,
        format: { type: "json", subject_token_field_name: "access_token" },
      },
      universe_domain: "googleapis.com",
    },
    projectId: "",
  });
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "MentorsWorld-Kotak-SDK-reference-sync",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`GitHub request failed with HTTP ${response.status}.`);
  }
  return (await response.json()) as T;
}

async function readState(
  storage: Storage,
  bucketName: string,
  stateObject: string,
): Promise<StoredState | null> {
  const file = storage.bucket(bucketName).file(stateObject);
  const [exists] = await file.exists();
  if (!exists) return null;

  const [contents] = await file.download();
  const parsed = JSON.parse(contents.toString("utf8")) as StoredState;
  if (parsed.schemaVersion !== 1 || !/^[0-9a-f]{40}$/i.test(parsed.lastKnownCommitSha)) {
    throw new Error("Stored Kotak SDK reference state is invalid; refusing to overwrite it.");
  }
  return parsed;
}

function formatReport(
  baseSha: string,
  head: GithubCommit,
  comparison: GithubComparison,
): string {
  const files = comparison.files ?? [];
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  const lines = [
    "# Kotak Neo Python SDK upstream update",
    "",
    `- Repository: https://github.com/${REPOSITORY}`,
    `- From commit: ${baseSha}`,
    `- To commit: ${head.sha}`,
    `- Commit page: ${head.html_url ?? `https://github.com/${REPOSITORY}/commit/${head.sha}`}`,
    `- Commits ahead: ${comparison.ahead_by}`,
    `- Files changed: ${files.length}`,
    `- Lines added/deleted (GitHub summary): ${additions}/${deletions}`,
    `- Compared at: ${new Date().toISOString()}`,
    "",
    "## Changed files",
    "",
  ];

  if (files.length === 0) {
    lines.push("GitHub reported no file list for this comparison.");
  } else {
    for (const file of files.slice(0, MAX_REPORT_FILES)) {
      lines.push(`- \`${file.status}\` \`${file.filename}\` (+${file.additions}/-${file.deletions})`);
    }
    if (files.length > MAX_REPORT_FILES) {
      lines.push(`- …and ${files.length - MAX_REPORT_FILES} more files (see the commit comparison).`);
    }
  }

  lines.push(
    "",
    "This is a reference-only SDK snapshot. It is not applied to the TypeScript trading application.",
    "",
  );
  return lines.join("\n");
}

async function saveObject(
  storage: Storage,
  bucketName: string,
  objectName: string,
  data: Buffer | string,
  contentType: string,
): Promise<void> {
  await storage.bucket(bucketName).file(objectName).save(data, {
    resumable: false,
    metadata: { contentType, cacheControl: "private, no-store" },
  });
}

async function main(): Promise<void> {
  const { bucketName, prefix } = getPrivatePrefix();
  const storage = createStorageClient();
  const stateObject = `${prefix}/state.json`;
  const previousState = await readState(storage, bucketName, stateObject);
  const baseSha = previousState?.lastKnownCommitSha ?? BASELINE_COMMIT;

  const head = await fetchJson<GithubCommit>(
    `${GITHUB_API}/repos/${REPOSITORY}/commits/main`,
  );
  if (!/^[0-9a-f]{40}$/i.test(head.sha)) {
    throw new Error("GitHub returned an invalid commit identifier.");
  }

  if (head.sha === baseSha) {
    const checkedAt = new Date().toISOString();
    const unchangedState: StoredState = {
      schemaVersion: 1,
      lastKnownCommitSha: baseSha,
      checkedAt,
      reportObject: previousState?.reportObject ?? `${prefix}/latest-report.md`,
      sourceArchiveObject: previousState?.sourceArchiveObject ?? `${prefix}/latest-source.tar.gz`,
    };
    await saveObject(storage, bucketName, stateObject, JSON.stringify(unchangedState, null, 2), "application/json");
    console.log(`Kotak SDK reference is current at ${head.sha}. No source files changed.`);
    return;
  }

  const comparison = await fetchJson<GithubComparison>(
    `${GITHUB_API}/repos/${REPOSITORY}/compare/${baseSha}...${head.sha}`,
  );
  const report = formatReport(baseSha, head, comparison);
  const archiveResponse = await fetch(
    `https://codeload.github.com/${REPOSITORY}/tar.gz/${head.sha}`,
    { signal: AbortSignal.timeout(120_000) },
  );
  if (!archiveResponse.ok) {
    throw new Error(`GitHub source archive download failed with HTTP ${archiveResponse.status}.`);
  }
  const archive = Buffer.from(await archiveResponse.arrayBuffer());
  if (archive.length === 0) throw new Error("GitHub returned an empty source archive.");

  const reportObject = `${prefix}/latest-report.md`;
  const sourceArchiveObject = `${prefix}/latest-source.tar.gz`;
  await saveObject(storage, bucketName, sourceArchiveObject, archive, "application/gzip");
  await saveObject(storage, bucketName, reportObject, report, "text/markdown; charset=utf-8");

  const nextState: StoredState = {
    schemaVersion: 1,
    lastKnownCommitSha: head.sha,
    checkedAt: new Date().toISOString(),
    reportObject,
    sourceArchiveObject,
  };
  await saveObject(storage, bucketName, stateObject, JSON.stringify(nextState, null, 2), "application/json");

  console.log(`Kotak SDK reference advanced to ${head.sha}.`);
  console.log(`Compared ${comparison.total_commits} commit(s); ${comparison.files?.length ?? 0} file(s) changed.`);
  console.log(`Saved the pinned source archive and change report to private App Storage.`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown error.";
  console.error(`Kotak SDK reference sync failed: ${message}`);
  process.exitCode = 1;
});
