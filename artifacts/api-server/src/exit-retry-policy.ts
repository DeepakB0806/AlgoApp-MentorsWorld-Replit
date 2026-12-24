export function parseMaxCloseRetryCount(value: string | undefined): number | null {
  const normalized = value?.trim() || "0";
  const parsed = Number(normalized);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function exitRetryCapReached(maxRetries: number, retryAttempt: number): boolean {
  return maxRetries > 0 && retryAttempt >= maxRetries;
}

export function parseExitRetryIntervalMs(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}
