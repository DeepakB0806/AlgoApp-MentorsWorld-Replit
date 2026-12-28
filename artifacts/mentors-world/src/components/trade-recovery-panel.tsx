import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { StrategyPlan, StrategyTrade } from "@shared/schema";
import { apiRequest } from "@/lib/queryClient";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Link } from "wouter";
import { UnresolvedTimeoutDisplay, type UnresolvedTimeoutInfo } from "@/components/unresolved-timeout-display";

export interface DashboardOrderAttempt {
  id: string;
  tradeId: string | null;
  basketId: string;
  basketRef: string | null;
  platformOrderRef: string;
  brokerOrderId: string | null;
  brokerOrderStatus: string | null;
  submissionState: string;
  purpose: string;
  attemptSequence: number;
  blockCode: string;
  optionType: string;
  strikeKey: string;
  side: string;
  createdAt: string;
}

export interface DashboardReconciliationEvent {
  id: string;
  tradeId: string | null;
  triggerSource?: string;
  resolution: string;
  reasonCode: string;
  manualEvidenceSource: string | null;
  manualEvidenceSummary: string | null;
  verifiedAt: string;
  notificationStatus: string;
  notificationError?: string | null;
  netPositionQuantity?: string | null;
  matchingWorkingOrderCount?: number | null;
  orderReportStatus?: string | null;
  positionReportStatus?: string | null;
  retryAttempt?: number;
}

export interface DashboardExitRetryPolicy {
  maxRetries: number | null;
  intervalMs: number | null;
}

function displayTradeStatus(status: string): string {
  if (["open", "partially_closed", "close_failed"].includes(status)) return "Resolved — In Trade";
  if (["broker_flat", "rejected_order", "cancelled"].includes(status)) return "Resolved — Ready";
  if (status === "auto_resolved_timeout") return "Auto-resolved by timeout — broker state unverified";
  if (["unresolved", "pending_basket"].includes(status)) return "Unresolved";
  return status.replaceAll("_", " ");
}

export function TradeRecoveryPanel({
  plan,
  trades,
  orderAttempts,
  reconciliationEvents,
  unresolvedTimeoutsByTradeId,
  brokerConfigId,
  canManuallyRecover,
  exitRetryPolicy,
  onUpdated,
}: {
  plan: StrategyPlan;
  trades: StrategyTrade[];
  orderAttempts: DashboardOrderAttempt[];
  reconciliationEvents: DashboardReconciliationEvent[];
  unresolvedTimeoutsByTradeId: Record<string, UnresolvedTimeoutInfo>;
  brokerConfigId: string;
  canManuallyRecover: boolean;
  exitRetryPolicy: DashboardExitRetryPolicy | null;
  onUpdated: () => void;
}) {
  const [reviewTrade, setReviewTrade] = useState<StrategyTrade | null>(null);
  const [outcome, setOutcome] = useState("unresolved");
  const [observedAt, setObservedAt] = useState(() => new Date().toISOString().slice(0, 16));
  const [evidenceSource, setEvidenceSource] = useState("");
  const [evidenceSummary, setEvidenceSummary] = useState("");
  const [brokerOrderId, setBrokerOrderId] = useState("");
  const [brokerOrderStatus, setBrokerOrderStatus] = useState("");
  const [quantity, setQuantity] = useState("0");
  const [averagePrice, setAveragePrice] = useState("");
  const [workingOrderCount, setWorkingOrderCount] = useState("0");
  const unresolvedTrades = trades.filter((trade) => ["unresolved", "pending_basket"].includes(trade.status));
  const timedOutTrades = trades.filter((trade) => trade.status === "auto_resolved_timeout");
  const attemptsFor = (trade: StrategyTrade) => orderAttempts
    .filter((attempt) => attempt.tradeId === trade.id || (!!trade.orderId && attempt.brokerOrderId === trade.orderId))
    .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());
  const isExitReview = reviewTrade
    ? ["SE", "SO"].includes(attemptsFor(reviewTrade)[0]?.purpose ?? "") || Boolean(reviewTrade.exitAction)
    : false;
  const latestEventFor = (trade: StrategyTrade) => reconciliationEvents.find((event) =>
    event.tradeId === trade.id && event.triggerSource !== "timeout_warning");
  const latestTimeoutWarningFor = (trade: StrategyTrade) => reconciliationEvents.find((event) =>
    event.tradeId === trade.id && event.triggerSource === "timeout_warning");
  const exitAttemptsFor = (trade: StrategyTrade) => attemptsFor(trade)
    .filter((attempt) => ["SE", "SO"].includes(attempt.purpose));

  const recheckMutation = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("POST", "/api/dashboard/trade-reconciliation/recheck", { brokerConfigId, planId: plan.id });
      return response.json();
    },
    onSuccess: (result: any) => {
      const checked = Number(result.checked ?? 0);
      const resolved = Number(result.resolved ?? 0);
      const unresolved = Number(result.unresolved ?? 0);
      const timedOut = Number(result.timedOut ?? 0);
      if (result.skippedReason) {
        toast.error(`Broker check did not run: ${result.skippedReason}`);
      } else if (checked === 0) {
        toast.info("No unresolved trade remained eligible for a broker check.");
      } else if (unresolved > 0) {
        toast.error(`Broker check finished: ${unresolved} trade record(s) remain unresolved.`);
      } else {
        const summary = timedOut > 0
          ? `${timedOut} timed out with broker state unverified`
          : `${resolved} resolved from broker reports`;
        toast.success(`Broker check finished: ${checked} checked; ${summary}.`);
      }
      onUpdated();
    },
    onError: (error: any) => toast.error(error.message || "Broker recheck failed."),
  });

  const manualReviewMutation = useMutation({
    mutationFn: async () => {
      if (!reviewTrade) throw new Error("Select an unresolved trade.");
      const attempt = attemptsFor(reviewTrade)[0];
      const response = await apiRequest("POST", "/api/dashboard/trade-reconciliation/manual-review", {
        brokerConfigId,
        planId: plan.id,
        tradeId: reviewTrade.id,
        outcome,
        observedAt: new Date(observedAt).toISOString(),
        evidenceSource,
        evidenceSummary,
        brokerOrderId: brokerOrderId || attempt?.brokerOrderId || reviewTrade.orderId || null,
        tradingSymbol: reviewTrade.tradingSymbol,
        exchange: reviewTrade.exchange,
        productType: reviewTrade.productType || "",
        quantity: Number(quantity),
        averagePrice: averagePrice.trim() ? Number(averagePrice) : null,
        brokerOrderStatus: brokerOrderStatus || null,
        matchingWorkingOrderCount: Number(workingOrderCount),
      });
      return response.json();
    },
    onSuccess: (result: { exitRetryQueued?: boolean }) => {
      toast.success(result.exitRetryQueued
        ? "Manual evidence was saved; a fresh broker check passed and the existing exit retry resumed."
        : "Manual evidence was recorded. It is labeled as user-submitted, not a live broker response.");
      setReviewTrade(null);
      onUpdated();
    },
    onError: (error: any) => toast.error(error.message || "Manual review could not be saved."),
  });

  const openManualReview = (trade: StrategyTrade) => {
    const attempt = attemptsFor(trade)[0];
    setReviewTrade(trade);
    setOutcome("unresolved");
    setObservedAt(new Date().toISOString().slice(0, 16));
    setEvidenceSource("");
    setEvidenceSummary("");
    setBrokerOrderId(attempt?.brokerOrderId || trade.orderId || "");
    setBrokerOrderStatus("");
    const quantity = Math.abs(trade.quantity || trade.requestedQuantity || 0);
    setQuantity(String(trade.action === "SELL" ? -quantity : quantity));
    setAveragePrice(trade.price && trade.price > 0 ? String(trade.price) : "");
    setWorkingOrderCount("0");
  };

  return (
    <div className="mt-4 space-y-3 border-t border-border/60 pt-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h4 className="text-sm font-semibold">Strategy order references</h4>
          <p className="text-xs text-muted-foreground">AlgoApp references identify strategy orders; broker Order IDs remain separate.</p>
        </div>
        {canManuallyRecover && (
          <Button variant="outline" size="sm" disabled={recheckMutation.isPending} onClick={() => recheckMutation.mutate()}>
            <RefreshCw className={`mr-2 h-3.5 w-3.5 ${recheckMutation.isPending ? "animate-spin" : ""}`} />
            Recheck broker reports
          </Button>
        )}
      </div>

      {unresolvedTrades.map((trade) => {
        const event = latestEventFor(trade);
        const timeoutWarning = latestTimeoutWarningFor(trade);
        return (
          <Alert key={trade.id} variant="destructive" data-testid={`alert-unresolved-${trade.id}`}>
            <AlertDescription className="flex flex-col gap-2">
              <span>
                Outcome unresolved for <strong>{trade.tradingSymbol}</strong>. Do not resubmit the entry. Check Live Trades, Dashboard POS for this profile, and the broker Order Book and Trade Book.
                {event?.reasonCode ? ` Latest check: ${event.reasonCode.replaceAll("_", " ")}.` : ""}
              </span>
              <UnresolvedTimeoutDisplay
                tradeId={trade.id}
                timeout={unresolvedTimeoutsByTradeId[trade.id]}
              />
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-medium">
                <Link className="underline underline-offset-2" href={`/dashboard?brokerConfigId=${encodeURIComponent(brokerConfigId)}`}>
                  Open this profile in Dashboard POS
                </Link>
                <Link className="underline underline-offset-2" href={`/broker-api?processFlowPlanId=${encodeURIComponent(plan.id)}&brokerConfigId=${encodeURIComponent(brokerConfigId)}`}>
                  Open this strategy in Process Flow
                </Link>
              </div>
              {event && (
                <span className="text-xs">
                  Last profile check: {new Date(event.verifiedAt).toLocaleString()} · POS quantity: {event.netPositionQuantity ?? "not available"} · working orders: {event.matchingWorkingOrderCount ?? "not available"} · Order Book: {event.orderReportStatus ?? "not available"} · Positions report: {event.positionReportStatus ?? "not available"}
                </span>
              )}
              <span className="text-xs">
                Exit order attempts: {exitAttemptsFor(trade).length > 0
                  ? exitAttemptsFor(trade).map((attempt) => `${attempt.purpose} #${attempt.attemptSequence}`).join(", ")
                  : "none"}
                {" · "}configured cap: {exitRetryPolicy?.maxRetries === null || exitRetryPolicy?.maxRetries === undefined
                  ? "unavailable"
                  : exitRetryPolicy.maxRetries === 0
                    ? "unlimited"
                    : exitRetryPolicy.maxRetries}
                {" · "}retry delay: {exitRetryPolicy?.intervalMs === null || exitRetryPolicy?.intervalMs === undefined
                  ? "unavailable"
                  : `${exitRetryPolicy.intervalMs} ms`}
              </span>
              <span className={`text-xs font-medium ${event?.notificationStatus === "failed" ? "text-destructive" : ""}`}>
                Owner alert email: {event?.notificationStatus || "status unavailable"}
                {event?.notificationError ? `: ${event.notificationError}` : ""}
              </span>
              {timeoutWarning && (
                <span
                  data-testid={`status-timeout-warning-email-${trade.id}`}
                  className={`text-xs font-medium ${timeoutWarning.notificationStatus === "failed" ? "text-destructive" : ""}`}
                >
                  One-hour timeout reminder email: {timeoutWarning.notificationStatus}
                  {timeoutWarning.notificationError ? `: ${timeoutWarning.notificationError}` : ""}
                </span>
              )}
              {event?.notificationStatus === "failed" && !event.notificationError && (
                <span className="text-xs text-destructive">
                  Check the alert in this Dashboard.
                </span>
              )}
              {canManuallyRecover && (
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" size="sm" onClick={() => openManualReview(trade)}>Record manual review</Button>
                </div>
              )}
              {event?.manualEvidenceSource && (
                <span className="text-xs">Last evidence: user-submitted from {event.manualEvidenceSource}; not a live API result.</span>
              )}
            </AlertDescription>
          </Alert>
        );
      })}

      {timedOutTrades.map((trade) => {
        const event = latestEventFor(trade);
        const timeoutWarning = latestTimeoutWarningFor(trade);
        const attempt = attemptsFor(trade)[0];
        return (
          <Alert key={trade.id} data-testid={`alert-auto-resolved-timeout-${trade.id}`} className="border-orange-500/50 bg-orange-500/5">
            <AlertDescription className="flex flex-col gap-2">
              <span>
                <strong>Auto-resolved by timeout — broker state unverified.</strong> The unresolved entry hold for <strong>{trade.tradingSymbol}</strong> was released, so future entries may proceed if the plan is active and ordinary platform gates pass. This does not confirm the broker is flat; real exposure may still remain. Automated reconciliation stopped for this episode, and no order was sent, cancelled, or replayed.
              </span>
              <span className="text-xs">
                Platform order reference: {attempt?.platformOrderRef || "not recorded"} · Broker Order ID: {attempt?.brokerOrderId || trade.orderId || "not received"} · Timed out: {event ? new Date(event.verifiedAt).toLocaleString() : "event details unavailable"}
              </span>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-medium">
                <Link className="underline underline-offset-2" href={`/dashboard?brokerConfigId=${encodeURIComponent(brokerConfigId)}`}>
                  Review this profile in Dashboard POS
                </Link>
                <Link className="underline underline-offset-2" href={`/broker-api?processFlowPlanId=${encodeURIComponent(plan.id)}&brokerConfigId=${encodeURIComponent(brokerConfigId)}`}>
                  Review this strategy in Process Flow
                </Link>
              </div>
              <span className={`text-xs font-medium ${event?.notificationStatus === "failed" ? "text-destructive" : ""}`}>
                Owner alert email: {event?.notificationStatus || "status unavailable"}
                {event?.notificationError ? `: ${event.notificationError}` : ""}
              </span>
              {timeoutWarning && (
                <span
                  data-testid={`status-timeout-warning-email-${trade.id}`}
                  className={`text-xs font-medium ${timeoutWarning.notificationStatus === "failed" ? "text-destructive" : ""}`}
                >
                  One-hour timeout reminder email: {timeoutWarning.notificationStatus}
                  {timeoutWarning.notificationError ? `: ${timeoutWarning.notificationError}` : ""}
                </span>
              )}
              {event?.notificationStatus === "failed" && !event.notificationError && (
                <span className="text-xs text-destructive">
                  Check the alert in this Dashboard.
                </span>
              )}
            </AlertDescription>
          </Alert>
        );
      })}

      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Instrument</TableHead>
              <TableHead>Basket Ref / Order Ref</TableHead>
              <TableHead>Block / contract</TableHead>
              <TableHead>Action / sequence</TableHead>
              <TableHead>Broker Order ID</TableHead>
              <TableHead>Broker status</TableHead>
              <TableHead>Strategy status</TableHead>
              <TableHead>Last check</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {trades.map((trade) => {
              const attempts = attemptsFor(trade);
              const event = latestEventFor(trade);
              if (attempts.length === 0) {
                return (
                  <TableRow key={trade.id}>
                    <TableCell className="font-mono text-xs">{trade.tradingSymbol}</TableCell>
                    <TableCell className="text-muted-foreground">Not recorded</TableCell>
                    <TableCell className="text-muted-foreground">—</TableCell>
                    <TableCell className="text-muted-foreground">—</TableCell>
                    <TableCell className="font-mono text-xs">{trade.orderId || "—"}</TableCell>
                    <TableCell>—</TableCell>
                    <TableCell><Badge variant={trade.status === "unresolved" || trade.status === "pending_basket" || trade.status === "auto_resolved_timeout" ? "destructive" : trade.status === "closed" || trade.status === "broker_flat" ? "secondary" : "outline"}>{displayTradeStatus(trade.status)}</Badge></TableCell>
                    <TableCell className="text-xs">{event ? new Date(event.verifiedAt).toLocaleString() : "Not checked"}</TableCell>
                  </TableRow>
                );
              }
              return attempts.map((attempt) => (
                <TableRow key={attempt.id}>
                  <TableCell className="font-mono text-xs">{trade.tradingSymbol}</TableCell>
                  <TableCell className="max-w-56">
                    <div className="space-y-1">
                      <code className="block text-xs break-all">{attempt.basketRef || "Basket ref unavailable"}</code>
                      <code className="block text-xs break-all">{attempt.platformOrderRef}</code>
                    </div>
                  </TableCell>
                  <TableCell className="text-xs">{attempt.blockCode} · {attempt.optionType} · {attempt.strikeKey}</TableCell>
                  <TableCell className="text-xs">{attempt.purpose} · #{attempt.attemptSequence} · {attempt.side}</TableCell>
                  <TableCell className="font-mono text-xs">{attempt.brokerOrderId || trade.orderId || "—"}</TableCell>
                  <TableCell className="text-xs">{attempt.brokerOrderStatus || attempt.submissionState}</TableCell>
                  <TableCell><Badge variant={trade.status === "unresolved" || trade.status === "pending_basket" || trade.status === "auto_resolved_timeout" ? "destructive" : trade.status === "closed" || trade.status === "broker_flat" ? "secondary" : "outline"}>{displayTradeStatus(trade.status)}</Badge></TableCell>
                  <TableCell className="text-xs">{event ? new Date(event.verifiedAt).toLocaleString() : "Not checked"}</TableCell>
                </TableRow>
              ));
            })}
            {trades.length === 0 && orderAttempts.map((attempt) => (
              <TableRow key={attempt.id}>
                <TableCell>Awaiting trade row</TableCell>
                <TableCell className="max-w-56">
                  <code className="block text-xs break-all">{attempt.basketRef || "Basket ref unavailable"}</code>
                  <code className="block text-xs break-all">{attempt.platformOrderRef}</code>
                </TableCell>
                <TableCell className="text-xs">{attempt.blockCode} · {attempt.optionType} · {attempt.strikeKey}</TableCell>
                <TableCell className="text-xs">{attempt.purpose} · #{attempt.attemptSequence} · {attempt.side}</TableCell>
                <TableCell className="font-mono text-xs">{attempt.brokerOrderId || "—"}</TableCell>
                <TableCell className="text-xs">{attempt.brokerOrderStatus || attempt.submissionState}</TableCell>
                <TableCell>—</TableCell>
                <TableCell>—</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <Dialog open={!!reviewTrade} onOpenChange={(open) => !open && setReviewTrade(null)}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Record a manual broker review</DialogTitle>
            <DialogDescription>
              Enter what you checked in this profile’s Order Book, Trade Book, and Positions within the currently configured evidence freshness window in Trade Execution (default 60 seconds). Older evidence cannot resolve the trade. For a rejected exit, enter the signed remaining position and confirm no matching order is working. This is stored as user-submitted evidence, not a live API result. If an earlier EXIT exists, the server runs a fresh broker check and resumes the normal retry path only if exposure remains and no order is working.
            </DialogDescription>
          </DialogHeader>
          {reviewTrade && (
            <div className="space-y-3">
              <p className="rounded-md border p-3 text-sm">
                <strong>{plan.name}</strong> · {reviewTrade.tradingSymbol} · {reviewTrade.exchange} · {reviewTrade.productType || "product unknown"}
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-sm">
                  <span>Evidence outcome</span>
                  <Select value={outcome} onValueChange={setOutcome}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="confirmed_open">Confirmed open</SelectItem>
                      <SelectItem value="broker_flat">Broker flat</SelectItem>
                      <SelectItem value="confirmed_rejected">Confirmed rejected</SelectItem>
                      <SelectItem value="confirmed_cancelled">Confirmed cancelled</SelectItem>
                      <SelectItem value="unresolved">Still unresolved</SelectItem>
                    </SelectContent>
                  </Select>
                </label>
                <label className="space-y-1 text-sm"><span>Checked at</span><Input type="datetime-local" value={observedAt} onChange={(event) => setObservedAt(event.target.value)} /></label>
                <label className="space-y-1 text-sm"><span>Evidence source</span><Input value={evidenceSource} onChange={(event) => setEvidenceSource(event.target.value)} placeholder="Kotak Order Book, Trade Book, Positions" /></label>
                <label className="space-y-1 text-sm"><span>Broker Order ID</span><Input value={brokerOrderId} onChange={(event) => setBrokerOrderId(event.target.value)} /></label>
                <label className="space-y-1 text-sm"><span>Broker order status</span><Input value={brokerOrderStatus} onChange={(event) => setBrokerOrderStatus(event.target.value)} placeholder="COMPLETE / REJECTED / CANCELLED" /></label>
                <label className="space-y-1 text-sm"><span>Position quantity</span><Input type="number" value={quantity} onChange={(event) => setQuantity(event.target.value)} /></label>
                {outcome === "confirmed_open" && (
                  <label className="space-y-1 text-sm"><span>Average fill price</span><Input type="number" min="0.01" step="0.05" value={averagePrice} onChange={(event) => setAveragePrice(event.target.value)} /></label>
                )}
                {(outcome === "broker_flat" || (isExitReview && ["confirmed_rejected", "confirmed_cancelled"].includes(outcome))) && (
                  <label className="space-y-1 text-sm"><span>Matching working orders</span><Input type="number" min="0" value={workingOrderCount} onChange={(event) => setWorkingOrderCount(event.target.value)} /></label>
                )}
              </div>
              <label className="block space-y-1 text-sm">
                <span>Evidence summary</span>
                <Textarea value={evidenceSummary} onChange={(event) => setEvidenceSummary(event.target.value)} rows={4} placeholder="Record the exact report rows, contract, product, quantity, order status, and what you verified." />
              </label>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setReviewTrade(null)}>Cancel</Button>
            <Button disabled={manualReviewMutation.isPending} onClick={() => manualReviewMutation.mutate()}>Save manual evidence</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
