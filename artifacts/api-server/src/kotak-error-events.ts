import type { BrokerConfig } from "@workspace/db";
import type { IStorage } from "./storage";
import { logger } from "./lib/logger";
import { normalizeKotakFailure, safeErrorMessage, type KotakFailure, type KotakOperation } from "./kotak-error-policy";

export async function recordRestOrderFailure(
  storage: IStorage, config: BrokerConfig, operation: KotakOperation,
  body: unknown, httpStatus: number | null, fallback: string, orderId?: string,
): Promise<KotakFailure> {
  const failure = normalizeKotakFailure(body, operation, httpStatus, fallback,
    [config.accessToken, config.sessionId, config.consumerKey, config.mpin, config.ucc, config.mobileNumber]);
  try {
    const event = await storage.createBrokerErrorEvent({
      brokerConfigId: config.id, orderId: orderId ?? null, ...failure,
      actionTaken: "reported_only", reconciliationStatus: "not_applicable",
    });
    failure.eventId = event.id;
  } catch {
    logger.error("Could not persist Kotak error event; no raw broker response logged");
  }
  return failure;
}

export async function recordHsiRejection(
  storage: IStorage, config: BrokerConfig, orderId: string, reason: string, status: string,
): Promise<void> {
  try {
    await storage.createBrokerErrorEvent({
      brokerConfigId: config.id, orderId: orderId || null,
      operation: "unknown", source: "hsi", kotakStatus: status,
      errorMessage: safeErrorMessage(reason, [config.accessToken, config.sessionId, config.consumerKey, config.mpin]),
      actionTaken: "informational_only", reconciliationStatus: "not_applicable",
    });
  } catch {
    logger.error("Could not persist informational HSI rejection");
  }
}
