import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { Shield, Key, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import mwLogo from "@/assets/images/mw-logo.png";

export default function TotpVerify() {
  const { user, isLoading, logout } = useAuth();
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const [mode, setMode] = useState<"totp" | "backup">("totp");
  const [code, setCode] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (isLoading) return;
    if (!user) {
      navigate("/login");
      return;
    }
    if (user.role !== "super_admin") {
      navigate("/user-home");
      return;
    }
    if (user.requiresTotpSetup) {
      navigate("/totp-setup");
      return;
    }
    if (!user.mfaRequired) navigate("/user-home");
  }, [isLoading, navigate, user]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setIsSubmitting(true);
    setError("");
    try {
      const endpoint = mode === "totp"
        ? "/api/auth/totp/verify-login"
        : "/api/auth/totp/verify-backup";
      const response = await fetch(endpoint, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.message || "Verification failed");

      await queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      toast({
        title: "Verification complete",
        description: mode === "backup"
          ? `You have ${payload.remainingCodes} recovery codes remaining.`
          : "SuperAdmin access is now verified.",
      });
      navigate("/user-home");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Verification failed";
      setError(message);
      setCode("");
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isLoading || !user || !user.mfaRequired) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="animate-spin w-8 h-8 border-2 border-primary border-t-transparent rounded-full" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <img src={mwLogo} alt="MentorsWorld" className="mx-auto h-10 w-10 object-contain" />
          <CardTitle className="flex items-center justify-center gap-2">
            {mode === "totp" ? <Shield className="h-5 w-5" /> : <Key className="h-5 w-5" />}
            SuperAdmin verification
          </CardTitle>
          <CardDescription>
            {mode === "totp"
              ? "Enter the current code from your MentorsWorld authenticator entry."
              : "Enter one unused recovery code to continue."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            {error && (
              <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 p-3 text-sm text-destructive">
                <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="mfa-code">{mode === "totp" ? "Authenticator code" : "Recovery code"}</Label>
              <Input
                id="mfa-code"
                autoFocus
                required
                value={code}
                maxLength={mode === "totp" ? 6 : 19}
                placeholder={mode === "totp" ? "000000" : "XXXX-XXXX-XXXX-XXXX"}
                onChange={(event) => setCode(
                  mode === "totp"
                    ? event.target.value.replace(/\D/g, "").slice(0, 6)
                    : event.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 19),
                )}
                className="text-center text-xl tracking-widest font-mono"
                data-testid="input-superadmin-mfa-code"
              />
            </div>
            <Button
              type="submit"
              className="w-full"
              disabled={isSubmitting || (mode === "totp" ? code.length !== 6 : code.length < 16)}
              data-testid="button-superadmin-mfa-verify"
            >
              {isSubmitting ? "Verifying…" : "Verify and continue"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={() => {
                setMode(mode === "totp" ? "backup" : "totp");
                setCode("");
                setError("");
              }}
            >
              {mode === "totp" ? "Use a recovery code" : "Use authenticator instead"}
            </Button>
            <Button type="button" variant="outline" className="w-full" onClick={logout}>
              Sign out
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
