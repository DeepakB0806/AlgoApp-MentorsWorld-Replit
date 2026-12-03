import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

interface ConnectionEvent {
  type: "connected" | "disconnected";
  timestamp: string;
}

interface LegacyV2ArchiveState {
  archived: boolean;
  profileCount: number;
  profiles: { name: string; environment: string | null; profileArchived: boolean }[];
  history: { hsi: ConnectionEvent[]; hsm: ConnectionEvent[] };
}

export function useLegacyV2ArchiveState() {
  return useQuery<LegacyV2ArchiveState>({
    queryKey: ["/api/broker-configs/legacy-v2/archive-state"],
    queryFn: async () => {
      const response = await fetch("/api/broker-configs/legacy-v2/archive-state", { credentials: "include" });
      if (!response.ok) throw new Error("Failed to check Legacy v2 archive status");
      return response.json();
    },
  });
}

function formatArchiveTimestamp(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
}

export function LegacyV2ArchiveCard() {
  const { data: state, isLoading, isError } = useLegacyV2ArchiveState();
  const { toast } = useToast();
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [checkingArchive, setCheckingArchive] = useState(false);
  const archiveMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/broker-configs/legacy-v2/archive"),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs/legacy-v2/archive-state"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/admin/hsi/status-by-version"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/admin/hsi/history-by-version"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/admin/hsm/status-by-version"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/admin/hsm/history-by-version"] }),
      ]);
      toast({
        title: "Legacy v2 archived",
        description: "Saved profiles and captured HSI/HSM history are retained. Current v3 is unchanged.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Legacy v2 was not archived",
        description: error.message,
        variant: "destructive",
      });
    },
  });
  const restoreMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/broker-configs/legacy-v2/restore"),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/broker-configs/legacy-v2/archive-state"] }),
        queryClient.invalidateQueries({ queryKey: ["/api/admin/hsi/status-by-version"] }),
      ]);
      toast({
        title: "Legacy v2 restored",
        description: "It is available for selection again. Kotak login is required; restore did not validate a session.",
      });
    },
    onError: (error: Error) => {
      toast({ title: "Could not restore Legacy v2", description: error.message, variant: "destructive" });
    },
  });

  const events = [
    ...((state?.history.hsi ?? []).map((event) => ({ ...event, source: "HSI" }))),
    ...((state?.history.hsm ?? []).map((event) => ({ ...event, source: "HSM" }))),
  ].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 6);
  const pending = archiveMutation.isPending || restoreMutation.isPending;
  const archived = state?.archived ?? false;

  function archiveWithConfirmation() {
    if (checkingArchive || archiveMutation.isPending) return;
    setCheckingArchive(true);
    apiRequest("POST", "/api/broker-configs/legacy-v2/archive-preflight")
      .then((response) => response.json())
      .then((preflight) => {
        if (preflight.blockers?.length) {
          toast({
            title: "Legacy v2 still has active dependencies",
            description: preflight.blockers.join("; "),
            variant: "destructive",
          });
          return;
        }
        const noBrokerOrdersConfirmed = window.confirm(
          `App preflight found ${preflight.legacyProfileCount} Legacy v2 profile(s), no connected session, running gateway, active/deployed plan, or unresolved trade. Separately confirm Kotak Neo shows no open Legacy v2 positions or orders. Archive now?`,
        );
        if (noBrokerOrdersConfirmed) archiveMutation.mutate();
      })
      .catch((error: Error) => {
        toast({
          title: "Could not check Legacy v2 dependencies",
          description: error.message,
          variant: "destructive",
        });
      })
      .finally(() => setCheckingArchive(false));
  }

  return (
    <Card data-testid="card-kotak-legacy-v2-archive">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <CardTitle className="text-base flex items-center gap-2">
              Legacy v2
              <Badge variant={archived ? "secondary" : "outline"}>
                {isLoading ? "Checking…" : isError ? "Status unavailable" : archived ? "Archived" : "Available"}
              </Badge>
            </CardTitle>
            <CardDescription>
              {archived
                ? `Unavailable for selection and login. ${state?.profileCount ?? 0} saved profile(s) and their records are retained.`
                : "Reversibly disable Legacy v2 selection and login while leaving Current v3 unchanged."}
            </CardDescription>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {archived ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => restoreMutation.mutate()}
                disabled={pending || checkingArchive || isLoading || isError}
                data-testid="button-restore-kotak-legacy-v2"
              >
                {restoreMutation.isPending && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                Restore Legacy v2
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={archiveWithConfirmation}
                disabled={pending || isLoading || isError}
                data-testid="button-archive-kotak-legacy-v2"
              >
                {(archiveMutation.isPending || checkingArchive) && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                {checkingArchive ? "Checking…" : "Archive Legacy v2"}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setDetailsExpanded((expanded) => !expanded)}
              aria-expanded={detailsExpanded}
              aria-controls="legacy-v2-archive-details"
              data-testid="button-toggle-legacy-v2-details"
            >
              {detailsExpanded ? <ChevronDown className="mr-1 h-4 w-4" /> : <ChevronRight className="mr-1 h-4 w-4" />}
              {detailsExpanded ? "Hide details" : "Show details"}
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent id="legacy-v2-archive-details" hidden={!detailsExpanded} className="space-y-3">
        {!archived && (
          <p className="text-xs text-muted-foreground">
            The app can check its saved plans and trades, but cannot confirm Kotak’s server-side positions or orders. Verify those directly with Kotak before archiving.
          </p>
        )}
        {archived && (state?.profiles.length ?? 0) > 0 && (
          <div className="space-y-1 rounded-md border border-border/50 bg-muted/20 px-3 py-2">
            {state!.profiles.map((profile, index) => (
              <div key={`${profile.name}-${index}`} className="flex items-center justify-between gap-2 text-xs">
                <span>{profile.name}</span>
                <span className="text-muted-foreground">
                  {profile.profileArchived ? "Profile archived" : profile.environment === "uat" ? "Sandbox" : "Production"}
                </span>
              </div>
            ))}
          </div>
        )}
        {archived && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {(["HSI", "HSM"] as const).map((source) => {
              const sourceEvents = events.filter((event) => event.source === source);
              return (
                <div key={source} className="rounded-md border border-border/50 bg-muted/20 px-3 py-2">
                  <div className="flex justify-between text-xs font-medium">
                    <span>{source} archived history</span>
                    <span className="text-muted-foreground">{state?.history[source.toLowerCase() as "hsi" | "hsm"].length ?? 0} events</span>
                  </div>
                  {sourceEvents.length === 0 ? (
                    <p className="mt-1 text-[11px] text-muted-foreground">No captured connection events.</p>
                  ) : (
                    <div className="mt-1 space-y-1">
                      {sourceEvents.map((event, index) => (
                        <div key={`${event.timestamp}-${index}`} className="flex justify-between gap-2 text-[11px]">
                          <span className={event.type === "connected" ? "text-green-600 dark:text-green-400" : "text-muted-foreground"}>
                            {event.type === "connected" ? "Connected" : "Disconnected"}
                          </span>
                          <span className="font-mono text-muted-foreground">{formatArchiveTimestamp(event.timestamp)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
