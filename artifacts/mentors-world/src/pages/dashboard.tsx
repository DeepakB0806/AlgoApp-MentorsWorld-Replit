import { useState, useEffect, useRef, useMemo } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TrendingUp, TrendingDown, RefreshCw, Home, Wifi, WifiOff, Search, BarChart3, Activity, Play, Pause, Square, Power, Rocket, Clock, ChevronDown, ChevronUp, Radio, Camera } from "lucide-react";
import { Link } from "wouter";
import { queryClient } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";

import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import type { Position, Order, Holding, StrategyPlan, StrategyTrade } from "@shared/schema";
import { Target } from "lucide-react";
import { PageFooter } from "@/components/page-footer";
import { AuthenticatedPageShell } from "@/components/authenticated-page-shell";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  aggregateDashboardMetric,
  calculatePositionMetrics,
  getFreshLivePrices,
  getHoldingMetrics,
  LIVE_PRICE_FRESHNESS_MS,
  splitPositionsBySegment,
  type TimestampedLivePrice,
} from "@/lib/dashboard-metrics";
import { toast } from "sonner";
import {
  TradeRecoveryPanel,
  type DashboardExitRetryPolicy,
  type DashboardOrderAttempt,
  type DashboardReconciliationEvent,
} from "@/components/trade-recovery-panel";
import type { UnresolvedTimeoutInfo } from "@/components/unresolved-timeout-display";

const AGENT_CAPTURE_MAX_BYTES = 4 * 1024 * 1024;

interface BrokerSessionStatus {
  isAuthenticated: boolean;
  broker: string | null;
}

interface DashboardBrokerProfile {
  id: string;
  name: string | null;
  brokerName: string;
  environment: string | null;
  isConnected: boolean;
}

interface DashboardLiveTrades {
  plans: StrategyPlan[];
  tradesByPlanId: Record<string, StrategyTrade[]>;
  orderAttemptsByPlanId?: Record<string, DashboardOrderAttempt[]>;
  reconciliationEventsByPlanId?: Record<string, DashboardReconciliationEvent[]>;
  unresolvedTimeoutsByTradeId?: Record<string, UnresolvedTimeoutInfo>;
  canManuallyRecover?: boolean;
  exitRetryPolicy?: DashboardExitRetryPolicy | null;
}

async function fetchDashboardData<T>(path: string, brokerConfigId: string): Promise<T> {
  const query = new URLSearchParams({ brokerConfigId });
  const response = await fetch(`${path}?${query.toString()}`, { credentials: "include" });
  if (!response.ok) {
    const message = await response.text();
    throw new Error(message || `Dashboard request failed (${response.status})`);
  }
  return response.json() as Promise<T>;
}

export default function Dashboard() {
  const [activeTab, setActiveTab] = useState("positions");
  const [searchPositions, setSearchPositions] = useState("");
  const [searchHoldings, setSearchHoldings] = useState("");
  const { user } = useAuth();
  const requestedBrokerConfigId = new URLSearchParams(window.location.search).get("brokerConfigId");
  const [selectedBrokerConfigId, setSelectedBrokerConfigId] = useState(
    () => requestedBrokerConfigId ?? "",
  );
  const captureRootRef = useRef<HTMLDivElement>(null);
  const [captureDialogOpen, setCaptureDialogOpen] = useState(false);
  const [capturePreviewUrl, setCapturePreviewUrl] = useState<string | null>(null);
  const [captureImage, setCaptureImage] = useState<Blob | null>(null);
  const [isPreparingCapture, setIsPreparingCapture] = useState(false);
  const [isUploadingCapture, setIsUploadingCapture] = useState(false);
  const canShareCapture = import.meta.env.DEV && user?.role === "super_admin";

  useEffect(() => {
    if (!capturePreviewUrl) return;
    return () => URL.revokeObjectURL(capturePreviewUrl);
  }, [capturePreviewUrl]);

  const closeCaptureDialog = () => {
    setCaptureDialogOpen(false);
    setCaptureImage(null);
    setCapturePreviewUrl(null);
  };

  const handlePrepareCapture = async () => {
    const captureRoot = captureRootRef.current;
    if (!captureRoot || !canShareCapture) return;
    setIsPreparingCapture(true);
    try {
      const { default: html2canvas } = await import("html2canvas");
      if (document.fonts?.ready) await document.fonts.ready;
      const backgroundColor = getComputedStyle(captureRoot).backgroundColor;
      const canvas = await html2canvas(captureRoot, {
        backgroundColor: backgroundColor === "rgba(0, 0, 0, 0)" ? "#ffffff" : backgroundColor,
        allowTaint: false,
        useCORS: false,
        logging: false,
        scale: 1,
      });
      const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!image) throw new Error("The Dashboard preview could not be created.");
      if (image.size > AGENT_CAPTURE_MAX_BYTES) {
        throw new Error("This Dashboard view is too large to share. Close expanded sections and try again.");
      }
      setCaptureImage(image);
      setCapturePreviewUrl(URL.createObjectURL(image));
      setCaptureDialogOpen(true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The Dashboard preview could not be created.");
    } finally {
      setIsPreparingCapture(false);
    }
  };

  const handleShareCapture = async () => {
    if (!captureImage || !canShareCapture || isUploadingCapture) return;
    setIsUploadingCapture(true);
    try {
      const response = await fetch("/api/agent-ui-viewer/captures", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "image/png" },
        body: captureImage,
      });
      const result = await response.json().catch(() => ({})) as { captureId?: string; error?: string };
      if (!response.ok || !result.captureId) {
        throw new Error(result.error || "The Dashboard screenshot could not be shared.");
      }
      closeCaptureDialog();
      toast.success(`Dashboard capture ${result.captureId} is ready. Tell the Agent to inspect it.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The Dashboard screenshot could not be shared.");
    } finally {
      setIsUploadingCapture(false);
    }
  };

  useEffect(() => {
    setSelectedBrokerConfigId(requestedBrokerConfigId ?? "");
  }, [user?.id, requestedBrokerConfigId]);

  const profilesQuery = useQuery<DashboardBrokerProfile[]>({
    queryKey: ["/api/dashboard/broker-profiles", user?.id ?? "anonymous"],
    queryFn: async () => {
      const response = await fetch("/api/dashboard/broker-profiles", { credentials: "include" });
      if (!response.ok) throw new Error("Could not load assigned broker profiles");
      return response.json();
    },
    enabled: !!user?.id,
  });
  const brokerProfiles = profilesQuery.data ?? [];
  const selectedProfile = brokerProfiles.find((profile) => profile.id === selectedBrokerConfigId) ?? null;

  useEffect(() => {
    if (profilesQuery.isLoading) return;
    if (selectedBrokerConfigId && brokerProfiles.some((profile) => profile.id === selectedBrokerConfigId)) return;
    setSelectedBrokerConfigId(brokerProfiles.length === 1 ? brokerProfiles[0].id : "");
  }, [brokerProfiles, profilesQuery.isLoading, selectedBrokerConfigId]);

  // ── SSE live price state ─────────────────────────────────────────────────
  const livePricesRef = useRef<Map<string, TimestampedLivePrice>>(new Map());
  const pendingFlushRef = useRef(false);
  const [livePriceTicks, setLivePriceTicks] = useState<Map<string, TimestampedLivePrice>>(new Map());
  const [sseStatus, setSseStatus] = useState<"connecting" | "connected" | "disconnected">("connecting");
  const [clock, setClock] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!user?.id || !selectedBrokerConfigId) {
      setSseStatus("disconnected");
      livePricesRef.current.clear();
      setLivePriceTicks(new Map());
      return;
    }
    const activeUserId = user.id;

    let es: EventSource | null = null;
    let destroyed = false;
    livePricesRef.current.clear();
    setLivePriceTicks(new Map());

    function connect() {
      if (destroyed) return;
      setSseStatus("connecting");
      const query = new URLSearchParams({ brokerConfigId: selectedBrokerConfigId });
      es = new EventSource(`/api/sse/feed?${query.toString()}`);

      es.addEventListener("ping", () => {
        setSseStatus("connected");
      });

      es.addEventListener("price", (e) => {
        try {
          const { symbol, ltp } = JSON.parse(e.data) as { symbol?: unknown; ltp?: unknown };
          const price = typeof ltp === "number" ? ltp : Number(ltp);
          if (typeof symbol !== "string" || !symbol || !Number.isFinite(price) || price <= 0) return;
          livePricesRef.current.set(symbol, { price, receivedAt: Date.now() });
          pendingFlushRef.current = true;
        } catch { /* ignore parse errors */ }
      });

      es.addEventListener("refresh", () => {
        queryClient.invalidateQueries({ queryKey: ["/api/positions", activeUserId, selectedBrokerConfigId], exact: true });
        queryClient.invalidateQueries({ queryKey: ["/api/orders", activeUserId, selectedBrokerConfigId], exact: true });
        queryClient.invalidateQueries({ queryKey: ["/api/holdings", activeUserId, selectedBrokerConfigId], exact: true });
        queryClient.invalidateQueries({ queryKey: ["/api/dashboard/live-trades", activeUserId, selectedBrokerConfigId], exact: true });
      });

      es.onerror = () => {
        setSseStatus("disconnected");
        es?.close();
        es = null;
        if (!destroyed) setTimeout(connect, 5000);
      };

      es.onopen = () => {
        setSseStatus("connected");
      };
    }

    connect();

    return () => {
      destroyed = true;
      es?.close();
    };
  }, [user?.id, selectedBrokerConfigId]);

  // Flush accumulated price ticks to React state at most every 500ms
  useEffect(() => {
    const timer = setInterval(() => {
      if (pendingFlushRef.current) {
        pendingFlushRef.current = false;
        setLivePriceTicks(new Map(livePricesRef.current));
      }
    }, 500);
    return () => clearInterval(timer);
  }, []);

  const livePrices = useMemo(
    () => getFreshLivePrices(livePriceTicks, clock),
    [clock, livePriceTicks],
  );
  const latestLiveTickAt = useMemo(() => {
    let latest: number | null = null;
    for (const tick of livePriceTicks.values()) {
      latest = latest === null ? tick.receivedAt : Math.max(latest, tick.receivedAt);
    }
    return latest;
  }, [livePriceTicks]);
  const liveTickAgeMs = latestLiveTickAt === null ? null : Math.max(0, clock - latestLiveTickAt);
  const liveTickStatus = liveTickAgeMs === null
    ? "No SFeed ticks received"
    : liveTickAgeMs <= LIVE_PRICE_FRESHNESS_MS
      ? `Latest SFeed tick ${Math.floor(liveTickAgeMs / 1000)}s ago`
      : `Latest SFeed tick stale · ${Math.floor(liveTickAgeMs / 1000)}s ago`;

  // ── Data queries ─────────────────────────────────────────────────────────
  const positionsQuery = useQuery<Position[]>({
    queryKey: ["/api/positions", user?.id ?? "anonymous", selectedBrokerConfigId],
    queryFn: () => fetchDashboardData<Position[]>("/api/positions", selectedBrokerConfigId),
    enabled: !!user?.id && !!selectedBrokerConfigId,
    refetchInterval: sseStatus === "connected" ? false : 30000,
  });

  const ordersQuery = useQuery<Order[]>({
    queryKey: ["/api/orders", user?.id ?? "anonymous", selectedBrokerConfigId],
    queryFn: () => fetchDashboardData<Order[]>("/api/orders", selectedBrokerConfigId),
    enabled: !!user?.id && !!selectedBrokerConfigId,
    refetchInterval: sseStatus === "connected" ? false : 30000,
  });

  const holdingsQuery = useQuery<Holding[]>({
    queryKey: ["/api/holdings", user?.id ?? "anonymous", selectedBrokerConfigId],
    queryFn: () => fetchDashboardData<Holding[]>("/api/holdings", selectedBrokerConfigId),
    enabled: !!user?.id && !!selectedBrokerConfigId,
    refetchInterval: sseStatus === "connected" ? false : 30000,
  });

  const sessionStatusQuery = useQuery<BrokerSessionStatus>({
    queryKey: ["/api/broker-session-status", user?.id ?? "anonymous", selectedBrokerConfigId],
    queryFn: () => fetchDashboardData<BrokerSessionStatus>("/api/broker-session-status", selectedBrokerConfigId),
    enabled: !!user?.id && !!selectedBrokerConfigId,
    refetchInterval: 30000,
  });

  const liveTradesQuery = useQuery<DashboardLiveTrades>({
    queryKey: ["/api/dashboard/live-trades", user?.id ?? "anonymous", selectedBrokerConfigId],
    queryFn: () => fetchDashboardData<DashboardLiveTrades>("/api/dashboard/live-trades", selectedBrokerConfigId),
    enabled: !!user?.id && !!selectedBrokerConfigId,
    refetchInterval: 30000,
  });

  const positions = positionsQuery.data ?? [];
  const orders = ordersQuery.data ?? [];
  const holdings = holdingsQuery.data ?? [];
  const sessionStatus = sessionStatusQuery.data;
  const liveTrades = liveTradesQuery.data ?? { plans: [], tradesByPlanId: {} };
  const isLiveData = !!selectedBrokerConfigId && (sessionStatus?.isAuthenticated ?? false);

  const handleRefresh = () => {
    void positionsQuery.refetch();
    void ordersQuery.refetch();
    void holdingsQuery.refetch();
    void sessionStatusQuery.refetch();
    void liveTradesQuery.refetch();
  };

  const isLoading = profilesQuery.isLoading || positionsQuery.isLoading || ordersQuery.isLoading ||
    holdingsQuery.isLoading || liveTradesQuery.isLoading;

  // ── Live LTP helper ───────────────────────────────────────────────────────
  const getLiveLtp = (symbol: string | undefined, fallback: number | null): number | null => {
    if (!symbol) return fallback;
    return livePrices.get(symbol) ?? fallback;
  };

  const hasLivePrice = (symbol: string | undefined): boolean => {
    if (!symbol) return false;
    return livePrices.has(symbol);
  };

  // Split positions into equity and F&O
  const { equityPositions, nfoPositions } = useMemo(
    () => splitPositionsBySegment(positions),
    [positions],
  );

  // Filter by search
  const filteredPositions = equityPositions.filter(p =>
    (p.trading_symbol || "").toLowerCase().includes(searchPositions.toLowerCase())
  );
  const filteredNfoPositions = nfoPositions.filter(p =>
    (p.trading_symbol || "").toLowerCase().includes(searchPositions.toLowerCase())
  );

  // Filter holdings by search
  const filteredHoldings = holdings.filter(h => 
    (h.trading_symbol || "").toLowerCase().includes(searchHoldings.toLowerCase())
  );

  // Calculate position summaries - use live LTP when available
  const equityMetrics = useMemo(
    () => calculatePositionMetrics(equityPositions, livePrices),
    [equityPositions, livePrices],
  );
  const nfoMetrics = useMemo(
    () => calculatePositionMetrics(nfoPositions, livePrices),
    [nfoPositions, livePrices],
  );
  const holdingMetrics = useMemo(
    () => holdings.map((holding) => getHoldingMetrics(holding, livePrices)),
    [holdings, livePrices],
  );
  const holdingTotals = useMemo(() => {
    const investedValue = aggregateDashboardMetric(holdingMetrics.map((metric) => metric.investedValue));
    const currentValue = aggregateDashboardMetric(holdingMetrics.map((metric) => metric.currentValue));
    const totalPnL = aggregateDashboardMetric(holdingMetrics.map((metric) => metric.totalPnl));
    const todayPnL = aggregateDashboardMetric(holdingMetrics.map((metric) => metric.todayPnl));
    const priorValue = holdings.reduce((sum, holding) => {
      const prevClose = Number(holding.prev_close);
      const quantity = Number(holding.quantity);
      return Number.isFinite(prevClose) && prevClose > 0 && Number.isFinite(quantity)
        ? sum + prevClose * quantity
        : sum;
    }, 0);
    const allTodayValuesKnown = todayPnL.known === holdings.length && holdings.length > 0;
    return {
      investedValue,
      currentValue,
      totalPnL,
      todayPnL,
      pnlPercent: investedValue.value !== null && investedValue.value > 0 && totalPnL.value !== null
        ? (totalPnL.value / investedValue.value) * 100
        : null,
      todayPnlPercent: allTodayValuesKnown && priorValue > 0 && todayPnL.value !== null
        ? (todayPnL.value / priorValue) * 100
        : null,
    };
  }, [holdingMetrics, holdings]);
  const orderStatusTotals = useMemo(() => {
    const statuses = orders.map((order) => String(order.status || "").trim().toUpperCase());
    return {
      total: orders.length,
      complete: statuses.filter((status) => ["COMPLETE", "COMPLETED", "FILLED", "TRADED"].includes(status)).length,
      rejected: statuses.filter((status) => status === "REJECTED").length,
      pending: statuses.filter((status) =>
        ["OPEN", "PENDING", "TRIGGER_PENDING", "PARTIALLY_FILLED", "VALIDATION PENDING"].includes(status),
      ).length,
    };
  }, [orders]);

  const formatCurrency = (value: number) => {
    const absValue = Math.abs(value);
    if (absValue >= 100000) {
      return `${(value / 100000).toFixed(2)}L`;
    }
    return value.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  };

  const formatPnL = (value: number) => {
    const formatted = formatCurrency(Math.abs(value));
    return value >= 0 ? `+${formatted}` : `-${formatted}`;
  };
  const formatOptionalPnL = (value: number | null) => value === null ? "Unavailable" : formatPnL(value);
  const formatOptionalCurrency = (value: number | null) => value === null ? "—" : formatCurrency(value);
  const formatOptionalPercent = (value: number | null) =>
    value === null ? "—" : `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
  const formatFetchAge = (updatedAt: number) => {
    if (!updatedAt) return "not loaded";
    const ageSeconds = Math.max(0, Math.floor((clock - updatedAt) / 1000));
    if (ageSeconds < 2) return "just now";
    if (ageSeconds < 60) return `${ageSeconds}s ago`;
    return `${Math.floor(ageSeconds / 60)}m ago`;
  };
  const metricCoverage = (metric: { known: number; total: number }) =>
    metric.total > 0 && metric.known < metric.total ? `${metric.known}/${metric.total} values available` : "";

  return (
    <AuthenticatedPageShell>
      <div ref={captureRootRef} data-agent-capture-root>
      <header className="border-b border-border bg-card/50 backdrop-blur-sm sticky top-0 z-50">
        <div className="container mx-auto px-4 py-3">
          <div className="flex justify-between items-center gap-4 flex-wrap">
            <div className="flex items-center gap-3">
              <h1 className="text-xl font-bold text-foreground" data-testid="text-dashboard-title">Trading Dashboard</h1>
              <Badge 
                variant={isLiveData ? "default" : "secondary"} 
                className="flex items-center gap-1"
                data-testid="badge-connection-status"
              >
                {isLiveData ? (
                  <>
                    <Wifi className="w-3 h-3" />
                    CONNECTED
                  </>
                ) : (
                  <>
                    <WifiOff className="w-3 h-3" />
                    {selectedBrokerConfigId ? "OFFLINE" : "SELECT PROFILE"}
                  </>
                )}
              </Badge>
              <Badge
                variant="outline"
                className={`flex items-center gap-1 text-xs ${
                  sseStatus === "connected"
                    ? "border-emerald-500/50 text-emerald-500"
                    : sseStatus === "connecting"
                    ? "border-amber-500/50 text-amber-500"
                    : "border-red-500/50 text-red-500"
                }`}
                data-testid="badge-sse-status"
              >
                <Radio className="w-3 h-3" />
                {sseStatus === "connected" ? "STREAM" : sseStatus === "connecting" ? "LINKING" : "NO STREAM"}
              </Badge>
            </div>
            <div className="flex gap-2 flex-wrap">
              {brokerProfiles.length > 0 && (
                <Select value={selectedBrokerConfigId} onValueChange={setSelectedBrokerConfigId}>
                  <SelectTrigger className="w-full sm:w-[260px]" aria-label="Dashboard broker profile" data-testid="select-dashboard-profile">
                    <SelectValue placeholder="Select broker profile" />
                  </SelectTrigger>
                  <SelectContent>
                    {brokerProfiles.map((profile) => (
                      <SelectItem key={profile.id} value={profile.id}>
                        {[profile.name || profile.brokerName, profile.environment].filter(Boolean).join(" · ")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {canShareCapture && (
                <Button
                  onClick={handlePrepareCapture}
                  variant="outline"
                  size="sm"
                  disabled={isPreparingCapture || isUploadingCapture}
                  data-testid="button-share-dashboard-capture"
                >
                  <Camera className={`w-4 h-4 mr-2 ${isPreparingCapture ? "animate-pulse" : ""}`} />
                  {isPreparingCapture ? "Preparing…" : "Share with Agent"}
                </Button>
              )}
              <Button
                onClick={handleRefresh}
                variant="outline"
                size="sm"
                disabled={isLoading}
                data-testid="button-refresh"
              >
                <RefreshCw className={`w-4 h-4 mr-2 ${isLoading ? "animate-spin" : ""}`} />
                Refresh
              </Button>
            </div>
          </div>
          <div className="mt-2">
            <PageBreadcrumbs items={[{ label: "Dashboard" }]} />
          </div>
        </div>
      </header>

      <div className="container mx-auto px-4 py-4">
        {profilesQuery.isError && (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>Broker profiles could not be loaded. Dashboard account data is unavailable.</AlertDescription>
          </Alert>
        )}
        {!profilesQuery.isLoading && !profilesQuery.isError && brokerProfiles.length === 0 && (
          <Alert className="mb-4" data-testid="alert-no-dashboard-profile">
            <AlertDescription>No broker profile is assigned to this login. Ask a SuperAdmin to assign your UCC before viewing account data.</AlertDescription>
          </Alert>
        )}
        {!profilesQuery.isLoading && brokerProfiles.length > 1 && !selectedBrokerConfigId && (
          <Alert className="mb-4">
            <AlertDescription>Select a broker profile to view its separate Dashboard.</AlertDescription>
          </Alert>
        )}
        {selectedBrokerConfigId && (
          positionsQuery.isError || ordersQuery.isError || holdingsQuery.isError || liveTradesQuery.isError
        ) && (
          <Alert variant="destructive" className="mb-4" data-testid="alert-dashboard-data-error">
            <AlertDescription>
              Some account data could not be refreshed. The latest successful snapshot remains visible with its fetch age shown above.
            </AlertDescription>
          </Alert>
        )}
        {selectedProfile && !isLiveData && (
          <Alert className="mb-4" data-testid="alert-dashboard-profile-offline">
            <AlertDescription>
              {selectedProfile.name || selectedProfile.brokerName} is not connected. Live account values are not available.
            </AlertDescription>
          </Alert>
        )}
        {selectedBrokerConfigId && (
          <div
            className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
            data-testid="dashboard-data-freshness"
            aria-live="polite"
          >
            <span>Last successful fetch:</span>
            <Badge variant="outline">Investments {formatFetchAge(holdingsQuery.dataUpdatedAt)}</Badge>
            <Badge variant="outline">Positions {formatFetchAge(positionsQuery.dataUpdatedAt)}</Badge>
            <Badge variant="outline">Orders {formatFetchAge(ordersQuery.dataUpdatedAt)}</Badge>
            <Badge variant="outline">Live Trades {formatFetchAge(liveTradesQuery.dataUpdatedAt)}</Badge>
            <Badge
              variant="outline"
              className={liveTickAgeMs !== null && liveTickAgeMs <= LIVE_PRICE_FRESHNESS_MS
                ? "border-emerald-500/50 text-emerald-600"
                : "border-amber-500/50 text-amber-600"}
              data-testid="badge-live-price-age"
            >
              {liveTickStatus}
            </Badge>
            <span>Prices older than 10 seconds are not used as live values.</span>
          </div>
        )}
        <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
          <div className="overflow-x-auto">
          <TabsList className="bg-card border border-border h-12 w-max min-w-full" data-testid="tabs-dashboard">
            <TabsTrigger value="investments" className="px-3 sm:px-6 data-[state=active]:bg-primary/10" data-testid="tab-investments">
              <span className="hidden sm:inline">INVESTMENTS</span><span className="sm:hidden">INVEST</span> <Badge variant="secondary" className="ml-1 sm:ml-2">{holdings.length}</Badge>
            </TabsTrigger>
            <TabsTrigger value="positions" className="px-3 sm:px-6 data-[state=active]:bg-primary/10" data-testid="tab-positions">
              <span className="hidden sm:inline">POSITIONS</span><span className="sm:hidden">POS</span> <Badge variant="secondary" className="ml-1 sm:ml-2">{equityPositions.length}</Badge>
            </TabsTrigger>
            <TabsTrigger value="nfo-pos" className="px-3 sm:px-6 data-[state=active]:bg-primary/10" data-testid="tab-nfo-pos">
              NFO POS <Badge variant="secondary" className="ml-1 sm:ml-2">{nfoPositions.length}</Badge>
            </TabsTrigger>
            <TabsTrigger value="orders" className="px-3 sm:px-6 data-[state=active]:bg-primary/10" data-testid="tab-orders">
              ORDERS <Badge variant="secondary" className="ml-1 sm:ml-2">{orders.length}</Badge>
            </TabsTrigger>
            <TabsTrigger value="live-trades" className="px-3 sm:px-6 data-[state=active]:bg-primary/10" data-testid="tab-live-trades">
              <span className="hidden sm:inline">LIVE TRADES</span><span className="sm:hidden">LIVE</span> <Badge variant="secondary" className="ml-1 sm:ml-2"><Activity className="w-3 h-3" /></Badge>
            </TabsTrigger>
          </TabsList>
          </div>

          {/* INVESTMENTS Tab - Holdings */}
          <TabsContent value="investments">
            <Card>
              <CardHeader className="pb-4">
                <div className="flex justify-between items-start gap-4 flex-wrap">
                  <div className="flex gap-8 flex-wrap">
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Current value</p>
                      <p className="text-lg font-semibold text-foreground" data-testid="text-current-value">
                        {formatOptionalCurrency(holdingTotals.currentValue.value)}
                      </p>
                      {metricCoverage(holdingTotals.currentValue) && <p className="text-[11px] text-muted-foreground">{metricCoverage(holdingTotals.currentValue)}</p>}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Total invested</p>
                      <p className="text-lg font-semibold text-foreground" data-testid="text-invested-value">
                        {formatOptionalCurrency(holdingTotals.investedValue.value)}
                      </p>
                      {metricCoverage(holdingTotals.investedValue) && <p className="text-[11px] text-muted-foreground">{metricCoverage(holdingTotals.investedValue)}</p>}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Profit/Loss</p>
                      <p className={`text-lg font-semibold ${(holdingTotals.totalPnL.value ?? 0) >= 0 ? "text-primary" : "text-destructive"}`} data-testid="text-holdings-pnl">
                        {formatOptionalPnL(holdingTotals.totalPnL.value)} ({formatOptionalPercent(holdingTotals.pnlPercent)})
                      </p>
                      {metricCoverage(holdingTotals.totalPnL) && <p className="text-[11px] text-muted-foreground">{metricCoverage(holdingTotals.totalPnL)}</p>}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Today's profit/loss</p>
                      <p className={`text-lg font-semibold ${(holdingTotals.todayPnL.value ?? 0) >= 0 ? "text-primary" : "text-destructive"}`} data-testid="text-today-pnl">
                        {formatOptionalPnL(holdingTotals.todayPnL.value)} ({formatOptionalPercent(holdingTotals.todayPnlPercent)})
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        {holdingTotals.todayPnL.value === null
                          ? "Previous-day price unavailable"
                          : metricCoverage(holdingTotals.todayPnL) || (sseStatus === "connected" ? "Updates with live SFeed prices" : "Broker snapshot; live feed unavailable")}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="relative">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                      <Input
                        placeholder="Search in stocks"
                        value={searchHoldings}
                        onChange={(e) => setSearchHoldings(e.target.value)}
                        className="pl-9 w-full sm:w-60"
                        data-testid="input-search-holdings"
                      />
                    </div>
                    <Button variant="outline" size="icon" data-testid="button-analyze-holdings">
                      <BarChart3 className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                {filteredHoldings.length === 0 ? (
                  <p className="text-muted-foreground text-center py-8" data-testid="text-no-holdings">No holdings found</p>
                ) : (
                  <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        <TableHead>Name</TableHead>
                        <TableHead className="text-right">Quantity</TableHead>
                        <TableHead className="text-right">Avg cost</TableHead>
                        <TableHead className="text-right">LTP</TableHead>
                        <TableHead className="text-right">Current value</TableHead>
                        <TableHead className="text-right">Invested</TableHead>
                        <TableHead className="text-right">Profit/loss (%)</TableHead>
                        <TableHead className="text-right">Today's P/L (%)</TableHead>
                        <TableHead className="text-right">Prev Close</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredHoldings.map((holding, index) => {
                        const metrics = getHoldingMetrics(holding, livePrices);
                        return (
                        <TableRow key={`${holding.trading_symbol}-${index}`} data-testid={`row-holding-${index}`}>
                          <TableCell>
                            <div className="font-medium" data-testid={`text-holding-symbol-${index}`}>{holding.trading_symbol}</div>
                          </TableCell>
                          <TableCell className="text-right">{holding.quantity}</TableCell>
                          <TableCell className="text-right">{Number(holding.average_price || 0).toFixed(2)}</TableCell>
                          <TableCell className="text-right">
                            {metrics.currentPrice === null ? "—" : metrics.currentPrice.toFixed(2)}
                            {hasLivePrice(holding.trading_symbol) && <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse align-middle" />}
                          </TableCell>
                          <TableCell className="text-right">{formatOptionalCurrency(metrics.currentValue)}</TableCell>
                          <TableCell className="text-right">{formatOptionalCurrency(metrics.investedValue)}</TableCell>
                          <TableCell className={`text-right font-medium ${(metrics.totalPnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                            {formatOptionalPnL(metrics.totalPnl)} ({formatOptionalPercent(metrics.totalPnlPercent)})
                          </TableCell>
                          <TableCell className={`text-right font-medium ${(metrics.todayPnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                            {formatOptionalPnL(metrics.todayPnl)} ({formatOptionalPercent(metrics.todayPnlPercent)})
                          </TableCell>
                          <TableCell className="text-right text-xs text-muted-foreground">
                            {holding.prev_close !== null && holding.prev_close !== undefined && holding.prev_close > 0
                              ? holding.prev_close.toFixed(2)
                              : "—"}
                          </TableCell>
                        </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* POSITIONS Tab — Equity / non-F&O only */}
          <TabsContent value="positions">
            <Card>
              <CardHeader className="pb-4">
                <div className="flex justify-between items-start gap-4 flex-wrap">
                  <div className="flex gap-8 flex-wrap">
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Profit/Loss</p>
                      <p className={`text-lg font-semibold ${(equityMetrics.totalPnl.value ?? 0) >= 0 ? "text-primary" : "text-destructive"}`} data-testid="text-position-pnl">
                        {formatOptionalPnL(equityMetrics.totalPnl.value)}
                      </p>
                      {metricCoverage(equityMetrics.totalPnl) && <p className="text-[11px] text-muted-foreground">{metricCoverage(equityMetrics.totalPnl)}</p>}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Unrealised P/L</p>
                      <p className={`text-lg font-semibold ${(equityMetrics.unrealisedPnl.value ?? 0) >= 0 ? "text-primary" : "text-destructive"}`} data-testid="text-unrealised-pnl">
                        {formatOptionalPnL(equityMetrics.unrealisedPnl.value)}
                      </p>
                      {metricCoverage(equityMetrics.unrealisedPnl) && <p className="text-[11px] text-muted-foreground">{metricCoverage(equityMetrics.unrealisedPnl)}</p>}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Realised P/L</p>
                      <p className={`text-lg font-semibold ${(equityMetrics.realisedPnl.value ?? 0) >= 0 ? "text-primary" : "text-destructive"}`} data-testid="text-realised-pnl">
                        {formatOptionalPnL(equityMetrics.realisedPnl.value)}
                      </p>
                      {metricCoverage(equityMetrics.realisedPnl) && <p className="text-[11px] text-muted-foreground">{metricCoverage(equityMetrics.realisedPnl)}</p>}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Market exposure</p>
                      <p className="text-lg font-semibold text-primary" data-testid="text-net-traded-value">
                        {formatOptionalCurrency(equityMetrics.marketExposure.value)}
                      </p>
                      {metricCoverage(equityMetrics.marketExposure) && <p className="text-[11px] text-muted-foreground">{metricCoverage(equityMetrics.marketExposure)}</p>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="relative">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                      <Input
                        placeholder="Search positions"
                        value={searchPositions}
                        onChange={(e) => setSearchPositions(e.target.value)}
                        className="pl-9 w-full sm:w-60"
                        data-testid="input-search-positions"
                      />
                    </div>
                    <Button variant="outline" size="icon" data-testid="button-analyze">
                      <BarChart3 className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                {filteredPositions.length === 0 ? (
                  <p className="text-muted-foreground text-center py-8" data-testid="text-no-positions">No equity positions</p>
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead>Symbol</TableHead>
                          <TableHead>Exchange</TableHead>
                          <TableHead>Product</TableHead>
                          <TableHead className="text-right">Qty</TableHead>
                          <TableHead className="text-right">Buy Avg</TableHead>
                          <TableHead className="text-right">Sell Avg</TableHead>
                          <TableHead className="text-right">LTP</TableHead>
                          <TableHead className="text-right">P&L</TableHead>
                          <TableHead className="text-right">P&L Realz</TableHead>
                          <TableHead className="text-right">P&L URealz</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredPositions.map((position, index) => {
                          const livePrice = getLiveLtp(position.trading_symbol, position.ltp);
                          const isLive = hasLivePrice(position.trading_symbol);
                          const unrealisedPnl = calculatePositionMetrics([position], livePrices).unrealisedPnl.value;
                          return (
                            <TableRow key={index} data-testid={`row-position-${index}`}>
                              <TableCell>
                                <div className="font-medium text-sm" data-testid={`text-position-symbol-${index}`}>{position.trading_symbol}</div>
                              </TableCell>
                              <TableCell>
                                <Badge variant="outline" className="text-xs" data-testid={`badge-exchange-${index}`}>{position.exchange}</Badge>
                              </TableCell>
                              <TableCell>
                                <span className="text-sm">{position.product_type || "NRML"}</span>
                              </TableCell>
                              <TableCell className="text-right">{Number(position.quantity || 0)}</TableCell>
                              <TableCell className="text-right">{Number(position.buy_avg || 0).toFixed(2)}</TableCell>
                              <TableCell className="text-right">{Number(position.sell_avg || 0).toFixed(2)}</TableCell>
                              <TableCell className="text-right" data-testid={`text-ltp-position-${index}`}>
                                <span className={isLive ? "text-emerald-400 font-medium" : ""}>
                                  {livePrice === null ? "—" : livePrice.toFixed(2)}
                                </span>
                                {isLive && <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse align-middle" />}
                              </TableCell>
                              <TableCell className={`text-right font-medium ${(position.pnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                                {formatOptionalPnL(position.pnl)}
                              </TableCell>
                              <TableCell className={`text-right text-xs ${(position.realised_pnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                                {formatOptionalPnL(position.realised_pnl ?? null)}
                              </TableCell>
                              <TableCell className={`text-right text-xs ${(unrealisedPnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                                {formatOptionalPnL(unrealisedPnl)}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* NFO POS Tab — F&O positions only */}
          <TabsContent value="nfo-pos">
            <Card>
              <CardHeader className="pb-4">
                <div className="flex justify-between items-start gap-4 flex-wrap">
                  <div className="flex gap-8 flex-wrap">
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">F&O P&L</p>
                      <p className={`text-lg font-semibold ${(nfoMetrics.totalPnl.value ?? 0) >= 0 ? "text-primary" : "text-destructive"}`} data-testid="text-nfo-pnl">
                        {formatOptionalPnL(nfoMetrics.totalPnl.value)}
                      </p>
                      {metricCoverage(nfoMetrics.totalPnl) && <p className="text-[11px] text-muted-foreground">{metricCoverage(nfoMetrics.totalPnl)}</p>}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Realised</p>
                      <p className={`text-lg font-semibold ${(nfoMetrics.realisedPnl.value ?? 0) >= 0 ? "text-primary" : "text-destructive"}`} data-testid="text-nfo-realised">
                        {formatOptionalPnL(nfoMetrics.realisedPnl.value)}
                      </p>
                      {metricCoverage(nfoMetrics.realisedPnl) && <p className="text-[11px] text-muted-foreground">{metricCoverage(nfoMetrics.realisedPnl)}</p>}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Unrealised</p>
                      <p className={`text-lg font-semibold ${(nfoMetrics.unrealisedPnl.value ?? 0) >= 0 ? "text-primary" : "text-destructive"}`} data-testid="text-nfo-unrealised">
                        {formatOptionalPnL(nfoMetrics.unrealisedPnl.value)}
                      </p>
                      {metricCoverage(nfoMetrics.unrealisedPnl) && <p className="text-[11px] text-muted-foreground">{metricCoverage(nfoMetrics.unrealisedPnl)}</p>}
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground mb-1">Market exposure</p>
                      <p className="text-lg font-semibold text-primary" data-testid="text-nfo-exposure">
                        {formatOptionalCurrency(nfoMetrics.marketExposure.value)}
                      </p>
                      {metricCoverage(nfoMetrics.marketExposure) && <p className="text-[11px] text-muted-foreground">{metricCoverage(nfoMetrics.marketExposure)}</p>}
                    </div>
                  </div>
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <Input
                      placeholder="Search NFO positions"
                      value={searchPositions}
                      onChange={(e) => setSearchPositions(e.target.value)}
                      className="pl-9 w-full sm:w-60"
                      data-testid="input-search-nfo"
                    />
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                {filteredNfoPositions.length === 0 ? (
                  <p className="text-muted-foreground text-center py-8" data-testid="text-no-nfo-positions">No F&O positions</p>
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead>Order ID</TableHead>
                          <TableHead>Symbol</TableHead>
                          <TableHead>Exchange</TableHead>
                          <TableHead>Type</TableHead>
                          <TableHead className="text-right">Strike</TableHead>
                          <TableHead>Product</TableHead>
                          <TableHead>Option</TableHead>
                          <TableHead>Expiry</TableHead>
                          <TableHead className="text-right">Qty</TableHead>
                          <TableHead className="text-right">Buy Avg</TableHead>
                          <TableHead className="text-right">Sell Avg</TableHead>
                          <TableHead className="text-right">LTP</TableHead>
                          <TableHead className="text-right">P&L</TableHead>
                          <TableHead className="text-right">P&L Realz</TableHead>
                          <TableHead className="text-right">P&L URealz</TableHead>
                          <TableHead>Time</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredNfoPositions.map((position, index) => {
                          const livePrice = getLiveLtp(position.trading_symbol, position.ltp);
                          const isLive = hasLivePrice(position.trading_symbol);
                          const unrealisedPnl = calculatePositionMetrics([position], livePrices).unrealisedPnl.value;
                          const instType = (position as any).instrument_type || "";
                          const token = (position as any).token || "";
                          return (
                            <TableRow key={index} data-testid={`row-nfo-${index}`}>
                              <TableCell>
                                <code className="text-xs text-muted-foreground font-mono" data-testid={`text-nfo-token-${index}`}>{token || "—"}</code>
                              </TableCell>
                              <TableCell>
                                <div className="font-medium text-sm" data-testid={`text-nfo-symbol-${index}`}>{position.trading_symbol}</div>
                              </TableCell>
                              <TableCell>
                                <Badge variant="outline" className="text-xs text-violet-400 border-violet-400/50" data-testid={`badge-nfo-exchange-${index}`}>{position.exchange}</Badge>
                              </TableCell>
                              <TableCell>
                                <span className="text-xs font-mono">{instType || "—"}</span>
                              </TableCell>
                              <TableCell className="text-right font-mono text-sm">
                                {position.strike_price || "—"}
                              </TableCell>
                              <TableCell>
                                <span className="text-xs">{position.product_type || "NRML"}</span>
                              </TableCell>
                              <TableCell>
                                {position.option_type ? (
                                  <Badge variant="outline" className={`text-xs ${position.option_type === "CE" ? "text-emerald-400 border-emerald-400/50" : "text-red-400 border-red-400/50"}`} data-testid={`badge-nfo-option-${index}`}>
                                    {position.option_type}
                                  </Badge>
                                ) : (
                                  <span className="text-xs text-muted-foreground">—</span>
                                )}
                              </TableCell>
                              <TableCell>
                                <span className="text-xs">{position.expiry || "—"}</span>
                              </TableCell>
                              <TableCell className="text-right">{Number(position.quantity || 0)}</TableCell>
                              <TableCell className="text-right">{Number(position.buy_avg || 0).toFixed(2)}</TableCell>
                              <TableCell className="text-right">{Number(position.sell_avg || 0).toFixed(2)}</TableCell>
                              <TableCell className="text-right" data-testid={`text-ltp-nfo-${index}`}>
                                <span className={isLive ? "text-emerald-400 font-medium" : ""}>
                                  {livePrice === null ? "—" : livePrice.toFixed(2)}
                                </span>
                                {isLive && <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse align-middle" />}
                              </TableCell>
                              <TableCell className={`text-right font-medium ${(position.pnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                                {formatOptionalPnL(position.pnl)}
                              </TableCell>
                              <TableCell className={`text-right text-xs ${(position.realised_pnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                                {formatOptionalPnL(position.realised_pnl ?? null)}
                              </TableCell>
                              <TableCell className={`text-right text-xs ${(unrealisedPnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                                {formatOptionalPnL(unrealisedPnl)}
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground">{position.timestamp || "—"}</TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* ORDERS Tab */}
          <TabsContent value="orders">
            <Card>
              <CardHeader className="pb-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <CardTitle className="text-lg">Order Book</CardTitle>
                  <div className="flex flex-wrap gap-5 text-sm">
                    <div><span className="text-muted-foreground">Orders </span><strong>{orderStatusTotals.total}</strong></div>
                    <div><span className="text-muted-foreground">Completed </span><strong>{orderStatusTotals.complete}</strong></div>
                    <div><span className="text-muted-foreground">Rejected </span><strong className={orderStatusTotals.rejected > 0 ? "text-destructive" : ""}>{orderStatusTotals.rejected}</strong></div>
                    <div><span className="text-muted-foreground">Open / pending </span><strong>{orderStatusTotals.pending}</strong></div>
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                {orders.length === 0 ? (
                  <p className="text-muted-foreground text-center py-8" data-testid="text-no-orders">No orders found</p>
                ) : (
                  <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        <TableHead>Order ID</TableHead>
                        <TableHead>Symbol</TableHead>
                        <TableHead>Exchange</TableHead>
                        <TableHead>Type</TableHead>
                        <TableHead>Product</TableHead>
                        <TableHead className="text-right">Qty</TableHead>
                        <TableHead className="text-right">Price</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Reason</TableHead>
                        <TableHead>Time</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {[...orders].sort((a, b) => {
                        if (!a.timestamp) return 1;
                        if (!b.timestamp) return -1;
                        return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
                      }).map((order) => (
                        <TableRow key={order.order_id} data-testid={`row-order-${order.order_id}`}>
                          <TableCell>
                            <code className="text-xs text-muted-foreground font-mono" data-testid={`text-order-id-${order.order_id}`}>{order.order_id}</code>
                          </TableCell>
                          <TableCell>
                            <div className="font-medium">{order.trading_symbol}</div>
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className="text-xs">{order.exchange}</Badge>
                          </TableCell>
                          <TableCell>
                            <Badge variant={order.transaction_type === "B" ? "default" : "destructive"}>
                              {order.transaction_type === "B" ? "BUY" : "SELL"}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-sm">{order.product || order.order_type}</TableCell>
                          <TableCell className="text-right">{order.quantity}</TableCell>
                          <TableCell className="text-right">{Number(order.price || 0).toFixed(2)}</TableCell>
                          <TableCell>
                            <Badge
                              variant={order.status === "COMPLETE" ? "default" : (order.status === "CANCELLED" || order.status === "REJECTED") ? "destructive" : "secondary"}
                              data-testid={`status-order-${order.order_id}`}
                            >
                              {order.status}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground max-w-[180px] truncate" data-testid={`text-rejection-reason-${order.order_id}`}>
                            {order.rejection_reason || ""}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">{order.timestamp}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="live-trades">
            <LiveTradesPanel
              data={liveTrades}
              brokerConfigId={selectedBrokerConfigId}
              nfoPositions={nfoPositions}
              livePrices={livePrices}
              brokerProfileName={selectedProfile?.name || selectedProfile?.brokerName || "Selected profile"}
              isLoading={liveTradesQuery.isLoading}
              isRefreshing={liveTradesQuery.isFetching}
              onRefresh={() => void liveTradesQuery.refetch()}
            />
          </TabsContent>
        </Tabs>
      </div>
      <PageFooter />
      </div>
      {canShareCapture && (
        <Dialog
          open={captureDialogOpen}
          onOpenChange={(open) => {
            if (!open && !isUploadingCapture) closeCaptureDialog();
          }}
        >
          <DialogContent className="max-h-[90vh] max-w-5xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Review Dashboard capture</DialogTitle>
              <DialogDescription>
                This image contains the current Development Dashboard view. It is shared only after you confirm.
              </DialogDescription>
            </DialogHeader>
            {capturePreviewUrl && (
              <div className="max-h-[60vh] overflow-auto rounded-md border bg-muted/20 p-2">
                <img
                  src={capturePreviewUrl}
                  alt="Preview of the current Development Dashboard"
                  className="mx-auto h-auto max-w-full"
                />
              </div>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={closeCaptureDialog} disabled={isUploadingCapture}>
                Cancel
              </Button>
              <Button onClick={handleShareCapture} disabled={!captureImage || isUploadingCapture}>
                {isUploadingCapture ? "Sharing…" : "Confirm and share"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </AuthenticatedPageShell>
  );
}

const DEPLOY_STATUS_MAP: Record<string, { label: string; color: string; icon: typeof Activity }> = {
  draft: { label: "Draft", color: "text-muted-foreground", icon: Clock },
  deployed: { label: "Deployed", color: "text-blue-400", icon: Rocket },
  active: { label: "Active", color: "text-emerald-400", icon: Play },
  paused: { label: "Paused", color: "text-amber-400", icon: Pause },
  squared_off: { label: "Squared Off", color: "text-red-400", icon: Square },
  closed: { label: "Closed", color: "text-muted-foreground", icon: Power },
};

function DashboardTradeCard({
  plan,
  trades,
  orderAttempts,
  reconciliationEvents,
  unresolvedTimeoutsByTradeId,
  brokerConfigId,
  canManuallyRecover,
  exitRetryPolicy,
  nfoPositions,
  livePrices,
  brokerProfileName,
  isLoading,
  isRefreshing,
  onRefresh,
}: {
  plan: StrategyPlan;
  trades: StrategyTrade[];
  orderAttempts: DashboardOrderAttempt[];
  reconciliationEvents: DashboardReconciliationEvent[];
  unresolvedTimeoutsByTradeId: Record<string, UnresolvedTimeoutInfo>;
  brokerConfigId: string;
  canManuallyRecover: boolean;
  exitRetryPolicy: DashboardExitRetryPolicy | null;
  nfoPositions: Position[];
  livePrices: Map<string, number>;
  brokerProfileName: string;
  isLoading: boolean;
  isRefreshing: boolean;
  onRefresh: () => void;
}) {
  const depStatus = plan.deploymentStatus || "draft";
  const depConfig = DEPLOY_STATUS_MAP[depStatus] || DEPLOY_STATUS_MAP.draft;
  const DepIcon = depConfig.icon;
  const [tableCollapsed, setTableCollapsed] = useState(false);

  const strategySymbols = new Set(trades.map((t) => t.tradingSymbol).filter(Boolean));
  const strategyPositions = nfoPositions.filter((p) => strategySymbols.has(p.trading_symbol || ""));

  const totalPnl = calculatePositionMetrics(strategyPositions, livePrices).totalPnl;
  const openCount = strategyPositions.filter((p) => Number(p.quantity || 0) !== 0).length;
  const closedCount = strategyPositions.filter((p) => Number(p.quantity || 0) === 0).length;

  return (
    <Card data-testid={`card-live-trade-${plan.id}`}>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <CardTitle className="text-sm" data-testid={`text-live-trade-name-${plan.id}`}>{plan.name}</CardTitle>
            <Badge variant="outline" className={`text-xs ${depConfig.color}`}>
              <DepIcon className="w-3 h-3 mr-1" />
              {depConfig.label}
            </Badge>
            {plan.exchange && <Badge variant="secondary" className="text-xs font-mono">{plan.exchange}</Badge>}
            {plan.ticker && <Badge variant="secondary" className="text-xs font-mono">{plan.ticker}</Badge>}
            <span className="text-xs text-muted-foreground">Broker profile: {brokerProfileName}</span>
          </div>
          <div className="flex items-center gap-3">
            <span className={`text-sm font-bold font-mono ${(totalPnl.value ?? 0) >= 0 ? "text-emerald-400" : "text-red-400"}`}>
              P&L: {totalPnl.value === null ? "Unavailable" : `${totalPnl.value >= 0 ? "+" : ""}${totalPnl.value.toFixed(2)}`}
            </span>
            <Badge variant="secondary" className="text-xs">Open: {openCount}</Badge>
            <Badge variant="secondary" className="text-xs">Closed: {closedCount}</Badge>
            <Button variant="ghost" size="sm" onClick={() => setTableCollapsed(!tableCollapsed)} data-testid={`button-toggle-table-${plan.id}`}>
              {tableCollapsed ? <ChevronDown className="w-3 h-3" /> : <ChevronUp className="w-3 h-3" />}
            </Button>
            <Button variant="outline" size="sm" onClick={onRefresh} disabled={isRefreshing} data-testid={`button-refresh-trade-${plan.id}`}>
              <RefreshCw className={`w-3 h-3 ${isRefreshing ? "animate-spin" : ""}`} />
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="pt-0">
        {!tableCollapsed && (
        <>
        {isLoading ? (
          <p className="text-xs text-muted-foreground py-4 text-center">Loading…</p>
        ) : strategyPositions.length === 0 ? (
          <p className="text-xs text-muted-foreground py-4 text-center">No positions for this strategy</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Instrument token</TableHead>
                  <TableHead>Symbol</TableHead>
                  <TableHead>Exchange</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead className="text-right">Strike</TableHead>
                  <TableHead>Product</TableHead>
                  <TableHead>Option</TableHead>
                  <TableHead>Expiry</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="text-right">Buy Avg</TableHead>
                  <TableHead className="text-right">Sell Avg</TableHead>
                  <TableHead className="text-right">LTP</TableHead>
                  <TableHead className="text-right">P&L</TableHead>
                  <TableHead className="text-right">P&L Realz</TableHead>
                  <TableHead className="text-right">P&L URealz</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {strategyPositions.map((position, index) => {
                  const livePrice = livePrices.get(position.trading_symbol || "") ?? position.ltp;
                  const isLive = livePrices.has(position.trading_symbol || "");
                  const unrealisedPnl = calculatePositionMetrics([position], livePrices).unrealisedPnl.value;
                  const instType = position.instrument_type || "";
                  const token = position.token || "";
                  return (
                    <TableRow key={index} data-testid={`row-live-trade-${plan.id}-${index}`}>
                      <TableCell>
                        <code className="text-xs text-muted-foreground font-mono">{token || "—"}</code>
                      </TableCell>
                      <TableCell>
                        <div className="font-medium text-sm">{position.trading_symbol}</div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="text-xs text-violet-400 border-violet-400/50">{position.exchange}</Badge>
                      </TableCell>
                      <TableCell>
                        <span className="text-xs font-mono">{instType || "—"}</span>
                      </TableCell>
                      <TableCell className="text-right font-mono text-sm">
                        {position.strike_price || "—"}
                      </TableCell>
                      <TableCell>
                        <span className="text-xs">{position.product_type || "NRML"}</span>
                      </TableCell>
                      <TableCell>
                        {position.option_type ? (
                          <Badge variant="outline" className={`text-xs ${position.option_type === "CE" ? "text-emerald-400 border-emerald-400/50" : "text-red-400 border-red-400/50"}`}>
                            {position.option_type}
                          </Badge>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell>
                        <span className="text-xs">{position.expiry || "—"}</span>
                      </TableCell>
                      <TableCell className="text-right">{Number(position.quantity || 0)}</TableCell>
                      <TableCell className="text-right">{Number(position.buy_avg || 0).toFixed(2)}</TableCell>
                      <TableCell className="text-right">{Number(position.sell_avg || 0).toFixed(2)}</TableCell>
                      <TableCell className="text-right" data-testid={`text-ltp-live-trade-${plan.id}-${index}`}>
                        <span className={isLive ? "text-emerald-400 font-medium" : ""}>
                          {livePrice === null ? "—" : livePrice.toFixed(2)}
                        </span>
                        {isLive && <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse align-middle" />}
                      </TableCell>
                      <TableCell className={`text-right font-medium ${(position.pnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                        {position.pnl === null ? "Unavailable" : `${position.pnl >= 0 ? "+" : ""}${position.pnl.toFixed(2)}`}
                      </TableCell>
                      <TableCell className={`text-right text-xs ${(position.realised_pnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                        {position.realised_pnl == null ? "Unavailable" : `${position.realised_pnl >= 0 ? "+" : ""}${position.realised_pnl.toFixed(2)}`}
                      </TableCell>
                      <TableCell className={`text-right text-xs ${(unrealisedPnl ?? 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                        {unrealisedPnl === null ? "Unavailable" : `${unrealisedPnl >= 0 ? "+" : ""}${unrealisedPnl.toFixed(2)}`}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
        </>
        )}
        <TradeRecoveryPanel
          plan={plan}
          trades={trades}
          orderAttempts={orderAttempts}
          reconciliationEvents={reconciliationEvents}
          unresolvedTimeoutsByTradeId={unresolvedTimeoutsByTradeId}
          brokerConfigId={brokerConfigId}
          canManuallyRecover={canManuallyRecover}
          exitRetryPolicy={exitRetryPolicy}
          onUpdated={onRefresh}
        />
      </CardContent>
    </Card>
  );
}

function LiveTradesPanel({
  data,
  brokerConfigId,
  nfoPositions,
  livePrices,
  brokerProfileName,
  isLoading,
  isRefreshing,
  onRefresh,
}: {
  data: DashboardLiveTrades;
  brokerConfigId: string;
  nfoPositions: Position[];
  livePrices: Map<string, number>;
  brokerProfileName: string;
  isLoading: boolean;
  isRefreshing: boolean;
  onRefresh: () => void;
}) {
  const plans = data.plans ?? [];
  const deployedPlans = plans.filter((p) => p.deploymentStatus && p.deploymentStatus !== "draft" && p.brokerConfigId);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 px-1">
        <Activity className="w-5 h-5 text-emerald-400" />
        <span className="font-semibold" data-testid="text-live-trades-title">Live Trades</span>
        <Badge variant="secondary">{deployedPlans.length} strategies</Badge>
      </div>

      {isLoading && deployedPlans.length === 0 ? (
        <Card className="text-center py-8">
          <CardContent><p className="text-muted-foreground">Loading profile trades…</p></CardContent>
        </Card>
      ) : deployedPlans.length === 0 ? (
        <Card className="text-center py-12">
          <CardContent>
            <Activity className="w-12 h-12 text-muted-foreground mx-auto mb-4" />
            <h3 className="text-lg font-semibold mb-2">No Live Trades</h3>
            <p className="text-muted-foreground">No deployed strategies are linked to this broker profile.</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {deployedPlans.map((plan) => (
            <DashboardTradeCard
              key={plan.id}
              plan={plan}
              trades={data.tradesByPlanId?.[plan.id] ?? []}
              orderAttempts={data.orderAttemptsByPlanId?.[plan.id] ?? []}
              reconciliationEvents={data.reconciliationEventsByPlanId?.[plan.id] ?? []}
              unresolvedTimeoutsByTradeId={data.unresolvedTimeoutsByTradeId ?? {}}
              brokerConfigId={brokerConfigId}
              canManuallyRecover={data.canManuallyRecover ?? false}
              exitRetryPolicy={data.exitRetryPolicy ?? null}
              nfoPositions={nfoPositions}
              livePrices={livePrices}
              brokerProfileName={brokerProfileName}
              isLoading={isLoading}
              isRefreshing={isRefreshing}
              onRefresh={onRefresh}
            />
          ))}
        </div>
      )}
    </div>
  );
}
