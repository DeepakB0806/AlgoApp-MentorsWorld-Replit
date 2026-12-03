import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

interface BrokerErrorEvent {
  id: string;
  occurredAt: string;
  brokerConfigId: string | null;
  planId: string | null;
  tradeId: string | null;
  orderId: string | null;
  operation: string;
  source: string;
  httpStatus: number | null;
  kotakStatus: string | null;
  kotakCode: string | null;
  errorMessage: string | null;
  matchedRuleId: number | null;
  actionTaken: string | null;
  reconciliationStatus: string;
}

export function BrokerErrorEvents() {
  const { data: events = [], isLoading, error } = useQuery<BrokerErrorEvent[]>({
    queryKey: ["/api/broker-error-events"], staleTime: 0, refetchInterval: 30_000,
  });
  return (
    <Card data-testid="card-broker-error-events">
      <CardHeader>
        <CardTitle>Recent Kotak Error Events</CardTitle>
        <CardDescription>
          Latest 50 database records, refreshed every 30 seconds. Retained for 30 days.
          HSI rejections are informational only; they do not establish the original operation or close a position.
        </CardDescription>
      </CardHeader>
      <CardContent className="min-w-0">
        {error ? <p role="alert" className="text-sm text-destructive">Could not load error events.</p>
          : isLoading ? <p className="text-sm text-muted-foreground">Loading events…</p>
          : events.length === 0 ? <p className="text-sm text-muted-foreground">No recorded events yet. This is not proof of a healthy broker connection.</p>
          : <div className="overflow-x-auto rounded-md border">
            <Table>
              <TableHeader><TableRow>
                <TableHead>Time / context</TableHead><TableHead>Operation / source</TableHead>
                <TableHead>HTTP / Kotak status / code</TableHead><TableHead>Message</TableHead>
                <TableHead>Rule / action</TableHead><TableHead>Reconciliation</TableHead>
              </TableRow></TableHeader>
              <TableBody>{events.map(event => (
                <TableRow key={event.id}>
                  <TableCell className="min-w-44 text-xs">
                    {new Date(event.occurredAt).toLocaleString()}
                    <div className="break-all text-muted-foreground">Order: {event.orderId ?? "—"}</div>
                    {event.tradeId && <div className="break-all text-muted-foreground">Trade: {event.tradeId}</div>}
                  </TableCell>
                  <TableCell className="text-xs">{event.operation}<div className="text-muted-foreground">{event.source}</div></TableCell>
                  <TableCell className="text-xs">{event.httpStatus ?? "—"} / {event.kotakStatus ?? "—"} / {event.kotakCode ?? "—"}</TableCell>
                  <TableCell className="min-w-48 max-w-sm whitespace-normal break-words text-xs">{event.errorMessage ?? "—"}</TableCell>
                  <TableCell className="text-xs">{event.matchedRuleId ? `#${event.matchedRuleId}` : "No rule"}<div>{event.actionTaken ?? "—"}</div></TableCell>
                  <TableCell className="text-xs">{event.reconciliationStatus}</TableCell>
                </TableRow>
              ))}</TableBody>
            </Table>
          </div>}
      </CardContent>
    </Card>
  );
}
