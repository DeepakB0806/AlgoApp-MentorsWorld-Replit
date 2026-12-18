import type { Response } from "express";

interface SseClientScope {
  userId: string;
  brokerConfigId?: string;
}

interface SseClient {
  response: Response;
  scope: SseClientScope;
}

const clients = new Set<SseClient>();

export function addSseClient(res: Response, scope: SseClientScope): void {
  const client = { response: res, scope };
  clients.add(client);
  res.on("close", () => clients.delete(client));
  res.on("error", () => clients.delete(client));
}

export function broadcast(event: string, data: unknown): void {
  if (clients.size === 0) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    try {
      client.response.write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

export function broadcastToBrokerConfig(event: string, data: unknown, brokerConfigId: string): void {
  broadcastToClients(event, data, (client) => client.scope.brokerConfigId === brokerConfigId);
}

export function broadcastToUnscopedClients(event: string, data: unknown): void {
  broadcastToClients(event, data, (client) => client.scope.brokerConfigId === undefined);
}

export function getClientBrokerConfigIds(): string[] {
  return [...new Set(
    [...clients]
      .map((client) => client.scope.brokerConfigId)
      .filter((id): id is string => !!id),
  )];
}

function broadcastToClients(
  event: string,
  data: unknown,
  predicate: (client: SseClient) => boolean,
): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    if (!predicate(client)) continue;
    try {
      client.response.write(payload);
    } catch {
      clients.delete(client);
    }
  }
}

export function getClientCount(): number {
  return clients.size;
}
