import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import type { BrokerConfig } from "@shared/schema";

function ArchivedBrokerConfigCard({ config }: { config: BrokerConfig }) {
  const { toast } = useToast();
  const restoreMutation = useMutation({
    mutationFn: async () => apiRequest("POST", `/api/broker-configs/${config.id}/restore`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/broker-configs"] });
      toast({ title: "Broker profile restored", description: "It is available for active use again." });
    },
    onError: (error: Error) => {
      toast({ title: "Could not restore broker profile", description: error.message, variant: "destructive" });
    },
  });

  return (
    <div
      className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 rounded-lg border border-border/50 bg-muted/20 p-4"
      data-testid={`archived-broker-${config.id}`}
    >
      <div>
        <div className="font-medium">{config.name || "Kotak Neo Sandbox"}</div>
        <div className="text-xs text-muted-foreground">Kotak Neo Sandbox · credentials and historical links retained</div>
      </div>
      <Button
        variant="outline"
        size="sm"
        onClick={() => restoreMutation.mutate()}
        disabled={restoreMutation.isPending}
        data-testid={`button-restore-broker-${config.id}`}
      >
        {restoreMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : null}
        Restore
      </Button>
    </div>
  );
}

export function ArchivedBrokerProfilesCard() {
  const [expanded, setExpanded] = useState(false);
  const { data: brokerConfigs = [], isLoading, isError } = useQuery<BrokerConfig[]>({
    queryKey: ["/api/broker-configs", "includeArchived"],
    queryFn: async () => {
      const response = await fetch("/api/broker-configs?includeArchived=true", { credentials: "include" });
      if (!response.ok) throw new Error("Failed to load archived broker profiles");
      return response.json();
    },
  });
  const archivedBrokerConfigs = brokerConfigs.filter((config) => config.isArchived);
  const description = isLoading
    ? "Loading archived broker profiles…"
    : isError
    ? "Could not load archived broker profiles."
    : archivedBrokerConfigs.length === 0
    ? "No archived broker profiles."
    : "Archived profiles are excluded from connections and trading. Restore any profile in one step.";

  return (
    <Card data-testid="section-archived-broker-profiles">
      <CardHeader>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2 text-base">
              Archived broker profiles
              <Badge variant="secondary" data-testid="text-archived-broker-count">
                {archivedBrokerConfigs.length}
              </Badge>
            </CardTitle>
            <CardDescription>{description}</CardDescription>
          </div>
          {archivedBrokerConfigs.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={expanded}
              aria-controls="archived-broker-profiles-list"
              aria-label={`${expanded ? "Hide" : "Show"} archived broker profiles`}
              data-testid="button-toggle-archived-profiles"
            >
              {expanded ? <ChevronDown className="mr-1 h-4 w-4" /> : <ChevronRight className="mr-1 h-4 w-4" />}
              {expanded ? "Hide" : "Show"}
            </Button>
          )}
        </div>
      </CardHeader>
      {archivedBrokerConfigs.length > 0 && (
        <CardContent id="archived-broker-profiles-list" hidden={!expanded} className="space-y-3">
          {archivedBrokerConfigs.map((config) => (
            <ArchivedBrokerConfigCard key={config.id} config={config} />
          ))}
        </CardContent>
      )}
    </Card>
  );
}
