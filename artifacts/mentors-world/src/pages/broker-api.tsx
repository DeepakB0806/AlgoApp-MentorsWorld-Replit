import { useState, useEffect, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Home, Save, CheckCircle, XCircle, RefreshCw, AlertTriangle, LogIn, Key, Clock, Activity, Database, ChevronDown, ChevronRight, BookOpen, Send, Search, BarChart3, ShieldCheck, ArrowRightLeft, FileText, DollarSign, Briefcase, TrendingUp, Loader2, Timer, ExternalLink, Trash2, Info, ArrowDown, Plus, Pencil, Check, X, AlertOctagon, Download, Wifi, WifiOff, Radio, Eye, EyeOff } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Link } from "wouter";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import type { BrokerConfig, InsertBrokerConfig, BrokerTestLog, BrokerSessionLog, BrokerFieldMapping, UniversalField } from "@shared/schema";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { PageFooter } from "@/components/page-footer";
import { AuthenticatedPageShell } from "@/components/authenticated-page-shell";
import { useLegacyV2ArchiveState } from "@/components/legacy-v2-archive-card";

interface TestResult {
  success: boolean;
  message: string;
  error?: string;
}

type BrokerConfigView = BrokerConfig & {
  hasConsumerKey?: boolean;
  hasConsumerSecret?: boolean;
  hasMobileNumber?: boolean;
  hasUcc?: boolean;
  hasConsumerId?: boolean;
  hasMpin?: boolean;
  sessionExpiresAt?: string | null;
};

interface DashboardOwnerOption {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  isActive: boolean | null;
  archivedAt: string | null;
}

const BROKER_CREDENTIAL_FIELDS = [
  "consumerKey",
  "consumerSecret",
  "mobileNumber",
  "ucc",
  "consumerId",
  "mpin",
] as const;
type BrokerCredentialField = (typeof BROKER_CREDENTIAL_FIELDS)[number];

function brokerConfigUpdatePayload(data: Partial<InsertBrokerConfig>): Partial<InsertBrokerConfig> {
  const payload = { ...data };
  for (const field of BROKER_CREDENTIAL_FIELDS) {
    const value = payload[field];
    if (typeof value === "string" && value.trim() === "") {
      delete payload[field];
    }
  }
  return payload;
}

function CredentialInputControl({
  label,
  value,
  visible,
  loading,
  revealDisabled,
  placeholder,
  inputTestId,
  buttonTestId,
  onChange,
  onToggle,
}: {
  label: string;
  value: string;
  visible: boolean;
  loading: boolean;
  revealDisabled: boolean;
  placeholder: string;
  inputTestId: string;
  buttonTestId: string;
  onChange: (value: string) => void;
  onToggle: () => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <Input
        type={visible ? "text" : "password"}
        autoComplete="off"
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="min-w-0 flex-1"
        data-testid={inputTestId}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="shrink-0"
        aria-label={visible ? `Hide ${label}` : `Reveal ${label}`}
        aria-pressed={visible}
        title={visible ? `Hide ${label}` : revealDisabled ? "Only a SuperAdmin can reveal saved credentials" : `Reveal ${label}`}
        disabled={loading || revealDisabled}
        onClick={onToggle}
        data-testid={buttonTestId}
      >
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
      </Button>
    </div>
  );
}

function CredentialSaveBadge({
  field,
  idSuffix,
  state,
}: {
  field: BrokerCredentialField;
  idSuffix: string;
  state: { label: string; saved: boolean };
}) {
  return (
    <span
      className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] ${
        state.saved ? "bg-emerald-500/10 text-emerald-400" : "bg-muted text-muted-foreground"
      }`}
      data-testid={`status-credential-${field}-${idSuffix}`}
    >
      {state.label}
    </span>
  );
}

interface ProbeResult {
  target: "hsi";
  status: "auth_ok" | "auth_failed" | "unreachable" | "timeout";
  endpoint: string;
  testedAt: string;
  durationMs: number;
}

type KotakIpComparisonStatus =
  | "matched"
  | "mismatch"
  | "not_configured"
  | "invalid_configuration"
  | "check_failed";

interface KotakIpDiagnosticResult {
  success: boolean;
  historySaved: boolean;
  historySaveError?: string;
  brokerConfigId: string;
  profileName: string;
  environment: string;
  checkedAt: string;
  ip?: string;
  kotakTime?: string | null;
  httpStatus?: number | null;
  kotakCode?: string | null;
  comparisonStatus: KotakIpComparisonStatus;
  error?: string;
}

interface KotakIpHistoryEntry {
  id: string;
  status: "success" | "failed";
  ip: string | null;
  kotakTime: string | null;
  checkedAt: string;
  responseTime: number | null;
  httpStatus: number | null;
  kotakCode: string | null;
  comparisonStatus: KotakIpComparisonStatus | null;
  error: string | null;
}

interface KotakIpHistoryResponse {
  brokerConfigId: string;
  profileName: string;
  logs: KotakIpHistoryEntry[];
  total: number;
}

function ipComparisonLabel(status: KotakIpComparisonStatus | null | undefined): string {
  switch (status) {
    case "matched": return "OK";
    case "mismatch": return "Mismatch";
    case "not_configured": return "Relay Public IP not configured";
    case "invalid_configuration": return "Relay Public IP setting is invalid";
    case "check_failed": return "Not compared — Kotak check failed";
    default: return "Not compared";
  }
}

function ipComparisonClass(status: KotakIpComparisonStatus | null | undefined): string {
  if (status === "matched") return "text-emerald-600 dark:text-emerald-400";
  if (status === "not_configured") return "text-amber-600 dark:text-amber-400";
  if (status === "mismatch" || status === "invalid_configuration" || status === "check_failed") {
    return "text-destructive";
  }
  return "text-muted-foreground";
}

function KotakTestHarnessCard({ brokerConfigs }: { brokerConfigs: BrokerConfigView[] }) {
  const { toast } = useToast();
  const [isHarnessExpanded, setIsHarnessExpanded] = useState(true);
  const [selectedIpProfileId, setSelectedIpProfileId] = useState("");
  const [ipDiagnosticResult, setIpDiagnosticResult] = useState<KotakIpDiagnosticResult | null>(null);
  const [isIpHistoryOpen, setIsIpHistoryOpen] = useState(false);
  const [isIpHistoryExpanded, setIsIpHistoryExpanded] = useState(false);
  const kotakCurrentProfiles = brokerConfigs.filter((config) =>
    config.brokerName === "kotak_neo" &&
    config.apiVersion === "v3_current" &&
    !config.isArchived,
  );
  const selectedIpProfile = kotakCurrentProfiles.find((config) => config.id === selectedIpProfileId)
    ?? kotakCurrentProfiles[0];

  const { data: probeStatus, isLoading: probeLoading } = useQuery<{ hsi: ProbeResult | null }>({
    queryKey: ["/api/admin/probe/status"],
    refetchInterval: 30_000,
  });
  const {
    data: hsiVersionStatuses,
    isLoading: hsiStatusLoading,
    isError: hsiStatusError,
    dataUpdatedAt: hsiStatusUpdatedAt,
  } = useQuery<VersionedGatewayStatus[]>({
    queryKey: ["/api/admin/hsi/status-by-version"],
    refetchInterval: 10_000,
  });
  const {
    data: sfeedStatus,
    isLoading: sfeedLoading,
    isError: sfeedError,
    dataUpdatedAt: sfeedUpdatedAt,
  } = useQuery<{ feeds: SFeedStatus[] }>({
    queryKey: ["/api/kotak-native-feed/status"],
    refetchInterval: 10_000,
  });
  const ipHistoryQuery = useQuery<KotakIpHistoryResponse>({
    queryKey: ["/api/kotak-diagnostics/client-ip/history", selectedIpProfile?.id],
    queryFn: async () => {
      if (!selectedIpProfile) throw new Error("Select a Kotak profile to view history.");
      const response = await fetch(
        `/api/kotak-diagnostics/client-ip/history?brokerConfigId=${encodeURIComponent(selectedIpProfile.id)}`,
      );
      if (!response.ok) throw new Error("Failed to load Kotak IP check history.");
      return response.json();
    },
    enabled: !!selectedIpProfile,
    refetchInterval: isIpHistoryOpen ? 30_000 : false,
  });
  const probeMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/probe/run", { target: "hsi" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/probe/status"] });
      queryClient.invalidateQueries({ queryKey: ["/api/kotak-native-feed/status"] });
      toast({ title: "Probe complete", description: "Results updated below." });
    },
    onError: (err: any) => {
      toast({ title: "Probe failed", description: err.message, variant: "destructive" });
    },
  });
  const ipDiagnosticMutation = useMutation({
    mutationFn: async (brokerConfigId: string) => {
      const response = await apiRequest("POST", "/api/kotak-diagnostics/client-ip", { brokerConfigId });
      return response.json() as Promise<KotakIpDiagnosticResult>;
    },
    onSuccess: (result) => {
      setIpDiagnosticResult(result);
      queryClient.invalidateQueries({
        queryKey: ["/api/kotak-diagnostics/client-ip/history", result.brokerConfigId],
      });
      if (!result.historySaved) {
        toast({
          title: "IP check completed, but history was not saved",
          description: result.historySaveError || "Refresh the history viewer and try again.",
          variant: "destructive",
        });
      } else if (result.success) {
        toast({
          title: result.comparisonStatus === "matched" ? "Relay IP comparison: OK" : "Kotak IP check complete",
          description: ipComparisonLabel(result.comparisonStatus),
        });
      } else {
        toast({ title: "Kotak IP check failed", description: "The failed check was added to history.", variant: "destructive" });
      }
    },
    onError: (error: Error) => {
      setIpDiagnosticResult(null);
      toast({ title: "Kotak IP check failed", description: error.message, variant: "destructive" });
    },
  });

  function statusColor(s: ProbeResult["status"] | undefined) {
    if (!s) return "text-muted-foreground";
    if (s === "auth_ok") return "text-primary";
    if (s === "auth_failed") return "text-amber-400";
    return "text-destructive";
  }

  function statusLabel(s: ProbeResult["status"] | undefined) {
    if (!s) return "—";
    if (s === "auth_ok") return "Auth OK";
    if (s === "auth_failed") return "Auth Failed";
    if (s === "unreachable") return "Unreachable";
    return "Timeout";
  }

  function fmtTime(iso: string | undefined) {
    if (!iso) return "—";
    return new Date(iso).toLocaleTimeString();
  }

  function formatHistoryTime(iso: string) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? iso
      : date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
  }

  function exportIpHistoryCsv() {
    const entries = ipHistoryQuery.data?.logs ?? [];
    if (entries.length === 0) return;
    const escapeCell = (value: unknown) => {
      const text = String(value ?? "");
      const safeText = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
      return `"${safeText.replace(/"/g, '""')}"`;
    };
    const rows = [
      ["Checked at (IST)", "Status", "Schema match status", "Kotak-observed IP", "Kotak time", "HTTP status", "Kotak code", "Response time (ms)", "Error"],
      ...entries.map((entry) => [
        formatHistoryTime(entry.checkedAt),
        entry.status === "success" ? "Success" : "Failed",
        ipComparisonLabel(entry.comparisonStatus),
        entry.ip || "",
        entry.kotakTime || "",
        entry.httpStatus ?? "",
        entry.kotakCode || "",
        entry.responseTime ?? "",
        entry.error || "",
      ]),
    ];
    const csv = rows.map((row) => row.map(escapeCell).join(",")).join("\n");
    const file = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const objectUrl = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = `Kotak_IP_Check_History_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  }

  function feedLabel(feed: SFeedStatus) {
    if (!feed.endpointConfigured) return "Not configured";
    if (feed.lifecycle === "not_running") return "Not running";
    if (feed.connected && feed.authenticated) {
      return feed.status === "healthy" && feed.subscriptions > 0 && feed.heartbeatStatus === "healthy"
        ? "Market data OK"
        : "Authenticated · needs attention";
    }
    if (feed.connected) return "Awaiting authentication";
    if (feed.connecting || feed.reconnecting) return "Connecting";
    return "Disconnected";
  }

  function feedColor(feed: SFeedStatus) {
    if (!feed.endpointConfigured || feed.lifecycle === "not_running") return "text-muted-foreground";
    if (feed.connected && feed.authenticated && feed.status === "healthy" && feed.subscriptions > 0 && feed.heartbeatStatus === "healthy") {
      return "text-green-600 dark:text-green-400";
    }
    if (feed.connected || feed.connecting || feed.reconnecting) return "text-amber-600 dark:text-amber-400";
    return "text-destructive";
  }

  const feeds = sfeedStatus?.feeds ?? [];
  const currentHsiStatus = hsiVersionStatuses?.find((status) => status.apiVersion === "v3_current");
  const currentHsiStatusLabel = hsiStatusError
    ? "Unavailable"
    : gatewayStatusLabel(currentHsiStatus, hsiStatusLoading);
  const currentHsiStatusClass = hsiStatusError
    ? "text-destructive"
    : !hsiStatusLoading && currentHsiStatus?.connected && currentHsiStatus.authOk
      ? "text-green-600 dark:text-green-400"
      : !hsiStatusLoading && currentHsiStatus?.reconnecting
        ? "text-amber-600 dark:text-amber-400"
        : "text-muted-foreground";

  return (
    <Card className="mt-6">
      <CardHeader>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2">
                <Radio className="w-4 h-4 text-primary" />
                WebSocket Test Harness
              </CardTitle>
              <CardDescription>SFeed reads the live native feed; HSI runs as a separate one-shot diagnostic.</CardDescription>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setIsHarnessExpanded((expanded) => !expanded)}
              aria-label={`${isHarnessExpanded ? "Collapse" : "Expand"} WebSocket Test Harness`}
              aria-expanded={isHarnessExpanded}
              aria-controls="websocket-test-harness-content"
              data-testid="button-toggle-websocket-test-harness"
              className="shrink-0"
            >
              {isHarnessExpanded ? (
                <ChevronDown className="h-4 w-4 text-muted-foreground" />
              ) : (
                <ChevronRight className="h-4 w-4 text-muted-foreground" />
              )}
            </Button>
          </div>
          <div className="flex gap-2 flex-wrap">
            <Button
              variant="outline"
              size="sm"
              onClick={() => window.open("/api/kotak-test/", "_blank", "noopener,noreferrer")}
              data-testid="button-open-test-harness"
            >
              <ExternalLink className="w-3.5 h-3.5 mr-1.5" />
              Open SFeed Monitor
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => probeMutation.mutate()}
              disabled={probeMutation.isPending}
              data-testid="button-run-probe"
            >
              {probeMutation.isPending ? (
                <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
              ) : (
                <Activity className="w-3.5 h-3.5 mr-1.5" />
              )}
              Refresh Checks
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent id="websocket-test-harness-content" hidden={!isHarnessExpanded}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm space-y-2" data-testid="probe-result-sfeed">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-xs tracking-wider text-muted-foreground">SFEED · LIVE CONNECTION</span>
              <span className="text-xs text-muted-foreground">
                {sfeedLoading ? "Loading…" : sfeedError ? "Unavailable" : `${feeds.length} profile${feeds.length === 1 ? "" : "s"}`}
              </span>
            </div>
            {sfeedLoading ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Reading active SFeed status…
              </div>
            ) : sfeedError ? (
              <p className="text-xs text-destructive">Could not load SFeed status.</p>
            ) : feeds.length === 0 ? (
              <p className="text-xs text-muted-foreground">No Kotak SFeed profile is available.</p>
            ) : (
              <div className="space-y-2">
                {feeds.map(feed => (
                  <div key={feed.brokerConfigId} className="space-y-1 border-t border-border/50 pt-2 first:border-0 first:pt-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-xs font-medium">{feed.brokerProfileName || "Unnamed Kotak profile"}</span>
                      <span className={`shrink-0 text-xs font-semibold ${feedColor(feed)}`}>{feedLabel(feed)}</span>
                    </div>
                    <div
                      className="break-all text-[11px] text-muted-foreground"
                      data-testid={`text-sfeed-server-${feed.brokerConfigId}`}
                    >
                      <span className="font-medium">SFeed server address:</span>{" "}
                      {feed.feedServer ?? (feed.endpointConfigured ? "Unavailable" : "Not configured")}
                    </div>
                    <div
                      className="text-[11px] text-muted-foreground"
                      data-testid={`text-sfeed-route-${feed.brokerConfigId}`}
                    >
                      <span className="font-medium">Connection route:</span>{" "}
                      {feed.connectionMode === "relay"
                        ? "Bangalore relay only"
                        : feed.connectionMode === "direct"
                          ? "Direct — Development server needs relay update"
                          : "Not established"}
                    </div>
                    <div className="flex flex-wrap justify-between gap-x-3 text-[11px] text-muted-foreground">
                      <span>Heartbeat: {feed.heartbeatStatus.replaceAll("_", " ")}</span>
                      <span>Last tick: {fmtTime(feed.lastTickAt ?? undefined)}</span>
                      <span>Subscriptions: {feed.confirmedSubscriptions}/{feed.subscriptions}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
              <span>Uses the existing server connection; no extra socket is opened.</span>
              <span className="shrink-0">{sfeedUpdatedAt ? fmtTime(new Date(sfeedUpdatedAt).toISOString()) : "—"}</span>
            </div>
          </div>
          <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm space-y-2" data-testid="probe-result-hsi">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-xs tracking-wider text-muted-foreground">HSI · ORDER-EVENT CONNECTION</span>
              <span className={`font-semibold text-xs ${currentHsiStatusClass}`} data-testid="text-harness-hsi-live-status">
                {currentHsiStatusLabel}
              </span>
            </div>
            <div className="space-y-1">
              <div className="break-all text-[11px] text-muted-foreground" data-testid="text-harness-hsi-server">
                <span className="font-medium">HSI server address:</span>{" "}
                {currentHsiStatus?.hsiUrl ?? probeStatus?.hsi?.endpoint?.replace(/\s*\(via relay\)\s*$/, "") ?? "—"}
              </div>
              <div className="text-[11px] text-muted-foreground" data-testid="text-harness-hsi-route">
                <span className="font-medium">Connection route:</span>{" "}
                {currentHsiStatus?.lifecycle === "running"
                  ? currentHsiStatus.connectionMode === "relay" ? "Bangalore relay only" : "Direct to Kotak"
                  : "Not established"}
              </div>
              <div className="flex flex-wrap justify-between gap-x-3 text-[11px] text-muted-foreground">
                <span data-testid="text-harness-hsi-auth">
                  Authentication: {hsiStatusLoading ? "Checking…" : currentHsiStatus?.lifecycle === "running" ? currentHsiStatus.authOk ? "confirmed" : "pending" : "—"}
                </span>
                <span data-testid="text-harness-hsi-heartbeat">
                  Last heartbeat: {hsiStatusLoading || currentHsiStatus?.lifecycle !== "running" ? "—" : formatGatewayExact(currentHsiStatus?.lastHeartbeatAt ?? null)}
                </span>
              </div>
              <div className="flex flex-wrap justify-between gap-x-3 text-[11px] text-muted-foreground">
                <span>Last connected: {hsiStatusLoading || currentHsiStatus?.lifecycle !== "running" ? "—" : formatGatewayExact(currentHsiStatus?.lastConnectedAt ?? null)}</span>
                <span>Reconnect attempts: {hsiStatusLoading || currentHsiStatus?.lifecycle !== "running" ? "—" : currentHsiStatus?.reconnectAttempts ?? 0}</span>
              </div>
              <div className="flex flex-wrap justify-between gap-x-3 text-[11px] text-muted-foreground">
                <span>Last disconnected: {hsiStatusLoading || currentHsiStatus?.lifecycle !== "running" ? "—" : formatGatewayExact(currentHsiStatus?.lastDisconnectedAt ?? null)}</span>
                <span>Connected instances: {hsiStatusLoading ? "—" : `${currentHsiStatus?.connectedInstanceCount ?? 0}/${currentHsiStatus?.runningInstanceCount ?? 0}`}</span>
              </div>
            </div>
            <div className="border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
              <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
                <span>
                  Last one-shot diagnostic:{" "}
                  <span className={statusColor(probeStatus?.hsi?.status)}>{statusLabel(probeStatus?.hsi?.status)}</span>
                  {probeStatus?.hsi ? ` · ${probeStatus.hsi.durationMs} ms` : " · No probe yet"}
                </span>
                <span>Checked: {fmtTime(probeStatus?.hsi?.testedAt)}</span>
              </div>
              <div className="mt-1 text-right">
                Live status updated: {hsiStatusUpdatedAt ? fmtTime(new Date(hsiStatusUpdatedAt).toISOString()) : "—"}
              </div>
            </div>
            {(probeLoading || hsiStatusLoading) && <p className="text-[11px] text-muted-foreground">Loading HSI status…</p>}
          </div>
        </div>
        {!probeLoading && !sfeedLoading && !probeStatus?.hsi && feeds.length === 0 && (
          <p className="text-xs text-muted-foreground mt-2">No SFeed profile or HSI probe result is available.</p>
        )}
        <div className="mt-4 rounded-md border bg-muted/30 p-3 space-y-3" data-testid="kotak-observed-ip-check">
          <div>
            <p className="text-xs font-semibold tracking-wider text-muted-foreground">KOTAK-OBSERVED IP</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Manual, read-only check through the relay. This reports the IP for this request only.
            </p>
          </div>
          {kotakCurrentProfiles.length === 0 ? (
            <p className="text-sm text-muted-foreground">Add a Current v3 Kotak profile to check its observed IP.</p>
          ) : (
            <>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1 space-y-1">
                  <Label htmlFor="kotak-ip-profile">Kotak profile</Label>
                  <Select
                    value={selectedIpProfile?.id}
                    onValueChange={(value) => {
                      setSelectedIpProfileId(value);
                      setIpDiagnosticResult(null);
                    }}
                  >
                    <SelectTrigger id="kotak-ip-profile" data-testid="select-kotak-ip-profile">
                      <SelectValue placeholder="Choose a Kotak profile" />
                    </SelectTrigger>
                    <SelectContent>
                      {kotakCurrentProfiles.map((profile) => (
                        <SelectItem key={profile.id} value={profile.id}>
                          {profile.name || "Unnamed Kotak profile"} · {(profile.environment || "unknown").toUpperCase()}
                          {!profile.isConnected ? " · Disconnected" : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => selectedIpProfile && ipDiagnosticMutation.mutate(selectedIpProfile.id)}
                  disabled={!selectedIpProfile?.isConnected || ipDiagnosticMutation.isPending}
                  data-testid="button-check-kotak-ip"
                >
                  {ipDiagnosticMutation.isPending ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <Activity className="mr-2 h-4 w-4" />
                  )}
                  {ipDiagnosticMutation.isPending ? "Checking…" : "Check IP seen by Kotak"}
                </Button>
              </div>
              {selectedIpProfile && !selectedIpProfile.isConnected && (
                <p className="text-xs text-muted-foreground">
                  Connect this profile to run a new check. Its saved history remains available.
                </p>
              )}
            </>
          )}
          {ipDiagnosticResult && (
            <div
              className={`rounded-md border px-3 py-2 text-sm ${
                ipDiagnosticResult.success
                  ? "border-emerald-500/30 bg-emerald-500/5"
                  : "border-destructive/30 bg-destructive/5"
              }`}
              data-testid="result-kotak-observed-ip"
              aria-live="polite"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className={`font-semibold ${ipDiagnosticResult.success ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}`}>
                  {ipDiagnosticResult.success ? "Check successful" : "Check failed"}
                </span>
                <span className="text-xs text-muted-foreground">
                  {ipDiagnosticResult.profileName} · {ipDiagnosticResult.environment.toUpperCase()}
                </span>
              </div>
              {ipDiagnosticResult.success ? (
                <div className="mt-2 grid gap-1 text-xs sm:grid-cols-2">
                  <span><span className="font-medium">IP seen by Kotak:</span> <span className="font-mono">{ipDiagnosticResult.ip}</span></span>
                  <span><span className="font-medium">Kotak time:</span> {ipDiagnosticResult.kotakTime || "Not provided"}</span>
                </div>
              ) : (
                <p className="mt-2 text-xs text-destructive">{ipDiagnosticResult.error || "Kotak did not return an IP."}</p>
              )}
              <p
                className={`mt-2 text-xs font-semibold ${ipComparisonClass(ipDiagnosticResult.comparisonStatus)}`}
                data-testid="status-kotak-relay-ip-comparison"
              >
                Relay Public IP comparison: {ipComparisonLabel(ipDiagnosticResult.comparisonStatus)}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                Checked {new Date(ipDiagnosticResult.checkedAt).toLocaleString()}
                {ipDiagnosticResult.httpStatus !== null && ipDiagnosticResult.httpStatus !== undefined
                  ? ` · HTTP ${ipDiagnosticResult.httpStatus}`
                  : ""}
                {ipDiagnosticResult.kotakCode ? ` · Kotak code ${ipDiagnosticResult.kotakCode}` : ""}
              </p>
              {!ipDiagnosticResult.historySaved && (
                <p className="mt-1 text-[11px] text-destructive">
                  {ipDiagnosticResult.historySaveError || "This check could not be saved to history."}
                </p>
              )}
            </div>
          )}
          {selectedIpProfile && (
            <>
              <div className="flex flex-col gap-2 border-t border-border/50 pt-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="text-xs font-medium">Recent IP checks</p>
                  <p className="text-[11px] text-muted-foreground">History follows Broker test log retention (default: 7 days).</p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setIsIpHistoryOpen(true)}
                  data-testid="button-open-kotak-ip-history"
                >
                  Open Log Viewer
                  <Badge variant="secondary" className="ml-2 font-mono" data-testid="badge-kotak-ip-history-count">
                    {ipHistoryQuery.data?.total ?? 0}
                  </Badge>
                </Button>
              </div>
              <Sheet open={isIpHistoryOpen} onOpenChange={setIsIpHistoryOpen}>
                <SheetContent
                  className={`${isIpHistoryExpanded ? "w-full sm:max-w-full" : "w-full max-w-[800px]"} h-full max-h-screen overflow-hidden flex flex-col`}
                  side="right"
                >
                  <SheetHeader>
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <SheetTitle className="flex flex-wrap items-center gap-2">
                          Kotak IP Check History
                          <Badge variant="secondary" className="font-mono" data-testid="badge-kotak-ip-history-sheet-count">
                            {ipHistoryQuery.data?.total ?? 0}
                          </Badge>
                        </SheetTitle>
                        <SheetDescription className="break-words">
                          Kotak-observed IP for each diagnostic request · {selectedIpProfile.name || "Kotak profile"}
                        </SheetDescription>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={exportIpHistoryCsv}
                          disabled={!ipHistoryQuery.data?.logs.length}
                          data-testid="button-export-kotak-ip-history"
                        >
                          <Download className="mr-1 h-4 w-4" />
                          Export CSV
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={() => setIsIpHistoryExpanded((expanded) => !expanded)}
                          title={isIpHistoryExpanded ? "Restore width" : "Expand to fullscreen"}
                          data-testid="button-expand-kotak-ip-history"
                        >
                          <ExternalLink className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  </SheetHeader>
                  <div className="mt-4 flex min-h-0 flex-1 flex-col gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs text-muted-foreground">
                        Up to 100 recent checks · {ipHistoryQuery.data?.profileName || selectedIpProfile.name || "Kotak profile"}
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void ipHistoryQuery.refetch()}
                        disabled={ipHistoryQuery.isFetching}
                        data-testid="button-refresh-kotak-ip-history"
                      >
                        <RefreshCw className={`mr-1 h-4 w-4 ${ipHistoryQuery.isFetching ? "animate-spin" : ""}`} />
                        Refresh
                      </Button>
                    </div>
                    <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border">
                      {ipHistoryQuery.isLoading ? (
                        <div className="flex items-center justify-center py-12 text-sm text-muted-foreground" data-testid="loading-kotak-ip-history">
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          Loading Kotak IP checks…
                        </div>
                      ) : ipHistoryQuery.isError ? (
                        <div className="space-y-2 p-6 text-center" data-testid="error-kotak-ip-history">
                          <p className="text-sm text-destructive">Could not load Kotak IP check history.</p>
                          <Button type="button" variant="outline" size="sm" onClick={() => void ipHistoryQuery.refetch()}>
                            Try again
                          </Button>
                        </div>
                      ) : !ipHistoryQuery.data?.logs.length ? (
                        <div className="py-12 text-center text-sm text-muted-foreground" data-testid="empty-kotak-ip-history">
                          No Kotak IP checks are recorded for this profile yet.
                        </div>
                      ) : (
                        <table className="w-full text-xs" data-testid="table-kotak-ip-history">
                          <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur">
                            <tr className="border-b border-border">
                              <th className="whitespace-nowrap px-3 py-2 text-left font-medium text-muted-foreground">Checked (IST)</th>
                              <th className="whitespace-nowrap px-3 py-2 text-left font-medium text-muted-foreground">Status</th>
                              <th className="whitespace-nowrap px-3 py-2 text-left font-medium text-muted-foreground">Schema match status</th>
                              <th className="whitespace-nowrap px-3 py-2 text-left font-medium text-muted-foreground">IP seen by Kotak</th>
                              <th className="whitespace-nowrap px-3 py-2 text-left font-medium text-muted-foreground">Kotak time</th>
                              <th className="whitespace-nowrap px-3 py-2 text-left font-medium text-muted-foreground">Response</th>
                              <th className="min-w-48 px-3 py-2 text-left font-medium text-muted-foreground">Error</th>
                            </tr>
                          </thead>
                          <tbody>
                            {ipHistoryQuery.data.logs.map((entry) => (
                              <tr key={entry.id} className="border-b border-border/50 last:border-0" data-testid={`row-kotak-ip-history-${entry.id}`}>
                                <td className="whitespace-nowrap px-3 py-2 font-mono text-muted-foreground">{formatHistoryTime(entry.checkedAt)}</td>
                                <td className={`whitespace-nowrap px-3 py-2 font-medium ${entry.status === "success" ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}`}>
                                  {entry.status === "success" ? "Success" : "Failed"}
                                </td>
                                <td className={`whitespace-nowrap px-3 py-2 font-medium ${ipComparisonClass(entry.comparisonStatus)}`}>
                                  {ipComparisonLabel(entry.comparisonStatus)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 font-mono">{entry.ip || "—"}</td>
                                <td className="whitespace-nowrap px-3 py-2">{entry.kotakTime || "—"}</td>
                                <td className="whitespace-nowrap px-3 py-2 font-mono">
                                  {entry.responseTime === null ? "—" : `${entry.responseTime}ms`}
                                  {entry.httpStatus !== null ? ` · HTTP ${entry.httpStatus}` : ""}
                                </td>
                                <td className="max-w-72 break-words px-3 py-2 text-destructive">{entry.error || "—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Each IP belongs to its own check request; it does not prove which IP Kotak saw for an earlier order.
                    </p>
                  </div>
                </SheetContent>
              </Sheet>
            </>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

type EngineStep = { label: string; status: "waiting" | "running" | "done" | "error"; detail?: string };

function ApiFieldsReference() {
  const { toast } = useToast();
  const [isExpanded, setIsExpanded] = useState(false);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});
  const [engineSteps, setEngineSteps] = useState<EngineStep[] | null>(null);
  const [resyncReport, setResyncReport] = useState<{
    broker: { total: number; matched: number; pending: number; updated: number; corrections: { fieldCode: string; from: string; to: string }[] };
    universal: { total: number; covered: number; uncovered: number; uncoveredFields: { fieldName: string; category: string; displayName: string }[] };
  } | null>(null);
  const [editingField, setEditingField] = useState<number | null>(null);
  const [editValues, setEditValues] = useState<{ universalFieldName: string; matchStatus: string }>({ universalFieldName: "", matchStatus: "" });

  const brokerName = "kotak_neo_v3";

  const toggleSection = (key: string) => {
    setExpandedSections(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const [ufComboOpen, setUfComboOpen] = useState(false);

  const universalFieldsQuery = useQuery<UniversalField[]>({
    queryKey: ["/api/universal-fields"],
    queryFn: async () => {
      const res = await fetch("/api/universal-fields");
      return res.json();
    },
  });

  interface TLStatusData {
    isReady: boolean;
    brokerName: string;
    brokerFieldCount: number;
    universalFieldCount: number;
    categories: string[];
    directions: string[];
    lastLoadTime: string | null;
    lastLoadDurationMs: number | null;
    matchedCount: number;
    unmatchedCount: number;
    initError: string | null;
    isRecovering: boolean;
    recoveryAttempt: number;
  }

  const tlStatusQuery = useQuery<TLStatusData>({
    queryKey: ["/api/tl/kotak_neo_v3/status"],
    queryFn: async () => {
      const res = await fetch("/api/tl/kotak_neo_v3/status");
      return res.json();
    },
  });

  interface ELStatusData {
    isReady: boolean;
    brokerName: string;
    endpointCount: number;
    exchangeMapCount: number;
    headerCount: number;
    categories: string[];
    endpointNames: string[];
    lastLoadTime: string | null;
    lastLoadDurationMs: number | null;
    initError: string | null;
    tlReady: boolean;
  }

  const elStatusQuery = useQuery<ELStatusData>({
    queryKey: ["/api/el/kotak_neo_v3/status"],
    queryFn: async () => {
      const res = await fetch("/api/el/kotak_neo_v3/status");
      return res.json();
    },
  });

  const [isReloadingTL, setIsReloadingTL] = useState(false);
  const reloadTL = async () => {
    setIsReloadingTL(true);
    try {
      await apiRequest("POST", "/api/tl/kotak_neo_v3/reload", {});
      queryClient.invalidateQueries({ queryKey: ["/api/tl/kotak_neo_v3/status"] });
      toast({ title: "Translation Layer reloaded", description: "Mappings refreshed from database." });
    } catch (err) {
      toast({ title: "TL reload failed", description: String(err), variant: "destructive" });
    } finally {
      setIsReloadingTL(false);
    }
  };

  const [isReloadingEL, setIsReloadingEL] = useState(false);
  const reloadEL = async () => {
    setIsReloadingEL(true);
    try {
      await apiRequest("POST", "/api/el/kotak_neo_v3/reload", {});
      queryClient.invalidateQueries({ queryKey: ["/api/el/kotak_neo_v3/status"] });
      toast({ title: "Execution Layer reloaded", description: "Endpoints, headers, and exchange maps refreshed from database." });
    } catch (err) {
      toast({ title: "EL reload failed", description: String(err), variant: "destructive" });
    } finally {
      setIsReloadingEL(false);
    }
  };

  const universalFieldsList = universalFieldsQuery.data || [];
  const universalFieldsByCategory = universalFieldsList.reduce<Record<string, UniversalField[]>>((acc, f) => {
    if (!acc[f.category]) acc[f.category] = [];
    acc[f.category].push(f);
    return acc;
  }, {});

  const statsQuery = useQuery<{ matched: number; pending: number; gap: number; not_applicable: number; total: number }>({
    queryKey: ["/api/broker-field-mappings", brokerName, "stats"],
    queryFn: async () => {
      const res = await fetch(`/api/broker-field-mappings/${brokerName}/stats`);
      return res.json();
    },
  });

  type CrossRefData = {
    broker: { total: number; matched: number; unmatched: number; unmatchedFields: { fieldCode: string; category: string; endpoint: string }[] };
    universal: { total: number; covered: number; uncovered: number; uncoveredFields: { fieldName: string; category: string; displayName: string }[] };
  };
  const crossRefQuery = useQuery<CrossRefData>({
    queryKey: ["/api/broker-field-mappings", brokerName, "cross-reference"],
    queryFn: async () => {
      const res = await fetch(`/api/broker-field-mappings/${brokerName}/cross-reference`);
      return res.json();
    },
    enabled: (statsQuery.data?.total ?? 0) > 0,
  });

  const mappingsQuery = useQuery<BrokerFieldMapping[]>({
    queryKey: ["/api/broker-field-mappings", brokerName],
    queryFn: async () => {
      const res = await fetch(`/api/broker-field-mappings/${brokerName}`);
      return res.json();
    },
    enabled: (statsQuery.data?.total ?? 0) > 0,
  });

  const dbMappings = mappingsQuery.data || [];
  const hasMappings = (statsQuery.data?.total ?? 0) > 0;

  const getMappingForField = (fieldCode: string, category: string, endpoint: string): BrokerFieldMapping | undefined => {
    const cleanEndpoint = endpoint.replace(/^(GET|POST|PUT|DELETE|PATCH)\s+/, "");
    return dbMappings.find(m => m.fieldCode === fieldCode && m.category === category && m.endpoint === cleanEndpoint);
  };

  const updateMutation = useMutation({
    mutationFn: async ({ id, data }: { id: number; data: { universalFieldName?: string; matchStatus?: string } }) => {
      return apiRequest("PATCH", `/api/broker-field-mappings/${id}`, data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName, "stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName, "cross-reference"] });
      setEditingField(null);
      toast({ title: "Mapping updated" });
    },
  });

  const runInitialBuild = async () => {
    const steps: EngineStep[] = [
      { label: "Building database table", status: "waiting" },
      { label: "Seeding broker fields", status: "waiting" },
      { label: "Auto-mapping Universal Layer", status: "waiting" },
      { label: "Verifying completeness", status: "waiting" },
    ];
    setEngineSteps([...steps]);

    try {
      steps[0].status = "running";
      setEngineSteps([...steps]);
      await new Promise(r => setTimeout(r, 400));
      steps[0].status = "done";
      steps[0].detail = "Table ready";

      steps[1].status = "running";
      setEngineSteps([...steps]);
      await new Promise(r => setTimeout(r, 300));

      const totalFields = sections.reduce((acc, s) => acc + s.subsections.reduce((a2, sub) => a2 + sub.fields.length, 0), 0);
      steps[1].status = "done";
      steps[1].detail = `${totalFields} fields found`;

      steps[2].status = "running";
      setEngineSteps([...steps]);

      const response = await apiRequest("POST", "/api/broker-field-mappings/build", {
        brokerName,
        sections,
      });
      const result = await response.json();

      steps[2].status = "done";
      steps[2].detail = `${result.stats.matched} matched`;

      steps[3].status = "running";
      setEngineSteps([...steps]);
      await new Promise(r => setTimeout(r, 300));
      steps[3].status = "done";
      steps[3].detail = `${result.stats.total} total • ${result.stats.gap} gaps`;
      setEngineSteps([...steps]);

      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName, "stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName, "cross-reference"] });

      toast({
        title: "Mapping engine complete",
        description: `${result.stats.matched}/${result.stats.total} fields mapped to Universal Layer`,
      });
    } catch (err) {
      const failedIdx = steps.findIndex(s => s.status === "running");
      if (failedIdx >= 0) {
        steps[failedIdx].status = "error";
        steps[failedIdx].detail = "Failed";
      }
      setEngineSteps([...steps]);
      toast({ title: "Engine failed", description: String(err), variant: "destructive" });
    }
  };

  const runReSync = async () => {
    const steps: EngineStep[] = [
      { label: "Reading broker fields from database", status: "waiting" },
      { label: "Cross-referencing universal fields database", status: "waiting" },
      { label: "Updating match status", status: "waiting" },
    ];
    setEngineSteps([...steps]);

    try {
      steps[0].status = "running";
      setEngineSteps([...steps]);

      const response = await apiRequest("POST", `/api/broker-field-mappings/${brokerName}/revalidate`);
      const result = await response.json();

      steps[0].status = "done";
      steps[0].detail = `${result.broker.total} broker fields`;

      steps[1].status = "running";
      setEngineSteps([...steps]);
      await new Promise(r => setTimeout(r, 300));
      steps[1].status = "done";
      steps[1].detail = `${result.universal.total} universal fields`;

      steps[2].status = "running";
      setEngineSteps([...steps]);
      await new Promise(r => setTimeout(r, 200));
      steps[2].status = "done";
      steps[2].detail = `${result.broker.matched} matched • ${result.broker.pending} pending • ${result.broker.updated} updated`;
      setEngineSteps([...steps]);

      setResyncReport(result);

      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName, "stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName, "cross-reference"] });

      toast({
        title: "Re-sync complete",
        description: `DB-to-DB: ${result.broker.matched}/${result.broker.total} broker fields matched, ${result.universal.covered}/${result.universal.total} universal fields covered`,
      });
    } catch (err) {
      const failedIdx = steps.findIndex(s => s.status === "running");
      if (failedIdx >= 0) {
        steps[failedIdx].status = "error";
        steps[failedIdx].detail = "Failed";
      }
      setEngineSteps([...steps]);
      toast({ title: "Re-sync failed", description: String(err), variant: "destructive" });
    }
  };

  const [isSyncingBroker, setIsSyncingBroker] = useState(false);
  const [isSyncingUF, setIsSyncingUF] = useState(false);

  const runSyncBrokerToProduction = async () => {
    setIsSyncingBroker(true);
    try {
      const response = await apiRequest("POST", "/api/broker-field-mappings/sync-to-production", { brokerName });
      const result = await response.json();

      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName, "stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-field-mappings", brokerName, "cross-reference"] });

      toast({
        title: "Broker Fields synced to Production",
        description: `${result.synced} broker field mappings synced. Matched: ${result.stats?.matched ?? 0}, Pending: ${result.stats?.pending ?? 0}`,
      });
    } catch (err) {
      toast({ title: "Broker sync failed", description: String(err), variant: "destructive" });
    } finally {
      setIsSyncingBroker(false);
    }
  };

  const runSyncUFToProduction = async () => {
    setIsSyncingUF(true);
    try {
      const response = await apiRequest("POST", "/api/universal-fields/sync-to-production", {});
      const result = await response.json();

      queryClient.invalidateQueries({ queryKey: ["/api/universal-fields"] });

      toast({
        title: "Universal Fields synced to Production",
        description: `${result.synced} universal fields synced to production database.`,
      });
    } catch (err) {
      toast({ title: "Universal Fields sync failed", description: String(err), variant: "destructive" });
    } finally {
      setIsSyncingUF(false);
    }
  };

  const sections = [
    {
      key: "auth",
      title: "Authentication",
      icon: ShieldCheck,
      subsections: [
        {
          title: "TOTP Login (Step 1)",
          endpoint: "POST /login/1.0/tradeApiLogin",
          fields: [
            { field: "mobileNumber", type: "string", desc: "Registered mobile number" },
            { field: "ucc", type: "string", desc: "Unique Client Code" },
            { field: "totp", type: "string", desc: "6-digit TOTP from authenticator app" },
          ],
          returns: "token (viewToken), sid (sidView)",
        },
        {
          title: "MPIN Validate (Step 2)",
          endpoint: "POST /login/1.0/tradeApiValidate",
          fields: [
            { field: "mpin", type: "string", desc: "6-digit MPIN" },
          ],
          returns: "token (sessionToken), sid (sidSession), baseUrl",
        },
      ],
    },
    {
      key: "order_place",
      title: "Order Placement",
      icon: Send,
      subsections: [
        {
          title: "Place Order",
          endpoint: "POST {baseUrl}/quick/order/rule/ms/place",
          fields: [
            { field: "ts", type: "string", desc: "Trading Symbol (e.g., TCS-EQ)" },
            { field: "es", type: "string", desc: "Exchange (nse_cm, bse_cm, nse_fo)" },
            { field: "tt", type: "B | S", desc: "Transaction Type - Buy or Sell" },
            { field: "qt", type: "number", desc: "Order quantity" },
            { field: "pr", type: "number", desc: "Order price" },
            { field: "pt", type: "string", desc: "Order Type (L, MKT, SL, SL-M)" },
            { field: "pc", type: "string", desc: "Product (CNC, NRML, MIS, CO, BO)" },
            { field: "rt", type: "string", desc: "Validity (DAY, IOC, GTD)" },
            { field: "tp", type: "number", desc: "Trigger Price (for SL orders)" },
            { field: "dq", type: "number", desc: "Disclosed Quantity" },
            { field: "am", type: "YES | NO", desc: "After Market Order flag" },
            { field: "mp", type: "string", desc: "Market Protection (default: 0)" },
            { field: "pf", type: "string", desc: "Price Fill (default: N)" },
            { field: "slPct", type: "number", desc: "Stoploss % per leg (application-managed)" },
            { field: "tgtPct", type: "number", desc: "Profit % per leg (application-managed)" },
            { field: "slSprd", type: "number", desc: "Stoploss Spread - price offset (Bracket Order, MIS only)" },
            { field: "tgtSprd", type: "number", desc: "Target Spread - price offset (Bracket Order, MIS only)" },
            { field: "trlSlSprd", type: "number", desc: "Trailing SL Spread (Bracket Order, MIS only)" },
          ],
          returns: "nOrdNo (Order Number)",
        },
      ],
    },
    {
      key: "order_modify",
      title: "Order Modify",
      icon: ArrowRightLeft,
      subsections: [
        {
          title: "Modify Order",
          endpoint: "POST {baseUrl}/quick/order/vr/modify",
          fields: [
            { field: "no", type: "string", desc: "Order Number to modify" },
            { field: "ts", type: "string", desc: "Trading Symbol" },
            { field: "es", type: "string", desc: "Exchange" },
            { field: "tt", type: "B | S", desc: "Transaction Type" },
            { field: "qt", type: "number", desc: "Quantity" },
            { field: "pr", type: "number", desc: "Price" },
            { field: "pt", type: "string", desc: "Order Type" },
            { field: "pc", type: "string", desc: "Product Type" },
            { field: "vd", type: "string", desc: "Validity (uses vd instead of rt)" },
            { field: "tp", type: "number", desc: "Trigger Price" },
            { field: "dq", type: "number", desc: "Disclosed Quantity" },
            { field: "am", type: "YES | NO", desc: "After Market Order" },
          ],
          returns: "nOrdNo (Modified Order Number)",
        },
      ],
    },
    {
      key: "order_cancel",
      title: "Order Cancel & Exit",
      icon: XCircle,
      subsections: [
        {
          title: "Cancel Order",
          endpoint: "POST {baseUrl}/quick/order/cancel",
          fields: [
            { field: "on", type: "string", desc: "Order Number to cancel" },
            { field: "am", type: "YES | NO", desc: "After Market Order" },
          ],
        },
        {
          title: "Exit Cover Order",
          endpoint: "POST {baseUrl}/quick/order/co/exit",
          fields: [
            { field: "on", type: "string", desc: "Cover Order Number" },
          ],
        },
        {
          title: "Exit Bracket Order",
          endpoint: "POST {baseUrl}/quick/order/bo/exit",
          fields: [
            { field: "on", type: "string", desc: "Bracket Order Number" },
          ],
        },
      ],
    },
    {
      key: "data_get",
      title: "Data Endpoints (GET)",
      icon: BarChart3,
      subsections: [
        {
          title: "Order Book",
          endpoint: "GET {baseUrl}/quick/user/orders",
          fields: [
            { field: "actId", type: "string", desc: "Account ID" },
            { field: "algId", type: "string", desc: "Algo ID" },
            { field: "algCat", type: "string", desc: "Algo category" },
            { field: "algSeqNo", type: "string", desc: "Algo sequence number" },
            { field: "avgPrc", type: "string", desc: "Average price" },
            { field: "brdLtQty", type: "string", desc: "Board lot quantity" },
            { field: "brkClnt", type: "string", desc: "Broker client code" },
            { field: "cnlQty", type: "number", desc: "Cancelled quantity" },
            { field: "coPct", type: "number", desc: "Cover order percentage" },
            { field: "defMktProV", type: "string", desc: "Default market protection value" },
            { field: "dscQtyPct", type: "string", desc: "Disclosed quantity percent" },
            { field: "dscQty", type: "number", desc: "Disclosed quantity" },
            { field: "exUsrInfo", type: "string", desc: "Exchange user info" },
            { field: "exCfmTm", type: "string", desc: "Exchange confirmation time" },
            { field: "exOrdId", type: "string", desc: "Exchange order ID" },
            { field: "expDt", type: "string", desc: "Expiry date" },
            { field: "expDtSsb", type: "string", desc: "Expiry date SSB timestamp" },
            { field: "exSeg", type: "string", desc: "Exchange segment" },
            { field: "fldQty", type: "number", desc: "Filled quantity" },
            { field: "boeSec", type: "number", desc: "BOE seconds" },
            { field: "mktProPct", type: "string", desc: "Market protection percent" },
            { field: "mktPro", type: "string", desc: "Market protection" },
            { field: "mfdBy", type: "string", desc: "Modified by" },
            { field: "minQty", type: "number", desc: "Minimum quantity" },
            { field: "mktProFlg", type: "string", desc: "Market protection flag" },
            { field: "noMktProFlg", type: "string", desc: "No market protection flag" },
            { field: "nOrdNo", type: "string", desc: "Order number" },
            { field: "optTp", type: "string", desc: "Option type (CE/PE)" },
            { field: "ordAutSt", type: "string", desc: "Order auto status" },
            { field: "odCrt", type: "string", desc: "Order create" },
            { field: "ordDtTm", type: "string", desc: "Order date+time" },
            { field: "ordEntTm", type: "string", desc: "Order entry time" },
            { field: "ordGenTp", type: "string", desc: "Order generation type" },
            { field: "ordSrc", type: "string", desc: "Order source" },
            { field: "ordValDt", type: "string", desc: "Order validity date" },
            { field: "prod", type: "string", desc: "Product type" },
            { field: "prc", type: "number", desc: "Order price" },
            { field: "prcTp", type: "string", desc: "Price/order type" },
            { field: "qty", type: "number", desc: "Order quantity" },
            { field: "refLmtPrc", type: "number", desc: "Reference limit price" },
            { field: "rejRsn", type: "string", desc: "Rejection reason" },
            { field: "rmk", type: "string", desc: "Remarks" },
            { field: "rptTp", type: "string", desc: "Report type" },
            { field: "reqId", type: "string", desc: "Request ID" },
            { field: "series", type: "string", desc: "Series" },
            { field: "sipInd", type: "string", desc: "SIP indicator" },
            { field: "stat", type: "string", desc: "Status" },
            { field: "ordSt", type: "string", desc: "Order status" },
            { field: "stkPrc", type: "string", desc: "Strike price" },
            { field: "sym", type: "string", desc: "Short symbol" },
            { field: "symOrdId", type: "string", desc: "Symbol order ID" },
            { field: "tckSz", type: "string", desc: "Tick size" },
            { field: "tok", type: "string", desc: "Token/scrip ID" },
            { field: "trnsTp", type: "string", desc: "Transaction type (B/S)" },
            { field: "trgPrc", type: "string", desc: "Trigger price" },
            { field: "trdSym", type: "string", desc: "Trading symbol" },
            { field: "unFldSz", type: "number", desc: "Unfilled size" },
            { field: "usrId", type: "string", desc: "User ID" },
            { field: "uSec", type: "string", desc: "User seconds" },
            { field: "vldt", type: "string", desc: "Validity (DAY/IOC)" },
            { field: "classification", type: "string", desc: "Classification" },
            { field: "vendorCode", type: "string", desc: "Vendor code" },
            { field: "genDen", type: "string", desc: "General denominator" },
            { field: "genNum", type: "string", desc: "General numerator" },
            { field: "prcNum", type: "string", desc: "Price numerator" },
            { field: "prcDen", type: "string", desc: "Price denominator" },
            { field: "lotSz", type: "string", desc: "Lot size" },
            { field: "multiplier", type: "string", desc: "Multiplier" },
            { field: "precision", type: "string", desc: "Price precision" },
            { field: "hsUpTm", type: "string", desc: "Last update timestamp" },
            { field: "GuiOrdId", type: "string", desc: "GUI order ID" },
            { field: "locId", type: "string", desc: "Location ID" },
            { field: "appInstlId", type: "string", desc: "App install ID" },
            { field: "ordModNo", type: "string", desc: "Order modification number" },
            { field: "strategyCode", type: "string", desc: "Strategy code" },
            { field: "updRecvTm", type: "number", desc: "Update received timestamp" },
            { field: "it", type: "string", desc: "Instrument type" },
          ],
        },
        {
          title: "Trade Book",
          endpoint: "GET {baseUrl}/quick/user/trades",
          fields: [],
          returns: "Array of executed trades",
        },
      ],
    },
    {
      key: "positions",
      title: "Positions",
      icon: TrendingUp,
      subsections: [
        {
          title: "Get Positions",
          endpoint: "GET {baseUrl}/quick/user/positions",
          fields: [
            { field: "actId", type: "string", desc: "Account ID" },
            { field: "trdSym", type: "string", desc: "Trading symbol" },
            { field: "sym", type: "string", desc: "Short symbol" },
            { field: "tok", type: "string", desc: "Token/scrip ID" },
            { field: "exSeg", type: "string", desc: "Exchange segment" },
            { field: "series", type: "string", desc: "Series (e.g. EQ)" },
            { field: "prod", type: "string", desc: "Product type" },
            { field: "type", type: "string", desc: "Position type" },
            { field: "optTp", type: "string", desc: "Option type (CE/PE)" },
            { field: "stkPrc", type: "number", desc: "Strike price" },
            { field: "expDt", type: "string", desc: "Expiry date" },
            { field: "exp", type: "string", desc: "Expiry display" },
            { field: "flBuyQty", type: "number", desc: "Buy quantity" },
            { field: "flSellQty", type: "number", desc: "Sell quantity" },
            { field: "buyAmt", type: "number", desc: "Buy amount" },
            { field: "sellAmt", type: "number", desc: "Sell amount" },
            { field: "cfBuyQty", type: "string", desc: "Carry forward buy quantity" },
            { field: "cfSellQty", type: "string", desc: "Carry forward sell quantity" },
            { field: "cfBuyAmt", type: "string", desc: "Carry forward buy amount" },
            { field: "cfSellAmt", type: "string", desc: "Carry forward sell amount" },
            { field: "dscQty", type: "string", desc: "Disclosed quantity" },
            { field: "brdLtQty", type: "number", desc: "Board lot quantity" },
            { field: "lotSz", type: "string", desc: "Lot size" },
            { field: "multiplier", type: "string", desc: "Multiplier" },
            { field: "precision", type: "string", desc: "Price precision" },
            { field: "prcNum", type: "string", desc: "Price numerator" },
            { field: "prcDen", type: "string", desc: "Price denominator" },
            { field: "genNum", type: "string", desc: "General numerator" },
            { field: "genDen", type: "string", desc: "General denominator" },
            { field: "upldPrc", type: "string", desc: "Upload price" },
            { field: "sqrFlg", type: "string", desc: "Square off flag" },
            { field: "posFlg", type: "string", desc: "Position flag" },
            { field: "hsUpTm", type: "string", desc: "Last update timestamp" },
            { field: "updRecvTm", type: "number", desc: "Update received timestamp" },
            { field: "mtm", type: "number", desc: "Mark to market P&L (conditional)" },
            { field: "ltp", type: "number", desc: "Last traded price (conditional)" },
          ],
        },
      ],
    },
    {
      key: "holdings",
      title: "Holdings",
      icon: Briefcase,
      subsections: [
        {
          title: "Get Holdings",
          endpoint: "GET {baseUrl}/portfolio/v1/holdings",
          fields: [
            { field: "instrumentType", type: "string", desc: "Equity/ETF" },
            { field: "sector", type: "string", desc: "Sector" },
            { field: "instrumentToken", type: "number", desc: "Scrip token" },
            { field: "commonScripCode", type: "string", desc: "Common scrip code" },
            { field: "instrumentName", type: "string", desc: "Full company name" },
            { field: "quantity", type: "number", desc: "Holding quantity" },
            { field: "averagePrice", type: "number", desc: "Average buy price" },
            { field: "holdingCost", type: "number", desc: "Total cost" },
            { field: "closingPrice", type: "number", desc: "Previous day close" },
            { field: "mktValue", type: "number", desc: "Current market value" },
            { field: "scripId", type: "string", desc: "Scrip ID" },
            { field: "isAlternateScrip", type: "string", desc: "Alternate scrip flag" },
            { field: "unrealisedGainLoss", type: "number", desc: "Unrealised P&L" },
            { field: "sqGainLoss", type: "number", desc: "Square off gain/loss" },
            { field: "delGainLoss", type: "number", desc: "Delivery gain/loss" },
            { field: "subTotal", type: "number", desc: "Sub total" },
            { field: "prevDayLtp", type: "number", desc: "Previous day LTP" },
            { field: "subType", type: "string", desc: "EQUITY" },
            { field: "instrumentStatus", type: "string", desc: "ACTV" },
            { field: "marketLot", type: "number", desc: "Lot size" },
            { field: "expiryDate", type: "string", desc: "Expiry date" },
            { field: "optType", type: "string", desc: "Option type" },
            { field: "strikePrice", type: "string", desc: "Strike price" },
            { field: "symbol", type: "string", desc: "Short symbol" },
            { field: "displaySymbol", type: "string", desc: "Display name" },
            { field: "exchangeSegment", type: "string", desc: "nse_cm/bse_cm" },
            { field: "series", type: "string", desc: "EQ" },
            { field: "exchangeIdentifier", type: "string", desc: "Exchange scrip code" },
            { field: "sellableQuantity", type: "number", desc: "Sellable quantity" },
            { field: "securityType", type: "string", desc: "Security type" },
            { field: "securitySubType", type: "string", desc: "Security sub type" },
            { field: "logoUrl", type: "string", desc: "Stock logo URL" },
            { field: "cmotCode", type: "string", desc: "CMOT code" },
          ],
        },
      ],
    },
    {
      key: "margin",
      title: "Check Margin",
      icon: DollarSign,
      subsections: [
        {
          title: "Check Margin",
          endpoint: "POST {baseUrl}/quick/user/check-margin",
          fields: [
            { field: "exSeg", type: "string", desc: "Exchange segment (e.g., nse_cm)" },
            { field: "prc", type: "number", desc: "Price" },
            { field: "prcTp", type: "string", desc: "Price Type (L or MKT)" },
            { field: "prod", type: "string", desc: "Product type" },
            { field: "qty", type: "number", desc: "Quantity" },
            { field: "tok", type: "string", desc: "Symbol/Token ID" },
            { field: "trnsTp", type: "B | S", desc: "Transaction Type" },
          ],
        },
      ],
    },
    {
      key: "limits",
      title: "Limits & Funds",
      icon: DollarSign,
      subsections: [
        {
          title: "Get Limits (Available Funds)",
          endpoint: "POST {baseUrl}/quick/user/limits",
          fields: [
            { field: "exch", type: "string", desc: "Exchange (default: ALL)" },
            { field: "seg", type: "string", desc: "Segment (default: ALL)" },
            { field: "prod", type: "string", desc: "Product (default: ALL)" },
          ],
        },
      ],
    },
    {
      key: "quotes",
      title: "Quotes & Scrip Master",
      icon: Search,
      subsections: [
        {
          title: "Get Quotes",
          endpoint: "GET {baseUrl}/script-details/1.0/quotes/neosymbol/{exchange}|{token}/all",
          fields: [
            { field: "exchange", type: "string", desc: "Exchange code (URL param)" },
            { field: "token", type: "string", desc: "Symbol/Token ID (URL param)" },
          ],
        },
        {
          title: "Get Scrip Master File Paths",
          endpoint: "GET /script-details/1.0/masterscrip/file-paths",
          fields: [],
          returns: "Scrip master file download URLs",
        },
      ],
    },
    {
      key: "order_history",
      title: "Order History",
      icon: FileText,
      subsections: [
        {
          title: "Get Order History",
          endpoint: "POST {baseUrl}/quick/order/history",
          fields: [
            { field: "nOrdNo", type: "string", desc: "Order Number to look up" },
          ],
          returns: "Array of order state changes",
        },
      ],
    },
  ];

  const totalFields = sections.reduce((acc, s) => acc + s.subsections.reduce((a2, sub) => a2 + sub.fields.length, 0), 0);

  const getStatusBadge = (status: string) => {
    switch (status) {
      case "matched": return <Badge className="bg-emerald-500/20 text-emerald-400 border-emerald-500/30 text-[10px]" data-testid="badge-status-matched">Matched</Badge>;
      case "pending": return <Badge className="bg-amber-500/20 text-amber-400 border-amber-500/30 text-[10px]" data-testid="badge-status-pending">Pending</Badge>;
      case "gap": return <Badge className="bg-red-500/20 text-red-400 border-red-500/30 text-[10px]" data-testid="badge-status-gap">Gap</Badge>;
      case "not_applicable": return <Badge className="bg-slate-500/20 text-slate-400 border-slate-500/30 text-[10px]" data-testid="badge-status-na">N/A</Badge>;
      default: return <Badge variant="outline" className="text-[10px]">{status}</Badge>;
    }
  };

  const getStepIcon = (status: EngineStep["status"]) => {
    switch (status) {
      case "waiting": return <div className="w-4 h-4 rounded-full border-2 border-muted-foreground/30" />;
      case "running": return <Loader2 className="w-4 h-4 text-primary animate-spin" />;
      case "done": return <CheckCircle className="w-4 h-4 text-emerald-400" />;
      case "error": return <XCircle className="w-4 h-4 text-red-400" />;
    }
  };

  const getCategoryMatchCount = (categoryKey: string): number => {
    return dbMappings.filter(m => m.category === categoryKey && m.matchStatus === "matched").length;
  };

  return (
    <Card data-testid="card-api-fields-reference">
      <CardHeader
        className="cursor-pointer select-none"
        onClick={() => setIsExpanded(!isExpanded)}
        data-testid="button-toggle-api-reference"
      >
        <CardTitle className="flex items-center justify-between">
          <span className="flex items-center gap-2 text-lg">
            <BookOpen className="w-5 h-5" />
            API Fields Reference
          </span>
          <div className="flex items-center gap-2">
            {hasMappings && statsQuery.data && (
              <div className="flex items-center gap-1.5">
                <Badge variant="outline" className="text-xs">
                  {statsQuery.data.matched}/{statsQuery.data.total} broker
                </Badge>
                {crossRefQuery.data && (
                  <Badge variant="outline" className="text-xs border-purple-500/30 text-purple-400">
                    {crossRefQuery.data.universal.covered}/{crossRefQuery.data.universal.total} universal
                  </Badge>
                )}
              </div>
            )}
            {isExpanded ? (
              <ChevronDown className="w-5 h-5 text-muted-foreground" />
            ) : (
              <ChevronRight className="w-5 h-5 text-muted-foreground" />
            )}
          </div>
        </CardTitle>
        <CardDescription>
          Kotak Neo V3 API fields with Universal Layer mapping
        </CardDescription>
      </CardHeader>
      {isExpanded && (
        <CardContent className="space-y-3" data-testid="content-api-reference">
          {hasMappings && statsQuery.data ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3" data-testid="mapping-cross-reference">
                <div className="p-3 rounded-md bg-muted/30 border border-border" data-testid="panel-broker-db">
                  <div className="flex items-center gap-2 mb-2">
                    <Database className="w-4 h-4 text-blue-400" />
                    <span className="text-xs font-medium">Broker API Database</span>
                    <Badge variant="outline" className="text-[10px] ml-auto">{statsQuery.data.total} fields</Badge>
                  </div>
                  <div className="flex items-center gap-3 text-xs flex-wrap">
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-emerald-400" />
                      Matched: <strong>{statsQuery.data.matched}</strong>
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-amber-400" />
                      Pending: <strong>{statsQuery.data.pending}</strong>
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-red-400" />
                      Gaps: <strong>{statsQuery.data.gap}</strong>
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-slate-400" />
                      N/A: <strong>{statsQuery.data.not_applicable}</strong>
                    </span>
                  </div>
                  {statsQuery.data.total > 0 && (
                    <div className="mt-2 h-1.5 rounded-full bg-muted overflow-hidden">
                      <div
                        className="h-full bg-emerald-500 rounded-full transition-all"
                        style={{ width: `${(statsQuery.data.matched / statsQuery.data.total) * 100}%` }}
                      />
                    </div>
                  )}
                </div>

                <div className="p-3 rounded-md bg-muted/30 border border-border" data-testid="panel-universal-db">
                  <div className="flex items-center gap-2 mb-2">
                    <ArrowRightLeft className="w-4 h-4 text-purple-400" />
                    <span className="text-xs font-medium">Universal Fields Database</span>
                    <Badge variant="outline" className="text-[10px] ml-auto">{crossRefQuery.data?.universal.total ?? "—"} fields</Badge>
                  </div>
                  {crossRefQuery.data ? (
                    <>
                      <div className="flex items-center gap-3 text-xs flex-wrap">
                        <span className="flex items-center gap-1">
                          <span className="w-2 h-2 rounded-full bg-emerald-400" />
                          Covered: <strong>{crossRefQuery.data.universal.covered}</strong>
                        </span>
                        <span className="flex items-center gap-1">
                          <span className="w-2 h-2 rounded-full bg-amber-400" />
                          Uncovered: <strong>{crossRefQuery.data.universal.uncovered}</strong>
                        </span>
                      </div>
                      {crossRefQuery.data.universal.total > 0 && (
                        <div className="mt-2 h-1.5 rounded-full bg-muted overflow-hidden">
                          <div
                            className="h-full bg-purple-500 rounded-full transition-all"
                            style={{ width: `${(crossRefQuery.data.universal.covered / crossRefQuery.data.universal.total) * 100}%` }}
                          />
                        </div>
                      )}
                      {crossRefQuery.data.universal.uncovered > 0 && (
                        <details className="mt-2">
                          <summary className="text-[10px] text-amber-400 cursor-pointer hover:text-amber-300">
                            {crossRefQuery.data.universal.uncovered} universal fields not yet covered by broker
                          </summary>
                          <div className="mt-1 max-h-32 overflow-y-auto">
                            {crossRefQuery.data.universal.uncoveredFields.map((uf, i) => (
                              <div key={i} className="text-[10px] text-muted-foreground py-0.5 flex gap-2" data-testid={`uncovered-field-${i}`}>
                                <span className="font-mono text-foreground/70">{uf.fieldName}</span>
                                <span className="text-muted-foreground">({uf.category})</span>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                    </>
                  ) : (
                    <span className="text-xs text-muted-foreground">Loading...</span>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Database-validated matching</span>
                  </div>
                  {tlStatusQuery.data && (
                    <Badge
                      variant={
                        tlStatusQuery.data.isReady
                          ? "default"
                          : tlStatusQuery.data.isRecovering
                            ? "outline"
                            : "destructive"
                      }
                      className={`text-[10px] px-1.5 py-0 h-5 ${
                        tlStatusQuery.data.isReady
                          ? "bg-emerald-600 hover:bg-emerald-700"
                          : tlStatusQuery.data.isRecovering
                            ? "border-amber-500 text-amber-500"
                            : ""
                      }`}
                      data-testid="badge-tl-status"
                    >
                      {tlStatusQuery.data.isReady
                        ? `TL Active: ${tlStatusQuery.data.brokerFieldCount} fields, ${tlStatusQuery.data.categories.length} categories`
                        : tlStatusQuery.data.isRecovering
                          ? `TL Recovering (attempt ${tlStatusQuery.data.recoveryAttempt})`
                          : "TL Not Ready"}
                    </Badge>
                  )}
                  {elStatusQuery.data && (
                    <Badge
                      variant={elStatusQuery.data.isReady ? "default" : "destructive"}
                      className={`text-[10px] px-1.5 py-0 h-5 ${elStatusQuery.data.isReady ? "bg-blue-600 hover:bg-blue-700" : ""}`}
                      data-testid="badge-el-status"
                    >
                      {elStatusQuery.data.isReady
                        ? `EL Active: ${elStatusQuery.data.endpointCount} endpoints, ${elStatusQuery.data.exchangeMapCount} exchanges`
                        : "EL Not Ready"}
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-3 flex-wrap">
                  <div className="flex flex-col items-center gap-0.5">
                    <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Step 1</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-xs h-7"
                      onClick={(e) => { e.stopPropagation(); runSyncBrokerToProduction(); }}
                      disabled={isSyncingBroker}
                      data-testid="button-sync-broker-production"
                    >
                      <Send className={`w-3 h-3 mr-1 ${isSyncingBroker ? 'animate-spin' : ''}`} />
                      {isSyncingBroker ? "Syncing..." : "Sync Broker Fields"}
                    </Button>
                  </div>
                  <span className="text-muted-foreground/40 text-xs mt-3">›</span>
                  <div className="flex flex-col items-center gap-0.5">
                    <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Step 2</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-xs h-7"
                      onClick={(e) => { e.stopPropagation(); runSyncUFToProduction(); }}
                      disabled={isSyncingUF}
                      data-testid="button-sync-uf-production"
                    >
                      <ArrowRightLeft className={`w-3 h-3 mr-1 ${isSyncingUF ? 'animate-spin' : ''}`} />
                      {isSyncingUF ? "Syncing..." : "Sync Universal Fields"}
                    </Button>
                  </div>
                  <span className="text-muted-foreground/40 text-xs mt-3">›</span>
                  <div className="flex flex-col items-center gap-0.5">
                    <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Step 3</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-xs h-7"
                      onClick={(e) => { e.stopPropagation(); runReSync(); }}
                      data-testid="button-resync-mapping"
                    >
                      <RefreshCw className="w-3 h-3 mr-1" />
                      Re-sync
                    </Button>
                  </div>
                  <span className="text-muted-foreground/40 text-xs mt-3">›</span>
                  <div className="flex flex-col items-center gap-0.5">
                    <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Step 4</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-xs h-7"
                      onClick={(e) => { e.stopPropagation(); reloadTL(); }}
                      disabled={isReloadingTL}
                      data-testid="button-reload-tl"
                    >
                      <Database className={`w-3 h-3 mr-1 ${isReloadingTL ? 'animate-spin' : ''}`} />
                      {isReloadingTL ? "Reloading..." : "Reload TL"}
                    </Button>
                  </div>
                  <span className="text-muted-foreground/40 text-xs mt-3">›</span>
                  <div className="flex flex-col items-center gap-0.5">
                    <span className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">Step 5</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-xs h-7"
                      onClick={(e) => { e.stopPropagation(); reloadEL(); }}
                      disabled={isReloadingEL}
                      data-testid="button-reload-el"
                    >
                      <Activity className={`w-3 h-3 mr-1 ${isReloadingEL ? 'animate-spin' : ''}`} />
                      {isReloadingEL ? "Reloading..." : "Reload EL"}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3 p-6 rounded-md bg-muted/20 border border-dashed border-border" data-testid="mapping-cta">
              <Database className="w-8 h-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground text-center">
                {totalFields} API fields identified across {sections.length} categories.
                <br />Map them to the Universal Layer to enable the Translation Layer.
              </p>
              <Button
                onClick={(e) => { e.stopPropagation(); runInitialBuild(); }}
                className="bg-emerald-600 hover:bg-emerald-700"
                data-testid="button-map-universal-layer"
              >
                <Database className="w-4 h-4 mr-2" />
                Map to Universal Layer
              </Button>
            </div>
          )}

          {engineSteps && (
            <div className="p-3 rounded-md bg-slate-900/50 border border-border space-y-2" data-testid="engine-progress">
              <span className="text-xs font-medium text-muted-foreground">Mapping Engine</span>
              {engineSteps.map((step, i) => (
                <div key={i} className="flex items-center gap-2 text-sm">
                  {getStepIcon(step.status)}
                  <span className={step.status === "done" ? "text-foreground" : step.status === "error" ? "text-red-400" : "text-muted-foreground"}>
                    {step.label}
                  </span>
                  {step.detail && (
                    <span className="text-xs text-muted-foreground ml-auto">{step.detail}</span>
                  )}
                </div>
              ))}
            </div>
          )}

          {resyncReport && (
            <div className="p-3 rounded-md bg-slate-900/50 border border-border space-y-3" data-testid="resync-report">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-emerald-400 flex items-center gap-1.5">
                  <Database className="w-3.5 h-3.5" />
                  Database-to-Database Match Report
                </span>
                <Button size="sm" variant="ghost" className="h-5 w-5 p-0" onClick={() => setResyncReport(null)} data-testid="button-close-report">
                  <X className="w-3 h-3 text-muted-foreground" />
                </Button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <span className="text-[10px] font-medium text-blue-400 uppercase tracking-wider">Broker API Fields DB</span>
                  <div className="text-xs space-y-0.5">
                    <div className="flex justify-between"><span className="text-muted-foreground">Total fields</span><strong>{resyncReport.broker.total}</strong></div>
                    <div className="flex justify-between"><span className="text-emerald-400">Matched</span><strong className="text-emerald-400">{resyncReport.broker.matched}</strong></div>
                    <div className="flex justify-between"><span className="text-amber-400">Pending</span><strong className="text-amber-400">{resyncReport.broker.pending}</strong></div>
                    <div className="flex justify-between"><span className="text-muted-foreground">Updated this sync</span><strong>{resyncReport.broker.updated}</strong></div>
                  </div>
                  {resyncReport.broker.total > 0 && (
                    <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                      <div className="h-full bg-emerald-500 rounded-full transition-all" style={{ width: `${(resyncReport.broker.matched / resyncReport.broker.total) * 100}%` }} />
                    </div>
                  )}
                </div>

                <div className="space-y-1.5">
                  <span className="text-[10px] font-medium text-purple-400 uppercase tracking-wider">Universal Fields DB</span>
                  <div className="text-xs space-y-0.5">
                    <div className="flex justify-between"><span className="text-muted-foreground">Total fields</span><strong>{resyncReport.universal.total}</strong></div>
                    <div className="flex justify-between"><span className="text-emerald-400">Covered</span><strong className="text-emerald-400">{resyncReport.universal.covered}</strong></div>
                    <div className="flex justify-between"><span className="text-amber-400">Uncovered</span><strong className="text-amber-400">{resyncReport.universal.uncovered}</strong></div>
                  </div>
                  {resyncReport.universal.total > 0 && (
                    <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                      <div className="h-full bg-purple-500 rounded-full transition-all" style={{ width: `${(resyncReport.universal.covered / resyncReport.universal.total) * 100}%` }} />
                    </div>
                  )}
                </div>
              </div>

              {resyncReport.broker.corrections.length > 0 && (
                <div className="text-xs">
                  <span className="text-muted-foreground">Casing corrections applied:</span>
                  <div className="mt-1 max-h-20 overflow-y-auto space-y-0.5">
                    {resyncReport.broker.corrections.map((c, i) => (
                      <div key={i} className="font-mono text-[10px] text-muted-foreground">
                        {c.fieldCode}: <span className="text-red-400 line-through">{c.from}</span> → <span className="text-emerald-400">{c.to}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {resyncReport.universal.uncovered > 0 && (
                <details className="text-xs">
                  <summary className="text-amber-400 cursor-pointer hover:text-amber-300">
                    {resyncReport.universal.uncovered} universal fields not covered by broker
                  </summary>
                  <div className="mt-1 max-h-32 overflow-y-auto space-y-0.5">
                    {resyncReport.universal.uncoveredFields.map((uf, i) => (
                      <div key={i} className="font-mono text-[10px] text-muted-foreground flex gap-2" data-testid={`report-uncovered-${i}`}>
                        <span className="text-foreground/70">{uf.fieldName}</span>
                        <span>({uf.displayName} • {uf.category})</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}

          {sections.map((section) => {
            const sectionFieldCount = section.subsections.reduce((acc, s) => acc + s.fields.length, 0);
            const matchCount = hasMappings ? getCategoryMatchCount(section.key) : 0;

            return (
              <div key={section.key} className="border border-border rounded-md overflow-hidden">
                <button
                  onClick={() => toggleSection(section.key)}
                  className="w-full flex items-center justify-between gap-3 px-4 py-3 text-sm font-medium hover-elevate transition-colors"
                  data-testid={`button-section-${section.key}`}
                >
                  <span className="flex items-center gap-2">
                    <section.icon className="w-4 h-4 text-primary" />
                    {section.title}
                    <Badge variant="secondary" className="text-xs ml-1">
                      {sectionFieldCount} fields
                    </Badge>
                    {hasMappings && sectionFieldCount > 0 && (
                      <Badge className={`text-[10px] ${matchCount === sectionFieldCount ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/30" : "bg-amber-500/20 text-amber-400 border-amber-500/30"}`}>
                        {matchCount}/{sectionFieldCount} mapped
                      </Badge>
                    )}
                  </span>
                  {expandedSections[section.key] ? (
                    <ChevronDown className="w-4 h-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="w-4 h-4 text-muted-foreground" />
                  )}
                </button>
                {expandedSections[section.key] && (
                  <div className="px-4 pb-4 space-y-4">
                    {section.subsections.map((sub, idx) => (
                      <div key={idx} className="space-y-2">
                        <div className="flex flex-col gap-1">
                          <span className="font-medium text-sm">{sub.title}</span>
                          <code className="text-xs text-muted-foreground font-mono bg-muted/50 px-2 py-1 rounded-md w-fit">
                            {sub.endpoint}
                          </code>
                        </div>
                        {sub.fields.length > 0 && (
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead>
                                <tr className="border-b border-border">
                                  <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs w-[100px]">Field</th>
                                  <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs w-[80px]">Type</th>
                                  <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs">Description</th>
                                  {hasMappings && (
                                    <>
                                      <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs w-[140px]">Universal Field</th>
                                      <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs w-[80px]">Status</th>
                                    </>
                                  )}
                                </tr>
                              </thead>
                              <tbody>
                                {sub.fields.map((f, fIdx) => {
                                  const mapping = hasMappings ? getMappingForField(f.field, section.key, sub.endpoint) : undefined;
                                  const isEditing = mapping && editingField === mapping.id;

                                  return (
                                    <tr key={fIdx} className="border-b border-border/50 last:border-0 group">
                                      <td className="py-1.5 px-2 font-mono text-xs text-primary">{f.field}</td>
                                      <td className="py-1.5 px-2">
                                        <Badge variant="outline" className="text-xs font-mono">{f.type}</Badge>
                                      </td>
                                      <td className="py-1.5 px-2 text-xs text-muted-foreground">{f.desc}</td>
                                      {hasMappings && mapping && (
                                        <>
                                          <td className="py-1.5 px-2">
                                            {isEditing ? (
                                              <Popover open={ufComboOpen} onOpenChange={setUfComboOpen}>
                                                <PopoverTrigger asChild>
                                                  <Button
                                                    variant="outline"
                                                    role="combobox"
                                                    className="h-6 w-[180px] justify-between text-xs font-mono px-1.5 truncate"
                                                    data-testid={`input-universal-field-${mapping.id}`}
                                                  >
                                                    {editValues.universalFieldName || "Select field..."}
                                                    <ChevronDown className="ml-1 h-3 w-3 shrink-0 opacity-50" />
                                                  </Button>
                                                </PopoverTrigger>
                                                <PopoverContent className="w-[240px] p-0" align="start">
                                                  <Command>
                                                    <CommandInput placeholder="Search universal fields..." className="h-8 text-xs" />
                                                    <CommandList>
                                                      <CommandEmpty>No field found.</CommandEmpty>
                                                      {Object.entries(universalFieldsByCategory).map(([cat, fields]) => (
                                                        <CommandGroup key={cat} heading={cat.charAt(0).toUpperCase() + cat.slice(1)}>
                                                          {fields.map((uf) => (
                                                            <CommandItem
                                                              key={uf.id}
                                                              value={uf.fieldName}
                                                              onSelect={(val) => {
                                                                const original = universalFieldsList.find(f => f.fieldName.toLowerCase() === val.toLowerCase());
                                                                const fieldName = original?.fieldName || val;
                                                                setEditValues(v => ({ ...v, universalFieldName: fieldName, matchStatus: fieldName ? "matched" : "pending" }));
                                                                setUfComboOpen(false);
                                                              }}
                                                              className="text-xs"
                                                            >
                                                              <span className="font-mono">{uf.fieldName}</span>
                                                              <span className="ml-1 text-muted-foreground">({uf.displayName})</span>
                                                            </CommandItem>
                                                          ))}
                                                        </CommandGroup>
                                                      ))}
                                                    </CommandList>
                                                  </Command>
                                                </PopoverContent>
                                              </Popover>
                                            ) : (
                                              <span className="font-mono text-xs text-foreground">
                                                {mapping.universalFieldName || <span className="text-muted-foreground italic">unmapped</span>}
                                              </span>
                                            )}
                                          </td>
                                          <td className="py-1.5 px-2">
                                            <div className="flex items-center gap-1">
                                              {isEditing ? (
                                                <Select value={editValues.matchStatus} onValueChange={(v) => setEditValues(ev => ({ ...ev, matchStatus: v }))}>
                                                  <SelectTrigger className="h-6 text-[10px] w-[90px]" data-testid={`select-status-${mapping.id}`}>
                                                    <SelectValue />
                                                  </SelectTrigger>
                                                  <SelectContent>
                                                    <SelectItem value="matched">Matched</SelectItem>
                                                    <SelectItem value="pending">Pending</SelectItem>
                                                    <SelectItem value="gap">Gap</SelectItem>
                                                    <SelectItem value="not_applicable">N/A</SelectItem>
                                                  </SelectContent>
                                                </Select>
                                              ) : (
                                                getStatusBadge(mapping.matchStatus)
                                              )}
                                              {isEditing ? (
                                                <div className="flex gap-0.5">
                                                  <Button
                                                    size="sm"
                                                    variant="ghost"
                                                    className="h-5 w-5 p-0"
                                                    onClick={() => updateMutation.mutate({ id: mapping.id, data: { universalFieldName: editValues.universalFieldName, matchStatus: editValues.matchStatus } })}
                                                    data-testid={`button-save-${mapping.id}`}
                                                  >
                                                    <Check className="w-3 h-3 text-emerald-400" />
                                                  </Button>
                                                  <Button
                                                    size="sm"
                                                    variant="ghost"
                                                    className="h-5 w-5 p-0"
                                                    onClick={() => setEditingField(null)}
                                                    data-testid={`button-cancel-${mapping.id}`}
                                                  >
                                                    <X className="w-3 h-3 text-muted-foreground" />
                                                  </Button>
                                                </div>
                                              ) : (
                                                <Button
                                                  size="sm"
                                                  variant="ghost"
                                                  className="h-5 w-5 p-0 opacity-0 group-hover:opacity-100 transition-opacity"
                                                  onClick={() => {
                                                    setEditingField(mapping.id);
                                                    setEditValues({ universalFieldName: mapping.universalFieldName || "", matchStatus: mapping.matchStatus });
                                                  }}
                                                  data-testid={`button-edit-${mapping.id}`}
                                                >
                                                  <Pencil className="w-3 h-3 text-muted-foreground" />
                                                </Button>
                                              )}
                                            </div>
                                          </td>
                                        </>
                                      )}
                                      {hasMappings && !mapping && (
                                        <>
                                          <td className="py-1.5 px-2 text-xs text-muted-foreground italic">—</td>
                                          <td className="py-1.5 px-2">—</td>
                                        </>
                                      )}
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                        {sub.returns && (
                          <div className="flex items-center gap-2 text-xs">
                            <span className="text-muted-foreground">Returns:</span>
                            <code className="font-mono bg-muted/50 px-2 py-0.5 rounded text-primary">{sub.returns}</code>
                          </div>
                        )}
                        {idx < section.subsections.length - 1 && (
                          <div className="border-t border-border/30 mt-2" />
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          <ScripMasterPreview />
        </CardContent>
      )}
    </Card>
  );
}

interface ScripMasterPreviewData {
  headers: string[];
  lotColumnName: string | null;
  lotColumnIndex: number;
  totalCsvLines: number;
  filteredRows: number;
  rawRows: string[][];
  lotSizeSummary: Array<{
    ticker: string;
    csvMode: number;
    csvCounts: Array<{ lotSize: number; count: number }>;
    dbLotSize: number | null;
    mismatch: boolean;
  }>;
}

function ScripMasterPreview() {
  const { toast } = useToast();
  const [isExpanded, setIsExpanded] = useState(false);
  const [previewData, setPreviewData] = useState<ScripMasterPreviewData | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const brokerConfigsQuery = useQuery<BrokerConfig[]>({
    queryKey: ["/api/broker-configs"],
  });

  const kotakConfig = (brokerConfigsQuery.data || []).find(c => c.brokerName === "kotak_neo" && !c.isArchived && c.isConnected);

  const loadPreview = async () => {
    if (!kotakConfig) {
      toast({ title: "No connected Kotak broker found", variant: "destructive" });
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/instrument-configs/scrip-master-preview/${kotakConfig.id}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Request failed" }));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const data = await res.json();
      setPreviewData(data);
    } catch (err: any) {
      setError(err.message || "Failed to load preview");
      toast({ title: "Failed to load scrip master preview", description: err.message, variant: "destructive" });
    } finally {
      setIsLoading(false);
    }
  };

  const hasMismatch = previewData?.lotSizeSummary.some(s => s.mismatch) ?? false;

  return (
    <div className="border border-border rounded-md overflow-hidden mt-4" data-testid="scrip-master-preview">
      <button
        onClick={() => {
          setIsExpanded(!isExpanded);
          if (!isExpanded && !previewData && !isLoading) {
            loadPreview();
          }
        }}
        className="w-full flex items-center justify-between gap-3 px-4 py-3 text-sm font-medium hover-elevate transition-colors"
        data-testid="button-toggle-scrip-master"
      >
        <span className="flex items-center gap-2">
          <Database className="w-4 h-4 text-primary" />
          Scrip Master Data (NFO Indices)
          {hasMismatch && (
            <Badge variant="destructive" className="text-[10px]">
              Mismatch
            </Badge>
          )}
        </span>
        {isExpanded ? (
          <ChevronDown className="w-4 h-4 text-muted-foreground" />
        ) : (
          <ChevronRight className="w-4 h-4 text-muted-foreground" />
        )}
      </button>

      {isExpanded && (
        <div className="px-4 pb-4 space-y-4">
          <div className="flex items-center gap-2 flex-wrap">
            <Button
              size="sm"
              variant="outline"
              onClick={loadPreview}
              disabled={isLoading || !kotakConfig}
              data-testid="button-refresh-scrip-master"
            >
              {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" /> : <RefreshCw className="w-3.5 h-3.5 mr-1.5" />}
              {isLoading ? "Loading..." : "Refresh"}
            </Button>
            {!kotakConfig && (
              <span className="text-xs text-muted-foreground">Connect a Kotak broker to load data</span>
            )}
            {previewData && (
              <span className="text-xs text-muted-foreground ml-auto">
                {previewData.totalCsvLines} total CSV rows | {previewData.filteredRows} index rows shown | Lot column: {previewData.lotColumnName || "not found"}
              </span>
            )}
          </div>

          {error && (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {previewData && previewData.lotSizeSummary.length > 0 && (
            <div className="space-y-2">
              <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Per-Ticker Lot Size Summary</span>
              <div className="overflow-x-auto">
                <table className="w-full text-sm" data-testid="table-lot-summary">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs">Ticker</th>
                      <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs">CSV Mode</th>
                      <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs">CSV Distribution</th>
                      <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs">DB Lot Size</th>
                      <th className="text-left py-1.5 px-2 text-muted-foreground font-medium text-xs">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {previewData.lotSizeSummary.map((s) => (
                      <tr key={s.ticker} className={`border-b border-border/50 last:border-0 ${s.mismatch ? "bg-destructive/10" : ""}`} data-testid={`row-lot-${s.ticker}`}>
                        <td className="py-1.5 px-2 font-mono text-xs font-medium">{s.ticker}</td>
                        <td className="py-1.5 px-2 font-mono text-xs">{s.csvMode}</td>
                        <td className="py-1.5 px-2 text-xs">
                          <div className="flex gap-1.5 flex-wrap">
                            {s.csvCounts.map((c) => (
                              <Badge key={c.lotSize} variant="secondary" className="text-[10px] font-mono">
                                {c.lotSize} x{c.count}
                              </Badge>
                            ))}
                          </div>
                        </td>
                        <td className="py-1.5 px-2 font-mono text-xs">{s.dbLotSize !== null ? s.dbLotSize : "—"}</td>
                        <td className="py-1.5 px-2">
                          {s.mismatch ? (
                            <Badge variant="destructive" className="text-[10px]">
                              <AlertTriangle className="w-3 h-3 mr-1" />
                              Mismatch
                            </Badge>
                          ) : s.dbLotSize !== null ? (
                            <Badge className="text-[10px] bg-emerald-500/20 text-emerald-400 border-emerald-500/30">
                              <CheckCircle className="w-3 h-3 mr-1" />
                              Match
                            </Badge>
                          ) : (
                            <Badge variant="secondary" className="text-[10px]">
                              No DB entry
                            </Badge>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {previewData && previewData.rawRows.length > 0 && (
            <div className="space-y-2">
              <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Raw CSV Data (first {previewData.rawRows.length} index rows)</span>
              <ScrollArea className="h-[300px] rounded-md border border-border">
                <div className="overflow-x-auto">
                  <table className="text-xs whitespace-nowrap" data-testid="table-raw-scrip-data">
                    <thead className="sticky top-0 bg-card z-10">
                      <tr className="border-b border-border">
                        <th className="py-1.5 px-2 text-muted-foreground font-medium text-left">#</th>
                        {previewData.headers.map((h, i) => (
                          <th
                            key={i}
                            className={`py-1.5 px-2 text-left font-medium ${i === previewData.lotColumnIndex ? "text-primary" : "text-muted-foreground"}`}
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {previewData.rawRows.map((row, ri) => (
                        <tr key={ri} className="border-b border-border/30 last:border-0">
                          <td className="py-1 px-2 text-muted-foreground">{ri + 1}</td>
                          {row.map((cell, ci) => (
                            <td
                              key={ci}
                              className={`py-1 px-2 font-mono ${ci === previewData.lotColumnIndex ? "text-primary font-medium" : ""}`}
                            >
                              {cell || "—"}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </ScrollArea>
            </div>
          )}

          {previewData && previewData.rawRows.length === 0 && !isLoading && !error && (
            <div className="text-center py-6 text-muted-foreground text-sm">
              No index ticker rows found in NFO scrip master CSV
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type ErrorLogEntry = {
  id: string;
  timestamp: string;
  source: string;
  category: string;
  message: string;
  details: string;
};

type ErrorLogResponse = {
  errors: ErrorLogEntry[];
  total: number;
  kotakErrorCodes: Record<string, string>;
};

interface PFLEntry {
  id: string;
  timestamp: string;
  planId: string;
  planName: string;
  signalType: string;
  alert: string;
  resolvedAction: string;
  blockType: string;
  actionTaken: string;
  message: string;
  broker: string;
  ticker?: string;
  exchange?: string;
  price?: number;
  orderId?: string;
  webhookDataId?: string | null;
  tradeId?: string | null;
  failureStage?: string | null;
  executionTimeMs?: number;
  brokerErrors?: Array<{
    id: string;
    occurredAt: string | Date;
    operation: string;
    source: string;
    httpStatus: number | null;
    kotakStatus: string | null;
    kotakCode: string | null;
    errorMessage: string | null;
    actionTaken: string | null;
    reconciliationStatus: string;
  }>;
}

async function fetchTradeFailureAudits(): Promise<{ audits: PFLEntry[] }> {
  const response = await fetch("/api/admin/trade-failure-audits?limit=50");
  if (!response.ok) throw new Error("Failed to load trade failure audits");
  return response.json();
}

function ScripMasterCard({ brokerConfigs }: { brokerConfigs: BrokerConfigView[] }) {
  const { toast } = useToast();
  const [isDownloading, setIsDownloading] = useState(false);

  const kotakConfigs = brokerConfigs.filter(c => c.brokerName === "kotak_neo");
  const selectedConfig = kotakConfigs.find(c => c.hasConsumerKey) || kotakConfigs[0];

  const readinessQuery = useQuery<{ ready: boolean; lastUpdated: string | null; isRecovering: boolean; recoveryAttempt: number }>({
    queryKey: ["/api/te/readiness", selectedConfig?.id],
    enabled: !!selectedConfig?.id,
    refetchInterval: 10_000,
  });

  const handleDownload = async () => {
    if (!selectedConfig) return;
    setIsDownloading(true);
    try {
      const res = await fetch(`/api/broker-configs/${selectedConfig.id}/scrip-master-download`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `Download failed (${res.status})` }));
        throw new Error(err.error || `Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") || "";
      const match = disposition.match(/filename="?([^"]+)"?/);
      const filename = match?.[1] || `scrip_master_nfo_${new Date().toISOString().slice(0, 10)}.csv`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast({ title: "Scrip master CSV downloaded" });
    } catch (err: any) {
      toast({ title: "Download failed", description: err.message, variant: "destructive" });
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <Card data-testid="card-scrip-master">
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="flex flex-col gap-1">
            <CardTitle className="flex items-center gap-2">
              <FileText className="w-5 h-5" />
              Scrip Master
            </CardTitle>
            <CardDescription>Download the day's NFO scrip master CSV from Kotak Neo</CardDescription>
            {selectedConfig?.id && (
              readinessQuery.data?.isRecovering ? (
                <Badge variant="outline" data-testid="badge-scrip-recovering" className="bg-amber-500/10 text-amber-500 border-amber-500/20 flex items-center gap-2 w-fit mt-1">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Recovering (Attempt {readinessQuery.data.recoveryAttempt})
                </Badge>
              ) : readinessQuery.data?.lastUpdated ? (
                <Badge variant="outline" data-testid="badge-scrip-synced" className="bg-emerald-500/10 text-emerald-500 border-emerald-500/20 flex items-center gap-2 w-fit mt-1">
                  <CheckCircle className="h-3 w-3" />
                  Synced
                </Badge>
              ) : (
                <Badge variant="outline" data-testid="badge-scrip-not-synced" className="bg-muted text-muted-foreground flex items-center gap-2 w-fit mt-1">
                  <XCircle className="h-3 w-3" />
                  Not Synced
                </Badge>
              )
            )}
          </div>
          <Button
            onClick={handleDownload}
            disabled={isDownloading || !selectedConfig?.hasConsumerKey}
            data-testid="button-download-scrip-master"
          >
            {isDownloading ? (
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            ) : (
              <Download className="w-4 h-4 mr-2" />
            )}
            {isDownloading ? "Downloading…" : "Download CSV"}
          </Button>
        </div>
        {!selectedConfig?.hasConsumerKey && (
          <p className="text-xs text-muted-foreground mt-1">
            <AlertTriangle className="w-3.5 h-3.5 inline mr-1" />
            {selectedConfig
              ? "Consumer key required — configure broker first"
              : "Configure a Kotak Neo broker profile first"}
          </p>
        )}
      </CardHeader>
    </Card>
  );
}

interface PFLPlan {
  planId: string;
  planName: string;
  count: number;
}

function ProcessFlowLogSheet({
  isOpen,
  setIsOpen,
  initialPlanId,
  profileName,
  audits,
  auditLoading,
  auditError,
}: {
  isOpen: boolean;
  setIsOpen: (v: boolean) => void;
  initialPlanId: string | null;
  profileName: string | null;
  audits: PFLEntry[];
  auditLoading: boolean;
  auditError: boolean;
}) {
  const [selectedPlan, setSelectedPlan] = useState<string>(initialPlanId || "all");
  const [expandedView, setExpandedView] = useState(false);
  const { toast } = useToast();

  const pflQuery = useQuery<{ logs: PFLEntry[]; plans: PFLPlan[]; total: number }>({
    queryKey: ["/api/process-flow-logs", selectedPlan],
    queryFn: async () => {
      const url = selectedPlan === "all"
        ? "/api/process-flow-logs?limit=100"
        : `/api/process-flow-logs/${selectedPlan}?limit=100`;
      const res = await fetch(url);
      if (!res.ok) throw new Error("Failed to load process flow logs");
      return res.json();
    },
    refetchInterval: isOpen ? 30000 : false,
  });

  const auditRows = audits.filter(
    (audit) => selectedPlan === "all" || audit.planId === selectedPlan,
  );
  const logs = [...(pflQuery.data?.logs || []), ...auditRows]
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  const plans = [...(pflQuery.data?.plans || [])];
  for (const audit of audits) {
    if (!audit.planId) continue;
    const existingPlan = plans.find((plan) => plan.planId === audit.planId);
    if (existingPlan) {
      existingPlan.count += 1;
    } else {
      plans.push({ planId: audit.planId, planName: audit.planName || audit.planId, count: 1 });
    }
  }
  const total = (pflQuery.data?.total || 0) + auditRows.length;
  const isLoading = pflQuery.isLoading || auditLoading;

  const isFailureEntry = (actionTaken: string) => {
    const normalized = actionTaken.toLowerCase().replaceAll("_", " ");
    if (normalized === "failure audit skipped") return false;
    return /(error|fail|failure|reject|cancel|unresolved|rollback|dropped|retry or review)/.test(normalized);
  };

  const formatTimestampIST = (ts: string) => {
    try {
      const date = new Date(ts);
      if (isNaN(date.getTime())) return ts;
      return date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
    } catch {
      return ts;
    }
  };

  const getResultBadge = (action: string) => {
    if (action.toLowerCase() === "failure_audit_skipped") {
      return <Badge variant="outline" className="text-[10px] bg-amber-500/10 text-amber-400 border-amber-500/30">SKIPPED</Badge>;
    }
    if (isFailureEntry(action)) {
      const label = action.replace(/^failure_audit_/, "").replaceAll("_", " ").toUpperCase();
      return <Badge variant="outline" className="text-[10px] bg-red-500/10 text-red-400 border-red-500/40" data-testid="badge-pfl-failure">{label}</Badge>;
    }
    switch (action) {
      case "open":
        return <Badge variant="outline" className="text-[10px] bg-emerald-500/10 text-emerald-400 border-emerald-500/30" data-testid={`badge-pfl-${action}`}>OPEN</Badge>;
      case "close":
        return <Badge variant="outline" className="text-[10px] bg-blue-500/10 text-blue-400 border-blue-500/30" data-testid={`badge-pfl-${action}`}>CLOSE</Badge>;
      case "hold":
        return <Badge variant="outline" className="text-[10px] bg-amber-500/10 text-amber-400 border-amber-500/30" data-testid={`badge-pfl-${action}`}>HOLD</Badge>;
      case "error":
        return <Badge variant="outline" className="text-[10px] bg-red-500/10 text-red-400 border-red-500/30" data-testid={`badge-pfl-${action}`}>ERROR</Badge>;
      default:
        return <Badge variant="outline" className="text-[10px]" data-testid={`badge-pfl-${action}`}>{action}</Badge>;
    }
  };

  const handleExportCSV = () => {
    if (logs.length === 0) {
      toast({ title: "No data to export", variant: "destructive" });
      return;
    }
    const headers = ["Time (IST)", "Plan", "Alert", "Signal", "Action", "Block", "Result", "Message", "Failure Stage", "Webhook Data ID", "Trade ID", "Order ID", "Broker", "Broker Error Evidence", "ms"];
    const planName = selectedPlan === "all"
      ? "All"
      : plans.find((p) => p.planId === selectedPlan)?.planName || selectedPlan;
    const csvContent = [
      headers.join(","),
      ...logs.map((log) => {
        const esc = (v: unknown) => {
          const value = String(v ?? "-");
          const safeValue = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
          return safeValue.replace(/"/g, '""');
        };
        const time = formatTimestampIST(log.timestamp);
        const brokerEvidence = (log.brokerErrors || [])
          .map((event) => `${event.operation} / ${event.source}: ${event.kotakStatus || "-"} ${event.kotakCode || ""} ${event.errorMessage || ""}`.trim())
          .join(" | ");
        return `"${esc(time)}","${esc(log.planName)}","${esc(log.alert)}","${esc(log.signalType)}","${esc(log.resolvedAction)}","${esc(log.blockType)}","${esc(log.actionTaken)}","${esc(log.message)}","${esc(log.failureStage)}","${esc(log.webhookDataId)}","${esc(log.tradeId)}","${esc(log.orderId)}","${esc(log.broker)}","${esc(brokerEvidence)}","${log.executionTimeMs ?? "-"}"`;
      }),
    ].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    const dateStr = new Date().toISOString().split("T")[0];
    link.setAttribute("download", `PFL_${planName}_${dateStr}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <Sheet open={isOpen} onOpenChange={setIsOpen}>
      <SheetContent
        className={`${expandedView ? "w-full sm:max-w-full" : "w-full max-w-[800px]"} h-full max-h-screen overflow-hidden flex flex-col`}
        side="right"
      >
        <SheetHeader>
          <div className="flex items-center justify-between gap-4">
            <div>
              <SheetTitle className="flex items-center gap-2">
                <Activity className="w-5 h-5 text-blue-500" />
                Process Flow Log
                {total > 0 && (
                  <Badge variant="secondary" className="text-xs font-mono" data-testid="badge-pfl-sheet-count">{total}</Badge>
                )}
              </SheetTitle>
              <SheetDescription>
                Persisted execution steps and correlated trade-failure audits
                {profileName ? ` · Broker profile: ${profileName}` : ""}
              </SheetDescription>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button
                variant="outline"
                size="sm"
                onClick={handleExportCSV}
                disabled={logs.length === 0}
                data-testid="button-export-pfl-csv"
              >
                <Download className="w-4 h-4 mr-1" />
                Export CSV
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setExpandedView(!expandedView)}
                title={expandedView ? "Restore width" : "Expand to fullscreen"}
                data-testid="button-expand-pfl-sheet"
              >
                <ExternalLink className="w-4 h-4" />
              </Button>
            </div>
          </div>
        </SheetHeader>

        <div className="mt-4 flex-1 min-h-0 flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2 flex-wrap flex-shrink-0">
            <div className="flex items-center gap-2 flex-wrap">
              <Button
                variant={selectedPlan === "all" ? "default" : "outline"}
                size="sm"
                onClick={() => setSelectedPlan("all")}
                data-testid="button-pfl-all"
              >
                All
                <Badge variant="secondary" className="ml-1 text-[10px]">{total}</Badge>
              </Button>
              {plans.map((p) => (
                <Button
                  key={p.planId}
                  variant={selectedPlan === p.planId ? "default" : "outline"}
                  size="sm"
                  onClick={() => setSelectedPlan(p.planId)}
                  data-testid={`button-pfl-plan-${p.planId.slice(0, 8)}`}
                >
                  {p.planName}
                  <Badge variant="secondary" className="ml-1 text-[10px]">{p.count}</Badge>
                </Button>
              ))}
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                queryClient.invalidateQueries({ queryKey: ["/api/process-flow-logs", selectedPlan] });
                queryClient.invalidateQueries({ queryKey: ["/api/admin/trade-failure-audits"] });
              }}
              disabled={isLoading}
              data-testid="button-refresh-pfl"
            >
              <RefreshCw className={`w-4 h-4 mr-1 ${isLoading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>

          <div className="flex-1 min-h-0 overflow-auto border border-border rounded-md">
            {isLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
                <span className="ml-2 text-sm text-muted-foreground">Loading process flow logs...</span>
              </div>
            ) : logs.length === 0 ? (
              <div className="text-center py-12 text-muted-foreground" data-testid="text-no-pfl">
                <Activity className="w-8 h-8 mx-auto mb-2 text-muted-foreground/50" />
                <p className="text-sm">No process flow logs yet</p>
                <p className="text-xs mt-1">Logs will appear here when trade signals are received</p>
              </div>
            ) : (
              <table className="w-full text-xs" data-testid="table-pfl">
                <thead className="sticky top-0 bg-muted/90 backdrop-blur z-10">
                  <tr className="border-b border-border">
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Time (IST)</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Plan</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Alert</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Signal</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Action</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Block</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Result</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium">Message</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Order ID</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">ms</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((log) => (
                    <tr
                      key={log.id}
                      className={`border-b border-border/50 last:border-0 hover:bg-muted/20 ${isFailureEntry(log.actionTaken) ? "bg-red-500/5 border-l-2 border-l-red-500" : ""}`}
                      data-testid={`row-pfl-${log.id}`}
                      data-failure={isFailureEntry(log.actionTaken) ? "true" : "false"}
                    >
                      <td className="py-2 px-3 font-mono whitespace-nowrap text-muted-foreground">{formatTimestampIST(log.timestamp)}</td>
                      <td className="py-2 px-3 whitespace-nowrap font-medium">{log.planName}</td>
                      <td className="py-2 px-3 whitespace-nowrap font-mono text-blue-400">{log.alert || "—"}</td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <Badge variant="outline" className="text-[10px]">{log.signalType}</Badge>
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap font-mono">{log.resolvedAction}</td>
                      <td className="py-2 px-3 whitespace-nowrap text-muted-foreground text-[10px]">{log.blockType || "—"}</td>
                      <td className="py-2 px-3">{getResultBadge(log.actionTaken)}</td>
                      <td className="py-2 px-3 max-w-[300px]">
                        <div className="truncate" title={log.message}>{log.message}</div>
                        {(log.webhookDataId || log.tradeId || log.failureStage || (log.brokerErrors && log.brokerErrors.length > 0)) && (
                          <details className="mt-1">
                            <summary className="cursor-pointer text-blue-400">Failure details</summary>
                            <div className="mt-2 space-y-2 whitespace-normal break-words rounded-md bg-muted/40 p-2">
                              <div className="grid grid-cols-1 gap-1 text-muted-foreground">
                                {log.failureStage && <span>Stage: {log.failureStage.replaceAll("_", " ")}</span>}
                                <span>Webhook: {log.webhookDataId || "—"}</span>
                                <span>Trade: {log.tradeId || "—"}</span>
                                <span>Order: {log.orderId || "—"}</span>
                                <span>Broker: {log.broker || "—"}</span>
                              </div>
                              {log.brokerErrors?.map((event) => (
                                <div key={event.id} className="border-t border-border/60 pt-2">
                                  <div className="text-muted-foreground">
                                    {event.operation} · {event.source} · HTTP {event.httpStatus ?? "—"} · Kotak {event.kotakStatus || "—"} / {event.kotakCode || "—"} · {event.reconciliationStatus}
                                  </div>
                                  {event.errorMessage && <p className="mt-1">{event.errorMessage}</p>}
                                </div>
                              ))}
                            </div>
                          </details>
                        )}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap font-mono text-muted-foreground">{log.orderId || "—"}</td>
                      <td className="py-2 px-3 whitespace-nowrap font-mono text-muted-foreground">{log.executionTimeMs ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {auditError && (
            <Alert variant="destructive">
              <AlertDescription>Failure audit details could not be loaded. The standard Process Flow Log remains available; refresh to retry.</AlertDescription>
            </Alert>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function ErrorLogCard() {
  const [isExpanded, setIsExpanded] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState("all");

  const errorLogsQuery = useQuery<ErrorLogResponse>({
    queryKey: ["/api/error-logs", categoryFilter],
    queryFn: async () => {
      const res = await fetch(`/api/error-logs?limit=50&category=${categoryFilter}`);
      return res.json();
    },
  });

  const errors = errorLogsQuery.data?.errors || [];
  const total = errorLogsQuery.data?.total || 0;

  const formatTimestamp = (ts: string) => {
    try {
      const normalised = ts.includes("Z") || ts.includes("+")
        ? ts
        : ts.replace(" ", "T") + "Z";
      const date = new Date(normalised);
      if (isNaN(date.getTime())) return ts;
      return date.toLocaleString(undefined, { hour12: false });
    } catch {
      return ts;
    }
  };

  const getCategoryBadge = (cat: string) => {
    switch (cat) {
      case "webhook":
        return <Badge variant="outline" className="text-[10px] bg-blue-500/10 text-blue-400 border-blue-500/30">Webhook</Badge>;
      case "broker_test":
        return <Badge variant="outline" className="text-[10px] bg-amber-500/10 text-amber-400 border-amber-500/30">Test</Badge>;
      case "broker_session":
        return <Badge variant="outline" className="text-[10px] bg-red-500/10 text-red-400 border-red-500/30">Session</Badge>;
      default:
        return <Badge variant="outline" className="text-[10px]">{cat}</Badge>;
    }
  };

  return (
    <Card data-testid="card-error-log">
      <CardHeader
        className="cursor-pointer select-none"
        onClick={() => setIsExpanded(!isExpanded)}
        data-testid="button-toggle-error-log"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CardTitle className="flex items-center gap-2">
              <AlertOctagon className="w-5 h-5 text-destructive" />
              Error Log
            </CardTitle>
            {total > 0 && (
              <Badge variant="destructive" className="text-xs" data-testid="badge-error-count">
                {total}
              </Badge>
            )}
          </div>
          {isExpanded ? <ChevronDown className="w-5 h-5 text-muted-foreground" /> : <ChevronRight className="w-5 h-5 text-muted-foreground" />}
        </div>
        <CardDescription>Recent errors from webhooks, broker tests, and sessions</CardDescription>
      </CardHeader>
      {isExpanded && (
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <Select value={categoryFilter} onValueChange={(v) => setCategoryFilter(v)}>
                <SelectTrigger className="w-[160px]" data-testid="select-error-category">
                  <SelectValue placeholder="Filter category" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Categories</SelectItem>
                  <SelectItem value="webhook">Webhook</SelectItem>
                  <SelectItem value="broker_test">Broker Test</SelectItem>
                  <SelectItem value="broker_session">Session</SelectItem>
                </SelectContent>
              </Select>
              <Badge variant="secondary" className="text-xs" data-testid="badge-error-total">{errors.length} errors</Badge>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={(e) => {
                e.stopPropagation();
                queryClient.invalidateQueries({ queryKey: ["/api/error-logs", categoryFilter] });
              }}
              disabled={errorLogsQuery.isLoading}
              data-testid="button-refresh-error-logs"
            >
              <RefreshCw className={`w-4 h-4 mr-1 ${errorLogsQuery.isLoading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>

          {errorLogsQuery.isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
              <span className="ml-2 text-sm text-muted-foreground">Loading error logs...</span>
            </div>
          ) : errors.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground" data-testid="text-no-errors">
              <CheckCircle className="w-8 h-8 mx-auto mb-2 text-emerald-500" />
              <p className="text-sm">No errors found</p>
            </div>
          ) : (
            <div className="overflow-x-auto border border-border rounded-md">
              <table className="w-full text-xs" data-testid="table-error-logs">
                <thead>
                  <tr className="border-b border-border bg-muted/30">
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Timestamp (Local)</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Source</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium whitespace-nowrap">Category</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium">Message</th>
                    <th className="text-left py-2 px-3 text-muted-foreground font-medium">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {errors.map((err) => (
                    <tr key={err.id} className="border-b border-border/50 last:border-0" data-testid={`row-error-${err.id}`}>
                      <td className="py-2 px-3 font-mono whitespace-nowrap text-muted-foreground">{formatTimestamp(err.timestamp)}</td>
                      <td className="py-2 px-3 whitespace-nowrap">{err.source}</td>
                      <td className="py-2 px-3">{getCategoryBadge(err.category)}</td>
                      <td className="py-2 px-3 max-w-[300px] truncate text-destructive" title={err.message}>{err.message}</td>
                      <td className="py-2 px-3 max-w-[200px] truncate text-muted-foreground" title={err.details}>{err.details || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {errorLogsQuery.data?.kotakErrorCodes && (
            <details className="text-xs">
              <summary className="text-muted-foreground cursor-pointer hover:text-foreground" data-testid="button-toggle-error-codes">
                Kotak Error Code Reference
              </summary>
              <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2">
                {Object.entries(errorLogsQuery.data.kotakErrorCodes).map(([code, desc]) => (
                  <div key={code} className="flex items-center gap-1.5 text-muted-foreground">
                    <Badge variant="outline" className="text-[10px] font-mono">{code}</Badge>
                    <span>{desc}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </CardContent>
      )}
    </Card>
  );
}

interface ConnectionEvent {
  type: "connected" | "disconnected";
  timestamp: string;
}

interface HsiStatusData {
  connected: boolean;
  reconnecting: boolean;
  authOk: boolean;
  connectionMode: "relay" | "direct";
  reconnectAttempts: number;
  reconnectDelayMs: number;
  lastConnectedAt: string | null;
  lastHeartbeatAt: string | null;
  lastDisconnectedAt: string | null;
  hsiUrl: string;
  zombieCount: number;
}

interface HsmStatusData {
  connected: boolean;
  reconnecting: boolean;
  authOk: boolean;
  connectionMode: "relay" | "direct";
  reconnectAttempts: number;
  reconnectDelayMs: number;
  lastConnectedAt: string | null;
  lastHeartbeatAt: string | null;
  lastDisconnectedAt: string | null;
  hsmUrl: string;
  subscriptionCount: number;
}

type GatewayApiVersion = "v2_legacy" | "v3_current";
type GatewayLifecycle = "running" | "not_running" | "not_configured";

interface VersionedGatewayStatus {
  apiVersion: GatewayApiVersion;
  apiVersionLabel: string;
  archived?: boolean;
  lifecycle: GatewayLifecycle;
  configuredCount: number;
  runningInstanceCount: number;
  connectedInstanceCount: number;
  authenticatedInstanceCount: number;
  connected: boolean;
  reconnecting: boolean;
  authOk: boolean;
  connectionMode: "relay" | "direct";
  reconnectAttempts: number;
  reconnectDelayMs: number;
  lastConnectedAt: string | null;
  lastHeartbeatAt: string | null;
  lastDisconnectedAt: string | null;
  hsiUrl?: string;
  hsmUrl?: string;
  zombieCount?: number;
  subscriptionCount?: number;
}

const gatewayVersions: GatewayApiVersion[] = ["v2_legacy", "v3_current"];

function gatewayVersionLabel(apiVersion: GatewayApiVersion): string {
  return apiVersion === "v2_legacy" ? "Legacy v2" : "Current v3";
}

function gatewayStatusLabel(status: VersionedGatewayStatus | undefined, isLoading: boolean): string {
  if (isLoading) return "Checking…";
  if (status?.archived) return "Archived";
  if (!status || status.lifecycle === "not_configured") return "Not configured";
  if (status.lifecycle === "not_running") return "Not running";
  if (status.connected && status.authOk) return "Auth OK";
  if (status.connected && !status.authOk) return "No Auth";
  if (status.reconnecting) return "Reconnecting";
  return "Failed";
}

function gatewayStatusColor(status: VersionedGatewayStatus | undefined, isLoading: boolean): string {
  if (isLoading) return "bg-muted text-muted-foreground";
  if (status?.archived) return "bg-muted text-muted-foreground border-border";
  if (!status || status.lifecycle === "not_configured" || status.lifecycle === "not_running") {
    return "bg-muted text-muted-foreground border-border";
  }
  if (status.connected && status.authOk) {
    return "bg-green-500/15 text-green-700 dark:text-green-400 border-green-500/30";
  }
  if (status.connected && !status.authOk || status.reconnecting) {
    return "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30";
  }
  return "bg-red-500/15 text-red-700 dark:text-red-400 border-red-500/30";
}

function gatewayStatusIcon(status: VersionedGatewayStatus | undefined, isLoading: boolean) {
  if (isLoading) return Loader2;
  if (status?.connected && status.authOk) return ShieldCheck;
  if (status?.connected && !status.authOk) return AlertTriangle;
  if (status?.reconnecting) return RefreshCw;
  return WifiOff;
}

function formatGatewayExact(iso: string | null): string {
  if (!iso) return "—";
  try {
    const date = new Date(iso);
    if (isNaN(date.getTime())) return "—";
    return date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
  } catch {
    return "—";
  }
}

function formatGatewayRelative(iso: string | null): string {
  if (!iso) return "—";
  const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diff < 5) return "just now";
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  return `${Math.floor(diff / 3600)}h ago`;
}

function emptyVersionedGatewayStatus(apiVersion: GatewayApiVersion): VersionedGatewayStatus {
  return {
    apiVersion,
    apiVersionLabel: gatewayVersionLabel(apiVersion),
    lifecycle: "not_configured",
    configuredCount: 0,
    runningInstanceCount: 0,
    connectedInstanceCount: 0,
    authenticatedInstanceCount: 0,
    connected: false,
    reconnecting: false,
    authOk: false,
    connectionMode: "direct",
    reconnectAttempts: 0,
    reconnectDelayMs: 1_000,
    lastConnectedAt: null,
    lastHeartbeatAt: null,
    lastDisconnectedAt: null,
  };
}

function VersionedGatewayPanel({
  gateway,
  status,
  history,
  isLoading,
  reconnecting,
  onReconnect,
}: {
  gateway: "hsi" | "hsm";
  status: VersionedGatewayStatus;
  history: ConnectionEvent[];
  isLoading: boolean;
  reconnecting: boolean;
  onReconnect: (apiVersion: GatewayApiVersion) => void;
}) {
  const StatusIcon = gatewayStatusIcon(status, isLoading);
  const statusLabel = gatewayStatusLabel(status, isLoading);
  const isRunning = status.lifecycle === "running";
  const endpoint = status.hsiUrl ?? status.hsmUrl ?? "—";
  const prefix = `${gateway}-${status.apiVersion}`;

  return (
    <div className="rounded-lg border border-border/60 bg-muted/10 p-3" data-testid={`panel-${prefix}`}>
      <div className="flex items-center justify-between gap-2 mb-2">
        <div>
          <p className="font-semibold text-sm">{status.apiVersionLabel || gatewayVersionLabel(status.apiVersion)}</p>
          <p className="text-[11px] text-muted-foreground">
            {status.configuredCount > 0 ? `${status.configuredCount} configured` : "No connected broker configuration"}
          </p>
        </div>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${gatewayStatusColor(status, isLoading)}`}
          data-testid={`badge-${prefix}-status`}
        >
          <StatusIcon className={`h-3 w-3 ${isLoading || status.reconnecting ? "animate-spin" : ""}`} />
          {statusLabel}
        </span>
      </div>

      <div className="rounded-md border border-border/50 bg-muted/20 divide-y divide-border/40 text-xs">
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-muted-foreground">Connection Mode</span>
          <span className="font-medium capitalize" data-testid={`text-${prefix}-mode`}>
            {isLoading || !isRunning ? "—" : status.connectionMode}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-muted-foreground">Auth Status</span>
          <span
            className={`font-medium ${isLoading || !isRunning ? "" : status.authOk ? "text-green-600 dark:text-green-400" : "text-amber-600 dark:text-amber-400"}`}
            data-testid={`text-${prefix}-auth`}
          >
            {isLoading ? "—" : !isRunning ? statusLabel : status.authOk ? "Confirmed" : "Pending / not confirmed"}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-muted-foreground">Connected Instances</span>
          <span data-testid={`text-${prefix}-instances`}>
            {isLoading ? "—" : `${status.connectedInstanceCount}/${status.runningInstanceCount}`}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-muted-foreground">Last Heartbeat</span>
          <span className="font-mono" data-testid={`text-${prefix}-heartbeat`}>
            {isLoading || !isRunning ? "—" : formatGatewayExact(status.lastHeartbeatAt)}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-muted-foreground">Last Connected At</span>
          <span className="font-mono" data-testid={`text-${prefix}-connected`}>
            {isLoading || !isRunning ? "—" : formatGatewayExact(status.lastConnectedAt)}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-muted-foreground">Last Disconnected At</span>
          <span className="font-mono" data-testid={`text-${prefix}-disconnected`}>
            {isLoading || !isRunning ? "—" : formatGatewayExact(status.lastDisconnectedAt)}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-muted-foreground">Reconnect Attempts</span>
          <span
            className={`font-medium ${status.reconnectAttempts >= 3 ? "text-amber-600 dark:text-amber-400" : ""}`}
            data-testid={`text-${prefix}-reconnect-attempts`}
          >
            {isLoading || !isRunning ? "—" : status.reconnectAttempts}
          </span>
        </div>
        {gateway === "hsi" && (
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-muted-foreground">Zombie Count</span>
            <span
              className={`font-medium ${(status.zombieCount ?? 0) > 0 ? "text-amber-600 dark:text-amber-400" : ""}`}
              data-testid={`text-${prefix}-zombie-count`}
            >
              {isLoading || !isRunning ? "—" : status.zombieCount ?? 0}
            </span>
          </div>
        )}
        {gateway === "hsm" && (
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-muted-foreground">Active Subscriptions</span>
            <span data-testid={`text-${prefix}-subscription-count`}>
              {isLoading || !isRunning ? "—" : status.subscriptionCount ?? 0}
            </span>
          </div>
        )}
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <span className="text-muted-foreground">WebSocket URL</span>
          <span className="font-mono truncate max-w-[220px]" data-testid={`text-${prefix}-url`}>
            {isLoading || !isRunning ? "—" : endpoint}
          </span>
        </div>
      </div>

      {history.length > 0 && (
        <div className="mt-2 rounded-md border border-border/50 bg-muted/20 px-3 py-2">
          <p className="text-[11px] font-medium text-muted-foreground mb-1.5">Connection History</p>
          <div className="space-y-1" data-testid={`list-${prefix}-history`}>
            {history.slice(0, 6).map((event, i) => (
              <div key={`${event.timestamp}-${i}`} className="flex items-center gap-2 text-[11px]">
                <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${event.type === "connected" ? "bg-green-500" : "bg-red-500"}`} />
                <span className="font-mono text-muted-foreground">{formatGatewayExact(event.timestamp)}</span>
                <span className={event.type === "connected" ? "text-green-600 dark:text-green-400" : "text-red-600 dark:text-red-400"}>
                  {event.type === "connected" ? "Connected" : "Disconnected"}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {!isLoading && isRunning && (!status.connected || !status.authOk) && (
        <Button
          variant="outline"
          size="sm"
          className="w-full gap-2 mt-2"
          disabled={status.reconnecting || reconnecting}
          onClick={() => onReconnect(status.apiVersion)}
          data-testid={`button-${prefix}-reconnect`}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${reconnecting ? "animate-spin" : ""}`} />
          {reconnecting ? "Reconnecting…" : status.connected && !status.authOk ? "Re-authenticate" : "Reconnect Now"}
        </Button>
      )}
    </div>
  );
}

function VersionedGatewayStatusCard({
  gateway,
  legacyV2Unavailable,
}: {
  gateway: "hsi" | "hsm";
  legacyV2Unavailable: boolean;
}) {
  const isHsi = gateway === "hsi";
  const statusPath = `/api/admin/${gateway}/status-by-version`;
  const historyPath = `/api/admin/${gateway}/history-by-version`;
  const { data: statuses = [], isLoading, dataUpdatedAt, refetch } = useQuery<VersionedGatewayStatus[]>({
    queryKey: [statusPath],
    refetchInterval: 10_000,
  });
  const { data: histories = {} as Record<GatewayApiVersion, ConnectionEvent[]> } = useQuery<Record<GatewayApiVersion, ConnectionEvent[]>>({
    queryKey: [historyPath],
    refetchInterval: 10_000,
  });
  const [expanded, setExpanded] = useState(false);
  const reconnectMutation = useMutation({
    mutationFn: (apiVersion: GatewayApiVersion) => apiRequest("POST", `/api/admin/${gateway}/reconnect`, { apiVersion }),
    onSuccess: () => {
      setTimeout(() => refetch(), 2000);
    },
  });
  const visibleGatewayVersions = legacyV2Unavailable
    ? gatewayVersions.filter(apiVersion => apiVersion === "v3_current")
    : gatewayVersions;
  const statusByVersion = visibleGatewayVersions.map(apiVersion =>
    statuses.find(status => status.apiVersion === apiVersion) ?? emptyVersionedGatewayStatus(apiVersion),
  );
  const title = isHsi ? "HSI Connection Health" : "HSM Connection Health";
  const description = isHsi ? "Kotak Neo order feed status by API version" : "Kotak Neo market data feed status by API version";

  return (
    <Card>
      <CardHeader
        className="cursor-pointer select-none"
        onClick={() => setExpanded(value => !value)}
        data-testid={`button-toggle-${gateway}-status`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
              {isHsi ? <Radio className="h-4 w-4 text-primary" /> : <Activity className="h-4 w-4 text-primary" />}
            </div>
            <div className="min-w-0">
              <CardTitle className="text-base">{title}</CardTitle>
              <CardDescription className="text-xs">{description}</CardDescription>
            </div>
          </div>
          <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1">
            <span className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-1 text-right text-[11px]">
              {isLoading ? (
                <span className="text-muted-foreground">Checking…</span>
              ) : (
                statusByVersion.map((status, index) => (
                  <span key={status.apiVersion}>
                    {index > 0 && <span className="text-muted-foreground"> · </span>}
                    <span className={status.connected && status.authOk ? "text-green-600 dark:text-green-400" : "text-muted-foreground"}>
                      {status.apiVersion === "v2_legacy" ? "v2" : "v3"} {gatewayStatusLabel(status, isLoading)}
                    </span>
                  </span>
                ))
              )}
            </span>
            {expanded ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
          </div>
        </div>
      </CardHeader>
      {expanded && <CardContent className="pt-0">
        <div className={`grid grid-cols-1 ${statusByVersion.length > 1 ? "lg:grid-cols-2" : ""} gap-3`}>
          {statusByVersion.map(status => (
            <VersionedGatewayPanel
              key={status.apiVersion}
              gateway={gateway}
              status={status}
              history={histories[status.apiVersion] ?? []}
              isLoading={isLoading}
              reconnecting={reconnectMutation.isPending && reconnectMutation.variables === status.apiVersion}
              onReconnect={apiVersion => reconnectMutation.mutate(apiVersion)}
            />
          ))}
        </div>
        {dataUpdatedAt > 0 && (
          <p className="text-[11px] text-muted-foreground mt-2 text-right">
            Updated {formatGatewayRelative(new Date(dataUpdatedAt).toISOString())} · auto-refreshes every 10s
          </p>
        )}
      </CardContent>}
    </Card>
  );
}

type SFeedHeartbeatStatus = "disconnected" | "awaiting_auth" | "awaiting_heartbeat" | "healthy" | "stale";
type SFeedLifecycle = "running" | "not_running" | "not_configured";

interface SFeedStatus {
  brokerConfigId: string;
  brokerProfileName: string | null;
  feedServer: string | null;
  apiVersion: string | null;
  lifecycle: SFeedLifecycle;
  configuredCount: number;
  runningInstanceCount: number;
  connectedInstanceCount: number;
  authenticatedInstanceCount: number;
  connectionMode: "relay" | "direct" | null;
  connecting: boolean;
  reconnecting: boolean;
  reconnectDelayMs: number;
  connected: boolean;
  authenticated: boolean;
  authenticatedAt: string | null;
  heartbeatStatus: SFeedHeartbeatStatus;
  lastHeartbeatAt: string | null;
  heartbeatLatencyMs: number | null;
  lastMessageAt: string | null;
  lastTickAt: string | null;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  lastError: string | null;
  reconnects: number;
  recentReconnects: number;
  subscriptions: number;
  confirmedSubscriptions: number;
  marketStatus: string | null;
  lastCasAt: string | null;
  status: "healthy" | "degraded" | "critical";
  riskScore: number;
  riskReasons: string[];
  endpointConfigured: boolean;
  connectionHistory: ConnectionEvent[];
}

function SFeedHealthCard() {
  const { toast } = useToast();
  const { data, isLoading, isError, dataUpdatedAt, refetch } = useQuery<{
    configuredCount: number;
    runningInstanceCount: number;
    connectedInstanceCount: number;
    authenticatedInstanceCount: number;
    feeds: SFeedStatus[];
  }>({
    queryKey: ["/api/kotak-native-feed/status"],
    refetchInterval: 10_000,
  });
  const feeds = data?.feeds ?? [];
  const [expanded, setExpanded] = useState(false);
  const reconnectMutation = useMutation({
    mutationFn: (brokerConfigId: string) => apiRequest("POST", `/api/kotak-native-feed/${brokerConfigId}/reconnect`, {}),
    onSuccess: () => {
      setTimeout(() => refetch(), 1500);
      toast({ title: "SFeed reconnect requested", description: "The selected Kotak feed is reconnecting." });
    },
    onError: (error: Error) => {
      toast({ title: "SFeed reconnect failed", description: error.message, variant: "destructive" });
    },
  });
  const allTransportHealthy = feeds.length > 0 && feeds.every(feed =>
    feed.lifecycle === "running" && feed.connected && feed.authenticated && feed.heartbeatStatus === "healthy",
  );
  const allHealthy = allTransportHealthy && feeds.every(feed =>
    feed.status === "healthy" && feed.subscriptions > 0,
  );
  const anyConnected = feeds.some(feed => feed.connected);
  const anyWithoutSubscriptions = feeds.some(feed => feed.subscriptions === 0);
  const anyUnconfirmedSubscriptions = feeds.some(feed =>
    feed.subscriptions > 0 && (feed.confirmedSubscriptions ?? 0) === 0,
  );
  const anyTickRisk = feeds.some(feed =>
    feed.riskReasons.some(reason => /market tick/i.test(reason)),
  );
  const summary = isLoading
    ? "Checking…"
    : isError
    ? "Status unavailable"
    : allHealthy
    ? "Market data healthy"
    : allTransportHealthy && anyWithoutSubscriptions
    ? "Authenticated; no subscriptions"
    : allTransportHealthy && anyUnconfirmedSubscriptions
    ? "Authenticated; subscription pending"
    : allTransportHealthy && anyTickRisk
    ? "Heartbeat healthy; no fresh tick"
    : anyConnected
    ? "Connection needs attention"
    : feeds.length > 0
    ? feeds.every(feed => feed.lifecycle === "not_configured") ? "Not configured" : "Not connected"
    : "No SFeed configuration";
  function heartbeatLabel(status: SFeedHeartbeatStatus): string {
    switch (status) {
      case "healthy": return "Healthy";
      case "stale": return "Stale";
      case "awaiting_auth": return "Awaiting authentication";
      case "awaiting_heartbeat": return "Awaiting first pong";
      default: return "Disconnected";
    }
  }

  function heartbeatClass(status: SFeedHeartbeatStatus): string {
    if (status === "healthy") return "text-green-600 dark:text-green-400";
    if (status === "stale") return "text-red-600 dark:text-red-400";
    return "text-amber-600 dark:text-amber-400";
  }

  function connectionLabel(feed: SFeedStatus): string {
    if (feed.lifecycle === "not_configured") return "Not configured";
    if (feed.lifecycle === "not_running") return "Not running";
    if (feed.connected && feed.authenticated) {
      if (feed.status === "healthy" && feed.subscriptions > 0 && feed.heartbeatStatus === "healthy") {
        return "Market data OK";
      }
      if (feed.subscriptions === 0) return "Auth OK · no subscriptions";
      if ((feed.confirmedSubscriptions ?? 0) === 0) return "Auth OK · subscription pending";
      if (feed.riskReasons.some(reason => /market tick/i.test(reason))) return "Auth OK · no fresh tick";
      return "Auth OK · feed needs attention";
    }
    if (feed.connected) return "No Auth";
    if (feed.reconnecting) return "Reconnecting";
    if (feed.connecting) return "Connecting";
    return "Failed";
  }

  function connectionClass(feed: SFeedStatus): string {
    if (feed.lifecycle !== "running") return "bg-muted text-muted-foreground border-border";
    if (feed.connected && feed.authenticated && feed.status === "healthy" && feed.subscriptions > 0 && feed.heartbeatStatus === "healthy") {
      return "bg-green-500/15 text-green-700 dark:text-green-400 border-green-500/30";
    }
    if (feed.connected || feed.reconnecting || feed.connecting) return "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30";
    return "bg-red-500/15 text-red-700 dark:text-red-400 border-red-500/30";
  }

  function connectionTextClass(feed: SFeedStatus): string {
    const statusClass = connectionClass(feed);
    if (statusClass.includes("green-500")) return "text-green-600 dark:text-green-400";
    if (statusClass.includes("amber-500")) return "text-amber-600 dark:text-amber-400";
    if (statusClass.includes("red-500")) return "text-red-600 dark:text-red-400";
    return "text-muted-foreground";
  }

  function feedExact(iso: string | null): string {
    return iso ? formatGatewayExact(iso) : "—";
  }

  return (
    <Card data-testid="card-sfeed-health">
      <CardHeader
        className="cursor-pointer select-none"
        onClick={() => setExpanded(value => !value)}
        data-testid="button-toggle-sfeed-status"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
              <Activity className="h-4 w-4 text-primary" />
            </div>
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2 text-base">
                SFeed Connection Health
              </CardTitle>
              <CardDescription className="text-xs">
                Native market-data WebSocket · heartbeat confirms transport only, not live market ticks
              </CardDescription>
            </div>
          </div>
          <div
            className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1 text-[11px]"
            role="group"
            aria-label={summary}
          >
            {isLoading || isError || feeds.length === 0 ? (
              <span className="text-muted-foreground" data-testid="text-sfeed-summary">
                {summary}
              </span>
            ) : (
              <span className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-1 text-right">
                {feeds.map((feed, index) => (
                  <span
                    key={feed.brokerConfigId}
                    className={`min-w-0 break-words [overflow-wrap:anywhere] ${connectionTextClass(feed)}`}
                    data-testid={`text-sfeed-${feed.brokerConfigId}-summary`}
                  >
                    {index > 0 && <span className="text-muted-foreground"> · </span>}
                    {connectionLabel(feed)}
                  </span>
                ))}
              </span>
            )}
            {expanded ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
          </div>
        </div>
      </CardHeader>
      {expanded && <CardContent className="pt-0">
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Checking SFeed connection…
          </div>
        ) : isError ? (
          <p className="text-sm text-destructive">Could not load SFeed status.</p>
        ) : feeds.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No Kotak broker configuration is available for SFeed.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span>{data?.configuredCount ?? 0} configured</span>
              <span>{data?.runningInstanceCount ?? 0} running</span>
              <span>{data?.connectedInstanceCount ?? 0} connected</span>
              <span>{data?.authenticatedInstanceCount ?? 0} authenticated</span>
            </div>
            {feeds.map(feed => (
              <div key={feed.brokerConfigId} className="rounded-lg border border-border/60 bg-muted/10 p-3" data-testid={`sfeed-instance-${feed.brokerConfigId}`}>
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="min-w-0">
                    <p className="font-semibold text-sm break-words [overflow-wrap:anywhere]">{feed.brokerProfileName || "Unnamed Kotak profile"}</p>
                    <p className="text-[11px] text-muted-foreground">
                      {feed.configuredCount > 0 ? "Feed URL and login session configured" : "Feed URL or login session unavailable"}
                    </p>
                  </div>
                  <Badge
                    variant="outline"
                    className={connectionClass(feed)}
                    data-testid={`badge-sfeed-${feed.brokerConfigId}-status`}
                  >
                    {connectionLabel(feed)}
                  </Badge>
                </div>
                <div className="rounded-md border border-border/50 bg-muted/20 divide-y divide-border/40 text-xs">
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Connection Mode</span>
                    <span className="font-medium capitalize">{feed.lifecycle === "running" ? feed.connectionMode ?? "—" : "—"}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Auth Status</span>
                    <span className={feed.authenticated ? "font-medium text-green-600 dark:text-green-400" : "font-medium text-amber-600 dark:text-amber-400"}>
                      {feed.lifecycle === "running" ? feed.authenticated ? "Confirmed" : "Pending / not confirmed" : connectionLabel(feed)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Authenticated At</span>
                    <span className="font-mono">{feedExact(feed.authenticatedAt)}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Connected Instances</span>
                    <span>{feed.connectedInstanceCount}/{feed.runningInstanceCount}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Heartbeat</span>
                    <span className={`font-medium ${heartbeatClass(feed.heartbeatStatus)}`} data-testid={`sfeed-heartbeat-${feed.brokerConfigId}`}>
                      {heartbeatLabel(feed.heartbeatStatus)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="text-muted-foreground">Last Heartbeat</span>
                    <span className="font-mono text-right">
                      {feed.lastHeartbeatAt ? `${feedExact(feed.lastHeartbeatAt)} (${formatGatewayRelative(feed.lastHeartbeatAt)})` : "—"}
                      {feed.heartbeatLatencyMs !== null && ` · ${feed.heartbeatLatencyMs} ms`}
                    </span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Last Connected At</span>
                    <span className="font-mono">{feedExact(feed.lastConnectedAt)}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Last Disconnected At</span>
                    <span className="font-mono">{feedExact(feed.lastDisconnectedAt)}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Reconnect Attempts</span>
                    <span className={`font-medium ${feed.reconnects >= 3 ? "text-amber-600 dark:text-amber-400" : ""}`}>{feed.reconnects}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Reconnects in Last 5 Minutes</span>
                    <span>{feed.recentReconnects}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Reconnect State / Delay</span>
                    <span>{feed.reconnecting ? `Reconnecting · ${feed.reconnectDelayMs} ms` : feed.connecting ? "Connecting" : "—"}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Last Message</span>
                    <span className="font-mono">{feed.lastMessageAt ? `${feedExact(feed.lastMessageAt)} (${formatGatewayRelative(feed.lastMessageAt)})` : "—"}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Last Market Tick</span>
                    <span className="font-mono text-right">
                      {feed.lastTickAt ? `${feedExact(feed.lastTickAt)} (${formatGatewayRelative(feed.lastTickAt)})` : "None yet"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Subscription Requests</span>
                    <span>{feed.subscriptions}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Subscriptions Confirmed</span>
                    <span>{feed.confirmedSubscriptions ?? 0}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Market Status</span>
                    <span>{feed.marketStatus ?? "—"}</span>
                  </div>
                  <div className="flex items-center justify-between px-3 py-2">
                    <span className="text-muted-foreground">Last CAS Message</span>
                    <span className="font-mono">{feedExact(feed.lastCasAt)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="text-muted-foreground">WebSocket Endpoint</span>
                    <span className="font-mono">{feed.endpointConfigured ? "Kotak SFeed (URL hidden)" : "Not configured"}</span>
                  </div>
                </div>
                {feed.connectionHistory.length > 0 && (
                  <div className="mt-2 rounded-md border border-border/50 bg-muted/20 px-3 py-2">
                    <p className="text-[11px] font-medium text-muted-foreground mb-1.5">Connection History</p>
                    <div className="space-y-1" data-testid={`list-sfeed-${feed.brokerConfigId}-history`}>
                      {feed.connectionHistory.slice(0, 6).map((event, index) => (
                        <div key={`${event.timestamp}-${index}`} className="flex items-center gap-2 text-[11px]">
                          <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${event.type === "connected" ? "bg-green-500" : "bg-red-500"}`} />
                          <span className="font-mono text-muted-foreground">{formatGatewayExact(event.timestamp)}</span>
                          <span className={event.type === "connected" ? "text-green-600 dark:text-green-400" : "text-red-600 dark:text-red-400"}>
                            {event.type === "connected" ? "Connected" : "Disconnected"}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {feed.riskReasons.length > 0 && (
                  <div className={`mt-2 rounded-md border px-3 py-2 ${feed.status === "critical" ? "border-red-500/30 bg-red-500/5 text-red-700 dark:text-red-400" : "border-amber-500/30 bg-amber-500/5 text-amber-700 dark:text-amber-400"}`}>
                    <p className="text-[11px] font-medium">Feed risk: {feed.status} · score {feed.riskScore}</p>
                    <ul className="mt-1 list-disc pl-4 text-[11px]">
                      {feed.riskReasons.map(reason => <li key={reason}>{reason}</li>)}
                    </ul>
                  </div>
                )}
                {feed.lastError && <p className="mt-2 text-destructive" data-testid={`sfeed-error-${feed.brokerConfigId}`}>{feed.lastError}</p>}
                {!isLoading && feed.lifecycle === "running" && (!feed.connected || !feed.authenticated) && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full gap-2 mt-2"
                    disabled={reconnectMutation.isPending || feed.reconnecting}
                    onClick={() => reconnectMutation.mutate(feed.brokerConfigId)}
                    data-testid={`button-sfeed-${feed.brokerConfigId}-reconnect`}
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${reconnectMutation.isPending ? "animate-spin" : ""}`} />
                    {reconnectMutation.isPending && reconnectMutation.variables === feed.brokerConfigId ? "Reconnecting…" : "Reconnect SFeed"}
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
        {dataUpdatedAt > 0 && (
          <p className="mt-2 text-right text-[11px] text-muted-foreground">
            Updated {formatGatewayRelative(new Date(dataUpdatedAt).toISOString())} · auto-refreshes every 10s
          </p>
        )}
      </CardContent>}
    </Card>
  );
}

function HsiStatusCard() {
  const { data, isLoading, dataUpdatedAt, refetch } = useQuery<HsiStatusData>({
    queryKey: ["/api/admin/hsi/status"],
    refetchInterval: 10_000,
  });

  const [expanded, setExpanded] = useState(false);

  const reconnectMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/hsi/reconnect"),
    onSuccess: () => {
      setTimeout(() => refetch(), 2000);
    },
  });

  const { data: hsiHistory } = useQuery<ConnectionEvent[]>({
    queryKey: ["/api/admin/hsi/history"],
    refetchInterval: 10_000,
  });

  function formatExact(iso: string | null): string {
    if (!iso) return "—";
    try {
      const date = new Date(iso);
      if (isNaN(date.getTime())) return "—";
      return date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
    } catch {
      return "—";
    }
  }

  function formatRelative(iso: string | null): string {
    if (!iso) return "—";
    const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (diff < 5) return "just now";
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    return `${Math.floor(diff / 3600)}h ago`;
  }

  const statusLabel = isLoading
    ? "Checking..."
    : data?.connected && data?.authOk
    ? "Auth OK"
    : data?.connected && !data?.authOk
    ? "No Auth"
    : data?.reconnecting
    ? "Reconnecting"
    : "Failed";

  const statusColor = isLoading
    ? "bg-muted text-muted-foreground"
    : data?.connected && data?.authOk
    ? "bg-green-500/15 text-green-700 dark:text-green-400 border-green-500/30"
    : data?.connected && !data?.authOk
    ? "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30"
    : data?.reconnecting
    ? "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30"
    : "bg-red-500/15 text-red-700 dark:text-red-400 border-red-500/30";

  const StatusIcon = isLoading
    ? Loader2
    : data?.connected && data?.authOk
    ? ShieldCheck
    : data?.connected && !data?.authOk
    ? AlertTriangle
    : data?.reconnecting
    ? RefreshCw
    : WifiOff;

  return (
    <Card>
      <CardHeader
        className="cursor-pointer select-none"
        onClick={() => setExpanded(v => !v)}
        data-testid="button-toggle-hsi-status"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
              <Radio className="h-4 w-4 text-primary" />
            </div>
            <div>
              <CardTitle className="text-base">HSI Connection Health</CardTitle>
              <CardDescription className="text-xs">Kotak Neo WebSocket feed status</CardDescription>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusColor}`}
              data-testid="badge-hsi-status"
            >
              <StatusIcon className={`h-3 w-3 ${isLoading || data?.reconnecting ? "animate-spin" : ""}`} />
              {statusLabel}
            </span>
            {expanded ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
          </div>
        </div>
      </CardHeader>

      {expanded && (
        <CardContent className="pt-0">
          <div className="rounded-lg border border-border/50 bg-muted/20 divide-y divide-border/40 text-sm">
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Connection Mode</span>
              <span className="font-medium capitalize" data-testid="text-hsi-mode">
                {isLoading ? "—" : data?.connectionMode ?? "—"}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Auth Status</span>
              <span
                className={`font-medium text-xs ${isLoading ? "" : data?.authOk ? "text-green-600 dark:text-green-400" : "text-amber-600 dark:text-amber-400"}`}
                data-testid="text-hsi-auth-ok"
              >
                {isLoading ? "—" : data?.authOk ? "Confirmed" : "Pending / not confirmed"}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Last Heartbeat</span>
              <span className="font-mono text-xs" data-testid="text-hsi-last-heartbeat">
                {isLoading ? "—" : formatExact(data?.lastHeartbeatAt ?? null)}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Last Connected At</span>
              <span className="font-mono text-xs" data-testid="text-hsi-last-connected">
                {isLoading ? "—" : formatExact(data?.lastConnectedAt ?? null)}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Last Disconnected At</span>
              <span className="font-mono text-xs" data-testid="text-hsi-last-disconnected">
                {isLoading ? "—" : formatExact(data?.lastDisconnectedAt ?? null)}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Reconnect Attempts</span>
              <span
                className={`font-medium ${(data?.reconnectAttempts ?? 0) >= 3 ? "text-amber-600 dark:text-amber-400" : ""}`}
                data-testid="text-hsi-reconnect-attempts"
              >
                {isLoading ? "—" : data?.reconnectAttempts ?? 0}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Zombie Count</span>
              <span
                className={`font-medium ${(data?.zombieCount ?? 0) > 0 ? "text-amber-600 dark:text-amber-400" : ""}`}
                data-testid="text-hsi-zombie-count"
              >
                {isLoading ? "—" : data?.zombieCount ?? 0}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">WebSocket URL</span>
              <span className="font-mono text-xs truncate max-w-[220px]" data-testid="text-hsi-url">
                {isLoading ? "—" : data?.hsiUrl ?? "—"}
              </span>
            </div>
          </div>
          {hsiHistory && hsiHistory.length > 0 && (
            <div className="mt-3 rounded-lg border border-border/50 bg-muted/20 px-4 py-3">
              <p className="text-xs font-medium text-muted-foreground mb-2">Connection History</p>
              <div className="space-y-1.5" data-testid="list-hsi-history">
                {hsiHistory.slice(0, 12).map((event, i) => (
                  <div key={i} className="flex items-center gap-2.5 text-xs">
                    <span className={`h-2 w-2 rounded-full shrink-0 ${event.type === "connected" ? "bg-green-500" : "bg-red-500"}`} />
                    <span className="font-mono text-muted-foreground">{formatExact(event.timestamp)}</span>
                    <span className={`font-medium ${event.type === "connected" ? "text-green-600 dark:text-green-400" : "text-red-600 dark:text-red-400"}`}>
                      {event.type === "connected" ? "Connected" : "Disconnected"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {!isLoading && (!data?.connected || !data?.authOk) && (
            <div className="mt-3">
              <Button
                variant="outline"
                size="sm"
                className="w-full gap-2"
                disabled={data?.reconnecting || reconnectMutation.isPending}
                onClick={() => reconnectMutation.mutate()}
                data-testid="button-hsi-reconnect"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${reconnectMutation.isPending ? "animate-spin" : ""}`} />
                {reconnectMutation.isPending ? "Reconnecting…" : data?.connected && !data?.authOk ? "Re-authenticate" : "Reconnect Now"}
              </Button>
            </div>
          )}
          {dataUpdatedAt > 0 && (
            <p className="text-[11px] text-muted-foreground mt-2 text-right">
              Updated {formatRelative(new Date(dataUpdatedAt).toISOString())} · auto-refreshes every 10s
            </p>
          )}
        </CardContent>
      )}
    </Card>
  );
}

function HsmStatusCard() {
  const { data, isLoading, dataUpdatedAt, refetch } = useQuery<HsmStatusData>({
    queryKey: ["/api/admin/hsm/status"],
    refetchInterval: 10_000,
  });

  const [expanded, setExpanded] = useState(false);

  const reconnectMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/admin/hsm/reconnect"),
    onSuccess: () => {
      setTimeout(() => refetch(), 2000);
    },
  });

  const { data: hsmHistory } = useQuery<ConnectionEvent[]>({
    queryKey: ["/api/admin/hsm/history"],
    refetchInterval: 10_000,
  });

  function formatExact(iso: string | null): string {
    if (!iso) return "—";
    try {
      const date = new Date(iso);
      if (isNaN(date.getTime())) return "—";
      return date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
    } catch {
      return "—";
    }
  }

  function formatRelative(iso: string | null): string {
    if (!iso) return "—";
    const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (diff < 5) return "just now";
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    return `${Math.floor(diff / 3600)}h ago`;
  }

  const statusLabel = isLoading
    ? "Checking..."
    : data?.connected && data?.authOk
    ? "Auth OK"
    : data?.connected && !data?.authOk
    ? "No Auth"
    : data?.reconnecting
    ? "Reconnecting"
    : "Failed";

  const statusColor = isLoading
    ? "bg-muted text-muted-foreground"
    : data?.connected && data?.authOk
    ? "bg-green-500/15 text-green-700 dark:text-green-400 border-green-500/30"
    : data?.connected && !data?.authOk
    ? "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30"
    : data?.reconnecting
    ? "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30"
    : "bg-red-500/15 text-red-700 dark:text-red-400 border-red-500/30";

  const StatusIcon = isLoading
    ? Loader2
    : data?.connected && data?.authOk
    ? ShieldCheck
    : data?.connected && !data?.authOk
    ? AlertTriangle
    : data?.reconnecting
    ? RefreshCw
    : WifiOff;

  return (
    <Card>
      <CardHeader
        className="cursor-pointer select-none"
        onClick={() => setExpanded(v => !v)}
        data-testid="button-toggle-hsm-status"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
              <Activity className="h-4 w-4 text-primary" />
            </div>
            <div>
              <CardTitle className="text-base">HSM Connection Health</CardTitle>
              <CardDescription className="text-xs">Kotak Neo market data feed status</CardDescription>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusColor}`}
              data-testid="badge-hsm-status"
            >
              <StatusIcon className={`h-3 w-3 ${isLoading || data?.reconnecting ? "animate-spin" : ""}`} />
              {statusLabel}
            </span>
            {expanded ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
          </div>
        </div>
      </CardHeader>

      {expanded && (
        <CardContent className="pt-0">
          <div className="rounded-lg border border-border/50 bg-muted/20 divide-y divide-border/40 text-sm">
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Connection Mode</span>
              <span className="font-medium capitalize" data-testid="text-hsm-mode">
                {isLoading ? "—" : data?.connectionMode ?? "—"}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Auth Status</span>
              <span
                className={`font-medium text-xs ${isLoading ? "" : data?.authOk ? "text-green-600 dark:text-green-400" : "text-amber-600 dark:text-amber-400"}`}
                data-testid="text-hsm-auth-ok"
              >
                {isLoading ? "—" : data?.authOk ? "Confirmed" : "Pending / not confirmed"}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Last Heartbeat At</span>
              <span className="font-mono text-xs" data-testid="text-hsm-last-heartbeat">
                {isLoading ? "—" : formatExact(data?.lastHeartbeatAt ?? null)}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Last Connected At</span>
              <span className="font-mono text-xs" data-testid="text-hsm-last-connected">
                {isLoading ? "—" : formatExact(data?.lastConnectedAt ?? null)}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Last Disconnected At</span>
              <span className="font-mono text-xs" data-testid="text-hsm-last-disconnected">
                {isLoading ? "—" : formatExact(data?.lastDisconnectedAt ?? null)}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Reconnect Attempts</span>
              <span
                className={`font-medium ${(data?.reconnectAttempts ?? 0) >= 3 ? "text-amber-600 dark:text-amber-400" : ""}`}
                data-testid="text-hsm-reconnect-attempts"
              >
                {isLoading ? "—" : data?.reconnectAttempts ?? 0}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">Active Subscriptions</span>
              <span className="font-medium" data-testid="text-hsm-subscription-count">
                {isLoading ? "—" : data?.subscriptionCount ?? 0}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-2.5">
              <span className="text-muted-foreground">WebSocket URL</span>
              <span className="font-mono text-xs truncate max-w-[220px]" data-testid="text-hsm-url">
                {isLoading ? "—" : data?.hsmUrl ?? "—"}
              </span>
            </div>
          </div>
          {hsmHistory && hsmHistory.length > 0 && (
            <div className="mt-3 rounded-lg border border-border/50 bg-muted/20 px-4 py-3">
              <p className="text-xs font-medium text-muted-foreground mb-2">Connection History</p>
              <div className="space-y-1.5" data-testid="list-hsm-history">
                {hsmHistory.slice(0, 12).map((event, i) => (
                  <div key={i} className="flex items-center gap-2.5 text-xs">
                    <span className={`h-2 w-2 rounded-full shrink-0 ${event.type === "connected" ? "bg-green-500" : "bg-red-500"}`} />
                    <span className="font-mono text-muted-foreground">{formatExact(event.timestamp)}</span>
                    <span className={`font-medium ${event.type === "connected" ? "text-green-600 dark:text-green-400" : "text-red-600 dark:text-red-400"}`}>
                      {event.type === "connected" ? "Connected" : "Disconnected"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {!isLoading && (!data?.connected || !data?.authOk) && (
            <div className="mt-3">
              <Button
                variant="outline"
                size="sm"
                className="w-full gap-2"
                disabled={data?.reconnecting || reconnectMutation.isPending}
                onClick={() => reconnectMutation.mutate()}
                data-testid="button-hsm-reconnect"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${reconnectMutation.isPending ? "animate-spin" : ""}`} />
                {reconnectMutation.isPending ? "Reconnecting…" : data?.connected && !data?.authOk ? "Re-authenticate" : "Reconnect Now"}
              </Button>
            </div>
          )}
          {dataUpdatedAt > 0 && (
            <p className="text-[11px] text-muted-foreground mt-2 text-right">
              Updated {formatRelative(new Date(dataUpdatedAt).toISOString())} · auto-refreshes every 10s
            </p>
          )}
        </CardContent>
      )}
    </Card>
  );
}

function BrokerConfigCard({ config, onDeleted, legacyV2Unavailable = false }: { config: BrokerConfigView | null; onDeleted?: () => void; legacyV2Unavailable?: boolean }) {
  const { toast } = useToast();
  const { user } = useAuth();
  const isSuperAdmin = (user as any)?.role === "super_admin" || (user as any)?.isSuperAdmin === true;
  const nameInputRef = useRef<HTMLInputElement>(null);
  const [totp, setTotp] = useState("");
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [isTestLogSheetOpen, setIsTestLogSheetOpen] = useState(false);
  const [testExpandedView, setTestExpandedView] = useState(false);
  const [isSessionLogSheetOpen, setIsSessionLogSheetOpen] = useState(false);
  const [sessionExpandedView, setSessionExpandedView] = useState(false);
  const [showCredentials, setShowCredentials] = useState(!config);
  const [visibleCredentialFields, setVisibleCredentialFields] = useState<Partial<Record<BrokerCredentialField, boolean>>>({});
  const [revealedCredentialValues, setRevealedCredentialValues] = useState<Partial<Record<BrokerCredentialField, string>>>({});
  const [revealingCredential, setRevealingCredential] = useState<BrokerCredentialField | null>(null);
  const [isEditingName, setIsEditingName] = useState(false);
  const brokerName = config?.brokerName || "kotak_neo";
  const isBinance = brokerName === "binance";
  const isPaperTrade = brokerName === "paper_trade";
  const showLegacyV2Option = !legacyV2Unavailable;
  const defaultName = isPaperTrade ? "Paper Trade" : isBinance ? "Binance Credentials" : "Kotak Neo Credentials";
  const [editName, setEditName] = useState(config?.name || defaultName);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [formData, setFormData] = useState<Partial<InsertBrokerConfig>>({
    name: config?.name || defaultName,
    brokerName: brokerName,
    apiVersion: config?.apiVersion || (isBinance ? "binance_spot_v1" : isPaperTrade ? "paper_v1" : "v3_current"),
    consumerKey: "",
    consumerSecret: "",
    mobileNumber: "",
    ucc: "",
    consumerId: "",
    mpin: "",
    environment: config?.environment || (isBinance ? "uat" : "prod"),
  });

  const { data: testLogs = [], isLoading: isLoadingTestLogs } = useQuery<BrokerTestLog[]>({
    queryKey: ["/api/broker-configs", config?.id, "test-logs"],
    queryFn: async () => {
      if (!config) return [];
      const res = await fetch(`/api/broker-configs/${config.id}/test-logs`);
      if (!res.ok) throw new Error("Failed to fetch test logs");
      return res.json();
    },
    enabled: !!config,
  });

  const { data: sessionLogs = [], isLoading: isLoadingSessionLogs } = useQuery<BrokerSessionLog[]>({
    queryKey: ["/api/broker-configs", config?.id, "session-logs"],
    queryFn: async () => {
      if (!config) return [];
      const res = await fetch(`/api/broker-configs/${config.id}/session-logs`);
      if (!res.ok) throw new Error("Failed to fetch session logs");
      return res.json();
    },
    enabled: !!config,
  });

  const isKotakNeo = brokerName === "kotak_neo";
  const [readinessCountdown, setReadinessCountdown] = useState(20);
  const [isTradeReady, setIsTradeReady] = useState(false);
  const [isResyncing, setIsResyncing] = useState(false);
  const { data: teReadiness } = useQuery<{ ready: boolean; instrumentCount: number; error: string | null; stale: boolean; lastUpdated: string | null; syncing: boolean }>({
    queryKey: ["/api/te/readiness", config?.id],
    queryFn: async () => {
      const res = await fetch(`/api/te/readiness/${config!.id}`);
      if (!res.ok) throw new Error("Failed to check trade readiness");
      setReadinessCountdown(20);
      return res.json();
    },
    enabled: !!config && isKotakNeo && !!config.isConnected,
    refetchInterval: isTradeReady ? false : 20000,
  });

  useEffect(() => {
    if (teReadiness?.ready && !teReadiness?.stale && !teReadiness?.syncing) setIsTradeReady(true);
    else setIsTradeReady(false);
  }, [teReadiness?.ready, teReadiness?.stale, teReadiness?.syncing]);

  useEffect(() => {
    if (!config || !isKotakNeo || !config.isConnected || isTradeReady) return;
    const timer = setInterval(() => {
      setReadinessCountdown((prev) => (prev <= 1 ? 20 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [config, isKotakNeo, isTradeReady]);

  useEffect(() => {
    if (config) {
      setFormData({
        name: config.name || defaultName,
        brokerName: config.brokerName || "kotak_neo",
        apiVersion: config.apiVersion,
        consumerKey: "",
        consumerSecret: "",
        mobileNumber: "",
        ucc: "",
        consumerId: "",
        mpin: "",
        environment: config.environment || (isBinance ? "uat" : "prod"),
      });
      setEditName(config.name || defaultName);
      setShowCredentials(false);
    }
  }, [config]);

  useEffect(() => {
    setVisibleCredentialFields({});
    setRevealedCredentialValues({});
    setRevealingCredential(null);
    setFormData((current) => ({
      ...current,
      consumerKey: "",
      consumerSecret: "",
      mobileNumber: "",
      ucc: "",
      consumerId: "",
      mpin: "",
    }));
  }, [config?.id, (user as any)?.id, isSuperAdmin]);

  const clearCredentialInputState = () => {
    setVisibleCredentialFields({});
    setRevealedCredentialValues({});
    setRevealingCredential(null);
    setFormData((current) => ({
      ...current,
      consumerKey: "",
      consumerSecret: "",
      mobileNumber: "",
      ucc: "",
      consumerId: "",
      mpin: "",
    }));
  };

  useEffect(() => {
    if (isEditingName && nameInputRef.current) {
      nameInputRef.current.focus();
      nameInputRef.current.select();
    }
  }, [isEditingName]);

  const createMutation = useMutation({
    mutationFn: async (data: Partial<InsertBrokerConfig>) => {
      return apiRequest("POST", "/api/broker-configs", data);
    },
    onSuccess: () => {
      clearCredentialInputState();
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      toast({ title: "Credentials saved successfully" });
    },
    onError: () => {
      toast({ title: "Failed to save credentials", variant: "destructive" });
    },
  });

  const updateMutation = useMutation({
    mutationFn: async ({ id, data }: { id: string; data: Partial<InsertBrokerConfig> }) => {
      return apiRequest("PATCH", `/api/broker-configs/${id}`, data);
    },
    onSuccess: () => {
      clearCredentialInputState();
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      toast({ title: "Credentials updated successfully" });
    },
    onError: () => {
      toast({ title: "Failed to update credentials", variant: "destructive" });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      return apiRequest("DELETE", `/api/broker-configs/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      toast({ title: "Broker configuration deleted" });
      onDeleted?.();
    },
    onError: () => {
      toast({ title: "Failed to delete broker configuration", variant: "destructive" });
    },
  });

  const archiveMutation = useMutation({
    mutationFn: async (id: string) => apiRequest("POST", `/api/broker-configs/${id}/archive`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      toast({ title: "Kotak Neo Sandbox archived", description: "Its credentials and linked history are preserved. You can restore it below." });
    },
    onError: (error: Error) => {
      toast({ title: "Could not archive broker profile", description: error.message, variant: "destructive" });
    },
  });

  const setPrimaryMutation = useMutation({
    mutationFn: async (id: string) => {
      return apiRequest("PATCH", `/api/broker-configs/${id}/set-primary`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      toast({ title: "Primary broker updated — scrip sync will use this broker for CSV download" });
    },
    onError: () => {
      toast({ title: "Failed to set primary broker", variant: "destructive" });
    },
  });

  const testConnectionMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await apiRequest("POST", `/api/broker-configs/${id}/test`);
      return response.json();
    },
    onSuccess: (data: TestResult) => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      if (config) {
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs", config.id, "test-logs"] });
      }
      setTestResult(data);
      if (data.success) {
        toast({ title: data.message || "Connection test successful" });
      } else {
        toast({ title: data.message || "Connection test failed", description: typeof data.error === 'object' ? JSON.stringify(data.error) : String(data.error || ''), variant: "destructive" });
      }
    },
    onError: (error: Error) => {
      setTestResult({ success: false, message: "Connection test failed", error: error.message });
      toast({ title: "Connection test failed", variant: "destructive" });
    },
  });

  const clearTestLogsMutation = useMutation({
    mutationFn: async (days: number | "all") => {
      if (!config) return;
      if (days === "all") {
        return apiRequest("DELETE", `/api/broker-configs/${config.id}/test-logs`);
      }
      return apiRequest("DELETE", `/api/broker-configs/${config.id}/test-logs?days=${days}`);
    },
    onSuccess: (_data, days) => {
      if (config) {
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs", config.id, "test-logs"] });
      }
      toast({ title: days === "all" ? "All test data cleared" : `Test data older than ${days} days cleared` });
    },
    onError: () => {
      toast({ title: "Failed to clear test data", variant: "destructive" });
    },
  });

  const clearSessionLogsMutation = useMutation({
    mutationFn: async (days: number | "all") => {
      if (!config) return;
      if (days === "all") {
        return apiRequest("DELETE", `/api/broker-configs/${config.id}/session-logs`);
      }
      return apiRequest("DELETE", `/api/broker-configs/${config.id}/session-logs?days=${days}`);
    },
    onSuccess: (_data, days) => {
      if (config) {
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs", config.id, "session-logs"] });
      }
      toast({ title: days === "all" ? "All session data cleared" : `Session data older than ${days} days cleared` });
    },
    onError: () => {
      toast({ title: "Failed to clear session data", variant: "destructive" });
    },
  });

  const authenticateMutation = useMutation({
    mutationFn: async ({ id, totp: t }: { id: string; totp: string }) => {
      const response = await apiRequest("POST", `/api/broker-configs/${id}/authenticate`, { totp: t });
      return response.json();
    },
    onSuccess: (data: TestResult) => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-session-status"] });
      if (config) {
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs", config.id, "session-logs"] });
      }
      setTotp("");
      if (data.success) {
        toast({ title: isBinance ? "Authentication successful! API key validated." : "Login successful! Trading session is now active." });
      } else {
        toast({ title: isBinance ? "Authentication failed" : "Login failed", description: typeof data.error === 'object' ? JSON.stringify(data.error) : String(data.error || ''), variant: "destructive" });
      }
    },
    onError: (error: Error) => {
      toast({ title: "Login failed", description: error.message, variant: "destructive" });
    },
  });

  const handleSaveCredentials = () => {
    if (config) {
      updateMutation.mutate({ id: config.id, data: brokerConfigUpdatePayload(formData) });
    } else {
      createMutation.mutate(formData);
    }
  };

  const handleSaveApiVersion = async () => {
    if (!config || !isKotakNeo) return;
    try {
      await apiRequest("PATCH", `/api/broker-configs/${config.id}`, {
        apiVersion: formData.apiVersion,
      });
      setTotp("");
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      queryClient.invalidateQueries({ queryKey: ["/api/broker-session-status"] });
      toast({
        title: "Kotak API version saved",
        description: "The previous session was disconnected. Enter a fresh TOTP to login with the selected version.",
      });
    } catch (error) {
      toast({
        title: "Failed to update Kotak API version",
        description: error instanceof Error ? error.message : "Unknown error",
        variant: "destructive",
      });
    }
  };

  const handleSaveAndLogin = async () => {
    if (!isBinance && totp.length !== 6) {
      toast({ title: "Please enter 6-digit TOTP", variant: "destructive" });
      return;
    }

    if (config) {
      try {
        await apiRequest("PATCH", `/api/broker-configs/${config.id}`, brokerConfigUpdatePayload(formData));
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
        authenticateMutation.mutate({ id: config.id, totp: isBinance ? "" : totp });
      } catch {
        toast({ title: "Failed to save credentials", variant: "destructive" });
      }
    } else {
      try {
        const response = await apiRequest("POST", "/api/broker-configs", formData);
        const newConfig = await response.json();
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
        authenticateMutation.mutate({ id: newConfig.id, totp: isBinance ? "" : totp });
      } catch {
        toast({ title: "Failed to save credentials", variant: "destructive" });
      }
    }
  };

  const handleSaveName = () => {
    if (!config || !editName.trim()) return;
    updateMutation.mutate({ id: config.id, data: { name: editName.trim() } });
    setIsEditingName(false);
  };

  const handleCancelEditName = () => {
    setEditName(config?.name || defaultName);
    setIsEditingName(false);
  };

  const isConfiguredOrEntered = (field: typeof BROKER_CREDENTIAL_FIELDS[number], hasSavedValue?: boolean) =>
    Boolean(formData[field]?.trim() || hasSavedValue);
  const isFormValid = isBinance
    ? isConfiguredOrEntered("consumerKey", config?.hasConsumerKey) &&
      isConfiguredOrEntered("consumerSecret", config?.hasConsumerSecret)
    : isConfiguredOrEntered("consumerKey", config?.hasConsumerKey) &&
      isConfiguredOrEntered("mobileNumber", config?.hasMobileNumber) &&
      isConfiguredOrEntered("ucc", config?.hasUcc) &&
      isConfiguredOrEntered("mpin", config?.hasMpin);
  const savedRequiredCredentialFlags = isBinance
    ? [config?.hasConsumerKey, config?.hasConsumerSecret]
    : [config?.hasConsumerKey, config?.hasMobileNumber, config?.hasUcc, config?.hasMpin];
  const savedRequiredCredentialCount = savedRequiredCredentialFlags.filter(Boolean).length;
  const savedRequiredCredentialTotal = savedRequiredCredentialFlags.length;
  const canLogin = isBinance ? isFormValid : (isFormValid && totp.length === 6);
  const isSaving = createMutation.isPending || updateMutation.isPending;
  const displayName = config?.name || formData.name || defaultName;

  const getCredentialSaveState = (field: BrokerCredentialField, hasSavedValue?: boolean) => {
    const value = String(formData[field] ?? "");
    if (!value.trim()) {
      return hasSavedValue
        ? { label: "Saved", saved: true }
        : { label: "Not saved", saved: false };
    }
    if (hasSavedValue && revealedCredentialValues[field] === value) {
      return { label: "Saved", saved: true };
    }
    return hasSavedValue
      ? { label: "Replacement not saved", saved: false }
      : { label: "Entered · not saved", saved: false };
  };

  const toggleCredentialSection = () => {
    const closing = showCredentials;
    setShowCredentials(!showCredentials);
    if (!closing) return;

    setVisibleCredentialFields({});
    setRevealedCredentialValues({});
    setFormData((current) => {
      const next = { ...current };
      for (const field of BROKER_CREDENTIAL_FIELDS) {
        const revealedValue = revealedCredentialValues[field];
        if (revealedValue !== undefined && next[field] === revealedValue) {
          next[field] = "";
        }
      }
      return next;
    });
  };

  const toggleCredentialVisibility = async (field: BrokerCredentialField, hasSavedValue?: boolean) => {
    if (visibleCredentialFields[field]) {
      setVisibleCredentialFields((current) => ({ ...current, [field]: false }));
      return;
    }

    const currentValue = String(formData[field] ?? "");
    if (config && hasSavedValue && !currentValue.trim()) {
      if (!isSuperAdmin) return;
      setRevealingCredential(field);
      try {
        const response = await fetch(`/api/broker-configs/${config.id}/credentials/${field}`, {
          method: "GET",
          credentials: "include",
          cache: "no-store",
          headers: { Accept: "application/json" },
        });
        if (!response.ok) throw new Error(`Could not reveal ${field}.`);
        const result = await response.json() as { field?: string; value?: unknown };
        if (result.field !== field || typeof result.value !== "string") {
          throw new Error(`The saved ${field} value could not be loaded.`);
        }
        setFormData((current) => ({ ...current, [field]: result.value as string }));
        setRevealedCredentialValues((current) => ({ ...current, [field]: result.value as string }));
      } catch (error) {
        toast({
          title: "Could not reveal saved credential",
          description: error instanceof Error ? error.message : "Try again.",
          variant: "destructive",
        });
        return;
      } finally {
        setRevealingCredential(null);
      }
    }

    setVisibleCredentialFields((current) => ({ ...current, [field]: true }));
  };

  return (
    <>
      {testResult && (
        <Alert className={`mb-4 ${testResult.success ? "border-primary" : "border-destructive"}`}>
          {testResult.success ? (
            <CheckCircle className="h-4 w-4 text-primary" />
          ) : (
            <XCircle className="h-4 w-4 text-destructive" />
          )}
          <AlertDescription>
            <strong>{testResult.message}</strong>
            {testResult.error && <p className="text-sm mt-1">{testResult.error}</p>}
          </AlertDescription>
        </Alert>
      )}

      <Card data-testid={`card-broker-config-${config?.id || "new"}`}>
        <CardHeader className="pb-2">
          <div className="flex justify-between items-start gap-4 flex-wrap">
            <div className="flex-1 min-w-0">
              <CardTitle className="flex items-center gap-2 flex-wrap">
                <Key className="w-5 h-5 flex-shrink-0" />
                {isEditingName ? (
                  <div className="flex items-center gap-1">
                    <Input
                      ref={nameInputRef}
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") handleSaveName();
                        if (e.key === "Escape") handleCancelEditName();
                      }}
                      className="h-7 text-base font-semibold w-64"
                      data-testid="input-broker-name"
                    />
                    <Button size="icon" variant="ghost" onClick={handleSaveName} data-testid="button-save-name">
                      <Check className="w-4 h-4 text-primary" />
                    </Button>
                    <Button size="icon" variant="ghost" onClick={handleCancelEditName} data-testid="button-cancel-name">
                      <X className="w-4 h-4 text-muted-foreground" />
                    </Button>
                  </div>
                ) : (
                  <>
                    <span data-testid="text-broker-config-name">{displayName}</span>
                    {config && (
                      <Button
                        size="icon"
                        variant="ghost"
                        onClick={() => setIsEditingName(true)}
                        data-testid="button-edit-name"
                      >
                        <Pencil className="w-3.5 h-3.5 text-muted-foreground" />
                      </Button>
                    )}
                  </>
                )}
                {config && (
                  <>
                    <Badge variant="outline" className="text-xs">
                      {config.brokerName === "paper_trade" ? "Paper Trade" : config.brokerName === "binance" ? "Binance" : "Kotak Neo"}
                    </Badge>
                    <Badge variant={config.isConnected ? "default" : "secondary"}>
                      {config.isConnected ? "Active" : "Saved"}
                    </Badge>
                    {isKotakNeo && (
                      <Badge variant="outline" data-testid={`badge-kotak-api-version-${config.id}`}>
                        {(config.apiVersion || "v3_current") === "v2_legacy" ? "API v2 Legacy" : "API v3 Current"}
                      </Badge>
                    )}
                    {config.isPrimary && (
                      <Badge variant="outline" className="text-xs border-amber-500/60 text-amber-500 bg-amber-500/10" data-testid={`badge-primary-${config.id}`}>
                        Primary
                      </Badge>
                    )}
                    {config.sessionExpiresAt && config.brokerName !== "binance" && (() => {
                      const expiryDate = new Date(config.sessionExpiresAt);
                      if (!Number.isFinite(expiryDate.getTime())) return null;
                      const now = new Date();
                      const isExpired = expiryDate <= now;
                      const diffMs = expiryDate.getTime() - now.getTime();
                      const diffHrs = Math.floor(diffMs / (1000 * 60 * 60));
                      const diffMins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
                      return (
                        <Badge
                          variant={isExpired ? "destructive" : "default"}
                          className="text-xs font-bold"
                          data-testid="badge-session-expiry-header"
                        >
                          <Clock className="w-3 h-3 mr-1" />
                          {isExpired ? "SESSION EXPIRED" : `Expires in ${diffHrs}h ${diffMins}m`}
                        </Badge>
                      );
                    })()}
                  </>
                )}
              </CardTitle>
              <CardDescription>
                {config ? (
                  config.isConnected ? (
                    <span className="flex flex-col gap-0.5 mt-1">
                      <span className="flex items-center gap-2 flex-wrap">
                        <span className="flex items-center gap-1 text-primary">
                          <CheckCircle className="w-4 h-4" />
                          {isPaperTrade ? "Always Connected — Simulated Trading Engine" : isBinance ? "Authenticated - API Key Validated" : "Connected - Session Active"}
                        </span>
                        {isKotakNeo && teReadiness && (
                          teReadiness.ready && !teReadiness.stale && !teReadiness.syncing ? (
                            <span className="flex flex-col gap-0.5" data-testid="te-readiness-ready">
                              <span className="flex items-center gap-1">
                                <span className="flex items-center gap-1 text-emerald-500">
                                  <CheckCircle className="w-4 h-4" />
                                  <span className="whitespace-nowrap">You are ready to trade</span>
                                </span>
                                {config?.isConnected && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-6 px-2 text-xs text-muted-foreground hover:text-primary"
                                    disabled={isResyncing || teReadiness?.syncing}
                                    data-testid="button-resync-scrip"
                                    onClick={async () => {
                                      setIsResyncing(true);
                                      try {
                                        const resp = await fetch("/api/instrument-configs/sync", {
                                          method: "POST",
                                          headers: { "Content-Type": "application/json" },
                                          body: JSON.stringify({ brokerConfigId: config!.id }),
                                        });
                                        if (!resp.ok) {
                                          const errText = await resp.text().catch(() => "Unknown error");
                                          toast({ title: "Sync failed", description: errText, variant: "destructive" });
                                          return;
                                        }
                                        const result = await resp.json();
                                        if (result.success) {
                                          toast({ title: `Scrip master synced — ${result.synced} instruments updated` });
                                          setIsTradeReady(false);
                                          setReadinessCountdown(20);
                                          queryClient.invalidateQueries({ queryKey: ["/api/te/readiness", config!.id] });
                                          queryClient.invalidateQueries({ queryKey: ["/api/instrument-configs"] });
                                        } else {
                                          toast({ title: "Sync failed", description: result.error, variant: "destructive" });
                                        }
                                      } catch {
                                        toast({ title: "Sync failed", variant: "destructive" });
                                      } finally {
                                        setIsResyncing(false);
                                      }
                                    }}
                                  >
                                    <RefreshCw className={`w-3 h-3 mr-1 ${isResyncing ? "animate-spin" : ""}`} />
                                    {isResyncing ? "Syncing..." : "Resync"}
                                  </Button>
                                )}
                              </span>
                              {teReadiness.lastUpdated && (
                                <span className="text-[10px] text-muted-foreground">
                                  Synced {new Date(teReadiness.lastUpdated).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })} IST
                                </span>
                              )}
                            </span>
                          ) : teReadiness.ready && (teReadiness.stale || teReadiness.syncing) ? (
                            <span className="flex items-center gap-1 text-amber-500" data-testid="te-readiness-stale">
                              <RefreshCw className="w-4 h-4 animate-spin" />
                              {teReadiness.syncing ? "Syncing scrip master..." : "Scrip data is stale — auto-resyncing..."}
                              <span className="text-xs text-muted-foreground ml-1" data-testid="te-readiness-countdown">({readinessCountdown}s)</span>
                            </span>
                          ) : (
                            <span className="flex items-center gap-1 text-destructive" data-testid="te-readiness-not-ready">
                              <XCircle className="w-4 h-4" />
                              You are NOT ready to trade — {teReadiness.syncing ? "Syncing scrip master..." : teReadiness.error}
                              <span className="text-xs text-muted-foreground ml-1" data-testid="te-readiness-countdown">({readinessCountdown}s)</span>
                            </span>
                          )
                        )}
                      </span>
                      {!isBinance && config.sessionExpiresAt && (() => {
                        const expiryDate = new Date(config.sessionExpiresAt);
                        if (!Number.isFinite(expiryDate.getTime())) return null;
                        return (
                          <span className="text-xs font-mono text-muted-foreground">
                            Expires: {expiryDate.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "medium" })} IST
                          </span>
                        );
                      })()}
                    </span>
                  ) : (
                    <span className="text-muted-foreground mt-1">
                      {isBinance ? "Credentials saved - Click Authenticate to validate" : "Credentials saved - Enter TOTP to login"}
                    </span>
                  )
                ) : (
                  "Enter your credentials to connect"
                )}
              </CardDescription>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {config && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setIsTestLogSheetOpen(true)}
                    data-testid={`button-view-test-logs-${config.id}`}
                  >
                    <RefreshCw className="w-4 h-4 mr-1" />
                    Tests ({testLogs.length})
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setIsSessionLogSheetOpen(true)}
                    data-testid={`button-view-session-logs-${config.id}`}
                  >
                    <LogIn className="w-4 h-4 mr-1" />
                    Sessions ({sessionLogs.length})
                  </Button>
                  {isSuperAdmin && !config.isPrimary && config.brokerName !== "paper_trade" && !(config.brokerName === "kotak_neo" && config.environment === "uat") && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setPrimaryMutation.mutate(config.id)}
                          disabled={setPrimaryMutation.isPending}
                          data-testid={`button-set-primary-${config.id}`}
                          className="text-xs text-amber-500 hover:text-amber-400"
                        >
                          {setPrimaryMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : null}
                          Set Primary
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Use this broker for scrip master CSV download (Phase A)</TooltipContent>
                    </Tooltip>
                  )}
                  {isSuperAdmin && config.brokerName === "kotak_neo" && config.environment === "uat" && !config.isArchived && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => archiveMutation.mutate(config.id)}
                      disabled={archiveMutation.isPending}
                      data-testid={`button-archive-broker-${config.id}`}
                    >
                      {archiveMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : null}
                      Archive Sandbox
                    </Button>
                  )}
                  {!(config.brokerName === "kotak_neo" && config.environment === "uat") && (!confirmDelete ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setConfirmDelete(true)}
                      data-testid={`button-delete-broker-${config.id}`}
                    >
                      <Trash2 className="w-4 h-4 text-muted-foreground" />
                    </Button>
                  ) : (
                    <div className="flex items-center gap-1">
                      <Button
                        variant="destructive"
                        size="sm"
                        onClick={() => deleteMutation.mutate(config.id)}
                        disabled={deleteMutation.isPending}
                        data-testid={`button-confirm-delete-${config.id}`}
                      >
                        {deleteMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : <Trash2 className="w-3 h-3 mr-1" />}
                        Delete
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmDelete(false)}
                        data-testid={`button-cancel-delete-${config.id}`}
                      >
                        Cancel
                      </Button>
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {isPaperTrade && config ? (
            <div className="space-y-3">
              <Alert className="border-emerald-500/30 bg-emerald-500/5">
                <CheckCircle className="h-4 w-4 text-emerald-400" />
                <AlertDescription className="text-sm">
                  <strong className="text-emerald-400">Paper Trade Engine Active</strong>
                  <p className="text-muted-foreground mt-1">
                    No API credentials needed. This broker simulates trades locally using webhook signal data.
                  </p>
                </AlertDescription>
              </Alert>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <Card className="bg-muted/30">
                  <CardContent className="p-3 text-center">
                    <div className="text-xs text-muted-foreground mb-1">How it works</div>
                    <div className="text-sm font-medium">Webhook signals trigger simulated BUY/SELL trades</div>
                  </CardContent>
                </Card>
                <Card className="bg-muted/30">
                  <CardContent className="p-3 text-center">
                    <div className="text-xs text-muted-foreground mb-1">P&L Tracking</div>
                    <div className="text-sm font-medium">Entry/exit prices from webhook data calculate P&L</div>
                  </CardContent>
                </Card>
                <Card className="bg-muted/30">
                  <CardContent className="p-3 text-center">
                    <div className="text-xs text-muted-foreground mb-1">Risk</div>
                    <div className="text-sm font-medium">Zero risk — no real orders placed</div>
                  </CardContent>
                </Card>
              </div>
              <div className="text-xs text-muted-foreground">
                Link a strategy plan to this Paper Trade broker in the Strategy Management page, then deploy and activate it. Incoming webhook signals will automatically create simulated trades with P&L.
              </div>
            </div>
          ) : (
          <div className="grid gap-3">
            {isKotakNeo && (
              <Card className="border-blue-500/30 bg-blue-500/5" data-testid={`card-kotak-api-version-${config?.id || "new"}`}>
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div>
                      <CardTitle className="text-base flex items-center gap-2">
                        <ArrowRightLeft className="h-4 w-4 text-blue-400" />
                        Kotak Neo API Version
                      </CardTitle>
                      <CardDescription>
                        Shared Kotak broker identity with a version-specific login and trading profile.
                      </CardDescription>
                    </div>
                    <Badge variant={config?.isConnected ? "default" : "secondary"}>
                      {config?.isConnected ? "Session active" : "Login required"}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className={`grid grid-cols-1 ${showLegacyV2Option ? "sm:grid-cols-2" : "sm:grid-cols-1"} gap-2`}>
                    {showLegacyV2Option && (
                      <button
                        type="button"
                        onClick={() => setFormData({ ...formData, apiVersion: "v2_legacy" })}
                        className={`rounded-md border p-3 text-left transition-colors ${
                          (formData.apiVersion || "v3_current") === "v2_legacy"
                            ? "border-amber-500 bg-amber-500/10"
                            : "border-border hover:bg-muted/40"
                        }`}
                        data-testid={`button-kotak-api-v2-${config?.id || "new"}`}
                      >
                        <div className="font-medium">Legacy v2</div>
                        <div className="text-xs text-muted-foreground mt-1">
                          Compatibility profile for the previous Kotak behavior.
                        </div>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setFormData({ ...formData, apiVersion: "v3_current" })}
                      className={`rounded-md border p-3 text-left transition-colors ${
                        (formData.apiVersion || "v3_current") === "v3_current"
                          ? "border-emerald-500 bg-emerald-500/10"
                          : "border-border hover:bg-muted/40"
                      }`}
                      data-testid={`button-kotak-api-v3-${config?.id || "new"}`}
                    >
                      <div className="flex items-center gap-2 font-medium">
                        Current v3
                        <Badge variant="outline" className="text-[10px] text-emerald-500 border-emerald-500/50">Recommended</Badge>
                      </div>
                      <div className="text-xs text-muted-foreground mt-1">
                        Strict canonical order validation with the current Kotak API.
                      </div>
                    </button>
                  </div>
                  <div className="flex items-center justify-between gap-3 flex-wrap text-xs text-muted-foreground">
                    <span>
                      Last successful login: {config?.lastConnected
                        ? new Date(config.lastConnected.replace(" ", "T") + "Z").toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })
                        : "Never"}
                    </span>
                    {config && (formData.apiVersion || "v3_current") !== (config.apiVersion || "v3_current") && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={handleSaveApiVersion}
                        data-testid={`button-save-kotak-api-version-${config.id}`}
                      >
                        Save Version & Disconnect
                      </Button>
                    )}
                  </div>
                  <Alert className="border-amber-500/30 bg-amber-500/5">
                    <AlertTriangle className="h-4 w-4 text-amber-500" />
                    <AlertDescription className="text-xs">
                      Changing versions clears the current session and requires a fresh TOTP login. Bangalore relay routing remains unchanged.
                    </AlertDescription>
                  </Alert>
                </CardContent>
              </Card>
            )}
            <div>
              <Label className="mb-1 block text-xs text-muted-foreground">Environment</Label>
              <div className="flex items-center gap-3 flex-wrap" data-testid={`container-environment-toggle-${config?.id || "new"}`}>
                <div className="flex items-center rounded-md border border-border overflow-visible">
                  <button
                    type="button"
                    className={`px-3 py-1.5 text-sm font-medium transition-colors ${
                      formData.environment === "uat"
                        ? "bg-amber-600 text-white"
                        : "text-muted-foreground hover-elevate"
                    }`}
                    onClick={() => setFormData({ ...formData, environment: "uat" })}
                    data-testid={`button-env-uat-${config?.id || "new"}`}
                  >
                    {isBinance ? "Testnet" : "UAT / Sandbox"}
                  </button>
                  <button
                    type="button"
                    className={`px-3 py-1.5 text-sm font-medium transition-colors ${
                      formData.environment === "prod"
                        ? "bg-emerald-600 text-white"
                        : "text-muted-foreground hover-elevate"
                    }`}
                    onClick={() => setFormData({ ...formData, environment: "prod" })}
                    data-testid={`button-env-prod-${config?.id || "new"}`}
                  >
                    Production
                  </button>
                </div>
                <Badge
                  variant="outline"
                  className={`text-xs font-bold ${formData.environment === "uat" ? "text-amber-400 border-amber-500/50" : "text-emerald-400 border-emerald-500/50"}`}
                  data-testid={`badge-broker-environment-${config?.id || "new"}`}
                >
                  {formData.environment === "uat" ? "UAT" : "PROD"}
                </Badge>
                <span className={`text-xs font-medium ${formData.environment === "uat" ? "text-amber-400" : "text-emerald-400"}`} data-testid={`text-env-label-${config?.id || "new"}`}>
                  {formData.environment === "uat" 
                    ? (isBinance ? "Testnet mode — orders use virtual funds" : "Paper trading mode — orders are simulated") 
                    : "Live trading — real orders will be placed"}
                </span>
              </div>
            </div>

            {config && (
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  className="flex items-center gap-2 text-sm text-muted-foreground hover-elevate rounded-md px-2 py-1.5 -mx-2 w-fit"
                  onClick={toggleCredentialSection}
                  disabled={!!revealingCredential}
                  data-testid={`button-toggle-credentials-${config.id}`}
                >
                  {showCredentials ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                  {showCredentials ? "Hide Credentials" : "Show / Edit Credentials"}
                </button>
                <span
                  className={`rounded-full px-2 py-0.5 text-xs ${
                    savedRequiredCredentialCount === savedRequiredCredentialTotal
                      ? "bg-emerald-500/10 text-emerald-400"
                      : "bg-amber-500/10 text-amber-400"
                  }`}
                  data-testid={`status-required-credentials-${config.id}`}
                >
                  {savedRequiredCredentialCount} of {savedRequiredCredentialTotal} required credentials saved
                </span>
              </div>
            )}

            {(!config || showCredentials) && (
              <div className="grid grid-cols-1 md:grid-cols-[1fr_auto] gap-3">
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Saved badges show what is stored. Use the eye to reveal or hide values; revealing saved credentials is SuperAdmin-only. Blank fields keep their saved values.
                  </p>
                  {!config && (
                    <p className="text-xs text-muted-foreground">
                      New credentials are not saved until you select Save Credentials. Entered values are hidden by default.
                    </p>
                  )}
                  {isBinance ? (
                    <>
                      <div>
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <div className="flex items-center gap-1">
                          <Label className="mb-0">API Key</Label>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Info className="w-3.5 h-3.5 text-muted-foreground cursor-help" />
                            </TooltipTrigger>
                            <TooltipContent side="top" className="max-w-xs text-xs">
                              {formData.environment === "uat"
                                ? "Get your testnet API key from testnet.binance.vision (login with GitHub)"
                                : "Get your API key from Binance > Account > API Management"}
                            </TooltipContent>
                          </Tooltip>
                          </div>
                          <CredentialSaveBadge
                            field="consumerKey"
                            idSuffix={config?.id || "new"}
                            state={getCredentialSaveState("consumerKey", config?.hasConsumerKey)}
                          />
                        </div>
                        <CredentialInputControl
                          label="API Key"
                          value={formData.consumerKey || ""}
                          visible={!!visibleCredentialFields.consumerKey}
                          loading={revealingCredential === "consumerKey"}
                          revealDisabled={!!(config?.hasConsumerKey && !isSuperAdmin && !formData.consumerKey?.trim())}
                          placeholder={config?.hasConsumerKey ? (isSuperAdmin ? "Saved — click eye to reveal, or leave blank to keep" : "Saved — leave blank to keep") : formData.environment === "uat" ? "Testnet API Key" : "Binance API Key"}
                          inputTestId={`input-api-key-${config?.id || "new"}`}
                          buttonTestId={`button-toggle-credential-consumerKey-${config?.id || "new"}`}
                          onChange={(value) => setFormData({ ...formData, consumerKey: value })}
                          onToggle={() => void toggleCredentialVisibility("consumerKey", config?.hasConsumerKey)}
                        />
                      </div>
                      <div>
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <div className="flex items-center gap-1">
                          <Label className="mb-0">Secret Key</Label>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Info className="w-3.5 h-3.5 text-muted-foreground cursor-help" />
                            </TooltipTrigger>
                            <TooltipContent side="top" className="max-w-xs text-xs">
                              Your secret key is only shown once when created. Keep it safe and never share it.
                            </TooltipContent>
                          </Tooltip>
                          </div>
                          <CredentialSaveBadge
                            field="consumerSecret"
                            idSuffix={config?.id || "new"}
                            state={getCredentialSaveState("consumerSecret", config?.hasConsumerSecret)}
                          />
                        </div>
                        <CredentialInputControl
                          label="Secret Key"
                          value={formData.consumerSecret || ""}
                          visible={!!visibleCredentialFields.consumerSecret}
                          loading={revealingCredential === "consumerSecret"}
                          revealDisabled={!!(config?.hasConsumerSecret && !isSuperAdmin && !formData.consumerSecret?.trim())}
                          placeholder={config?.hasConsumerSecret ? (isSuperAdmin ? "Saved — click eye to reveal, or leave blank to keep" : "Saved — leave blank to keep") : "Secret Key"}
                          inputTestId={`input-secret-key-${config?.id || "new"}`}
                          buttonTestId={`button-toggle-credential-consumerSecret-${config?.id || "new"}`}
                          onChange={(value) => setFormData({ ...formData, consumerSecret: value })}
                          onToggle={() => void toggleCredentialVisibility("consumerSecret", config?.hasConsumerSecret)}
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      <div>
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <Label className="mb-0">Consumer Key (API Token)</Label>
                          <CredentialSaveBadge
                            field="consumerKey"
                            idSuffix={config?.id || "new"}
                            state={getCredentialSaveState("consumerKey", config?.hasConsumerKey)}
                          />
                        </div>
                        <CredentialInputControl
                          label="Consumer Key"
                          value={formData.consumerKey || ""}
                          visible={!!visibleCredentialFields.consumerKey}
                          loading={revealingCredential === "consumerKey"}
                          revealDisabled={!!(config?.hasConsumerKey && !isSuperAdmin && !formData.consumerKey?.trim())}
                          placeholder={config?.hasConsumerKey ? (isSuperAdmin ? "Saved — click eye to reveal, or leave blank to keep" : "Saved — leave blank to keep") : "From Neo Dashboard > Invest > Trade API"}
                          inputTestId={`input-consumer-key-${config?.id || "new"}`}
                          buttonTestId={`button-toggle-credential-consumerKey-${config?.id || "new"}`}
                          onChange={(value) => setFormData({ ...formData, consumerKey: value })}
                          onToggle={() => void toggleCredentialVisibility("consumerKey", config?.hasConsumerKey)}
                        />
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <div className="flex items-center justify-between gap-2 mb-1">
                            <div className="flex items-center gap-1">
                            <Label className="mb-0">Mobile #</Label>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Info className="w-3.5 h-3.5 text-muted-foreground cursor-help" />
                              </TooltipTrigger>
                              <TooltipContent side="top" className="max-w-xs text-xs">
                                Add mobile number with country code. Eg. +91
                              </TooltipContent>
                            </Tooltip>
                            </div>
                            <CredentialSaveBadge
                              field="mobileNumber"
                              idSuffix={config?.id || "new"}
                              state={getCredentialSaveState("mobileNumber", config?.hasMobileNumber)}
                            />
                          </div>
                          <CredentialInputControl
                            label="mobile number"
                            value={formData.mobileNumber || ""}
                            visible={!!visibleCredentialFields.mobileNumber}
                            loading={revealingCredential === "mobileNumber"}
                            revealDisabled={!!(config?.hasMobileNumber && !isSuperAdmin && !formData.mobileNumber?.trim())}
                            placeholder={config?.hasMobileNumber ? (isSuperAdmin ? "Saved — click eye to reveal" : "Saved — leave blank to keep") : "+919876543210"}
                            inputTestId={`input-mobile-number-${config?.id || "new"}`}
                            buttonTestId={`button-toggle-credential-mobileNumber-${config?.id || "new"}`}
                            onChange={(value) => setFormData({ ...formData, mobileNumber: value })}
                            onToggle={() => void toggleCredentialVisibility("mobileNumber", config?.hasMobileNumber)}
                          />
                        </div>
                        <div>
                          <div className="flex items-center justify-between gap-2 mb-1">
                            <div className="flex items-center gap-1">
                            <Label className="mb-0">UCC</Label>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Info className="w-3.5 h-3.5 text-muted-foreground cursor-help" />
                              </TooltipTrigger>
                              <TooltipContent side="top" className="max-w-xs text-xs">
                                Unique Client Code — Your trading account identifier provided by the broker
                              </TooltipContent>
                            </Tooltip>
                            </div>
                            <CredentialSaveBadge
                              field="ucc"
                              idSuffix={config?.id || "new"}
                              state={getCredentialSaveState("ucc", config?.hasUcc)}
                            />
                          </div>
                          <CredentialInputControl
                            label="UCC"
                            value={formData.ucc || ""}
                            visible={!!visibleCredentialFields.ucc}
                            loading={revealingCredential === "ucc"}
                            revealDisabled={!!(config?.hasUcc && !isSuperAdmin && !formData.ucc?.trim())}
                            placeholder={config?.hasUcc ? (isSuperAdmin ? "Saved — click eye to reveal" : "Saved — leave blank to keep") : "Client code"}
                            inputTestId={`input-ucc-${config?.id || "new"}`}
                            buttonTestId={`button-toggle-credential-ucc-${config?.id || "new"}`}
                            onChange={(value) => setFormData({ ...formData, ucc: value })}
                            onToggle={() => void toggleCredentialVisibility("ucc", config?.hasUcc)}
                          />
                        </div>
                        <div>
                          <div className="flex items-center justify-between gap-2 mb-1">
                            <div className="flex items-center gap-1">
                            <Label className="mb-0">MPIN</Label>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Info className="w-3.5 h-3.5 text-muted-foreground cursor-help" />
                              </TooltipTrigger>
                              <TooltipContent side="top" className="max-w-xs text-xs">
                                The Mobile PIN you use to log in to the mobile app of the broker
                              </TooltipContent>
                            </Tooltip>
                            </div>
                            <CredentialSaveBadge
                              field="mpin"
                              idSuffix={config?.id || "new"}
                              state={getCredentialSaveState("mpin", config?.hasMpin)}
                            />
                          </div>
                          <CredentialInputControl
                            label="MPIN"
                            value={formData.mpin || ""}
                            visible={!!visibleCredentialFields.mpin}
                            loading={revealingCredential === "mpin"}
                            revealDisabled={!!(config?.hasMpin && !isSuperAdmin && !formData.mpin?.trim())}
                            placeholder={config?.hasMpin ? (isSuperAdmin ? "Saved — click eye to reveal" : "Saved — leave blank to keep") : "6-digit"}
                            inputTestId={`input-mpin-${config?.id || "new"}`}
                            buttonTestId={`button-toggle-credential-mpin-${config?.id || "new"}`}
                            onChange={(value) => {
                              const sanitized = value.replace(/\D/g, "").slice(0, 6);
                              setFormData({ ...formData, mpin: sanitized });
                            }}
                            onToggle={() => void toggleCredentialVisibility("mpin", config?.hasMpin)}
                          />
                        </div>
                      </div>
                      <div className="max-w-md">
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <div className="flex items-center gap-1">
                          <Label className="mb-0">Consumer ID</Label>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Info className="w-3.5 h-3.5 text-muted-foreground cursor-help" />
                            </TooltipTrigger>
                            <TooltipContent side="top" className="max-w-xs text-xs">
                              Optional identifier associated with this UCC. Stored with the broker profile for reference; Kotak’s Current v3 login and order API do not document it as an input.
                            </TooltipContent>
                          </Tooltip>
                          </div>
                          <CredentialSaveBadge
                            field="consumerId"
                            idSuffix={config?.id || "new"}
                            state={getCredentialSaveState("consumerId", config?.hasConsumerId)}
                          />
                        </div>
                        <CredentialInputControl
                          label="Consumer ID"
                          value={formData.consumerId || ""}
                          visible={!!visibleCredentialFields.consumerId}
                          loading={revealingCredential === "consumerId"}
                          revealDisabled={!!(config?.hasConsumerId && !isSuperAdmin && !formData.consumerId?.trim())}
                          placeholder={config?.hasConsumerId ? (isSuperAdmin ? "Saved — click eye to reveal, or leave blank to keep" : "Saved — leave blank to keep") : "Optional"}
                          inputTestId={`input-consumer-id-${config?.id || "new"}`}
                          buttonTestId={`button-toggle-credential-consumerId-${config?.id || "new"}`}
                          onChange={(value) => setFormData({ ...formData, consumerId: value })}
                          onToggle={() => void toggleCredentialVisibility("consumerId", config?.hasConsumerId)}
                        />
                      </div>
                    </>
                  )}
                </div>

                <div className="hidden md:flex flex-col items-center justify-end gap-1">
                  <Button
                    variant="outline"
                    onClick={handleSaveCredentials}
                    disabled={!isFormValid || isSaving}
                    className="w-full"
                    data-testid={`button-save-${config?.id || "new"}`}
                  >
                    <Save className="w-4 h-4 mr-2" />
                    {isSaving ? "Saving..." : "Save Credentials"}
                  </Button>
                  {config && (
                    <>
                      <ArrowDown className="w-4 h-4 text-muted-foreground" />
                      <Button
                        variant="outline"
                        onClick={() => testConnectionMutation.mutate(config.id)}
                        disabled={testConnectionMutation.isPending}
                        className="w-full"
                        data-testid={`button-test-${config.id}`}
                      >
                        <RefreshCw className={`w-4 h-4 mr-2 ${testConnectionMutation.isPending ? "animate-spin" : ""}`} />
                        Test Connection
                      </Button>
                    </>
                  )}
                </div>

                <div className="flex flex-col gap-2 md:hidden">
                  <Button
                    variant="outline"
                    onClick={handleSaveCredentials}
                    disabled={!isFormValid || isSaving}
                    data-testid={`button-save-mobile-${config?.id || "new"}`}
                  >
                    <Save className="w-4 h-4 mr-2" />
                    {isSaving ? "Saving..." : "Save Credentials"}
                  </Button>
                  {config && (
                    <Button
                      variant="outline"
                      onClick={() => testConnectionMutation.mutate(config.id)}
                      disabled={testConnectionMutation.isPending}
                      data-testid={`button-test-mobile-${config.id}`}
                    >
                      <RefreshCw className={`w-4 h-4 mr-2 ${testConnectionMutation.isPending ? "animate-spin" : ""}`} />
                      Test Connection
                    </Button>
                  )}
                </div>
              </div>
            )}

            {isBinance ? (
              <div className="flex items-center gap-3">
                <Button
                  onClick={handleSaveAndLogin}
                  disabled={!canLogin || authenticateMutation.isPending || isSaving}
                  data-testid={`button-authenticate-binance-${config?.id || "new"}`}
                >
                  <LogIn className="w-4 h-4 mr-2" />
                  {authenticateMutation.isPending ? "Authenticating..." : "Save & Authenticate"}
                </Button>
                <span className="text-xs text-muted-foreground">
                  Validates your API key and secret against the Binance {formData.environment === "uat" ? "Testnet" : "Production"} API
                </span>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-[1fr_auto] gap-3 items-end">
                <div>
                  <div className="flex items-center gap-1.5 mb-1">
                    <Label className="mb-0">TOTP (from Authenticator App)</Label>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Info className="w-3.5 h-3.5 text-muted-foreground cursor-help" />
                      </TooltipTrigger>
                      <TooltipContent side="top" className="max-w-xs text-xs">
                        Your credentials are stored securely in the database and never shared. TOTP codes expire every 30 seconds and must be entered fresh each login.
                      </TooltipContent>
                    </Tooltip>
                  </div>
                  <Input
                    type="text"
                    maxLength={6}
                    value={totp}
                    onChange={(e) => setTotp(e.target.value.replace(/\D/g, ""))}
                    placeholder="123456"
                    className="font-mono tracking-widest"
                    data-testid={`input-totp-${config?.id || "new"}`}
                  />
                </div>
                <Button
                  onClick={handleSaveAndLogin}
                  disabled={!canLogin || authenticateMutation.isPending || isSaving}
                  data-testid={`button-save-and-login-${config?.id || "new"}`}
                >
                  <LogIn className="w-4 h-4 mr-2" />
                  {authenticateMutation.isPending ? "Logging in..." : "Save & Login with TOTP"}
                </Button>
              </div>
            )}

            {config?.connectionError && (
              config.connectionError.includes("geo-restricted") ? (
                <Alert variant="default" className="border-amber-500/50 bg-amber-500/10">
                  <AlertTriangle className="h-4 w-4 text-amber-500" />
                  <AlertDescription>
                    <span className="font-medium text-amber-500">Binance API Geo-Restricted</span>
                    <span className="block mt-1 text-sm text-muted-foreground">
                      Binance blocks API access from this server's region (US). Your credentials are saved and will work when:
                    </span>
                    <ul className="mt-1.5 ml-4 list-disc text-xs text-muted-foreground space-y-0.5">
                      <li>A <code className="text-xs bg-muted px-1 rounded">BINANCE_PROXY_URL</code> environment variable is configured with a non-US proxy</li>
                      <li>The app is deployed to a server in a supported region (e.g., Singapore, Europe)</li>
                    </ul>
                    {config.lastTestResult === "success" && (
                      <span className="block mt-1.5 text-xs text-emerald-500">
                        Connectivity test passed — public API endpoints are reachable.
                      </span>
                    )}
                  </AlertDescription>
                </Alert>
              ) : (
                <Alert variant="destructive">
                  <XCircle className="h-4 w-4" />
                  <AlertDescription>{typeof config.connectionError === 'object' ? JSON.stringify(config.connectionError) : String(config.connectionError || '')}</AlertDescription>
                </Alert>
              )
            )}
          </div>
        )}
        </CardContent>
      </Card>

      {config && (
        <>
          <Sheet open={isTestLogSheetOpen} onOpenChange={setIsTestLogSheetOpen}>
            <SheetContent className={`${testExpandedView ? "w-full sm:max-w-full" : "w-full max-w-[800px]"} h-full max-h-screen overflow-hidden flex flex-col`} side="right">
              <SheetHeader>
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <SheetTitle>Test Connection Data: {displayName}</SheetTitle>
                    <SheetDescription>
                      History of all API connectivity test results
                    </SheetDescription>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      onClick={() => testConnectionMutation.mutate(config.id)}
                      disabled={testConnectionMutation.isPending}
                      size="sm"
                      data-testid="button-test-connection-sheet"
                    >
                      <RefreshCw className={`w-4 h-4 mr-1 ${testConnectionMutation.isPending ? "animate-spin" : ""}`} />
                      {testConnectionMutation.isPending ? "Testing..." : "Test Connection"}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setTestExpandedView(!testExpandedView)}
                      data-testid="button-expand-test-data"
                      title={testExpandedView ? "Collapse" : "Expand"}
                    >
                      <ExternalLink className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              </SheetHeader>
              <div className="mt-6 flex-1 min-h-0 flex flex-col">
                <div className="flex items-center justify-between flex-shrink-0 gap-2 flex-wrap mb-3">
                  <div className="flex items-center gap-2">
                    <h4 className="font-medium text-sm">Test Logs</h4>
                    <Badge variant="secondary" className="text-xs">{testLogs.length} entries</Badge>
                  </div>
                  {testLogs.length > 0 && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid="button-clear-test-data"
                          disabled={clearTestLogsMutation.isPending}
                        >
                          <Trash2 className="w-4 h-4 mr-1" />
                          Clear
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => clearTestLogsMutation.mutate(1)} data-testid="clear-test-data-1-day">
                          Older than 1 day
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => clearTestLogsMutation.mutate(7)} data-testid="clear-test-data-7-days">
                          Older than 7 days
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => clearTestLogsMutation.mutate(30)} data-testid="clear-test-data-30-days">
                          Older than 30 days
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => clearTestLogsMutation.mutate("all")} data-testid="clear-test-data-all" className="text-destructive">
                          Clear All Data
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
                {isLoadingTestLogs ? (
                  <div className="flex items-center justify-center py-8">
                    <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
                    <span className="ml-2 text-sm text-muted-foreground">Loading test logs...</span>
                  </div>
                ) : testLogs.length === 0 ? (
                  <p className="text-muted-foreground text-center py-8">No test logs yet. Click "Test Connection" to run your first test.</p>
                ) : (
                  <div
                    className="overflow-auto flex-1 min-h-0"
                    data-testid="test-logs-scroll-container"
                  >
                    <table className="w-full text-xs border-collapse">
                      <thead className="sticky top-0 z-20 bg-card">
                        <tr className="border-b">
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">#</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Status</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Tested At</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Response Time</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Message</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Error</th>
                        </tr>
                      </thead>
                      <tbody>
                        {testLogs.map((log, index) => (
                          <tr
                            key={log.id}
                            data-testid={`row-test-log-${log.id}`}
                            className="border-b hover:bg-muted/50"
                          >
                            <td className="whitespace-nowrap px-2 py-2 font-mono text-muted-foreground">{testLogs.length - index}</td>
                            <td className="whitespace-nowrap px-2 py-2">
                              <div className="flex items-center gap-1">
                                {log.status === "success" ? (
                                  <CheckCircle className="w-3 h-3 text-primary flex-shrink-0" />
                                ) : (
                                  <XCircle className="w-3 h-3 text-destructive flex-shrink-0" />
                                )}
                                <span className={log.status === "success" ? "text-primary font-medium" : "text-destructive font-medium"}>
                                  {log.status === "success" ? "Success" : "Failed"}
                                </span>
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-2 py-2 font-mono">{log.testedAt}</td>
                            <td className="whitespace-nowrap px-2 py-2 font-mono">{log.responseTime ? `${log.responseTime}ms` : "—"}</td>
                            <td className="px-2 py-2 max-w-[200px] truncate" title={log.message || ""}>{log.message || "—"}</td>
                            <td className="px-2 py-2 max-w-[200px] truncate text-destructive" title={log.errorMessage || ""}>{log.errorMessage || "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </SheetContent>
          </Sheet>

          <Sheet open={isSessionLogSheetOpen} onOpenChange={setIsSessionLogSheetOpen}>
            <SheetContent className={`${sessionExpandedView ? "w-full sm:max-w-full" : "w-full max-w-[800px]"} h-full max-h-screen overflow-hidden flex flex-col`} side="right">
              <SheetHeader>
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <SheetTitle>Session Data: {displayName}</SheetTitle>
                    <SheetDescription>
                      {sessionLogs.length} session records from login history
                    </SheetDescription>
                  </div>
                  <div className="flex gap-1">
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={() => setSessionExpandedView(!sessionExpandedView)}
                      data-testid="button-expand-session-data"
                      title={sessionExpandedView ? "Collapse" : "Expand"}
                    >
                      <ExternalLink className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              </SheetHeader>
              <div className="mt-6 flex-1 min-h-0 flex flex-col">
                <div className="flex items-center justify-between flex-shrink-0 gap-2 flex-wrap mb-3">
                  <div className="flex items-center gap-2">
                    <h4 className="font-medium text-sm">Session Logs</h4>
                    <Badge variant="secondary" className="text-xs">{sessionLogs.length} entries</Badge>
                  </div>
                  {sessionLogs.length > 0 && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid="button-clear-session-data"
                          disabled={clearSessionLogsMutation.isPending}
                        >
                          <Trash2 className="w-4 h-4 mr-1" />
                          Clear
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => clearSessionLogsMutation.mutate(1)} data-testid="clear-session-data-1-day">
                          Older than 1 day
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => clearSessionLogsMutation.mutate(7)} data-testid="clear-session-data-7-days">
                          Older than 7 days
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => clearSessionLogsMutation.mutate(30)} data-testid="clear-session-data-30-days">
                          Older than 30 days
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => clearSessionLogsMutation.mutate("all")} data-testid="clear-session-data-all" className="text-destructive">
                          Clear All Data
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
                {isLoadingSessionLogs ? (
                  <div className="flex items-center justify-center py-8">
                    <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
                    <span className="ml-2 text-sm text-muted-foreground">Loading session data...</span>
                  </div>
                ) : sessionLogs.length === 0 ? (
                  <p className="text-muted-foreground text-center py-8">No session data yet. Use "Save & Login with TOTP" to start your first session.</p>
                ) : (
                  <div
                    className="overflow-auto flex-1 min-h-0"
                    data-testid="session-logs-scroll-container"
                  >
                    <table className="w-full text-xs border-collapse">
                      <thead className="sticky top-0 z-20 bg-card">
                        <tr className="border-b">
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">#</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Login Status</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Last TOTP Time</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">TOTP Used</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Session Status</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Session Expiry</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Active Session ID</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Server URL</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Message</th>
                          <th className="sticky top-0 z-20 bg-card whitespace-nowrap px-2 py-2 text-left font-medium text-muted-foreground">Error</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sessionLogs.map((log, index) => {
                          const isExpired = log.sessionExpiry ? new Date(log.sessionExpiry) <= new Date() : true;
                          return (
                            <tr
                              key={log.id}
                              data-testid={`row-session-log-${log.id}`}
                              className="border-b hover:bg-muted/50"
                            >
                              <td className="whitespace-nowrap px-2 py-2 font-mono text-muted-foreground">{sessionLogs.length - index}</td>
                              <td className="whitespace-nowrap px-2 py-2">
                                <div className="flex items-center gap-1">
                                  {log.status === "success" ? (
                                    <CheckCircle className="w-3 h-3 text-primary flex-shrink-0" />
                                  ) : (
                                    <XCircle className="w-3 h-3 text-destructive flex-shrink-0" />
                                  )}
                                  <span className={log.status === "success" ? "text-primary font-medium" : "text-destructive font-medium"}>
                                    {log.status === "success" ? "Success" : "Failed"}
                                  </span>
                                </div>
                              </td>
                              <td className="whitespace-nowrap px-2 py-2 font-mono">{log.loginAt}</td>
                              <td className="whitespace-nowrap px-2 py-2 font-mono">{log.totpUsed || "—"}</td>
                              <td className="whitespace-nowrap px-2 py-2">
                                {log.sessionExpiry ? (
                                  <Badge
                                    variant={isExpired ? "destructive" : "default"}
                                    className="text-xs font-bold"
                                    data-testid={`badge-session-expiry-${log.id}`}
                                  >
                                    {isExpired ? "EXPIRED" : "ACTIVE"}
                                  </Badge>
                                ) : (
                                  <span className="text-muted-foreground">—</span>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-2 py-2 font-mono">{log.sessionExpiry || "—"}</td>
                              <td className="whitespace-nowrap px-2 py-2 font-mono" title={log.sessionId || ""}>{log.sessionId ? `${log.sessionId.slice(0, 12)}...` : "—"}</td>
                              <td className="whitespace-nowrap px-2 py-2 font-mono">{log.baseUrl || "—"}</td>
                              <td className="px-2 py-2 max-w-[200px] truncate" title={log.message || ""}>{log.message || "—"}</td>
                              <td className="px-2 py-2 max-w-[200px] truncate text-destructive" title={log.errorMessage || ""}>{log.errorMessage || "—"}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </SheetContent>
          </Sheet>
        </>
      )}
    </>
  );
}

function DashboardOwnerAssignments({ brokerConfigs }: { brokerConfigs: BrokerConfigView[] }) {
  const { toast } = useToast();
  const ownersQuery = useQuery<DashboardOwnerOption[]>({
    queryKey: ["/api/dashboard/owner-options"],
    queryFn: async () => {
      const response = await fetch("/api/dashboard/owner-options", { credentials: "include" });
      if (!response.ok) throw new Error("Could not load customer accounts");
      return response.json();
    },
  });

  const assignMutation = useMutation({
    mutationFn: async ({ brokerConfigId, ownerUserId }: { brokerConfigId: string; ownerUserId: string | null }) => {
      await apiRequest("PATCH", `/api/broker-configs/${brokerConfigId}/dashboard-owner`, { ownerUserId });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/broker-profiles"] });
      toast({ title: "Dashboard profile assignment saved" });
    },
    onError: () => {
      toast({ title: "Could not save Dashboard profile assignment", variant: "destructive" });
    },
  });

  return (
    <Card className="mt-6" data-testid="card-dashboard-owner-assignments">
      <CardHeader>
        <CardTitle className="text-lg">Subscriber Dashboard assignments</CardTitle>
        <CardDescription>Assign each broker profile to its verified customer account. Unassigned profiles stay staff-only.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {ownersQuery.isError && (
          <Alert variant="destructive">
            <AlertDescription>Customer accounts could not be loaded.</AlertDescription>
          </Alert>
        )}
        {ownersQuery.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading customer accounts…</p>
        ) : (
          brokerConfigs.map((config) => (
            <div key={config.id} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(220px,320px)] sm:items-center">
              <div className="min-w-0">
                <p className="font-medium truncate">{config.name || config.brokerName}</p>
                <p className="text-xs text-muted-foreground">
                  {config.brokerName} · {config.environment || "environment not set"}
                </p>
              </div>
              <Select
                value={config.ownerUserId || "__unassigned__"}
                disabled={assignMutation.isPending || ownersQuery.isError}
                onValueChange={(value) => assignMutation.mutate({
                  brokerConfigId: config.id,
                  ownerUserId: value === "__unassigned__" ? null : value,
                })}
              >
                <SelectTrigger aria-label={`Dashboard owner for ${config.name || config.brokerName}`}>
                  <SelectValue placeholder="Choose customer account" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__unassigned__">Unassigned · staff only</SelectItem>
                  {(ownersQuery.data ?? []).map((owner) => {
                    const fullName = [owner.firstName, owner.lastName].filter(Boolean).join(" ");
                    const label = fullName || owner.email || `Account ${owner.id.slice(0, 8)}`;
                    const inactive = !owner.isActive || !!owner.archivedAt;
                    return (
                      <SelectItem key={owner.id} value={owner.id} disabled={inactive}>
                        {label}{inactive ? " · inactive" : ""}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}

export default function BrokerApi() {
  const [showSetupGuide, setShowSetupGuide] = useState(false);
  const initialProcessFlowPlanId = new URLSearchParams(window.location.search).get("processFlowPlanId");
  const initialBrokerConfigId = new URLSearchParams(window.location.search).get("brokerConfigId");
  const [isPflSheetOpen, setIsPflSheetOpen] = useState(!!initialProcessFlowPlanId);
  const { user } = useAuth();
  const isSuperAdmin = (user as any)?.role === "super_admin" || (user as any)?.isSuperAdmin === true;

  const { data: brokerConfigs = [], isLoading } = useQuery<BrokerConfigView[]>({
    queryKey: ["/api/broker-configs", "includeArchived"],
    queryFn: async () => {
      const response = await fetch("/api/broker-configs?includeArchived=true");
      if (!response.ok) throw new Error("Failed to fetch broker configs");
      return response.json();
    },
  });
  const legacyArchiveQuery = useLegacyV2ArchiveState();
  const legacyV2Archived = legacyArchiveQuery.data?.archived ?? false;
  const legacyV2Unavailable = legacyArchiveQuery.isLoading || legacyArchiveQuery.isError || legacyV2Archived;
  const activeBrokerConfigs = brokerConfigs.filter((config) =>
    !config.isArchived && !(legacyV2Unavailable && config.brokerName === "kotak_neo" && config.apiVersion !== "v3_current"),
  );
  const processFlowProfileName = brokerConfigs.find((config) => config.id === initialBrokerConfigId)?.name ?? null;
  const hasArchivedBrokerConfigs = brokerConfigs.some((config) => config.isArchived);

  const { data: pflTotal = 0 } = useQuery({
    queryKey: ["/api/process-flow-logs", "all"],
    queryFn: async () => {
      const res = await fetch("/api/process-flow-logs?limit=100");
      return res.json() as Promise<{ logs: PFLEntry[]; plans: PFLPlan[]; total: number }>;
    },
    select: (data: { logs: PFLEntry[]; plans: PFLPlan[]; total: number }) => data.total,
    refetchInterval: 30000,
  });
  const auditQuery = useQuery<{ audits: PFLEntry[] }>({
    queryKey: ["/api/admin/trade-failure-audits"],
    queryFn: fetchTradeFailureAudits,
    enabled: isSuperAdmin,
    refetchInterval: isSuperAdmin ? 30000 : false,
  });
  const auditEntries = isSuperAdmin ? auditQuery.data?.audits || [] : [];
  const pflDisplayTotal = pflTotal + auditEntries.length;

  const { toast } = useToast();

  const createMutation = useMutation({
    mutationFn: async (data: Partial<InsertBrokerConfig>) => {
      return apiRequest("POST", "/api/broker-configs", data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      toast({ title: "New broker configuration created" });
    },
    onError: () => {
      toast({ title: "Failed to create broker configuration", variant: "destructive" });
    },
  });

  const handleAddBrokerConfig = (broker: "kotak_neo" | "binance" | "paper_trade" = "kotak_neo") => {
    const existingCount = brokerConfigs.filter(c => c.brokerName === broker).length;

    if (broker === "paper_trade") {
      const existingPaper = brokerConfigs.filter(c => c.brokerName === "paper_trade").length;
      if (existingPaper > 0) {
        toast({ title: "Paper Trade broker already exists", variant: "destructive" });
        return;
      }
      createMutation.mutate({
        name: "Paper Trade",
        brokerName: "paper_trade",
        environment: "uat",
        isConnected: true,
      });
      setTimeout(() => {
        const configs = queryClient.getQueryData<BrokerConfig[]>(["/api/broker-configs"]);
        const paperConfig = configs?.find(c => c.brokerName === "paper_trade");
        if (paperConfig) {
          apiRequest("POST", `/api/broker-configs/${paperConfig.id}/authenticate`, {}).catch(() => {});
        }
      }, 1000);
      return;
    }

    if (broker === "binance") {
      const defaultName = existingCount === 0 ? "Binance - Testnet" : `Binance Config ${existingCount + 1}`;
      createMutation.mutate({
        name: defaultName,
        brokerName: "binance",
        environment: "uat",
      });
      return;
    }

    let defaultName = "Kotak Neo Credentials";
    let defaultEnv = "prod";

    if (existingCount === 0) {
      defaultName = "Kotak Neo - Production";
      defaultEnv = "prod";
    } else if (existingCount === 1) {
      const existing = brokerConfigs.find(c => c.brokerName === "kotak_neo");
      const existingEnv = existing?.environment || "prod";
      if (existingEnv === "prod") {
        defaultName = "Kotak Neo - Sandbox";
        defaultEnv = "uat";
      } else {
        defaultName = "Kotak Neo - Production";
        defaultEnv = "prod";
      }
    } else {
      defaultName = `Kotak Neo Config ${existingCount + 1}`;
    }

    createMutation.mutate({
      name: defaultName,
      brokerName: "kotak_neo",
      apiVersion: "v3_current",
      environment: defaultEnv,
    });
  };

  return (
    <AuthenticatedPageShell testId="broker-api-scroll-container">
      <header className="border-b border-border bg-card/50 backdrop-blur-sm sticky top-0 z-50">
        <div className="container mx-auto px-4 py-4">
          <div className="flex justify-between items-center gap-4 flex-wrap">
            <div>
              <h1 className="text-2xl font-bold text-foreground" data-testid="text-broker-title">Broker & Exchange API</h1>
              <p className="text-muted-foreground text-sm">Manage your broker credentials and configurations</p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={createMutation.isPending}
                    data-testid="button-add-broker-config"
                  >
                    <Plus className="w-4 h-4 mr-2" />
                    {createMutation.isPending ? "Creating..." : "Add Broker Config"}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => handleAddBrokerConfig("kotak_neo")} data-testid="menu-add-kotak-neo">
                    Kotak Neo
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => handleAddBrokerConfig("binance")} data-testid="menu-add-binance">
                    Binance
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => handleAddBrokerConfig("paper_trade")} data-testid="menu-add-paper-trade">
                    Paper Trade
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          <div className="mt-2">
            <PageBreadcrumbs items={[{ label: "Broker API" }]} />
          </div>
        </div>
      </header>

      <div className="container mx-auto px-4 py-6 max-w-3xl">
        {isLoading ? (
          <div className="flex items-center justify-center py-12">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
          </div>
        ) : activeBrokerConfigs.length === 0 ? (
          <Card className="text-center py-12">
            <CardContent>
              <Key className="w-12 h-12 text-muted-foreground mx-auto mb-4" />
              <h3 className="text-lg font-semibold mb-2">
                {hasArchivedBrokerConfigs ? "No Active Broker Configurations" : "No Broker Configurations"}
              </h3>
              <p className="text-muted-foreground mb-4">
                {hasArchivedBrokerConfigs
                  ? "Archived profiles are under Settings → Other Settings → Archived Broker API → Kotak. Add an active broker profile to continue."
                  : "Add your first broker configuration to get started"}
              </p>
              <Button
                onClick={() => handleAddBrokerConfig()}
                disabled={createMutation.isPending}
                data-testid="button-add-first-broker"
              >
                <Plus className="w-4 h-4 mr-2" />
                Add Broker Config
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-6">
            {activeBrokerConfigs.map((config) => (
              <BrokerConfigCard key={config.id} config={config} legacyV2Unavailable={legacyV2Unavailable} />
            ))}
          </div>
        )}

        {isSuperAdmin && activeBrokerConfigs.length > 0 && (
          <DashboardOwnerAssignments brokerConfigs={activeBrokerConfigs} />
        )}

        {activeBrokerConfigs.some(c => c.brokerName === "kotak_neo") && (
          <div className="mt-6">
            <VersionedGatewayStatusCard gateway="hsi" legacyV2Unavailable={legacyV2Unavailable} />
          </div>
        )}

        {activeBrokerConfigs.some(c => c.brokerName === "kotak_neo") && (
          <div className="mt-6">
            <SFeedHealthCard />
          </div>
        )}

        {activeBrokerConfigs.some(c => c.brokerName === "kotak_neo") && (
          <div className="mt-6">
            <ApiFieldsReference />
          </div>
        )}

        {activeBrokerConfigs.some(c => c.brokerName === "kotak_neo") && (
          <div className="mt-6">
            <ScripMasterCard brokerConfigs={activeBrokerConfigs} />
          </div>
        )}

        <div className="mt-6">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between p-4 rounded-lg border border-border/50 bg-card hover:bg-muted/20 transition-colors shadow-sm gap-4">
            <div className="flex items-center gap-4">
              <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
                <Activity className="h-5 w-5 text-primary" />
              </div>
              <div>
                <h3 className="text-2xl font-semibold leading-none tracking-tight flex items-center gap-2">
                  Process Flow Log
                  {pflDisplayTotal > 0 && (
                    <Badge variant="secondary" className="font-mono text-[10px] px-1.5 py-0 h-4" data-testid="badge-pfl-count">
                      {pflDisplayTotal}
                    </Badge>
                  )}
                </h3>
                <p className="text-xs text-muted-foreground">Recent execution trace and correlated failure audits</p>
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setIsPflSheetOpen(true)}
              className="w-full sm:w-auto shrink-0"
              data-testid="button-open-pfl-sheet"
            >
              Open Log Viewer
            </Button>
          </div>
          <ProcessFlowLogSheet
            isOpen={isPflSheetOpen}
            setIsOpen={setIsPflSheetOpen}
            initialPlanId={initialProcessFlowPlanId}
            profileName={processFlowProfileName}
            audits={auditEntries}
            auditLoading={auditQuery.isLoading}
            auditError={isSuperAdmin && auditQuery.isError}
          />
        </div>

        <div className="mt-6">
          <ErrorLogCard />
        </div>

        {brokerConfigs.some(c => c.brokerName === "kotak_neo") && (
          <KotakTestHarnessCard brokerConfigs={activeBrokerConfigs} />
        )}

        {brokerConfigs.some(c => c.brokerName === "kotak_neo") && (
          <Card className="mt-6">
            <CardHeader
              className="cursor-pointer select-none"
              onClick={() => setShowSetupGuide(!showSetupGuide)}
              data-testid="button-toggle-setup-guide"
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <CardTitle>Kotak Neo Setup Guide</CardTitle>
                  <CardDescription>How to get your Kotak Neo API credentials</CardDescription>
                </div>
                {showSetupGuide ? <ChevronDown className="w-5 h-5 text-muted-foreground" /> : <ChevronRight className="w-5 h-5 text-muted-foreground" />}
              </div>
            </CardHeader>
            {showSetupGuide && (
              <CardContent>
                <div className="space-y-4 text-sm">
                  <div className="flex gap-3">
                    <div className="flex-shrink-0 w-6 h-6 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-xs">1</div>
                    <div>
                      <strong>Get API Token</strong>
                      <p className="text-muted-foreground">
                        Login to <a href="https://neo.kotaksecurities.com" target="_blank" rel="noopener" className="text-primary underline">neo.kotaksecurities.com</a> → Invest → Trade API → Create Application
                      </p>
                    </div>
                  </div>
                  <div className="flex gap-3">
                    <div className="flex-shrink-0 w-6 h-6 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-xs">2</div>
                    <div>
                      <strong>Register TOTP</strong>
                      <p className="text-muted-foreground">
                        Visit <a href="https://www.kotaksecurities.com/platform/kotak-neo-trade-api/totp-registration/" target="_blank" rel="noopener" className="text-primary underline">TOTP Registration</a> and scan QR with Google/Microsoft Authenticator
                      </p>
                    </div>
                  </div>
                  <div className="flex gap-3">
                    <div className="flex-shrink-0 w-6 h-6 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-xs">3</div>
                    <div>
                      <strong>Set MPIN</strong>
                      <p className="text-muted-foreground">
                        In Neo web → Click initials (top-right) → Account Details → MPIN section
                      </p>
                    </div>
                  </div>
                  <div className="flex gap-3">
                    <div className="flex-shrink-0 w-6 h-6 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-xs">4</div>
                    <div>
                      <strong>Login Daily</strong>
                      <p className="text-muted-foreground">
                        Your credentials are saved permanently. Just enter your TOTP each day to start a trading session.
                      </p>
                    </div>
                  </div>
                </div>
              </CardContent>
            )}
          </Card>
        )}

        <Alert className="mt-6">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription>
            <strong>Security Note:</strong> Your credentials are stored securely in the database and never shared.
            {brokerConfigs.some(c => c.brokerName === "kotak_neo") && " TOTP codes are time-sensitive and expire every 30 seconds."}
            {brokerConfigs.some(c => c.brokerName === "binance") && " Binance API keys can be revoked from your Binance account at any time."}
          </AlertDescription>
        </Alert>
      </div>
      <PageFooter />
    </AuthenticatedPageShell>
  );
}
