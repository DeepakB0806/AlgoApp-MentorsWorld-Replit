import type { BrokerConfig } from "@workspace/db";
import type { Request, Response } from "express";
import type { IStorage } from "../storage";
import { getUserFromRequest } from "./helpers";

export type DashboardProfileSummary = Pick<
  BrokerConfig,
  "id" | "name" | "brokerName" | "environment" | "isConnected"
>;

export type DashboardAccessResult =
  | { status: "unauthenticated" }
  | { status: "forbidden" }
  | { status: "invalid-selection" }
  | { status: "not-found" }
  | { status: "selection-required" }
  | { status: "no-profile"; profiles: DashboardProfileSummary[] }
  | {
      status: "ok";
      actor: { id: string; role: string };
      profile: BrokerConfig;
      profiles: DashboardProfileSummary[];
    };

function toSummary(profile: BrokerConfig): DashboardProfileSummary {
  return {
    id: profile.id,
    name: profile.name,
    brokerName: profile.brokerName,
    environment: profile.environment,
    isConnected: profile.isConnected,
  };
}

export async function getDashboardProfiles(
  req: Request,
  storage: IStorage,
): Promise<
  | { status: "unauthenticated" | "forbidden"; profiles: [] }
  | { status: "ok"; actor: { id: string; role: string }; profiles: BrokerConfig[] }
> {
  const actor = getUserFromRequest(req);
  if (!actor) return { status: "unauthenticated", profiles: [] };
  if (!["customer", "team_member", "super_admin"].includes(actor.role)) {
    return { status: "forbidden", profiles: [] };
  }

  const profiles = actor.role === "customer"
    ? await storage.getBrokerConfigsByOwnerUserId(actor.id)
    : await storage.getBrokerConfigs();

  return { status: "ok", actor, profiles: profiles.filter((profile) => !profile.isArchived) };
}

export async function resolveDashboardProfile(
  req: Request,
  storage: IStorage,
): Promise<DashboardAccessResult> {
  const access = await getDashboardProfiles(req, storage);
  if (access.status !== "ok") return access;

  const requestedId = req.query.brokerConfigId;
  if (requestedId !== undefined && (typeof requestedId !== "string" || requestedId.trim() === "")) {
    return { status: "invalid-selection" };
  }

  const profiles = access.profiles.map(toSummary);
  if (typeof requestedId === "string") {
    const profile = access.profiles.find((item) => item.id === requestedId);
    return profile
      ? { status: "ok", actor: access.actor, profile, profiles }
      : { status: "not-found" };
  }

  if (access.profiles.length === 0) {
    return { status: "no-profile", profiles };
  }
  if (access.profiles.length > 1) {
    return { status: "selection-required" };
  }

  return {
    status: "ok",
    actor: access.actor,
    profile: access.profiles[0],
    profiles,
  };
}

export function sendDashboardAccessError(
  res: Response,
  result: Exclude<DashboardAccessResult, { status: "ok" | "no-profile" }>,
): void {
  switch (result.status) {
    case "unauthenticated":
      res.status(401).json({ error: "Authentication required" });
      return;
    case "forbidden":
      res.status(403).json({ error: "Dashboard access is not allowed for this account" });
      return;
    case "invalid-selection":
      res.status(400).json({ error: "Invalid broker profile selection" });
      return;
    case "not-found":
      // Do not disclose whether another subscriber's profile exists.
      res.status(404).json({ error: "Broker profile not found" });
      return;
    case "selection-required":
      res.status(409).json({
        code: "DASHBOARD_PROFILE_SELECTION_REQUIRED",
        error: "Select one assigned broker profile to view its Dashboard",
      });
  }
}
