import type { Express } from "express";
import type { IStorage } from "../storage";
import {
  addSseClient,
  broadcastToBrokerConfig,
  broadcastToUnscopedClients,
  getClientBrokerConfigIds,
  getClientCount,
} from "../sse-hub";
import { getUserFromRequest } from "./helpers";
import { resolveDashboardProfile, sendDashboardAccessError } from "./dashboard-access";

let intradayRefreshInterval: ReturnType<typeof setInterval> | null = null;
let keepaliveInterval: ReturnType<typeof setInterval> | null = null;

export function registerSseRoutes(app: Express, storage: IStorage): void {
  app.get("/api/sse/feed", async (req, res): Promise<void> => {
    const user = getUserFromRequest(req);
    if (!user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    let brokerConfigId: string | undefined;
    if (req.query.brokerConfigId !== undefined) {
      const access = await resolveDashboardProfile(req, storage);
      if (access.status === "no-profile") {
        res.status(404).json({ error: "Broker profile not found" });
        return;
      }
      if (access.status !== "ok") {
        sendDashboardAccessError(res, access);
        return;
      }
      brokerConfigId = access.profile.id;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    addSseClient(res, { userId: user.id, brokerConfigId });

    res.write(`event: ping\ndata: ${JSON.stringify({ t: Date.now(), clients: getClientCount() })}\n\n`);
  });

  if (!intradayRefreshInterval) {
    intradayRefreshInterval = setInterval(() => {
      if (getClientCount() > 0) {
        const t = Date.now();
        for (const brokerConfigId of getClientBrokerConfigIds()) {
          broadcastToBrokerConfig("refresh", { t, brokerConfigId }, brokerConfigId);
        }
        broadcastToUnscopedClients("refresh", { t });
      }
    }, 15_000);
  }

  if (!keepaliveInterval) {
    keepaliveInterval = setInterval(() => {
      // Keepalive is intentionally global and contains no account data.
      if (getClientCount() > 0) {
        const t = Date.now();
        for (const brokerConfigId of getClientBrokerConfigIds()) {
          broadcastToBrokerConfig("ping", { t }, brokerConfigId);
        }
        broadcastToUnscopedClients("ping", { t });
      }
    }, 30_000);
  }
}
