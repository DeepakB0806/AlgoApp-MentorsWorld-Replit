import { useEffect, useState } from "react";

export interface UnresolvedTimeoutInfo {
  episodeStartedAt: string;
  timeoutHours: number;
  deadlineAt: string;
  serverNow: string;
}

export type UnresolvedTimeoutDisplayState =
  | {
      kind: "remaining";
      episodeStartedAt: string;
      timeoutHours: number;
      deadlineAt: string;
      remainingMs: number;
    }
  | {
      kind: "pending";
      episodeStartedAt: string;
      timeoutHours: number;
      deadlineAt: string;
    }
  | { kind: "unavailable" };

export function getUnresolvedTimeoutDisplayState(
  timeout: UnresolvedTimeoutInfo | undefined,
  elapsedMs = 0,
): UnresolvedTimeoutDisplayState {
  if (!timeout || !Number.isInteger(timeout.timeoutHours) || timeout.timeoutHours <= 0) {
    return { kind: "unavailable" };
  }

  const episodeStartedAt = Date.parse(timeout.episodeStartedAt);
  const deadlineAt = Date.parse(timeout.deadlineAt);
  const serverNow = Date.parse(timeout.serverNow);
  if (![episodeStartedAt, deadlineAt, serverNow].every(Number.isFinite)) {
    return { kind: "unavailable" };
  }

  const remainingMs = deadlineAt - serverNow - Math.max(0, elapsedMs);
  if (remainingMs <= 0) {
    return {
      kind: "pending",
      episodeStartedAt: timeout.episodeStartedAt,
      timeoutHours: timeout.timeoutHours,
      deadlineAt: timeout.deadlineAt,
    };
  }

  return {
    kind: "remaining",
    episodeStartedAt: timeout.episodeStartedAt,
    timeoutHours: timeout.timeoutHours,
    deadlineAt: timeout.deadlineAt,
    remainingMs,
  };
}

function formatIstDate(value: string): string {
  return `${new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(value))} IST`;
}

function formatRemainingTime(milliseconds: number): string {
  const totalMinutes = Math.max(1, Math.ceil(milliseconds / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  return days > 0 ? `${days}d ${hours}h ${minutes}m` : `${hours}h ${minutes}m`;
}

export function UnresolvedTimeoutDisplay({
  tradeId,
  timeout,
}: {
  tradeId: string;
  timeout?: UnresolvedTimeoutInfo;
}) {
  const [clock, setClock] = useState<{ serverNow: string | null; elapsedMs: number }>({
    serverNow: null,
    elapsedMs: 0,
  });

  useEffect(() => {
    if (!timeout) return;
    const serverNow = timeout.serverNow;
    const startedAt = performance.now();
    setClock({ serverNow, elapsedMs: 0 });
    const timer = window.setInterval(() => {
      setClock({ serverNow, elapsedMs: performance.now() - startedAt });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [timeout?.serverNow]);

  const elapsedMs = clock.serverNow === timeout?.serverNow ? clock.elapsedMs : 0;
  const state = getUnresolvedTimeoutDisplayState(timeout, elapsedMs);

  if (state.kind === "unavailable") {
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid={`status-unresolved-timeout-${tradeId}`}
        className="mt-2 rounded border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-muted-foreground"
      >
        Timeout deadline is unavailable. The trade remains unresolved, and the entry hold stays in place until the server confirms a new status.
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={`status-unresolved-timeout-${tradeId}`}
      className={`mt-2 rounded border px-3 py-2 text-xs ${
        state.kind === "pending"
          ? "border-amber-500/40 bg-amber-500/5 text-amber-700 dark:text-amber-300"
          : "border-border bg-muted/30 text-muted-foreground"
      }`}
    >
      <p>
        Unresolved since {formatIstDate(state.episodeStartedAt)} · Timeout window {state.timeoutHours} hours ·
        {" "}deadline {formatIstDate(state.deadlineAt)}
      </p>
      {state.kind === "remaining" ? (
        <p className="mt-1">
          {formatRemainingTime(state.remainingMs)} remaining. At the deadline, the server runs a final profile check; if the trade is still unresolved, it releases the entry hold but keeps broker state unverified.
        </p>
      ) : (
        <p className="mt-1">
          Deadline reached; waiting for the final profile check or timeout transition. The trade remains unresolved and new entries stay held until the server updates its saved status.
        </p>
      )}
    </div>
  );
}
