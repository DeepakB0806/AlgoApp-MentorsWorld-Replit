import { isIP } from "node:net";
import type { Request } from "express";

export function trustedIpAddress(req: Pick<Request, "ip">): string | null {
  const address = req.ip?.trim();
  return address && isIP(address) !== 0 ? address : null;
}

export function authAuditPruningEnabled(
  nodeEnv = process.env.NODE_ENV,
  productionApproval = process.env.AUTH_AUDIT_PRODUCTION_PRUNING_APPROVED,
): boolean {
  // Production deletion stays paused until a separate dry-run review and approval.
  return nodeEnv !== "production" || productionApproval === "true";
}
