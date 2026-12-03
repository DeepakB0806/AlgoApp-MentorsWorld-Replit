import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const BROKER_REFERENCE_HISTORY_PATH = resolve(
  ROOT_DIR,
  ".local/broker-reference-history.jsonl",
);

const LABELS = {
  checkedAt: "Checked at (Asia/Kolkata)",
  brokers: "Broker(s) and API area(s)",
  storedDocs: "Stored official documents reviewed (filename, title, version/update date)",
  currentDocs: "Current official documentation (title, version/update date, link)",
  officialRepository: "Official repository/SDK (URL, branch, full commit, latest commit time; or not available)",
  mirror: "User mirror/fork comparison (URL, branch, full commit, relevant differences; or none)",
  requirements: "Task-relevant requirements and how they affect scope",
  conflicts: "Conflicts, unavailable sources, and unresolved questions",
} as const;

export type BrokerAudit = Record<keyof typeof LABELS, string>;

export interface ValidationResult {
  applicable: boolean;
  valid: boolean;
  errors: string[];
  audit?: BrokerAudit;
}

export interface ValidationOptions {
  brokerRelated?: boolean;
}

export interface BrokerAuditHistoryEntry {
  taskRef: string;
  taskFile: string;
  checkedAt: string;
  brokersAndApiAreas: string;
  storedOfficialDocuments: string;
  currentOfficialDocumentation: string;
  officialRepository: string;
  userMirrorComparison: string;
  taskRelevantRequirements: string;
  conflictsAndGaps: string;
}

export interface BrokerAuditHistorySearchResult {
  historyAvailable: boolean;
  matches: Omit<BrokerAuditHistoryEntry, "taskFile" | "taskRelevantRequirements" | "conflictsAndGaps">[];
  malformedLines: number[];
}

const HISTORY_STRING_KEYS: (keyof BrokerAuditHistoryEntry)[] = [
  "taskRef",
  "taskFile",
  "checkedAt",
  "brokersAndApiAreas",
  "storedOfficialDocuments",
  "currentOfficialDocumentation",
  "officialRepository",
  "userMirrorComparison",
  "taskRelevantRequirements",
  "conflictsAndGaps",
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isExplicitUnavailable(value: string): boolean {
  return /^(?:unavailable|not available|not found|not checked|none(?: found)?|n\/a|not applicable)\s*(?::|—|-)\s*.{3,}$/i.test(value.trim());
}

function hasHttpUrl(value: string): boolean {
  return /https?:\/\/[^\s)>\]]+/i.test(value);
}

function hasRevisionOrDateNote(value: string): boolean {
  return /\b(?:version|revision|updated|update date|published|dated|date not (?:stated|shown|available|provided)|date unavailable)\b/i.test(value);
}

function containsCredentialLikeValue(value: string): boolean {
  return (
    /\b(?:access[_ -]?token|session[_ -]?token|api[_ -]?key|consumer[_ -]?key|password|mpin|totp|secret)\s*[:=]\s*[A-Za-z0-9._~+/=-]{8,}/i.test(value) ||
    /[?&](?:token|key|secret|password)=([^&\s]{8,})/i.test(value)
  );
}

function redactCredentialLikeValues(value: string): string {
  return value
    .replace(
      /([?&](?:access[_-]?token|session[_-]?token|token|api[_-]?key|consumer[_-]?key|key|password|secret|mpin|totp)=)[^&#\s]*/gi,
      "$1[REDACTED]",
    )
    .replace(
      /(\b(?:access[_ -]?token|session[_ -]?token|api[_ -]?key|consumer[_ -]?key|password|mpin|totp|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[REDACTED]",
    );
}

function isBrokerAuditHistoryEntry(value: unknown): value is BrokerAuditHistoryEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    /^#\d+$/.test(String(record.taskRef ?? "")) &&
    HISTORY_STRING_KEYS.every((key) => typeof record[key] === "string")
  );
}

function displayHistoryEntry(
  entry: BrokerAuditHistoryEntry,
): BrokerAuditHistorySearchResult["matches"][number] {
  return {
    taskRef: entry.taskRef,
    checkedAt: entry.checkedAt,
    brokersAndApiAreas: redactCredentialLikeValues(entry.brokersAndApiAreas),
    storedOfficialDocuments: redactCredentialLikeValues(entry.storedOfficialDocuments),
    currentOfficialDocumentation: redactCredentialLikeValues(entry.currentOfficialDocumentation),
    officialRepository: redactCredentialLikeValues(entry.officialRepository),
    userMirrorComparison: redactCredentialLikeValues(entry.userMirrorComparison),
  };
}

export function searchBrokerAuditHistory(
  query: string,
  historyPath = BROKER_REFERENCE_HISTORY_PATH,
): BrokerAuditHistorySearchResult {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) throw new Error("Enter a task reference, broker, source title, or commit to search.");
  if (!existsSync(historyPath)) return { historyAvailable: false, matches: [], malformedLines: [] };

  const content = readFileSync(historyPath, "utf8");
  if (!content.trim()) return { historyAvailable: true, matches: [], malformedLines: [] };

  const matches: BrokerAuditHistorySearchResult["matches"] = [];
  const malformedLines: number[] = [];
  const lines = content.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      malformedLines.push(index + 1);
      continue;
    }
    if (!isBrokerAuditHistoryEntry(value)) {
      malformedLines.push(index + 1);
      continue;
    }

    const searchableText = HISTORY_STRING_KEYS
      .map((key) => value[key])
      .join("\n")
      .toLowerCase();
    if (searchableText.includes(normalizedQuery)) {
      matches.push(displayHistoryEntry(value));
    }
  }

  return { historyAvailable: true, matches, malformedLines };
}

function getAuditSection(markdown: string): string | null {
  const start = /^## Broker Reference Audit\s*$/im.exec(markdown);
  if (!start || start.index === undefined) return null;
  const contentStart = start.index + start[0].length;
  const tail = markdown.slice(contentStart);
  const nextSection = /^## .+$/m.exec(tail);
  return nextSection ? tail.slice(0, nextSection.index).trim() : tail.trim();
}

function readAuditField(section: string, label: string): string {
  const match = new RegExp(`^[ \\t]*-[ \\t]*${escapeRegExp(label)}[ \\t]*:[ \\t]*(.*)$`, "im").exec(section);
  return match?.[1]?.trim() ?? "";
}

function isBrokerRelated(markdown: string): boolean {
  return (
    /^## Broker Reference Audit\s*$/im.test(markdown) ||
    /\b(?:broker|kotak|binance|zerodha|upstox|angel\s*one|groww|fyers|alice\s*blue)\b/i.test(markdown)
  );
}

function parseAudit(section: string): BrokerAudit {
  return Object.fromEntries(
    Object.entries(LABELS).map(([key, label]) => [key, readAuditField(section, label)]),
  ) as BrokerAudit;
}

export function validateBrokerTaskDraft(
  markdown: string,
  options: ValidationOptions = {},
): ValidationResult {
  const applicable = options.brokerRelated ?? isBrokerRelated(markdown);
  if (!applicable) return { applicable: false, valid: true, errors: [] };

  const section = getAuditSection(markdown);
  if (!section) {
    return {
      applicable: true,
      valid: false,
      errors: ["Missing the required '## Broker Reference Audit' section."],
    };
  }

  const audit = parseAudit(section);
  const errors: string[] = [];
  for (const [key, label] of Object.entries(LABELS)) {
    if (!audit[key as keyof BrokerAudit]) errors.push(`Missing audit value: ${label}.`);
  }

  if (
    audit.storedDocs &&
    /^(?:none|none found|unavailable|not available|not found|n\/a|not applicable)\b/i.test(audit.storedDocs) &&
    !isExplicitUnavailable(audit.storedDocs)
  ) {
    errors.push("If no stored documents were found, explain what was searched.");
  }

  if (Object.values(audit).some(containsCredentialLikeValue)) {
    errors.push("Audit metadata must not contain credentials, token values, or secret query parameters.");
  }

  const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+05:30$/;
  if (
    audit.checkedAt &&
    (!timestampPattern.test(audit.checkedAt) || Number.isNaN(Date.parse(audit.checkedAt)))
  ) {
    errors.push("Check time must use ISO-8601 with the Asia/Kolkata +05:30 offset.");
  }

  if (audit.currentDocs && !hasHttpUrl(audit.currentDocs) && !isExplicitUnavailable(audit.currentDocs)) {
    errors.push("Current official documentation needs a source URL or an explicit unavailable reason.");
  }
  if (
    audit.currentDocs &&
    hasHttpUrl(audit.currentDocs) &&
    !hasRevisionOrDateNote(audit.currentDocs)
  ) {
    errors.push("Current documentation must state its version/update date or explicitly say the date is not shown.");
  }

  const repositoryUnavailable = isExplicitUnavailable(audit.officialRepository);
  if (
    audit.officialRepository &&
    !repositoryUnavailable &&
    (!hasHttpUrl(audit.officialRepository) ||
      !/\bbranch\s*[=:]\s*[\w./-]+/i.test(audit.officialRepository) ||
      !/\bcommit\s*[=:]\s*[a-f0-9]{40}\b/i.test(audit.officialRepository))
  ) {
    errors.push("An available official repository must include its URL, branch, and full 40-character commit.");
  }
  if (
    audit.officialRepository &&
    !repositoryUnavailable &&
    !/\b(?:latest\s+)?commit(?:\s+time)?\s*(?:[=:]|\bat\b)/i.test(audit.officialRepository)
  ) {
    errors.push("An available official repository must include its latest commit time or state that it is unavailable.");
  }

  const mirrorUnavailable = isExplicitUnavailable(audit.mirror);
  if (
    audit.mirror &&
    !mirrorUnavailable &&
    (!hasHttpUrl(audit.mirror) ||
      !/\bbranch\s*[=:]\s*[\w./-]+/i.test(audit.mirror) ||
      !/\bcommit\s*[=:]\s*[a-f0-9]{40}\b/i.test(audit.mirror))
  ) {
    errors.push("An available user mirror must include its URL, branch, full commit, and comparison.");
  }
  if (
    audit.mirror &&
    !mirrorUnavailable &&
    !/\b(?:difference|diverg\w*|same|match|ahead|behind|not compared)\b/i.test(audit.mirror)
  ) {
    errors.push("The user mirror field must summarize relevant differences or state that no divergence was found.");
  }

  return { applicable: true, valid: errors.length === 0, errors, audit };
}

export function appendBrokerAuditHistory(
  taskRef: string,
  taskFile: string,
  markdown: string,
  historyPath = BROKER_REFERENCE_HISTORY_PATH,
): void {
  const normalizedTaskRef = taskRef.startsWith("#") ? taskRef : `#${taskRef}`;
  if (!/^#\d+$/.test(normalizedTaskRef)) {
    throw new Error("Task reference must be a project task number such as #369.");
  }

  const result = validateBrokerTaskDraft(markdown, { brokerRelated: true });
  if (!result.valid || !result.audit) {
    throw new Error(`Audit history was not recorded:\n${result.errors.map((error) => `- ${error}`).join("\n")}`);
  }

  const entry = {
    taskRef: normalizedTaskRef,
    taskFile: relative(ROOT_DIR, isAbsolute(taskFile) ? taskFile : resolve(ROOT_DIR, taskFile)),
    checkedAt: result.audit.checkedAt,
    brokersAndApiAreas: result.audit.brokers,
    storedOfficialDocuments: result.audit.storedDocs,
    currentOfficialDocumentation: result.audit.currentDocs,
    officialRepository: result.audit.officialRepository,
    userMirrorComparison: result.audit.mirror,
    taskRelevantRequirements: result.audit.requirements,
    conflictsAndGaps: result.audit.conflicts,
  };

  mkdirSync(dirname(historyPath), { recursive: true });
  appendFileSync(historyPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", flag: "a" });
}

function readOption(args: string[], option: string): string | undefined {
  const index = args.indexOf(option);
  return index >= 0 ? args[index + 1] : undefined;
}

function resolveTaskFile(inputPath: string): string {
  return isAbsolute(inputPath) ? inputPath : resolve(ROOT_DIR, inputPath);
}

function printUsage(): void {
  console.log(
    [
      "Validate before proposing:",
      "  pnpm --filter @workspace/scripts run broker-audit:validate -- <task-draft.md> [--broker-related|--non-broker]",
      "Record only after the task is proposed:",
      "  pnpm --filter @workspace/scripts run broker-audit:record -- --task-ref '#369' --task-file <task-draft.md>",
      "Search the private local history:",
      "  pnpm --filter @workspace/scripts run broker-audit:search -- \"<search-term>\"",
    ].join("\n"),
  );
}

export function runBrokerAuditCli(args: string[]): number {
  const [command, ...rest] = args;
  if (command !== "validate" && command !== "record" && command !== "search") {
    printUsage();
    return command ? 2 : 0;
  }

  const forceBroker = rest.includes("--broker-related");
  const forceNonBroker = rest.includes("--non-broker");
  if (forceBroker && forceNonBroker) {
    console.error("Choose at most one of --broker-related and --non-broker.");
    return 2;
  }

  if (command === "validate") {
    const draftPath = rest.find((arg) => !arg.startsWith("--"));
    if (!draftPath) {
      printUsage();
      return 2;
    }
    const markdown = readFileSync(resolveTaskFile(draftPath), "utf8");
    const result = validateBrokerTaskDraft(markdown, {
      ...(forceBroker ? { brokerRelated: true } : {}),
      ...(forceNonBroker ? { brokerRelated: false } : {}),
    });
    if (!result.applicable) {
      console.log("Not a broker-related draft; broker-source audit is not required.");
      return 0;
    }
    if (!result.valid) {
      console.error("Broker-source audit is incomplete:");
      for (const error of result.errors) console.error(`- ${error}`);
      return 1;
    }
    console.log("Broker-source audit fields are complete.");
    console.log("This checks format and completeness only; it cannot verify source freshness or block Replit task creation.");
    return 0;
  }

  if (command === "search") {
    const query = rest.filter((arg) => arg !== "--").join(" ").trim();
    if (!query) {
      printUsage();
      return 2;
    }
    const result = searchBrokerAuditHistory(query);
    for (const lineNumber of result.malformedLines) {
      console.warn(`Skipped malformed history record at line ${lineNumber}; the index was not changed.`);
    }
    if (!result.historyAvailable) {
      console.log("No broker audit history file exists yet.");
      return 0;
    }
    if (!result.matches.length) {
      console.log(result.malformedLines.length ? "No valid broker audit entries matched." : "No broker audit entries matched.");
      return 0;
    }

    console.log(`Found ${result.matches.length} matching broker audit entr${result.matches.length === 1 ? "y" : "ies"}:`);
    for (const entry of result.matches) {
      console.log(`\n${entry.taskRef} | ${entry.checkedAt}`);
      console.log(`Broker/API: ${entry.brokersAndApiAreas}`);
      console.log(`Stored docs: ${entry.storedOfficialDocuments}`);
      console.log(`Current docs: ${entry.currentOfficialDocumentation}`);
      console.log(`Official repository: ${entry.officialRepository}`);
      console.log(`User mirror: ${entry.userMirrorComparison}`);
    }
    return 0;
  }

  const taskRef = readOption(rest, "--task-ref");
  const draftPath = readOption(rest, "--task-file");
  if (!taskRef || !draftPath) {
    printUsage();
    return 2;
  }
  const absoluteDraftPath = resolveTaskFile(draftPath);
  const markdown = readFileSync(absoluteDraftPath, "utf8");
  appendBrokerAuditHistory(taskRef, absoluteDraftPath, markdown);
  console.log(`Recorded the audit metadata for ${taskRef} in the private local history.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runBrokerAuditCli(process.argv.slice(2));
}
