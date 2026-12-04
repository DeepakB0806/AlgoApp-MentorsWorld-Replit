import { useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { AlertTriangle, ExternalLink } from "lucide-react";
import mwLogo from "@/assets/images/mw-logo.png";

type TotpLogoTestPayload = {
  variants: Array<{ issuer: string; qrCode: string }>;
  logoUrl: string;
  account: string;
  testOnly: true;
};

export default function TotpLogoTest() {
  const [payload, setPayload] = useState<TotpLogoTestPayload | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;

    fetch("/api/dev/totp-logo-test", { cache: "no-store", credentials: "omit" })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "Could not load the test QR");
        return data as TotpLogoTestPayload;
      })
      .then((data) => {
        if (!cancelled) setPayload(data);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : "Could not load the test QR");
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="min-h-screen bg-background px-4 py-8 text-foreground">
      <div className="mx-auto w-full max-w-lg space-y-4">
        <header className="flex items-center gap-3">
          <img src={mwLogo} alt="MentorsWorld" className="h-10 w-10 object-contain" />
          <div>
            <h1 className="text-xl font-semibold">Authenticator Logo Test</h1>
            <p className="text-sm text-muted-foreground">Development-only disposable QR</p>
          </div>
          <Badge className="ml-auto" variant="outline">DEV ONLY</Badge>
        </header>

        <Alert>
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>This QR is not an app account</AlertTitle>
          <AlertDescription>
            It uses a public dummy key and cannot sign in to MentorsWorld or protect any account.
            Delete the test token from Authy or Google Authenticator after checking the logo.
          </AlertDescription>
        </Alert>

        <Card>
          <CardHeader>
            <CardTitle>Scan with your authenticator</CardTitle>
            <CardDescription>
              This tests the experimental logo URL field. The app may ignore that non-standard field.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            {error ? (
              <p role="alert" className="text-sm text-destructive">{error}</p>
            ) : payload ? (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  {payload.variants.map((variant) => (
                    <section key={variant.issuer} className="rounded-lg border p-3 text-center">
                      <h3 className="mb-3 font-medium">Issuer: {variant.issuer}</h3>
                      <img
                        src={variant.qrCode}
                        alt={`Disposable TOTP test QR for ${variant.issuer}`}
                        className="mx-auto aspect-square w-full max-w-56 rounded-lg border bg-white p-2"
                        data-testid={`img-dummy-totp-qr-${variant.issuer}`}
                      />
                    </section>
                  ))}
                </div>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                  <dt className="text-muted-foreground">Account label</dt>
                  <dd className="break-all">{payload.account}</dd>
                  <dt className="text-muted-foreground">Logo URL</dt>
                  <dd>
                    <a
                      href={payload.logoUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 break-all text-primary underline"
                    >
                      {payload.logoUrl}
                      <ExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                  </dd>
                </dl>
              </>
            ) : (
              <p role="status" className="text-sm text-muted-foreground">Preparing disposable QR…</p>
            )}
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
