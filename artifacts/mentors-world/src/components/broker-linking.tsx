import { useState, useEffect, useRef } from "react";
import { useQuery, useQueries, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Plus, Trash2, Settings, Link2, Loader2, X, Clock, Shield, Target, TrendingUp, Rocket, Play, Pause, Square, Power, RefreshCw, Wifi, WifiOff, Activity, BarChart3, Archive, AlertTriangle, Maximize2, Minimize2, ChevronDown, ChevronUp, ChevronRight, Search } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import type { StrategyConfig, StrategyPlan, StrategyTrade, StrategyDailyPnl, Position, InstrumentConfig, IndexMarginSetting } from "@shared/schema";
import type { TradeParams, TimeLogicConfig, TrailingStoplossConfig } from "@shared/schema";
import { buildBrokerOrderParams } from "@shared/schema";
import type { BrokerConfig, Webhook } from "@shared/schema";
import { UnresolvedTimeoutDisplay, type UnresolvedTimeoutInfo } from "@/components/unresolved-timeout-display";

type CapitalSnapshot = {
  ucc: string;
  brokerConfigId: string | null;
  brokerName: string;
  availableCapital: number | null;
  snapshotAt: number | null;
};

type ProfileRecoveryData = {
  tradesByPlanId?: Record<string, StrategyTrade[]>;
};

function parseJsonSafe<T>(val: string | null | undefined, fallback: T): T {
  if (!val) return fallback;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function tslChipLabel(tsl: TrailingStoplossConfig): string {
  const type = tsl.tslType ?? "none";
  if (type === "none") return "TSL Active";
  const fmt = (v: number) => type === "amount" ? `${v}` : `${v}%`;
  const parts: string[] = [];
  if (tsl.activateAt)                                parts.push(`Act ${fmt(tsl.activateAt)}`);
  if (tsl.lockProfitAt)                              parts.push(`Lock ${fmt(tsl.lockProfitAt)}`);
  if (tsl.whenProfitIncreaseBy && tsl.increaseTslBy) parts.push(`Step ${fmt(tsl.whenProfitIncreaseBy)}→${fmt(tsl.increaseTslBy)}`);
  const detail = parts.join(" · ");
  const typeLabel = type === "amount" ? "Amt" : "%Cap";
  const suffix    = type === "amount" ? " /lot" : "";
  return detail ? `TSL(${typeLabel}): ${detail}${suffix}` : "TSL Active";
}

function getBrokerInitial(brokerName?: string | null): string {
  const map: Record<string, string> = {
    kotak_neo: "KN",
    binance: "B",
    zerodha: "Z",
    angel: "A",
    paper_trade: "PT",
  };
  if (!brokerName) return "";
  return map[brokerName] ?? brokerName.slice(0, 2).toUpperCase();
}

const DEPLOYMENT_STATUS_CONFIG: Record<string, { label: string; color: string; icon: typeof Activity }> = {
  draft: { label: "Draft", color: "text-muted-foreground", icon: Clock },
  deployed: { label: "Deployed", color: "text-blue-400", icon: Rocket },
  active: { label: "Active", color: "text-emerald-400", icon: Play },
  paused: { label: "Paused", color: "text-amber-400", icon: Pause },
  squared_off: { label: "Squared Off", color: "text-red-400", icon: Square },
  closed: { label: "Closed", color: "text-muted-foreground", icon: Power },
  archived: { label: "Archived", color: "text-purple-400", icon: Archive },
};

function DailyPnlTable({ entries }: { entries: StrategyDailyPnl[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="overflow-auto flex-1 min-h-0">
      <table className="w-full text-xs border-collapse">
        <thead className="sticky top-0 z-20 bg-card">
          <tr className="border-b">
            <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Date</th>
            <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-right font-medium text-muted-foreground">Day P&L</th>
            <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-right font-medium text-muted-foreground">Cumulative P&L</th>
            <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-center font-medium text-muted-foreground">Trades</th>
            <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-center font-medium text-muted-foreground">Open</th>
            <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-center font-medium text-muted-foreground">Closed</th>
            <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Status</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.id} data-testid={`row-daily-pnl-${entry.id}`} className="border-b hover:bg-muted/50">
              <td className="whitespace-nowrap px-2 py-2 font-mono font-medium">{entry.date}</td>
              <td className={`whitespace-nowrap px-2 py-2 text-right font-mono font-semibold ${Number(entry.dailyPnl || 0) >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                {Number(entry.dailyPnl || 0) >= 0 ? "+" : ""}{Number(entry.dailyPnl || 0).toFixed(2)}
              </td>
              <td className={`whitespace-nowrap px-2 py-2 text-right font-mono font-semibold ${Number(entry.cumulativePnl || 0) >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                {Number(entry.cumulativePnl || 0) >= 0 ? "+" : ""}{Number(entry.cumulativePnl || 0).toFixed(2)}
              </td>
              <td className="whitespace-nowrap px-2 py-2 text-center font-mono">{entry.tradesCount || 0}</td>
              <td className="whitespace-nowrap px-2 py-2 text-center font-mono">{entry.openTrades || 0}</td>
              <td className="whitespace-nowrap px-2 py-2 text-center font-mono">{entry.closedTrades || 0}</td>
              <td className="whitespace-nowrap px-2 py-2">
                <Badge variant={entry.status === "active" ? "default" : "secondary"} className="text-xs">{entry.status}</Badge>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DailyPnlLogSheet({
  plan,
  isOpen,
  onOpenChange,
  profileOwnerUserId,
  profileName,
  canViewRecovery,
  currentUserId,
}: {
  plan: StrategyPlan;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  profileOwnerUserId?: string | null;
  profileName?: string | null;
  canViewRecovery: boolean;
  currentUserId?: string | null;
}) {
  const { toast } = useToast();
  const canResolve = Boolean(currentUserId && profileOwnerUserId === currentUserId);
  const [sheetExpanded, setSheetExpanded] = useState(false);
  const [searchPositions, setSearchPositions] = useState("");
  const [forceCloseTradeId, setForceCloseTradeId] = useState<string | null>(null);

  const { data: rawEntries = [], isLoading, refetch } = useQuery<StrategyDailyPnl[]>({
    queryKey: ["/api/strategy-daily-pnl", plan.id],
    enabled: isOpen,
    refetchInterval: isOpen ? 30000 : false,
  });

  const { data: trades = [], isLoading: tradesLoading, refetch: refetchTrades } = useQuery<StrategyTrade[]>({
    queryKey: ["/api/strategy-trades", plan.id],
    queryFn: async () => {
      const resp = await fetch(`/api/strategy-trades/${plan.id}`);
      if (!resp.ok) throw new Error("Failed to fetch");
      return resp.json();
    },
    enabled: isOpen,
    refetchInterval: isOpen ? 30000 : false,
  });

  const { data: recoveryContext } = useQuery<{
    orderAttemptsByPlanId?: Record<string, Array<{
      tradeId: string | null;
      basketRef: string | null;
      platformOrderRef: string;
      brokerOrderId: string | null;
      createdAt: string;
    }>>;
    reconciliationEventsByPlanId?: Record<string, Array<{
      tradeId: string | null;
      triggerSource?: string;
      reasonCode: string;
      verifiedAt: string;
      notificationStatus: string;
      notificationError?: string | null;
    }>>;
    unresolvedTimeoutsByTradeId?: Record<string, UnresolvedTimeoutInfo>;
  }>({
    queryKey: ["/api/dashboard/live-trades", currentUserId ?? "anonymous", plan.brokerConfigId],
    queryFn: async () => {
      const params = new URLSearchParams({ brokerConfigId: plan.brokerConfigId! });
      const response = await fetch(`/api/dashboard/live-trades?${params.toString()}`, { credentials: "include" });
      if (!response.ok) throw new Error("Failed to fetch strategy recovery details.");
      return response.json();
    },
    enabled: isOpen && canViewRecovery && Boolean(plan.brokerConfigId),
    refetchInterval: isOpen && canViewRecovery ? 60_000 : false,
  });

  const { data: allPositions = [], isLoading: positionsLoading, refetch: refetchPositions } = useQuery<Position[]>({
    queryKey: ["/api/positions"],
    enabled: isOpen,
    refetchInterval: isOpen ? 30000 : false,
  });

  const nfoPositions = allPositions.filter((p) => p.exchange === "NFO");
  const strategySymbols = new Set(trades.map((t) => t.tradingSymbol).filter(Boolean));
  const strategyPositions = nfoPositions.filter((p) => strategySymbols.has(p.trading_symbol || ""));
  const filteredStrategyPositions = strategyPositions.filter((p) =>
    (p.trading_symbol || "").toLowerCase().includes(searchPositions.toLowerCase())
  );

  const totalPnl = strategyPositions.reduce((s, p) => s + Number(p.pnl || 0), 0);
  const realisedPnl = strategyPositions.reduce((s, p) => s + Number(p.realised_pnl || 0), 0);
  const unrealisedTotal = strategyPositions.reduce((s, p) => s + Number(p.unrealised_pnl ?? ((Number(p.ltp || 0) - Number(p.buy_avg || 0)) * Number(p.quantity || 0))), 0);
  const openCount = strategyPositions.filter((p) => Number(p.quantity || 0) !== 0).length;
  const closedCount = strategyPositions.filter((p) => Number(p.quantity || 0) === 0).length;

  const snapshotRef = useRef({ totalPnl, openCount, closedCount, positionsLoading, tradesLoading });
  snapshotRef.current = { totalPnl, openCount, closedCount, positionsLoading, tradesLoading };

  useEffect(() => {
    if (!isOpen) return;
    const snapshotPnl = () => {
      const { totalPnl: tp, openCount: oc, closedCount: cc, positionsLoading: pl, tradesLoading: tl } = snapshotRef.current;
      if (pl || tl) return;
      fetch(`/api/strategy-daily-pnl/snapshot/${plan.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ totalPnl: tp, openCount: oc, closedCount: cc }),
      }).then((resp) => {
        if (resp.ok) queryClient.invalidateQueries({ queryKey: ["/api/strategy-daily-pnl", plan.id] });
      }).catch(() => {});
    };
    snapshotPnl();
    const interval = setInterval(snapshotPnl, 30000);
    return () => clearInterval(interval);
  }, [isOpen, plan.id]);

  const clearDailyPnlMutation = useMutation({
    mutationFn: async (days: number | "all") => {
      if (days === "all") {
        return apiRequest("DELETE", `/api/strategy-daily-pnl/${plan.id}/clear?days=all`);
      }
      return apiRequest("DELETE", `/api/strategy-daily-pnl/${plan.id}/clear?days=${days}`);
    },
    onSuccess: (_data, days) => {
      queryClient.invalidateQueries({ queryKey: ["/api/strategy-daily-pnl", plan.id] });
      toast({ title: days === "all" ? "All daily P&L data cleared" : `P&L entries older than ${days} day${days !== 1 ? "s" : ""} cleared` });
    },
    onError: () => {
      toast({ title: "Failed to clear daily P&L data", variant: "destructive" });
    },
  });

  const forceCloseMutation = useMutation({
    mutationFn: async (tradeId: string) => {
      const res = await apiRequest("POST", `/api/trades/${tradeId}/force-close`);
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Force-close failed");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/strategy-trades", plan.id] });
      setForceCloseTradeId(null);
      toast({ title: "Force-closed", description: "Trade marked as closed. Retry loop terminated." });
    },
    onError: (err: any) => {
      setForceCloseTradeId(null);
      toast({ title: "Force-close failed", description: err.message, variant: "destructive" });
    },
  });

  const resolveTradeMutation = useMutation({
    mutationFn: async (tradeId: string) => {
      if (!plan.brokerConfigId) throw new Error("This strategy has no linked broker profile.");
      const res = await apiRequest("POST", "/api/dashboard/trade-reconciliation/recheck", {
        brokerConfigId: plan.brokerConfigId,
        planId: plan.id,
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Broker recovery check failed");
      }
      return res.json() as Promise<{ status: "resolved" | "unresolved" | "auto_resolved_timeout" | "no_eligible_trades" | "check_in_progress"; message: string }>;
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["/api/strategy-trades", plan.id] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/live-trades"] });
      queryClient.invalidateQueries({ queryKey: ["/api/positions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
      toast({
        title: result.status === "resolved"
          ? "Broker check completed"
          : result.status === "auto_resolved_timeout"
            ? "Timed out; broker state unverified"
            : result.status === "no_eligible_trades"
              ? "No unresolved trade to check"
              : result.status === "check_in_progress"
                ? "Broker check already running"
              : "Still unresolved",
        description: result.message,
        variant: result.status === "unresolved" || result.status === "check_in_progress" ? "destructive" : "default",
      });
    },
    onError: (err: Error) => {
      toast({ title: "Broker recovery check failed", description: err.message, variant: "destructive" });
    },
  });

  const entries = [...rawEntries].sort((a, b) => (b.date || "").localeCompare(a.date || ""));

  const planName = plan.name || `Plan #${plan.id}`;
  const isAnyLoading = isLoading || tradesLoading || positionsLoading;

  function handleRefreshAll() {
    refetch();
    refetchTrades();
    refetchPositions();
  }

  return (
    <Sheet open={isOpen} onOpenChange={onOpenChange}>
      <SheetContent className={`${sheetExpanded ? "w-full sm:max-w-full" : "w-full max-w-[1000px]"} h-full max-h-screen overflow-hidden flex flex-col`} side="right">
        <SheetHeader>
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <SheetTitle data-testid={`title-daily-pnl-sheet-${plan.id}`}>P&L Log: {planName}</SheetTitle>
              <SheetDescription>
                {entries.length} day{entries.length !== 1 ? "s" : ""} of P&L data · {strategyPositions.length} live position{strategyPositions.length !== 1 ? "s" : ""}
                {entries.length > 0 && (
                  <span className={`ml-2 font-mono font-semibold ${Number(entries[0]?.cumulativePnl || 0) >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                    Cumulative: {Number(entries[0]?.cumulativePnl || 0) >= 0 ? "+" : ""}{Number(entries[0]?.cumulativePnl || 0).toFixed(2)}
                  </span>
                )}
              </SheetDescription>
            </div>
            <div className="flex gap-1">
              <Button
                variant="outline"
                size="icon"
                onClick={handleRefreshAll}
                disabled={isAnyLoading}
                data-testid={`button-sheet-refresh-pnl-${plan.id}`}
                title="Refresh"
              >
                <RefreshCw className={`w-4 h-4 ${isAnyLoading ? "animate-spin" : ""}`} />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    disabled={clearDailyPnlMutation.isPending || entries.length === 0}
                    data-testid={`button-sheet-clear-pnl-${plan.id}`}
                    title="Clear P&L data"
                  >
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => clearDailyPnlMutation.mutate(1)} data-testid={`sheet-clear-pnl-1-day-${plan.id}`}>
                    Older than 1 day
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => clearDailyPnlMutation.mutate(7)} data-testid={`sheet-clear-pnl-7-days-${plan.id}`}>
                    Older than 7 days
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => clearDailyPnlMutation.mutate(30)} data-testid={`sheet-clear-pnl-30-days-${plan.id}`}>
                    Older than 30 days
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => clearDailyPnlMutation.mutate("all")} data-testid={`sheet-clear-pnl-all-${plan.id}`} className="text-destructive">
                    Clear All P&L Data
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                variant="outline"
                size="icon"
                onClick={() => setSheetExpanded(!sheetExpanded)}
                data-testid={`button-sheet-expand-pnl-${plan.id}`}
                title={sheetExpanded ? "Collapse" : "Expand"}
              >
                {sheetExpanded ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
              </Button>
            </div>
          </div>
        </SheetHeader>
        <div className="mt-4 flex-1 min-h-0 overflow-y-auto flex flex-col gap-6">
          <div>
            <div className="flex items-center justify-between gap-2 flex-wrap mb-3">
              <div className="flex items-center gap-4 flex-wrap">
                <div className="flex flex-col">
                  <span className="text-[10px] text-muted-foreground uppercase tracking-wide">F&amp;O P&L</span>
                  <span className={`text-sm font-bold font-mono ${totalPnl >= 0 ? "text-emerald-400" : "text-red-400"}`} data-testid={`text-sheet-pnl-${plan.id}`}>
                    {totalPnl >= 0 ? "+" : ""}{totalPnl.toFixed(2)}
                  </span>
                </div>
                <div className="flex flex-col">
                  <span className="text-[10px] text-muted-foreground uppercase tracking-wide">Realised</span>
                  <span className={`text-sm font-mono ${realisedPnl >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                    {realisedPnl >= 0 ? "+" : ""}{realisedPnl.toFixed(2)}
                  </span>
                </div>
                <div className="flex flex-col">
                  <span className="text-[10px] text-muted-foreground uppercase tracking-wide">Unrealised</span>
                  <span className={`text-sm font-mono ${unrealisedTotal >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                    {unrealisedTotal >= 0 ? "+" : ""}{unrealisedTotal.toFixed(2)}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant="secondary" className="text-xs">Open: {openCount}</Badge>
                  <Badge variant="secondary" className="text-xs">Closed: {closedCount}</Badge>
                </div>
              </div>
              {strategyPositions.length > 0 && (
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3 h-3 text-muted-foreground" />
                  <Input
                    placeholder="Search positions"
                    value={searchPositions}
                    onChange={(e) => setSearchPositions(e.target.value)}
                    className="pl-8 h-8 w-48 text-xs"
                    data-testid={`input-search-pnl-positions-${plan.id}`}
                  />
                </div>
              )}
            </div>
            {(tradesLoading || positionsLoading) ? (
              <div className="flex items-center gap-2 py-4">
                <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                <span className="text-sm text-muted-foreground">Loading positions…</span>
              </div>
            ) : filteredStrategyPositions.length === 0 ? (
              <p className="text-sm text-muted-foreground py-4" data-testid={`empty-state-positions-pnl-${plan.id}`}>{strategyPositions.length === 0 ? "No NFO positions linked to this strategy." : "No matching positions."}</p>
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
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredStrategyPositions.map((position, index) => {
                      const unrealisedPnl = Number(position.unrealised_pnl ?? ((Number(position.ltp || 0) - Number(position.buy_avg || 0)) * Number(position.quantity || 0)));
                      const instType = (position as any).instrument_type || "";
                      const token = (position as any).token || "";
                      return (
                        <TableRow key={index} data-testid={`row-pnl-position-${plan.id}-${index}`}>
                          <TableCell><code className="text-xs text-muted-foreground font-mono">{token || "—"}</code></TableCell>
                          <TableCell><div className="font-medium text-sm">{position.trading_symbol}</div></TableCell>
                          <TableCell>
                            <Badge variant="outline" className="text-xs text-violet-400 border-violet-400/50">{position.exchange}</Badge>
                          </TableCell>
                          <TableCell><span className="text-xs font-mono">{instType || "—"}</span></TableCell>
                          <TableCell className="text-right font-mono text-sm">{position.strike_price || "—"}</TableCell>
                          <TableCell><span className="text-xs">{position.product_type || "NRML"}</span></TableCell>
                          <TableCell>
                            {position.option_type ? (
                              <Badge variant="outline" className={`text-xs ${position.option_type === "CE" ? "text-emerald-400 border-emerald-400/50" : "text-red-400 border-red-400/50"}`}>
                                {position.option_type}
                              </Badge>
                            ) : <span className="text-xs text-muted-foreground">—</span>}
                          </TableCell>
                          <TableCell><span className="text-xs">{position.expiry || "—"}</span></TableCell>
                          <TableCell className="text-right">{Math.abs(Number(position.quantity || 0))}</TableCell>
                          <TableCell className="text-right">{Number(position.buy_avg || 0).toFixed(2)}</TableCell>
                          <TableCell className="text-right">{Number(position.sell_avg || 0).toFixed(2)}</TableCell>
                          <TableCell className="text-right">{Number(position.ltp || 0).toFixed(2)}</TableCell>
                          <TableCell className={`text-right font-medium ${Number(position.pnl || 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                            {Number(position.pnl || 0) >= 0 ? "+" : ""}{Number(position.pnl || 0).toFixed(2)}
                          </TableCell>
                          <TableCell className={`text-right text-xs ${Number(position.realised_pnl || 0) >= 0 ? "text-primary" : "text-destructive"}`}>
                            {Number(position.realised_pnl || 0) >= 0 ? "+" : ""}{Number(position.realised_pnl || 0).toFixed(2)}
                          </TableCell>
                          <TableCell className={`text-right text-xs ${unrealisedPnl >= 0 ? "text-primary" : "text-destructive"}`}>
                            {unrealisedPnl >= 0 ? "+" : ""}{unrealisedPnl.toFixed(2)}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>

          {(() => {
            const unresolvedTrades = trades.filter((t) => t.status === "unresolved" || t.status === "pending_basket");
            const timedOutTrades = trades.filter((t) => t.status === "auto_resolved_timeout");
            if (unresolvedTrades.length === 0 && timedOutTrades.length === 0) return null;
            return (
              <div className="space-y-3">
                {unresolvedTrades.length > 0 && (
                  <div data-testid={`section-unresolved-trades-${plan.id}`} className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
                    <div className="mb-2 flex flex-wrap items-center gap-2">
                      <AlertTriangle className="h-4 w-4 text-amber-500" />
                      <p className="text-xs font-semibold uppercase tracking-wide text-amber-500">
                        Unresolved trades ({unresolvedTrades.length})
                      </p>
                    </div>
                    <p className="mb-3 text-xs text-muted-foreground">
                      Broker outcome is not confirmed. New entries for this strategy and profile are paused while this trade is unresolved. Resolve runs the read-only reconciliation for this broker profile across its eligible trades, using Order Book, Trade Book, and Positions; it does not place, cancel, retry, or close an order.
                    </p>
                    <p className="mb-3 text-xs text-muted-foreground">
                      Strategy: {plan.name} · Broker profile: {profileName || plan.brokerConfigId || "not linked"}
                    </p>
                    <div className="space-y-2">
                      {unresolvedTrades.map((t) => (
                        <div key={t.id} data-testid={`row-unresolved-trade-${t.id}`} className="rounded border bg-background/60 p-3">
                          {(() => {
                            const attempts = recoveryContext?.orderAttemptsByPlanId?.[plan.id]
                              ?.filter((attempt) => attempt.tradeId === t.id || (!!t.orderId && attempt.brokerOrderId === t.orderId))
                              .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime()) ?? [];
                            const tradeEvents = recoveryContext?.reconciliationEventsByPlanId?.[plan.id] ?? [];
                            const latestEvent = tradeEvents.find((event) =>
                              event.tradeId === t.id && event.triggerSource !== "timeout_warning");
                            const timeoutWarning = tradeEvents.find((event) =>
                              event.tradeId === t.id && event.triggerSource === "timeout_warning");
                            const latestAttempt = attempts[0];
                            return (
                              <>
                          <div className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2 xl:grid-cols-3">
                            <div><span className="text-muted-foreground">Symbol · side</span><div className="mt-0.5 font-medium">{t.tradingSymbol} · {t.action}</div></div>
                            <div><span className="text-muted-foreground">Basket / platform / broker order ref</span><div className="mt-0.5 break-all font-mono">{latestAttempt?.basketRef || "—"} / {latestAttempt?.platformOrderRef || "Not recorded"} / {latestAttempt?.brokerOrderId || t.orderId || "Not received"}</div></div>
                            <div><span className="text-muted-foreground">Requested quantity</span><div className="mt-0.5 font-mono">{t.requestedQuantity ?? "Unknown"}</div></div>
                            <div><span className="text-muted-foreground">Confirmed fill so far</span><div className="mt-0.5 font-mono">{Number(t.quantity || 0) > 0 && Number(t.price || 0) > 0 ? `${t.quantity} @ ₹${Number(t.price).toFixed(2)}` : "Not confirmed"}</div></div>
                            <div><span className="text-muted-foreground">Last broker check</span><div className="mt-0.5">{latestEvent?.verifiedAt ? new Date(latestEvent.verifiedAt).toLocaleString() : "Not checked"}</div></div>
                            <div><span className="text-muted-foreground">Unresolved since</span><div className="mt-0.5">{t.unresolvedSince ? new Date(t.unresolvedSince).toLocaleString() : "Timer begins when recorded"}</div></div>
                            <div className="min-w-0"><span className="text-muted-foreground">Reason · alert</span><div className="mt-0.5 break-words">{t.rejectedReason || latestEvent?.reasonCode?.replaceAll("_", " ") || "Broker outcome could not be confirmed"} · {latestEvent?.notificationStatus || "alert status unavailable"}{latestEvent?.notificationError ? `: ${latestEvent.notificationError}` : ""}</div></div>
                            <div className="min-w-0" data-testid={`status-timeout-warning-email-${t.id}`}><span className="text-muted-foreground">One-hour timeout reminder</span><div className="mt-0.5 break-words">{timeoutWarning?.notificationStatus || "Not due"}{timeoutWarning?.notificationError ? `: ${timeoutWarning.notificationError}` : ""}</div></div>
                          </div>
                          <UnresolvedTimeoutDisplay
                            tradeId={t.id}
                            timeout={recoveryContext?.unresolvedTimeoutsByTradeId?.[t.id]}
                          />
                          <div className="mt-3 flex justify-end">
                            {canResolve ? (
                              <Button
                                size="sm"
                                variant="outline"
                                data-testid={`button-resolve-trade-${t.id}`}
                                onClick={() => resolveTradeMutation.mutate(t.id)}
                                disabled={resolveTradeMutation.isPending || !plan.brokerConfigId}
                              >
                                {resolveTradeMutation.isPending && resolveTradeMutation.variables === t.id
                                  ? <><Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />Checking reports…</>
                                  : "Resolve"}
                              </Button>
                            ) : (
                              <span className="text-xs font-medium text-amber-600">
                                Only the owner of this broker profile can run Resolve.
                              </span>
                            )}
                          </div>
                              </>
                            );
                          })()}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {timedOutTrades.length > 0 && (
                  <div data-testid={`section-auto-resolved-timeout-${plan.id}`} className="rounded-md border border-orange-500/40 bg-orange-500/5 p-3">
                    <div className="mb-2 flex flex-wrap items-center gap-2">
                      <AlertTriangle className="h-4 w-4 text-orange-500" />
                      <p className="text-xs font-semibold uppercase tracking-wide text-orange-600">
                        Auto-resolved by timeout ({timedOutTrades.length}) · broker state unverified
                      </p>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Affected contracts: {timedOutTrades.map((trade) => trade.tradingSymbol).join(", ")}.
                      The timer released this trade’s entry hold; new entries may proceed under the normal plan and platform gates. This does not mean the broker is flat. A real position may still be open. No order was sent, cancelled, or replayed, and automated checks stop for this episode.
                    </p>
                  </div>
                )}
              </div>
            );
          })()}

          {(() => {
            const stuckTrades = trades.filter((t) => t.status === "close_failed");
            if (stuckTrades.length === 0) return null;
            return (
              <div data-testid={`section-stuck-exits-${plan.id}`}>
                <div className="flex items-center gap-2 mb-2">
                  <AlertTriangle className="w-3.5 h-3.5 text-destructive" />
                  <p className="text-xs font-semibold text-destructive uppercase tracking-wide">Stuck Exits ({stuckTrades.length})</p>
                </div>
                <div className="overflow-x-auto rounded-md border border-destructive/30 bg-destructive/5">
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        <TableHead className="text-xs">Symbol</TableHead>
                        <TableHead className="text-xs">Side</TableHead>
                        <TableHead className="text-xs text-right">Entry ₹</TableHead>
                        <TableHead className="text-xs">Reason</TableHead>
                        <TableHead className="text-xs text-center">Action</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {stuckTrades.map((t) => (
                        <TableRow key={t.id} data-testid={`row-stuck-trade-${t.id}`} className="hover:bg-destructive/10">
                          <TableCell>
                            <code className="text-xs font-mono">{t.tradingSymbol || "—"}</code>
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant="outline"
                              className={`text-xs ${t.action === "BUY" ? "text-emerald-400 border-emerald-400/50" : "text-red-400 border-red-400/50"}`}
                              data-testid={`badge-trade-side-${t.id}`}
                            >
                              {t.action || "—"}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs">
                            {t.price != null ? Number(t.price).toFixed(2) : "—"}
                          </TableCell>
                          <TableCell className="max-w-[200px]">
                            <span className="text-xs text-muted-foreground truncate block" title={t.rejectedReason || ""}>
                              {t.rejectedReason || "—"}
                            </span>
                          </TableCell>
                          <TableCell className="text-center">
                            <Button
                              variant="destructive"
                              size="sm"
                              className="h-6 text-xs px-2"
                              data-testid={`button-force-close-${t.id}`}
                              onClick={() => setForceCloseTradeId(t.id)}
                              disabled={forceCloseMutation.isPending && forceCloseTradeId === t.id}
                            >
                              {forceCloseMutation.isPending && forceCloseTradeId === t.id ? "Closing…" : "Force Close"}
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <Dialog open={forceCloseTradeId !== null} onOpenChange={(open) => { if (!open) setForceCloseTradeId(null); }}>
                  <DialogContent data-testid="dialog-force-close-confirm">
                    <DialogHeader>
                      <DialogTitle className="text-destructive flex items-center gap-2">
                        <AlertTriangle className="w-5 h-5" />
                        Confirm Force-Close
                      </DialogTitle>
                      <DialogDescription>
                        This will mark the stuck trade as <strong>closed</strong> with P&L = 0 and permanently stop the retry loop.
                        No exit order will be sent to the broker — use only when the position is already gone or you accept the loss.
                      </DialogDescription>
                    </DialogHeader>
                    <div className="flex gap-3 justify-end mt-2">
                      <Button
                        variant="outline"
                        data-testid="button-force-close-cancel"
                        onClick={() => setForceCloseTradeId(null)}
                        disabled={forceCloseMutation.isPending}
                      >
                        Cancel
                      </Button>
                      <Button
                        variant="destructive"
                        data-testid="button-force-close-confirm"
                        onClick={() => { if (forceCloseTradeId) forceCloseMutation.mutate(forceCloseTradeId); }}
                        disabled={forceCloseMutation.isPending}
                      >
                        {forceCloseMutation.isPending ? "Closing…" : "Yes, Force Close"}
                      </Button>
                    </div>
                  </DialogContent>
                </Dialog>
              </div>
            );
          })()}

          <div>
            <p className="text-xs font-semibold text-muted-foreground mb-2 uppercase tracking-wide">Daily P&L Log</p>
            {isLoading ? (
              <div className="flex items-center gap-2 py-4">
                <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                <span className="text-sm text-muted-foreground">Loading daily P&L data…</span>
              </div>
            ) : entries.length === 0 ? (
              <p className="text-muted-foreground text-sm py-4" data-testid={`empty-state-daily-pnl-${plan.id}`}>No daily P&L entries recorded yet for this strategy.</p>
            ) : (
              <DailyPnlTable entries={entries} />
            )}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function BrokerLinking() {
  const { toast } = useToast();

  // #262: listen for scheduled margin calc / fit check SSE events and refresh cards live
  useEffect(() => {
    let es: EventSource | null = null;
    let retryTimeout: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      es = new EventSource("/api/sse/feed");

      const handleMarginCalc = () => {
        queryClient.invalidateQueries({ queryKey: ["/api/strategy-plans"] });
        queryClient.invalidateQueries({ queryKey: ["/api/broker-capital-snapshots"] });
        toast({ title: "Margins refreshed", description: "Strategy cards updated with today's margin figures." });
      };

      const handleFitCheck = () => {
        queryClient.invalidateQueries({ queryKey: ["/api/strategy-plans"] });
        queryClient.invalidateQueries({ queryKey: ["/api/broker-capital-snapshots"] });
      };

      es.addEventListener("margin_calc_complete", handleMarginCalc);
      es.addEventListener("fit_check_complete", handleFitCheck);

      es.onerror = () => {
        es?.close();
        retryTimeout = setTimeout(connect, 5000);
      };
    };

    connect();

    return () => {
      es?.close();
      if (retryTimeout) clearTimeout(retryTimeout);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const { data: plans = [], isLoading } = useQuery<StrategyPlan[]>({
    queryKey: ["/api/strategy-plans"],
    refetchInterval: 60_000,
  });

  const { data: brokerConfigs = [] } = useQuery<BrokerConfig[]>({
    queryKey: ["/api/broker-configs"],
  });

  const { data: webhooks = [] } = useQuery<Webhook[]>({
    queryKey: ["/api/webhooks"],
  });

  const { data: scripStatus } = useQuery<{ lastSyncDateIST: string; lastSyncTimeIST: string; isStale: boolean; todayIST: string; intradayIntervalMins: number }>({
    queryKey: ["/api/broker/kotak/scrip-status"],
    refetchInterval: 5 * 60 * 1000,
  });

  // #206 Capital snapshots — refreshed every 60s
  const { data: capitalSnapshots = [] } = useQuery<CapitalSnapshot[]>({
    queryKey: ["/api/broker-capital-snapshots"],
    refetchInterval: 60 * 1000,
  });

  // #206 Instrument configs — used to read expiryDay per index
  const { data: instrumentConfigs = [] } = useQuery<InstrumentConfig[]>({
    queryKey: ["/api/instrument-configs"],
  });

  // #254 Index margin settings — used to read expiryMultiplier per index (replaces hardcoded 1.5x)
  const { data: indexMarginSettings = [] } = useQuery<IndexMarginSetting[]>({
    queryKey: ["/api/index-margin-settings"],
  });

  const refreshCapitalMutation = useMutation({
    mutationFn: async (brokerConfigId: string) => {
      const res = await apiRequest("POST", `/api/broker-capital-snapshots/${brokerConfigId}/refresh`);
      return await res.json();
    },
    onSuccess: (payload: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-capital-snapshots"] });
      if (payload?.refreshed === false && payload?.reason) {
        toast({ title: "Funds not refreshed", description: payload.reason });
      } else {
        toast({ title: "Funds refreshed" });
      }
    },
    onError: () => toast({ title: "Failed to refresh funds", variant: "destructive" }),
  });

  // #209 Resume an auto-paused plan
  const resumeAutoPausedMutation = useMutation({
    mutationFn: async (planId: string) => apiRequest("POST", `/api/strategy-plans/${planId}/resume-auto-paused`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/strategy-plans"] });
      toast({ title: "Plan resumed" });
    },
    onError: () => toast({ title: "Failed to resume plan", variant: "destructive" }),
  });

  const { user } = useAuth();
  const isSuperAdmin = (user as any)?.role === "super_admin" || (user as any)?.isSuperAdmin === true;
  const recoveryProfileIds = [...new Set(
    plans
      .map((plan) => plan.brokerConfigId)
      .filter((profileId): profileId is string => Boolean(profileId))
      .filter((profileId) => brokerConfigs.some((broker) =>
        broker.id === profileId
        && (broker.ownerUserId === user?.id || isSuperAdmin || (user as any)?.role === "team_member"),
      )),
  )];
  const profileRecoveryQueries = useQueries({
    queries: recoveryProfileIds.map((profileId) => ({
      queryKey: ["/api/dashboard/live-trades", user?.id ?? "anonymous", profileId],
      queryFn: async (): Promise<ProfileRecoveryData> => {
        const params = new URLSearchParams({ brokerConfigId: profileId });
        const response = await fetch(`/api/dashboard/live-trades?${params.toString()}`, { credentials: "include" });
        if (!response.ok) throw new Error("Failed to load strategy recovery status.");
        return response.json();
      },
      enabled: Boolean(user?.id),
      refetchInterval: 60_000,
    })),
  });
  const recoveryByProfileId = new Map(
    recoveryProfileIds.map((profileId, index) => [profileId, profileRecoveryQueries[index]?.data]),
  );

  const resolveStrategyMutation = useMutation({
    mutationFn: async ({ planId, brokerConfigId }: { planId: string; brokerConfigId: string }) => {
      const response = await apiRequest("POST", "/api/dashboard/trade-reconciliation/recheck", { planId, brokerConfigId });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || "Broker recovery check failed.");
      }
      return response.json() as Promise<{ status: string; message: string }>;
    },
    onSuccess: (result, variables) => {
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/live-trades"] });
      queryClient.invalidateQueries({ queryKey: ["/api/strategy-trades", variables.planId] });
      queryClient.invalidateQueries({ queryKey: ["/api/positions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
      toast({
        title: result.status === "resolved" ? "Broker check completed"
          : result.status === "auto_resolved_timeout" ? "Timed out; broker state unverified"
            : result.status === "check_in_progress" ? "Broker check already running"
              : result.status === "no_eligible_trades" ? "No unresolved trade to check"
                : "Still unresolved",
        description: result.message,
        variant: ["unresolved", "check_in_progress"].includes(result.status) ? "destructive" : "default",
      });
    },
    onError: (error: Error) => toast({ title: "Broker recovery check failed", description: error.message, variant: "destructive" }),
  });

  const recalculateMarginMutation = useMutation({
    mutationFn: async (brokerConfigId: string) => {
      return apiRequest("POST", `/api/broker-configs/${brokerConfigId}/calculate-margins`);
    },
    onSuccess: () => {
      // #261: invalidate both plans (margin figures) and capital snapshots (Available Funds)
      queryClient.invalidateQueries({ queryKey: ["/api/strategy-plans"] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-capital-snapshots"] });
      toast({ title: "Margins recalculated" });
    },
    onError: () => {
      toast({ title: "Failed to recalculate margins", variant: "destructive" });
    },
  });

  const activePlans = plans.filter((p) => p.status === "active");

  // #206 Per-broker capital gating mirror — must match server TE logic exactly:
  // sort gateable plans by rank, deduct estimatedMargin (expiryMultiplier× on expiry day) per plan.
  // Returns map: planId -> { remainingAfter, fits, gatingMargin, isExpiryDay, expiryMultiplier, brokerConfigId }
  const fundsByPlan = (() => {
    const out = new Map<string, { remainingAfter: number; fits: boolean; gatingMargin: number; isExpiryDay: boolean; expiryMultiplier: number; brokerConfigId: string; isTraded: boolean }>();
    const dayNames = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
    const istNow = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const today = dayNames[istNow.getDay()];
    const snapByBcId = new Map<string, CapitalSnapshot>();
    for (const s of capitalSnapshots) if (s.brokerConfigId) snapByBcId.set(s.brokerConfigId, s);
    const instrByKey = new Map<string, InstrumentConfig>();
    for (const ic of instrumentConfigs) instrByKey.set(`${ic.ticker}|${ic.exchange}`, ic);
    // #254 Build multiplier map from schema — keyed by indexName (e.g. "NIFTY")
    const multiplierByIndex = new Map<string, number>();
    for (const ims of indexMarginSettings) multiplierByIndex.set(ims.indexName, Number(ims.expiryMultiplier));

    const gateable = activePlans.filter(p =>
      p.brokerConfigId &&
      (p.deploymentStatus === "active" || p.deploymentStatus === "deployed") &&
      p.estimatedMargin && Number(p.estimatedMargin) > 0,
    );
    const byBc = new Map<string, typeof gateable>();
    for (const p of gateable) {
      const arr = byBc.get(p.brokerConfigId!) ?? [];
      arr.push(p); byBc.set(p.brokerConfigId!, arr);
    }
    for (const [bcId, group] of byBc) {
      const snap = snapByBcId.get(bcId);
      const cash = snap?.availableCapital ?? 0;
      let remaining = cash > 0 ? cash : Infinity; // mirror TE: 0/null → ∞ (no gate)
      const sorted = [...group].sort((a,b) => (a.rank ?? 999) - (b.rank ?? 999));
      for (const p of sorted) {
        const ic = instrByKey.get(`${p.ticker}|${p.exchange}`);
        const isExpiryDay = !!(ic?.expiryDay && ic.expiryDay === today);
        const est = Number(p.estimatedMargin);
        // #254 Read expiryMultiplier from schema (keyed by ticker e.g. "NIFTY"); default 1.25
        const expiryMultiplier = isExpiryDay ? (multiplierByIndex.get(p.ticker ?? "") ?? 1.25) : 1;
        const gatingMargin = est * expiryMultiplier;
        // #240: Traded plans always fit (margin already reflected in broker capital); skip deduction
        const isTraded = p.tradedStatus === "traded";
        const fits = isTraded || gatingMargin <= remaining;
        if (fits && !isTraded) remaining -= gatingMargin;
        out.set(p.id, { remainingAfter: remaining, fits, gatingMargin, isExpiryDay, expiryMultiplier, brokerConfigId: bcId, isTraded });
      }
    }
    return out;
  })();

  const linkedBrokerSummaries = (() => {
    const seen = new Map<string, { bc: BrokerConfig; snap?: CapitalSnapshot }>();
    for (const p of activePlans) {
      if (!p.brokerConfigId || seen.has(p.brokerConfigId)) continue;
      const bc = brokerConfigs.find(b => b.id === p.brokerConfigId);
      if (!bc) continue;
      const snap = capitalSnapshots.find(s => s.brokerConfigId === bc.id);
      seen.set(bc.id, { bc, snap });
    }
    return Array.from(seen.values());
  })();

  const formatAge = (snapshotAt: number | null | undefined): string => {
    if (!snapshotAt) return "never";
    const ageMs = Date.now() - snapshotAt;
    if (ageMs < 60_000) return `${Math.floor(ageMs / 1000)}s ago`;
    if (ageMs < 3600_000) return `${Math.floor(ageMs / 60_000)}m ago`;
    return `${Math.floor(ageMs / 3600_000)}h ago`;
  };

  const [localState, setLocalState] = useState<Record<string, { brokerConfigId: string }>>({});
  const [confirmAction, setConfirmAction] = useState<{ planId: string; action: string } | null>(null);
  const [externalSquareOffConfirmed, setExternalSquareOffConfirmed] = useState(false);
  const [deployConfig, setDeployConfig] = useState<Record<string, {
    lotMultiplier: number;
    stoploss: number; profitTarget: number;
    baseStoploss: number; baseProfitTarget: number;
    brokerConfigId?: string;
    tslEnabled: boolean;
    tslType: string;
    tslActivateAt: number; tslLockProfitAt: number;
    tslWhenProfitIncreaseBy: number; tslIncreaseTslBy: number;
    baseTslActivateAt: number; baseTslLockProfitAt: number;
    baseTslWhenProfitIncreaseBy: number; baseTslIncreaseTslBy: number;
  }>>({});
  const [pnlSheetPlanId, setPnlSheetPlanId] = useState<string | null>(null);
  const [expandedCorrelationMaps, setExpandedCorrelationMaps] = useState<Set<string>>(new Set());
  const [expandedStrategyConfigs, setExpandedStrategyConfigs] = useState<Set<string>>(new Set());
  const [expandedMultipliers, setExpandedMultipliers] = useState<Set<string>>(new Set());

  const plansKey = activePlans.map((p) => `${p.id}:${p.brokerConfigId}`).join(",");
  useEffect(() => {
    const state: Record<string, { brokerConfigId: string }> = {};
    activePlans.forEach((p) => {
      state[p.id] = {
        brokerConfigId: p.brokerConfigId || "",
      };
    });
    setLocalState(state);
  }, [plansKey]);

  const linkMutation = useMutation({
    mutationFn: async ({ id, data }: { id: string; data: Record<string, unknown> }) => {
      return apiRequest("PATCH", `/api/strategy-plans/${id}`, data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/strategy-plans"] });
      toast({ title: "Broker linking updated" });
    },
    onError: () => {
      toast({ title: "Failed to update broker linking", variant: "destructive" });
    },
  });

  const deploymentMutation = useMutation({
    mutationFn: async ({ id, deploymentStatus, lotMultiplier, deployStoploss, deployProfitTarget, brokerConfigId, confirmExternalSquareOff }: { id: string; deploymentStatus: string; lotMultiplier?: number; deployStoploss?: number; deployProfitTarget?: number; brokerConfigId?: string; confirmExternalSquareOff?: boolean }) => {
      const body: Record<string, unknown> = { deploymentStatus };
      if (lotMultiplier !== undefined) body.lotMultiplier = lotMultiplier;
      if (deployStoploss !== undefined) body.deployStoploss = deployStoploss;
      if (deployProfitTarget !== undefined) body.deployProfitTarget = deployProfitTarget;
      if (brokerConfigId !== undefined) body.brokerConfigId = brokerConfigId;
      if (confirmExternalSquareOff !== undefined) body.confirmExternalSquareOff = confirmExternalSquareOff;
      return apiRequest("PATCH", `/api/strategy-plans/${id}/deployment`, body);
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["/api/strategy-plans"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/live-trades"] });
      setConfirmAction(null);
      setExternalSquareOffConfirmed(false);
      toast({
        title: variables.deploymentStatus === "closed" ? "Strategy closed" : "Strategy deployment status updated",
        description: variables.deploymentStatus === "closed"
          ? "AlgoApp marked eligible local trade records closed using your confirmation. No broker check or order was made."
          : undefined,
      });
    },
    onError: () => {
      toast({ title: "Failed to update deployment status", variant: "destructive" });
    },
  });

  const multiplierMutation = useMutation({
    mutationFn: async ({ id, lotMultiplier }: { id: string; lotMultiplier: number }) =>
      apiRequest("PATCH", `/api/strategy-plans/${id}/multiplier`, { lotMultiplier }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/strategy-plans"] });
      toast({ title: "Lot multiplier updated" });
    },
    onError: () => toast({ title: "Failed to update multiplier", variant: "destructive" }),
  });

  const rankResumeMutation = useMutation({
    mutationFn: async ({ id, data }: { id: string; data: Record<string, unknown> }) =>
      apiRequest("PATCH", `/api/strategy-plans/${id}`, data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/strategy-plans"] }); },
    onError: () => toast({ title: "Failed to update capital gating settings", variant: "destructive" }),
  });

  const handleLink = (planId: string) => {
    const state = localState[planId];
    if (!state) return;
    linkMutation.mutate({
      id: planId,
      data: {
        brokerConfigId: state.brokerConfigId || null,
      },
    });
  };

  const handleUnlink = (planId: string) => {
    linkMutation.mutate({
      id: planId,
      data: {
        brokerConfigId: null,
      },
    });
    setLocalState((prev) => ({
      ...prev,
      [planId]: { brokerConfigId: "" },
    }));
  };

  const updateLocalState = (planId: string, field: string, value: string | boolean) => {
    setLocalState((prev) => ({
      ...prev,
      [planId]: { ...prev[planId], [field]: value },
    }));
  };

  const initDeployConfig = (plan: StrategyPlan) => {
    // #264: schema columns are authoritative; fall back to trade_params JSON for unmigrated plans
    const tp = plan.tradeParams ? parseJsonSafe<TradeParams>(plan.tradeParams, { legs: [] }) : { legs: [] };
    const tslJson = (tp as TradeParams).trailingSL;
    const slEnabled = plan.stoplossEnabled ?? tp.stoploss?.enabled ?? false;
    const baseSL = slEnabled ? (plan.stoplossValue ?? tp.stoploss?.value ?? 0) : 0;
    const ptEnabled = plan.profitTargetEnabled ?? tp.profitTarget?.enabled ?? false;
    const basePT = ptEnabled ? (plan.profitTargetValue ?? tp.profitTarget?.value ?? 0) : 0;
    const tslEnabled = plan.trailingSLEnabled ?? tslJson?.enabled ?? false;
    const tslType = plan.trailingSLType ?? tslJson?.tslType ?? "none";
    const baseAct  = plan.trailingSLActivateAt           ?? tslJson?.activateAt           ?? 0;
    const baseLock = plan.trailingSLLockProfitAt         ?? tslJson?.lockProfitAt         ?? 0;
    const baseStep = plan.trailingSLWhenProfitIncreaseBy ?? tslJson?.whenProfitIncreaseBy ?? 0;
    const baseInc  = plan.trailingSLIncreaseTslBy        ?? tslJson?.increaseTslBy        ?? 0;
    setDeployConfig((prev) => ({
      ...prev,
      [plan.id]: {
        lotMultiplier: plan.lotMultiplier || 1,
        stoploss: baseSL,
        profitTarget: basePT,
        baseStoploss: baseSL,
        baseProfitTarget: basePT,
        brokerConfigId: plan.brokerConfigId || "",
        tslEnabled,
        tslType,
        tslActivateAt: baseAct, tslLockProfitAt: baseLock,
        tslWhenProfitIncreaseBy: baseStep, tslIncreaseTslBy: baseInc,
        baseTslActivateAt: baseAct, baseTslLockProfitAt: baseLock,
        baseTslWhenProfitIncreaseBy: baseStep, baseTslIncreaseTslBy: baseInc,
      },
    }));
  };

  const updateDeployMultiplier = (planId: string, multiplier: number) => {
    setDeployConfig((prev) => {
      const cfg = prev[planId];
      if (!cfg) return prev;
      const isAmt = cfg.tslType === "amount";
      return {
        ...prev,
        [planId]: {
          ...cfg,
          lotMultiplier: multiplier,
          stoploss: parseFloat((cfg.baseStoploss * multiplier).toFixed(2)),
          profitTarget: parseFloat((cfg.baseProfitTarget * multiplier).toFixed(2)),
          tslActivateAt:           isAmt ? parseFloat((cfg.baseTslActivateAt           * multiplier).toFixed(2)) : cfg.tslActivateAt,
          tslLockProfitAt:         isAmt ? parseFloat((cfg.baseTslLockProfitAt         * multiplier).toFixed(2)) : cfg.tslLockProfitAt,
          tslWhenProfitIncreaseBy: isAmt ? parseFloat((cfg.baseTslWhenProfitIncreaseBy * multiplier).toFixed(2)) : cfg.tslWhenProfitIncreaseBy,
          tslIncreaseTslBy:        isAmt ? parseFloat((cfg.baseTslIncreaseTslBy        * multiplier).toFixed(2)) : cfg.tslIncreaseTslBy,
        },
      };
    });
  };

  const handleDeploymentAction = (planId: string, action: string) => {
    setExternalSquareOffConfirmed(false);
    setConfirmAction({ planId, action });
  };

  const executeDeploymentAction = () => {
    if (!confirmAction) return;
    if (confirmAction.action === "closed" && !externalSquareOffConfirmed) return;
    const cfg = deployConfig[confirmAction.planId];
    if (confirmAction.action === "deployed" && cfg) {
      deploymentMutation.mutate({
        id: confirmAction.planId,
        deploymentStatus: confirmAction.action,
        lotMultiplier: cfg.lotMultiplier,
        deployStoploss: cfg.stoploss,
        deployProfitTarget: cfg.profitTarget,
        brokerConfigId: cfg.brokerConfigId || undefined,
      });
    } else {
      deploymentMutation.mutate({
        id: confirmAction.planId,
        deploymentStatus: confirmAction.action,
        ...(confirmAction.action === "closed" ? { confirmExternalSquareOff: true } : {}),
      });
    }
  };

  const { data: configs = [] } = useQuery<StrategyConfig[]>({
    queryKey: ["/api/strategy-configs"],
  });

  const getConfigName = (cId: string) => {
    const c = configs.find((cfg) => cfg.id === cId);
    return c ? c.name : "Unknown";
  };

  const hasFieldCorrelation = (plan: StrategyPlan) => {
    if (!plan.brokerConfigId || !plan.tradeParams) return false;
    const tp = parseJsonSafe<TradeParams>(plan.tradeParams, { legs: [], uptrendLegs: [], downtrendLegs: [], neutralLegs: [] });
    return (tp.uptrendLegs || []).length > 0 || (tp.downtrendLegs || []).length > 0 || (tp.neutralLegs || []).length > 0 || (tp.legs || []).length > 0;
  };

  const getDeploymentActions = (status: string): { action: string; label: string; icon: typeof Play }[] => {
    switch (status) {
      case "draft":
        return [];
      case "deployed":
        return [
          { action: "active", label: "Activate", icon: Play },
          { action: "closed", label: "Close", icon: Power },
        ];
      case "active":
        return [
          { action: "paused", label: "Pause", icon: Pause },
          { action: "squared_off", label: "Square Off", icon: Square },
          { action: "closed", label: "Close", icon: Power },
        ];
      case "paused":
        return [
          { action: "active", label: "Resume", icon: Play },
          { action: "squared_off", label: "Square Off", icon: Square },
          { action: "closed", label: "Close", icon: Power },
        ];
      case "squared_off":
        return [
          { action: "active", label: "Reactivate", icon: Play },
          { action: "closed", label: "Close", icon: Power },
        ];
      case "closed":
        return [
          { action: "archived", label: "Archive", icon: Archive },
          { action: "deployed", label: "Re-deploy", icon: Rocket },
        ];
      case "archived":
        return [
          { action: "deployed", label: "Re-deploy", icon: Rocket },
        ];
      default:
        return [];
    }
  };

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-10">
      <h2 className="text-lg font-semibold" data-testid="text-broker-linking-title">Broker Linking</h2>

      {scripStatus?.isStale && (
        <div className="flex items-center gap-3 bg-red-500/10 text-red-500 p-3 rounded-md border border-red-500/20 shadow-sm" data-testid="banner-stale-scrip-master">
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <span className="text-sm font-semibold flex-1">
            Stale scrip data — last synced {scripStatus.lastSyncDateIST} at {scripStatus.lastSyncTimeIST} IST. Contracts from today may not be available.
          </span>
          <Button
            size="sm"
            variant="destructive"
            data-testid="button-force-scrip-sync"
            onClick={async () => {
              const kotakBroker = brokerConfigs.find(b => b.brokerName === "kotak_neo" && b.isConnected);
              if (!kotakBroker) {
                toast({ title: "No broker", description: "No connected Kotak Neo broker found.", variant: "destructive" });
                return;
              }
              try {
                await apiRequest("POST", `/api/broker-configs/${kotakBroker.id}/sync-scrip-master`);
                queryClient.invalidateQueries({ queryKey: ["/api/broker/kotak/scrip-status"] });
                toast({ title: "Sync triggered", description: "Scrip master sync started." });
              } catch {
                toast({ title: "Sync failed", description: "Could not trigger scrip master sync.", variant: "destructive" });
              }
            }}
          >
            Force Sync Now
          </Button>
        </div>
      )}

      {linkedBrokerSummaries.length > 0 && (
        <Card data-testid="card-broker-funds-overview">
          <CardHeader className="px-3 pt-3 pb-2">
            <CardTitle className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">Available Funds</CardTitle>
          </CardHeader>
          <CardContent className="px-3 pb-3 pt-0 flex flex-wrap gap-3">
            {linkedBrokerSummaries.map(({ bc, snap }) => {
              const cash = snap?.availableCapital;
              return (
                <div key={bc.id} className="flex items-center gap-2 border border-border/40 rounded-lg px-3 py-1.5 bg-muted/30" data-testid={`row-broker-funds-${bc.id}`}>
                  <span className="text-xs font-semibold">{bc.name || bc.brokerName}{bc.ucc ? ` (${bc.ucc})` : ""}</span>
                  <span className="text-muted-foreground/50">|</span>
                  <span className="font-mono text-xs text-emerald-400" data-testid={`text-broker-funds-${bc.id}`}>
                    {cash != null ? `₹${cash.toLocaleString("en-IN", { maximumFractionDigits: 0 })}` : "—"}
                  </span>
                  <span className="text-[10px] text-muted-foreground" data-testid={`chip-snapshot-age-${bc.id}`}>
                    {formatAge(snap?.snapshotAt)}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2"
                    onClick={() => refreshCapitalMutation.mutate(bc.id)}
                    disabled={refreshCapitalMutation.isPending}
                    data-testid={`button-refresh-funds-${bc.id}`}
                  >
                    {refreshCapitalMutation.isPending
                      ? <Loader2 className="w-3 h-3 animate-spin" />
                      : <RefreshCw className="w-3 h-3" />}
                  </Button>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {activePlans.length === 0 ? (
        <Card className="text-center py-12">
          <CardContent>
            <Link2 className="w-12 h-12 text-muted-foreground mx-auto mb-4" />
            <h3 className="text-lg font-semibold mb-2">No Active Plans</h3>
            <p className="text-muted-foreground">Activate a trade plan to link it to a broker</p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4">
          {activePlans.map((plan) => {
            const state = localState[plan.id] || { brokerConfigId: "" };
            const depStatus = plan.deploymentStatus || "draft";
            const depConfig = DEPLOYMENT_STATUS_CONFIG[depStatus] || DEPLOYMENT_STATUS_CONFIG.draft;
            const DepIcon = depConfig.icon;
            const canDeploy = hasFieldCorrelation(plan) && depStatus === "draft";
            const canRedeploy = depStatus === "closed" || depStatus === "archived";
            const isDeployed = depStatus !== "draft";
            const actions = getDeploymentActions(depStatus);
            const tp = parseJsonSafe<TradeParams>(plan.tradeParams, { legs: [], uptrendLegs: [], downtrendLegs: [], neutralLegs: [] });
            const parentConfig = configs.find((c) => c.id === plan.configId);
            const linkedBroker = brokerConfigs.find((b) => b.id === plan.brokerConfigId);
            const profileTrades = plan.brokerConfigId
              ? recoveryByProfileId.get(plan.brokerConfigId)?.tradesByPlanId?.[plan.id] || []
              : [];
            const unresolvedTradeCount = profileTrades.filter((trade) => trade.status === "unresolved" || trade.status === "pending_basket").length;
            const timedOutTradeCount = profileTrades.filter((trade) => trade.status === "auto_resolved_timeout").length;
            const canResolveStrategy = Boolean(user?.id && linkedBroker?.ownerUserId === user.id && plan.brokerConfigId);
            const blockGroups = [
              ...(tp.uptrendLegs || []).length > 0 ? [{ label: "Uptrend", legs: tp.uptrendLegs!, color: "text-emerald-400", productMode: tp.uptrendConfig?.productMode || "MIS", priceMode: (tp.uptrendConfig?.priceMode || "LMT") as "LMT" | "MKT" }] : [],
              ...(tp.downtrendLegs || []).length > 0 ? [{ label: "Downtrend", legs: tp.downtrendLegs!, color: "text-red-400", productMode: tp.downtrendConfig?.productMode || "MIS", priceMode: (tp.downtrendConfig?.priceMode || "LMT") as "LMT" | "MKT" }] : [],
              ...(tp.neutralLegs || []).length > 0 ? [{ label: "Neutral", legs: tp.neutralLegs!, color: "text-blue-400", productMode: tp.neutralConfig?.productMode || "MIS", priceMode: (tp.neutralConfig?.priceMode || "LMT") as "LMT" | "MKT" }] : [],
              ...((tp.legs || []).length > 0 && !((tp.uptrendLegs || []).length > 0) ? [{ label: "Legs", legs: tp.legs, color: "text-muted-foreground", productMode: "MIS" as const, priceMode: "LMT" as const }] : []),
            ];
            // #264: schema columns are authoritative for SL/PT display (deploy_stoploss was stale-prone)
            const effectiveSL = (plan.stoplossEnabled ?? tp.stoploss?.enabled)
              ? (plan.stoplossValue ?? tp.stoploss?.value ?? null)
              : null;
            const effectivePT = (plan.profitTargetEnabled ?? tp.profitTarget?.enabled)
              ? (plan.profitTargetValue ?? tp.profitTarget?.value ?? null)
              : null;
            const effectiveMultiplier = plan.lotMultiplier || 1;
            const borderCls = ({ active: "border-l-emerald-500", paused: "border-l-amber-400", squared_off: "border-l-red-400", deployed: "border-l-blue-500" } as Record<string, string>)[depStatus] ?? "border-l-border/30";
            const badgeCls = ({ active: "bg-emerald-500 text-white border-transparent", paused: "bg-amber-400 text-black border-transparent", squared_off: "bg-red-500 text-white border-transparent", deployed: "bg-blue-500 text-white border-transparent" } as Record<string, string>)[depStatus] ?? "";
            const tl = (tp.timeLogic || {}) as TimeLogicConfig;
            const expiryOffset = tl.expiryWeekOffset ?? 0;
            const expType = tl.expiryType || "weekly";
            const dayRange = `(${tl.weeklyStartDay || "Mon"}-${tl.weeklyEndDay || "Thu"})`;
            const expiryLabel = expType === "weekly" && expiryOffset === 1
              ? `Expiry: Next Week ${dayRange}`
              : expType === "weekly"
              ? `Expiry: Weekly · Current ${dayRange}`
              : expType === "monthly" ? "Expiry: Monthly"
              : "Expiry: Custom";
            const allBtns = actions.length + 1;
            const isCorrelationExpanded = expandedCorrelationMaps.has(plan.id);
            const isStrategyConfigExpanded = expandedStrategyConfigs.has(plan.id);
            const planWebhook = parentConfig?.webhookId ? webhooks.find((w) => w.id === parentConfig.webhookId) : undefined;
            const chainP = planWebhook?.uniqueCode ? `P-${planWebhook.uniqueCode}` : null;
            const chainMc = parentConfig?.uniqueCode ?? null;
            const chainTps = plan.uniqueCode ?? null;
            const strategyConfigSummary = [
              blockGroups.length > 0 ? `${blockGroups.length} block${blockGroups.length > 1 ? "s" : ""}` : null,
              (plan.stoplossEnabled ?? tp.stoploss?.enabled) ? `SL: ${plan.stoplossValue ?? tp.stoploss?.value}${(plan.stoplossMode ?? tp.stoploss?.mode) === "percentage" ? "%" : ""}` : null,
              tl.exitTime ? `Exit ${tl.exitTime}` : null,
              (tl.exitOnExpiry || !!tl.expiryType) ? expiryLabel : null,
              (tl.exitAfterDays ?? 0) > 0 ? `Exit +${tl.exitAfterDays}d` : null,
            ].filter(Boolean).join(" · ");

            return (
              <Card key={plan.id} data-testid={`card-broker-link-${plan.id}`} className={`border-l-4 ${borderCls}`}>
                <CardHeader className="px-3 pt-3 pb-2">
                  <div className="flex flex-wrap items-center gap-2" data-testid={`text-broker-plan-name-${plan.id}`}>
                    <span className="text-base font-bold leading-tight">{plan.name}</span>
                    {isDeployed && <Badge className={`text-xs ${badgeCls}`}>{depConfig.label}</Badge>}
                    {plan.brokerConfigId && <Badge variant="secondary" className="text-xs"><Link2 className="w-3 h-3 mr-1" />Linked</Badge>}
                    {unresolvedTradeCount > 0 && (
                      <Badge variant="destructive" data-testid={`badge-unresolved-trade-${plan.id}`}>
                        Unresolved ({unresolvedTradeCount})
                      </Badge>
                    )}
                    {timedOutTradeCount > 0 && (
                      <Badge variant="outline" className="border-orange-500/50 text-orange-600" data-testid={`badge-auto-resolved-timeout-${plan.id}`}>
                        Auto-resolved — broker unverified ({timedOutTradeCount})
                      </Badge>
                    )}
                    {plan.autoPauseReason === "insufficient_funds" && (
                      <Badge className="text-xs bg-amber-500 text-black border-transparent" data-testid={`badge-auto-paused-${plan.id}`}>
                        <AlertTriangle className="w-3 h-3 mr-1" />Auto-paused: insufficient funds
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Config: {getConfigName(plan.configId)}{plan.exchange && <> · {plan.exchange}</>}{plan.ticker && <> / {plan.ticker}</>}
                  </p>
                  {plan.description && (
                    <p className="text-sm text-muted-foreground" data-testid={`text-broker-plan-desc-${plan.id}`}>{plan.description}</p>
                  )}
                  {(effectiveMultiplier > 1 || (effectiveSL != null && effectiveSL > 0) || (effectivePT != null && effectivePT > 0)) && (
                    <div className="flex flex-wrap gap-1.5 mt-1">
                      {effectiveMultiplier > 1 && <Badge variant="outline" className="text-xs text-blue-400 border-blue-400/30">{effectiveMultiplier}x Lots</Badge>}
                      {effectiveSL != null && effectiveSL > 0 && <Badge variant="outline" className="text-xs text-red-400 border-red-400/30">SL: {effectiveSL}</Badge>}
                      {effectivePT != null && effectivePT > 0 && <Badge variant="outline" className="text-xs text-emerald-400 border-emerald-400/30">PT: {effectivePT}</Badge>}
                    </div>
                  )}
                  {isDeployed && (() => {
                    const parentVersion = parentConfig?.configVersion || 1;
                    const deployedVersion = plan.deployedConfigVersion || 1;
                    return parentVersion > deployedVersion ? (
                      <div className="flex items-center gap-1 mt-1" data-testid={`badge-new-version-${plan.id}`}>
                        <AlertTriangle className="w-3 h-3 text-amber-400" />
                        <span className="text-xs text-amber-400 font-medium">New Version Available (v{parentVersion}) — Archive & Re-deploy to update</span>
                      </div>
                    ) : null;
                  })()}
                  {(() => {
                    const fp = fundsByPlan.get(plan.id);
                    if (!fp) return null;
                    const remDisplay = fp.remainingAfter === Infinity ? "∞" : `₹${fp.remainingAfter.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
                    return (
                      <div className="flex items-center gap-1.5 mt-1 text-xs flex-wrap" data-testid={`text-funds-after-rank-${plan.id}`}>
                        <span className="text-muted-foreground">Funds after Rank {plan.rank ?? "—"}:</span>
                        <span className={`font-mono font-semibold ${fp.fits ? "text-emerald-400" : "text-red-400"}`}>{remDisplay}</span>
                        {fp.fits ? (
                          <span className="text-emerald-400">✓ fits</span>
                        ) : (
                          <span className="text-red-400">⛔ skip — needs ₹{fp.gatingMargin.toLocaleString("en-IN", { maximumFractionDigits: 0 })}{fp.isExpiryDay ? ` (${fp.expiryMultiplier}x expiry)` : ""}</span>
                        )}
                        {fp.isTraded ? (
                          <span className="text-blue-400 font-semibold">● Traded</span>
                        ) : (
                          <span className="text-muted-foreground/60">○ Not Traded</span>
                        )}
                      </div>
                    );
                  })()}
                  {isDeployed && plan.estimatedMargin && (
                    <div className="flex items-center gap-1.5 mt-1.5 text-xs flex-wrap" data-testid={`text-margin-info-${plan.id}`}>
                      {plan.marginCalculatedAt && (
                        <span className="text-muted-foreground">
                          Date: {new Date(plan.marginCalculatedAt).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" }).replace(",", "")} IST
                        </span>
                      )}
                      <span className="text-muted-foreground/50">|</span>
                      <span className="font-semibold text-amber-400">
                        Margin Amt: ₹{Number(plan.estimatedMargin).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                      {plan.isExpiryMargin && (
                        <Badge className="text-[9px] px-1 py-0 h-4 bg-orange-500/20 text-orange-400 border-orange-400/30 font-semibold">Expiry Day</Badge>
                      )}
                      <span className="text-muted-foreground/50">|</span>
                      <span className="text-muted-foreground">
                        Margin Validity: {(scripStatus?.intradayIntervalMins ?? 0) > 0
                          ? `${scripStatus?.intradayIntervalMins} mins`
                          : "until next daily sync"}
                      </span>
                      {isSuperAdmin && linkedBroker && (
                        <>
                          <span className="text-muted-foreground/50">|</span>
                          <button
                            onClick={() => recalculateMarginMutation.mutate(linkedBroker.id)}
                            disabled={recalculateMarginMutation.isPending}
                            className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2 disabled:opacity-50 flex items-center gap-0.5"
                            data-testid={`button-recalculate-margin-inline-${plan.id}`}
                          >
                            {recalculateMarginMutation.isPending ? (
                              <><Loader2 className="w-2.5 h-2.5 animate-spin" />Calculating...</>
                            ) : (
                              <>↻ Recalculate</>
                            )}
                          </button>
                        </>
                      )}
                    </div>
                  )}
                  {isDeployed && !plan.estimatedMargin && (depStatus === "active" || depStatus === "deployed") && (
                    <div className="flex items-center gap-1 mt-1 flex-wrap" data-testid={`badge-margin-uncalculated-${plan.id}`}>
                      {scripStatus?.isStale ? (
                        <>
                          <AlertTriangle className="w-3 h-3 text-muted-foreground/50" />
                          <span className="text-xs text-muted-foreground/50">Scrip not synced today — sync first to calculate margin</span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="w-3 h-3 text-amber-400" />
                          <span className="text-xs text-amber-400">Margin not calculated — verify before market open</span>
                          {isSuperAdmin && linkedBroker && (
                            <button
                              onClick={() => recalculateMarginMutation.mutate(linkedBroker.id)}
                              disabled={recalculateMarginMutation.isPending}
                              className="ml-1 text-xs text-amber-400 hover:text-amber-300 underline underline-offset-2 disabled:opacity-50 flex items-center gap-0.5"
                              data-testid={`button-recalculate-margin-${plan.id}`}
                            >
                              {recalculateMarginMutation.isPending && <Loader2 className="w-2.5 h-2.5 animate-spin" />}
                              {recalculateMarginMutation.isPending ? "Calculating..." : "Recalculate"}
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </CardHeader>
                <CardContent className="px-3 pb-3 space-y-2 pt-0">
                  {/* ── Section 2: Strategy Configuration (collapsible) ── */}
                  {blockGroups.length > 0 && (
                    <div className="border border-border/30 rounded-lg overflow-hidden">
                      <button
                        className="flex items-center justify-between w-full px-3 py-2 text-xs hover:bg-muted/30 transition-colors"
                        onClick={() => setExpandedStrategyConfigs(prev => { const next = new Set(prev); next.has(plan.id) ? next.delete(plan.id) : next.add(plan.id); return next; })}
                        data-testid={`button-toggle-strategy-config-${plan.id}`}
                      >
                        <span className="font-semibold uppercase tracking-widest text-[10px] text-muted-foreground">Strategy Configuration</span>
                        <span className="flex items-center gap-2">
                          {!isStrategyConfigExpanded && strategyConfigSummary && (
                            <span className="text-[10px] text-muted-foreground/70 font-normal normal-case tracking-normal">{strategyConfigSummary}</span>
                          )}
                          {isStrategyConfigExpanded ? <ChevronUp className="w-3 h-3 text-muted-foreground" /> : <ChevronRight className="w-3 h-3 text-muted-foreground" />}
                        </span>
                      </button>
                      {isStrategyConfigExpanded && (
                        <div className="px-3 pb-3 pt-1 bg-muted/20 space-y-2">
                          {(chainP || chainMc || chainTps) && (
                            <div className="flex items-center gap-1 text-xs font-mono text-muted-foreground">
                              {chainP && <><span className="text-amber-500">{chainP}</span><ChevronRight className="w-3 h-3" /></>}
                              {chainMc && <><span className="text-blue-500">{chainMc}</span><ChevronRight className="w-3 h-3" /></>}
                              {chainTps && <span className="text-emerald-500">{chainTps}</span>}
                            </div>
                          )}
                          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
                            {blockGroups.map((g, i) => (
                              <span key={g.label} className="flex items-center gap-1">
                                {i > 0 && <span className="text-muted-foreground/40">·</span>}
                                <span className={`font-medium ${g.color}`}>{g.label} ({g.productMode}):</span>
                                <span className="font-mono text-foreground">{g.legs.map((l) => `${l.action} ${l.type} ${l.strike} x${l.lots || 1}`).join(", ")}</span>
                              </span>
                            ))}
                          </div>
                          {(tp.stoploss?.enabled || tp.profitTarget?.enabled || tp.trailingSL?.enabled || tl.exitTime || (tl.exitAfterDays ?? 0) > 0 || tl.exitOnExpiry || !!tl.expiryType) && (
                            <div className="flex flex-wrap gap-1.5">
                              {(plan.stoplossEnabled ?? tp.stoploss?.enabled) && <span className="text-xs text-amber-400 bg-amber-400/10 rounded px-2 py-0.5">SL: {plan.stoplossValue ?? tp.stoploss?.value}{(plan.stoplossMode ?? tp.stoploss?.mode) === "percentage" ? "%" : ""}</span>}
                              {(plan.profitTargetEnabled ?? tp.profitTarget?.enabled) && <span className="text-xs text-emerald-400 bg-emerald-400/10 rounded px-2 py-0.5">Target: {plan.profitTargetValue ?? tp.profitTarget?.value}{(plan.profitTargetMode ?? tp.profitTarget?.mode) === "percentage" ? "%" : " INR"}</span>}
                              {tp.trailingSL?.enabled && <span className="text-xs text-blue-400 bg-blue-400/10 rounded px-2 py-0.5">{tslChipLabel(tp.trailingSL)}</span>}
                              {tl.exitTime && <span className="text-xs text-amber-400 bg-amber-400/10 rounded px-2 py-0.5">Exit @ {tl.exitTime}</span>}
                              {(tl.exitOnExpiry || !!tl.expiryType) && <span className="text-xs text-amber-400 bg-amber-400/10 rounded px-2 py-0.5">{expiryLabel}</span>}
                              {(tl.exitAfterDays ?? 0) > 0 && <span className="text-xs text-amber-400 bg-amber-400/10 rounded px-2 py-0.5">Exit +{tl.exitAfterDays}d</span>}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* ── Section 3: Broker + Controls ── */}
                  {isDeployed ? (
                    <div className="flex flex-wrap items-center gap-2 border border-border/40 rounded-lg px-3 py-2 bg-muted/30">
                      <div className="flex-1 min-w-0">
                        <p className="text-[10px] uppercase tracking-widest text-muted-foreground">Broker</p>
                        <p className="text-xs font-semibold truncate">
                          {linkedBroker ? `${linkedBroker.name || linkedBroker.brokerName}${linkedBroker.ucc ? ` (${linkedBroker.ucc})` : ""}` : "—"}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5" data-testid={`container-deployment-actions-${plan.id}`}>
                        {unresolvedTradeCount > 0 && canResolveStrategy && (
                          <Button
                            size="sm"
                            variant="destructive"
                            onClick={() => resolveStrategyMutation.mutate({ planId: plan.id, brokerConfigId: plan.brokerConfigId! })}
                            disabled={resolveStrategyMutation.isPending}
                            data-testid={`button-resolve-strategy-trades-${plan.id}`}
                          >
                            {resolveStrategyMutation.isPending
                              ? <><Loader2 className="w-3 h-3 mr-1 animate-spin" />Checking…</>
                              : "Resolve"}
                          </Button>
                        )}
                        {plan.autoPauseReason === "insufficient_funds" ? (
                          <Button
                            size="sm"
                            variant="outline"
                            className="bg-amber-500 hover:bg-amber-600 text-black border-transparent"
                            onClick={() => resumeAutoPausedMutation.mutate(plan.id)}
                            disabled={resumeAutoPausedMutation.isPending}
                            data-testid={`button-resume-auto-paused-${plan.id}`}
                          >
                            {resumeAutoPausedMutation.isPending ? <Loader2 className="w-3 h-3 mr-1 animate-spin" /> : <Play className="w-3 h-3 mr-1" />}
                            Resume
                          </Button>
                        ) : actions.map((a) => {
                          const ActionIcon = a.icon;
                          const btnCls: Record<string, string> = {
                            paused: "bg-slate-500 hover:bg-slate-600 text-white border-transparent",
                            squared_off: "bg-red-600 hover:bg-red-700 text-white border-transparent",
                            closed: "bg-blue-600 hover:bg-blue-700 text-white border-transparent",
                          };
                          const onClick = a.action === "deployed" && canRedeploy ? () => initDeployConfig(plan) : () => handleDeploymentAction(plan.id, a.action);
                          return (
                            <Button
                              key={a.action}
                              size="sm"
                              variant="outline"
                              className={btnCls[a.action] ?? ""}
                              onClick={onClick}
                              disabled={deploymentMutation.isPending}
                              data-testid={`button-${a.action}-${plan.id}`}
                            >
                              <ActionIcon className="w-3 h-3 mr-1" />{a.label}
                            </Button>
                          );
                        })
                        }
                        <Button
                          size="sm"
                          variant="outline"
                          className="bg-emerald-700 hover:bg-emerald-800 text-white border-transparent"
                          onClick={() => setPnlSheetPlanId(plan.id)}
                          data-testid={`button-daily-pnl-${plan.id}`}
                        >
                          <BarChart3 className="w-3 h-3 mr-1" />P&L Log
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div>
                        <Label className="text-xs">Broker Configuration</Label>
                        <Select value={state.brokerConfigId} onValueChange={(v) => updateLocalState(plan.id, "brokerConfigId", v)} disabled={isDeployed}>
                          <SelectTrigger data-testid={`select-broker-${plan.id}`}><SelectValue placeholder="Select broker" /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">None</SelectItem>
                            {brokerConfigs.map((bc) => (
                              <SelectItem key={bc.id} value={bc.id}>{bc.name || bc.brokerName} {bc.ucc ? `(${bc.ucc})` : ""}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="flex items-center justify-between gap-4 flex-wrap">
                        <div className="flex gap-2">
                          <Button size="sm" onClick={() => handleLink(plan.id)} disabled={linkMutation.isPending} data-testid={`button-link-${plan.id}`}>
                            {linkMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : <Link2 className="w-3 h-3 mr-1" />}Link
                          </Button>
                          {plan.brokerConfigId && (
                            <Button variant="outline" size="sm" onClick={() => handleUnlink(plan.id)} disabled={linkMutation.isPending} data-testid={`button-unlink-${plan.id}`}>Unlink</Button>
                          )}
                        </div>
                      </div>
                    </>
                  )}

                  {(depStatus === "active" || depStatus === "paused" || depStatus === "deployed") && (
                    <div className="border border-border/30 rounded-lg px-3 py-2.5 space-y-2" data-testid={`container-capital-gating-${plan.id}`}>
                      <span className="font-semibold uppercase tracking-widest text-[10px] text-muted-foreground block">Capital Gating</span>
                      <div className="flex items-center gap-3 flex-wrap">
                        <div className="flex items-center gap-2">
                          <Label className="text-xs text-muted-foreground whitespace-nowrap">Rank</Label>
                          <Select
                            value={plan.rank != null ? String(plan.rank) : "unranked"}
                            onValueChange={(v) => rankResumeMutation.mutate({ id: plan.id, data: { rank: v === "unranked" ? null : Number(v) } })}
                            disabled={rankResumeMutation.isPending}
                          >
                            <SelectTrigger className="h-7 text-xs w-28" data-testid={`select-rank-${plan.id}`}>
                              <SelectValue placeholder="Unranked" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="unranked">Unranked</SelectItem>
                              {[1,2,3,4,5,6,7,8,9,10].map(r => (
                                <SelectItem key={r} value={String(r)}>{getBrokerInitial(linkedBroker?.brokerName)}{r}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch
                            checked={plan.autoResume !== false}
                            onCheckedChange={(v) => rankResumeMutation.mutate({ id: plan.id, data: { autoResume: v } })}
                            disabled={rankResumeMutation.isPending}
                            data-testid={`switch-auto-resume-${plan.id}`}
                          />
                          <Label className="text-xs cursor-pointer">Auto Resume</Label>
                        </div>
                      </div>
                    </div>
                  )}

                  {(depStatus === "active" || depStatus === "paused") && (
                    <div className="border border-border/30 rounded-lg overflow-hidden">
                      <button
                        className="flex items-center justify-between w-full px-3 py-2 text-xs hover:bg-muted/30 transition-colors"
                        onClick={() =>
                          setExpandedMultipliers((prev) => {
                            const next = new Set(prev);
                            next.has(plan.id) ? next.delete(plan.id) : next.add(plan.id);
                            return next;
                          })
                        }
                        data-testid={`button-toggle-multiplier-${plan.id}`}
                      >
                        <span className="font-semibold uppercase tracking-widest text-[10px] text-muted-foreground">
                          Lot Multiplier
                        </span>
                        <span className="flex items-center gap-2">
                          {!expandedMultipliers.has(plan.id) && (
                            <span className="text-[10px] text-muted-foreground/70 font-mono">{effectiveMultiplier}x</span>
                          )}
                          {expandedMultipliers.has(plan.id)
                            ? <ChevronUp className="w-3 h-3 text-muted-foreground" />
                            : <ChevronRight className="w-3 h-3 text-muted-foreground" />}
                        </span>
                      </button>
                      {expandedMultipliers.has(plan.id) && (
                        <div className="px-3 pb-3 pt-2 bg-muted/20">
                          <div className="flex gap-1.5 flex-wrap">
                            {[1, 2, 3, 4, 5].map((m) => (
                              <Button
                                key={m}
                                size="sm"
                                variant={effectiveMultiplier === m ? "default" : "outline"}
                                disabled={multiplierMutation.isPending}
                                onClick={() => multiplierMutation.mutate({ id: plan.id, lotMultiplier: m })}
                                data-testid={`button-live-multiplier-${m}x-${plan.id}`}
                              >
                                {m}x
                              </Button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {blockGroups.length > 0 && (
                    <div className="border-t border-border/40 pt-3" data-testid={`container-field-correlation-${plan.id}`}>
                      <button
                        className="flex items-center justify-between w-full text-xs text-muted-foreground hover:text-foreground transition-colors py-1"
                        onClick={() => setExpandedCorrelationMaps(prev => { const next = new Set(prev); next.has(plan.id) ? next.delete(plan.id) : next.add(plan.id); return next; })}
                        data-testid={`button-toggle-correlation-${plan.id}`}
                      >
                        <span>Field Correlation Map</span>
                        {isCorrelationExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                      </button>
                      {isCorrelationExpanded && (
                        <div className="overflow-x-auto mt-2">
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="border-b border-border/30">
                                <th className="text-left px-2 py-1 text-muted-foreground">Block</th>
                                <th className="text-left px-2 py-1 text-muted-foreground">Leg</th>
                                <th className="text-left px-2 py-1 text-muted-foreground">Strategy</th>
                                <th className="text-left px-2 py-1 text-muted-foreground">Broker API</th>
                              </tr>
                            </thead>
                            <tbody>
                              {blockGroups.map((group) =>
                                group.legs.map((leg, i) => {
                                  const params = buildBrokerOrderParams(leg, { exchange: parentConfig?.exchange, ticker: parentConfig?.ticker, productMode: group.productMode as "MIS" | "NRML", priceMode: group.priceMode });
                                  return (
                                    <tr key={`${group.label}-${i}`} className="border-b border-border/20">
                                      {i === 0 && <td className={`px-2 py-1.5 font-medium ${group.color}`} rowSpan={group.legs.length}>{group.label}</td>}
                                      <td className="px-2 py-1.5 font-mono">#{i + 1}</td>
                                      <td className="px-2 py-1.5">
                                        <div className="flex flex-wrap gap-1">
                                          <Badge variant="outline" className="text-xs">{leg.action}</Badge>
                                          <Badge variant="outline" className="text-xs">{leg.type}</Badge>
                                          <Badge variant="outline" className="text-xs">{leg.strike}</Badge>
                                          <Badge variant="outline" className="text-xs">{leg.orderType}</Badge>
                                        </div>
                                      </td>
                                      <td className="px-2 py-1.5">
                                        <div className="flex flex-wrap gap-1">
                                          <Badge variant="secondary" className="text-xs font-mono">tt={params.transaction_type}</Badge>
                                          <Badge variant="secondary" className="text-xs font-mono">pc={params.product}</Badge>
                                          {params.order_type && <Badge variant="secondary" className="text-xs font-mono">ot={params.order_type}</Badge>}
                                          <Badge variant="secondary" className="text-xs font-mono">es={params.exchange_segment}</Badge>
                                          <Badge variant="secondary" className="text-xs font-mono">qt={params.quantity}</Badge>
                                          {params.trading_symbol && <Badge variant="secondary" className="text-xs font-mono">ts={params.trading_symbol}</Badge>}
                                        </div>
                                      </td>
                                    </tr>
                                  );
                                })
                              )}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}

                  {(canDeploy || (canRedeploy && deployConfig[plan.id])) && (
                    <div className="mt-3 border-t border-border/50 pt-3 space-y-3">
                      {!deployConfig[plan.id] ? (
                        <Button
                          className="w-full"
                          variant="outline"
                          onClick={() => initDeployConfig(plan)}
                          data-testid={`button-configure-deploy-${plan.id}`}
                        >
                          <Settings className="w-4 h-4 mr-2" />
                          Configure & Deploy
                        </Button>
                      ) : (
                        <div className="space-y-3" data-testid={`container-deploy-config-${plan.id}`}>
                          <Label className="text-xs font-semibold block text-muted-foreground">{canRedeploy ? "Re-Deploy Configuration" : "Pre-Deploy Configuration"}</Label>

                          {canRedeploy && (
                            <div>
                              <Label className="text-xs mb-1.5 block text-muted-foreground">Broker</Label>
                              <Select
                                value={deployConfig[plan.id].brokerConfigId || ""}
                                onValueChange={(v) => setDeployConfig((prev) => ({
                                  ...prev,
                                  [plan.id]: { ...prev[plan.id], brokerConfigId: v },
                                }))}
                              >
                                <SelectTrigger data-testid={`select-redeploy-broker-${plan.id}`}>
                                  <SelectValue placeholder="Select broker" />
                                </SelectTrigger>
                                <SelectContent>
                                  {brokerConfigs.map((bc) => (
                                    <SelectItem key={bc.id} value={bc.id}>
                                      {bc.name || bc.brokerName} {bc.ucc ? `(${bc.ucc})` : ""}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          )}

                          <div>
                            <Label className="text-xs mb-1.5 block text-muted-foreground">Lot Multiplier</Label>
                            <div className="flex gap-1.5 flex-wrap">
                              {[1, 2, 3, 4, 5].map((m) => (
                                <Button
                                  key={m}
                                  size="sm"
                                  variant={deployConfig[plan.id].lotMultiplier === m ? "default" : "outline"}
                                  onClick={() => updateDeployMultiplier(plan.id, m)}
                                  data-testid={`button-multiplier-${m}x-${plan.id}`}
                                >
                                  {m}x
                                </Button>
                              ))}
                            </div>
                          </div>

                          <div className="grid grid-cols-2 gap-3">
                            <div>
                              <Label className="text-xs mb-1 block text-muted-foreground">
                                Stoploss MTM
                                {deployConfig[plan.id].baseStoploss > 0 && (
                                  <span className="ml-1 text-muted-foreground/60">(base: {deployConfig[plan.id].baseStoploss})</span>
                                )}
                              </Label>
                              <Input
                                type="number"
                                value={deployConfig[plan.id].stoploss}
                                onChange={(e) => setDeployConfig((prev) => ({
                                  ...prev,
                                  [plan.id]: { ...prev[plan.id], stoploss: parseFloat(e.target.value) || 0 },
                                }))}
                                data-testid={`input-deploy-stoploss-${plan.id}`}
                              />
                            </div>
                            <div>
                              <Label className="text-xs mb-1 block text-muted-foreground">
                                Profit Target MTM
                                {deployConfig[plan.id].baseProfitTarget > 0 && (
                                  <span className="ml-1 text-muted-foreground/60">(base: {deployConfig[plan.id].baseProfitTarget})</span>
                                )}
                              </Label>
                              <Input
                                type="number"
                                value={deployConfig[plan.id].profitTarget}
                                onChange={(e) => setDeployConfig((prev) => ({
                                  ...prev,
                                  [plan.id]: { ...prev[plan.id], profitTarget: parseFloat(e.target.value) || 0 },
                                }))}
                                data-testid={`input-deploy-profit-target-${plan.id}`}
                              />
                            </div>
                          </div>

                          <div className="bg-card border border-border rounded-md p-2">
                            <div className="flex items-center justify-between gap-2 text-xs flex-wrap">
                              {canRedeploy && deployConfig[plan.id].brokerConfigId && (
                                <span className="text-muted-foreground">Broker: <span className="font-mono font-semibold text-foreground">{(() => { const bc = brokerConfigs.find((b) => b.id === deployConfig[plan.id].brokerConfigId); return bc ? (bc.name || bc.brokerName) : "—"; })()}</span></span>
                              )}
                              <span className="text-muted-foreground">Multiplier: <span className="font-mono font-semibold text-foreground">{deployConfig[plan.id].lotMultiplier}x</span></span>
                              {deployConfig[plan.id].stoploss > 0 && <span className="text-muted-foreground">SL: <span className="font-mono font-semibold text-red-400">{deployConfig[plan.id].stoploss}</span></span>}
                              {deployConfig[plan.id].profitTarget > 0 && <span className="text-muted-foreground">Target: <span className="font-mono font-semibold text-emerald-400">{deployConfig[plan.id].profitTarget}</span></span>}
                              {deployConfig[plan.id].tslEnabled && deployConfig[plan.id].tslActivateAt > 0 && (
                                <span className="text-muted-foreground">TSL: <span className="font-mono font-semibold text-blue-400">{deployConfig[plan.id].tslActivateAt} act{deployConfig[plan.id].tslLockProfitAt > 0 ? ` · ${deployConfig[plan.id].tslLockProfitAt} lock` : ""}</span></span>
                              )}
                            </div>
                          </div>

                          <div className="flex gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => setDeployConfig((prev) => {
                                const next = { ...prev };
                                delete next[plan.id];
                                return next;
                              })}
                              data-testid={`button-cancel-deploy-config-${plan.id}`}
                            >
                              <X className="w-3 h-3 mr-1" />
                              Cancel
                            </Button>
                            <Button
                              className="flex-1"
                              onClick={() => handleDeploymentAction(plan.id, "deployed")}
                              disabled={deploymentMutation.isPending || (canRedeploy && !deployConfig[plan.id]?.brokerConfigId)}
                              data-testid={`button-deploy-${plan.id}`}
                            >
                              {deploymentMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Rocket className="w-4 h-4 mr-2" />}
                              {canRedeploy ? "Re-Deploy Strategy" : "Deploy Strategy"}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}


                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={!!confirmAction} onOpenChange={() => { setConfirmAction(null); setExternalSquareOffConfirmed(false); }}>
        <DialogContent aria-describedby="deployment-confirm-desc">
          <DialogHeader>
            <DialogTitle>Confirm Action</DialogTitle>
            <DialogDescription id="deployment-confirm-desc">Confirm the strategy deployment action below.</DialogDescription>
          </DialogHeader>
          {confirmAction && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {confirmAction.action === "deployed" && "Are you sure you want to deploy this strategy? Once deployed, the broker linking and trade parameters will be locked."}
                {confirmAction.action === "active" && "Are you sure you want to activate this strategy? It will begin executing trades based on incoming signals."}
                {confirmAction.action === "paused" && "Are you sure you want to pause this strategy? Open positions will remain, but no new trades will be executed."}
                {confirmAction.action === "squared_off" && "Are you sure you want to square off? This will close all open positions for this strategy."}
                {confirmAction.action === "closed" && "Closing this strategy marks its open, failed, and unresolved local trade records as closed. This does not verify the broker position or send an order. You can archive or re-deploy the strategy later."}
                {confirmAction.action === "archived" && "Are you sure you want to archive this strategy? Your P&L history will be preserved. You can re-deploy it later to use updated features."}
              </p>
              {confirmAction.action === "closed" && (
                <label className="flex items-start gap-3 rounded-md border border-destructive/40 p-3 text-sm">
                  <input
                    type="checkbox"
                    checked={externalSquareOffConfirmed}
                    onChange={(event) => setExternalSquareOffConfirmed(event.target.checked)}
                    className="mt-1"
                    data-testid="checkbox-confirm-external-square-off"
                  />
                  <span>
                    I already squared off all positions for this strategy in the broker. Mark the remaining AlgoApp trade records closed without contacting the broker.
                  </span>
                </label>
              )}
              <div className="flex gap-2 justify-end">
                <Button variant="outline" onClick={() => setConfirmAction(null)} data-testid="button-cancel-deployment">
                  Cancel
                </Button>
                <Button
                  variant={confirmAction.action === "squared_off" || confirmAction.action === "closed" ? "destructive" : "default"}
                  onClick={executeDeploymentAction}
                  disabled={deploymentMutation.isPending || (confirmAction.action === "closed" && !externalSquareOffConfirmed)}
                  data-testid="button-confirm-deployment"
                >
                  {deploymentMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  Confirm
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {pnlSheetPlanId && (() => {
        const selectedPlan = plans.find((p) => p.id === pnlSheetPlanId);
        if (!selectedPlan) return null;
        return (
          <DailyPnlLogSheet
            plan={selectedPlan}
            isOpen={!!pnlSheetPlanId}
            onOpenChange={(open) => { if (!open) setPnlSheetPlanId(null); }}
            profileOwnerUserId={brokerConfigs.find((broker) => broker.id === selectedPlan.brokerConfigId)?.ownerUserId}
            profileName={brokerConfigs.find((broker) => broker.id === selectedPlan.brokerConfigId)?.name}
            canViewRecovery={Boolean(
              selectedPlan.brokerConfigId
              && (isSuperAdmin
                || (user as any)?.role === "team_member"
                || brokerConfigs.find((broker) => broker.id === selectedPlan.brokerConfigId)?.ownerUserId === user?.id),
            )}
            currentUserId={user?.id}
          />
        );
      })()}
    </div>
  );
}
