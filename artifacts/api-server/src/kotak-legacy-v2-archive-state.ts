export interface KotakLegacyV2ConnectionEvent {
  type: "connected" | "disconnected";
  timestamp: string;
}

export interface KotakLegacyV2ArchiveHistory {
  hsi: KotakLegacyV2ConnectionEvent[];
  hsm: KotakLegacyV2ConnectionEvent[];
}

let legacyV2Archived = true;
let archiveHistory: KotakLegacyV2ArchiveHistory = { hsi: [], hsm: [] };

export function setKotakLegacyV2ArchiveState(
  archived: boolean,
  history?: KotakLegacyV2ArchiveHistory,
): void {
  legacyV2Archived = archived;
  if (history) archiveHistory = history;
}

export function isKotakLegacyV2ArchivedInProcess(): boolean {
  return legacyV2Archived;
}

export function getKotakLegacyV2ArchiveHistory(): KotakLegacyV2ArchiveHistory {
  return archiveHistory;
}
