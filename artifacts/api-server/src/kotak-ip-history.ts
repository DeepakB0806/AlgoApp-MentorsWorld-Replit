import { isIP } from "node:net";
import type { BrokerTestLog } from "@workspace/db";
import { safeErrorMessage } from "./kotak-error-policy";

export const KOTAK_IP_HISTORY_MARKER = "KOTAK-IP-CHECK:v1:";

export interface KotakIpHistoryMetadata {
  ip: string | null;
  kotakTime: string | null;
  httpStatus: number | null;
  kotakCode: string | null;
}

export interface KotakIpHistoryEntry {
  id: string;
  status: "success" | "failed";
  ip: string | null;
  kotakTime: string | null;
  checkedAt: string;
  responseTime: number | null;
  httpStatus: number | null;
  kotakCode: string | null;
  error: string | null;
}

function safeText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLength);
  return cleaned || null;
}

function safeKotakTime(value: unknown): string | null {
  const cleaned = safeText(value, 80);
  return cleaned && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(cleaned)
    ? cleaned
    : null;
}

export function encodeKotakIpHistoryMetadata(metadata: KotakIpHistoryMetadata): string {
  const ip = metadata.ip && isIP(metadata.ip) ? metadata.ip : null;
  const httpStatus = Number.isInteger(metadata.httpStatus) && metadata.httpStatus! >= 0
    ? metadata.httpStatus
    : null;
  return `${KOTAK_IP_HISTORY_MARKER}${JSON.stringify({
    ip,
    kotakTime: safeKotakTime(metadata.kotakTime),
    httpStatus,
    kotakCode: safeErrorMessage(safeText(metadata.kotakCode, 40) ?? ""),
  })}`;
}

export function decodeKotakIpHistoryLog(
  log: Pick<BrokerTestLog, "id" | "status" | "message" | "errorMessage" | "responseTime" | "testedAt">,
  secrets: Array<string | null | undefined> = [],
): KotakIpHistoryEntry | null {
  if (log.status !== "success" && log.status !== "failed") return null;
  if (!log.message?.startsWith(KOTAK_IP_HISTORY_MARKER)) return null;

  let metadata: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(log.message.slice(KOTAK_IP_HISTORY_MARKER.length));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    metadata = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const checkedAt = new Date(log.testedAt);
  if (!Number.isFinite(checkedAt.getTime())) return null;

  const rawIp = metadata.ip;
  if (rawIp !== null && rawIp !== undefined && (typeof rawIp !== "string" || !isIP(rawIp))) {
    return null;
  }
  if (log.status === "success" && typeof rawIp !== "string") return null;
  const rawHttpStatus = metadata.httpStatus;
  const httpStatus = Number.isInteger(rawHttpStatus) && Number(rawHttpStatus) >= 0
    ? Number(rawHttpStatus)
    : null;

  return {
    id: String(log.id).slice(0, 80),
    status: log.status,
    ip: typeof rawIp === "string" ? rawIp : null,
    kotakTime: safeKotakTime(metadata.kotakTime),
    checkedAt: checkedAt.toISOString(),
    responseTime: Number.isFinite(log.responseTime) && Number(log.responseTime) >= 0
      ? Number(log.responseTime)
      : null,
    httpStatus,
    kotakCode: safeErrorMessage(safeText(metadata.kotakCode, 40) ?? "", secrets) || null,
    error: log.errorMessage ? safeErrorMessage(log.errorMessage, secrets) : null,
  };
}
