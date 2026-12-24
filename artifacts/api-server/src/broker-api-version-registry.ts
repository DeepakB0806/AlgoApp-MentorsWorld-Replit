const BROKER_API_VERSIONS: Record<string, { defaultVersion: string; supportedVersions: readonly string[] }> = {
  kotak_neo: {
    defaultVersion: "v3_current",
    supportedVersions: ["v2_legacy", "v3_current"],
  },
  binance: {
    defaultVersion: "binance_spot_v1",
    supportedVersions: ["binance_spot_v1"],
  },
  paper_trade: {
    defaultVersion: "paper_v1",
    supportedVersions: ["paper_v1"],
  },
};

export function getDefaultBrokerApiVersion(brokerName: unknown): string | undefined {
  return typeof brokerName === "string" ? BROKER_API_VERSIONS[brokerName]?.defaultVersion : undefined;
}

export function isSupportedBrokerApiVersion(brokerName: unknown, apiVersion: unknown): apiVersion is string {
  return typeof brokerName === "string"
    && typeof apiVersion === "string"
    && (BROKER_API_VERSIONS[brokerName]?.supportedVersions.includes(apiVersion) ?? false);
}
