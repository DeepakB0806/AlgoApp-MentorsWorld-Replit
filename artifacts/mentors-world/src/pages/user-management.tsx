import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { 
  UserPlus, Users, Mail, Shield, CheckCircle, XCircle, 
  Clock, Copy, Trash2, ToggleLeft, ToggleRight, ArrowLeft, Home,
  Send, RefreshCw, MailCheck, MailX, History
} from "lucide-react";
import { Link } from "wouter";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { PageFooter } from "@/components/page-footer";
import { AuthenticatedPageShell } from "@/components/authenticated-page-shell";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

interface Invitation {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  token: string;
  emailSent: boolean | null;
  emailSentAt: string | null;
}

interface TeamMember {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  role: string;
  emailVerified: boolean;
  totpVerified: boolean;
  isActive: boolean;
  reactivatedAt: string | null;
  createdAt: string;
}

interface AuthAuditEvent {
  id: string;
  eventCategory: string;
  eventType: string;
  outcome: string;
  authMethod: string | null;
  occurredAt: string;
  ipAddress: string | null;
  reasonCode: string | null;
  actorEmail: string | null;
}

interface AuthAuditResponse {
  target: { id: string; email: string | null; reactivatedAt: string | null };
  events: AuthAuditEvent[];
}

const AUDIT_CATEGORY_OPTIONS = [
  { value: "all", label: "All categories" },
  { value: "login_attempt", label: "Login attempts" },
  { value: "password_lifecycle", label: "Password lifecycle" },
  { value: "mfa_lifecycle", label: "Authenticator setup" },
  { value: "backup_code", label: "Backup codes" },
  { value: "account_status", label: "Account status" },
  { value: "mfa_recovery", label: "MFA recovery" },
];

export default function UserManagement() {
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("team_member");
  const [isInviteDialogOpen, setIsInviteDialogOpen] = useState(false);
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [mfaResetTarget, setMfaResetTarget] = useState<TeamMember | null>(null);
  const [mfaResetReason, setMfaResetReason] = useState("");
  const [mfaResetCode, setMfaResetCode] = useState("");
  const [auditTarget, setAuditTarget] = useState<TeamMember | null>(null);
  const [auditCategory, setAuditCategory] = useState("all");
  const { toast } = useToast();

  const { data: invitations = [], isLoading: loadingInvitations } = useQuery<Invitation[]>({
    queryKey: ["/api/auth/invitations"],
  });

  const { data: teamMembers = [], isLoading: loadingTeamMembers } = useQuery<TeamMember[]>({
    queryKey: ["/api/auth/team-members"],
  });

  const {
    data: auditData,
    isLoading: loadingAudit,
    isError: auditError,
  } = useQuery<AuthAuditResponse>({
    queryKey: ["/api/auth/team-members", auditTarget?.id, "audit", auditCategory],
    enabled: Boolean(auditTarget),
    queryFn: async () => {
      if (!auditTarget) throw new Error("Choose a team member");
      const response = await apiRequest(
        "GET",
        `/api/auth/team-members/${auditTarget.id}/audit?category=${encodeURIComponent(auditCategory)}`,
      );
      return response.json() as Promise<AuthAuditResponse>;
    },
  });

  const createInviteMutation = useMutation({
    mutationFn: async ({ email, role }: { email: string; role: string }) => {
      const res = await apiRequest("POST", "/api/auth/invitations", { email, role });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/invitations"] });
      toast({
        title: "Invitation Sent",
        description: `Email invitation sent to ${inviteEmail}`,
      });
      setInviteEmail("");
      setIsInviteDialogOpen(false);
    },
    onError: (error: any) => {
      toast({
        title: "Failed to Create Invitation",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const revokeInviteMutation = useMutation({
    mutationFn: async (id: string) => {
      return apiRequest("DELETE", `/api/auth/invitations/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/invitations"] });
      toast({
        title: "Invitation Revoked",
        description: "The invitation has been cancelled",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Failed to Revoke Invitation",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const toggleUserStatusMutation = useMutation({
    mutationFn: async ({ id, isActive }: { id: string; isActive: boolean }) => {
      return apiRequest("PATCH", `/api/auth/team-members/${id}/status`, { isActive });
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/team-members"] });
      toast({
        title: variables.isActive ? "User Activated" : "User Deactivated",
        description: `The user has been ${variables.isActive ? "activated" : "deactivated"}`,
      });
    },
    onError: (error: any) => {
      toast({
        title: "Failed to Update User",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const resetMfaMutation = useMutation({
    mutationFn: async () => {
      if (!mfaResetTarget) throw new Error("Choose a team member");
      const response = await apiRequest(
        "POST",
        `/api/auth/team-members/${mfaResetTarget.id}/mfa-reset`,
        { reasonCode: mfaResetReason, totpCode: mfaResetCode },
      );
      return response.json() as Promise<{ message: string; notificationSent: boolean }>;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/team-members"] });
      toast({
        title: "Two-factor authentication reset",
        description: data.notificationSent
          ? `${data.message} An email notice was sent.`
          : `${data.message} Email notification could not be sent.`,
      });
      setMfaResetTarget(null);
      setMfaResetReason("");
      setMfaResetCode("");
    },
    onError: (error: any) => {
      toast({
        title: "Could not reset two-factor authentication",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const resendInviteMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await apiRequest("POST", `/api/auth/invitations/${id}/resend`);
      return res.json();
    },
    onSuccess: () => {
      setResendingId(null);
      queryClient.invalidateQueries({ queryKey: ["/api/auth/invitations"] });
      toast({
        title: "Email Sent",
        description: "Invitation email has been resent successfully",
      });
    },
    onError: (error: any) => {
      setResendingId(null);
      toast({
        title: "Failed to Resend Email",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const handleResendInvite = (id: string) => {
    setResendingId(id);
    resendInviteMutation.mutate(id);
  };

  const copyInviteUrl = (token: string) => {
    const url = `${window.location.origin}/register?token=${token}`;
    navigator.clipboard.writeText(url);
    setCopiedUrl(token);
    toast({
      title: "URL Copied",
      description: "Invitation URL copied to clipboard",
    });
    setTimeout(() => setCopiedUrl(null), 2000);
  };

  const handleInvite = (e: React.FormEvent) => {
    e.preventDefault();
    createInviteMutation.mutate({ email: inviteEmail, role: inviteRole });
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case "pending":
        return <Badge variant="secondary"><Clock className="w-3 h-3 mr-1" /> Pending</Badge>;
      case "accepted":
        return <Badge variant="default"><CheckCircle className="w-3 h-3 mr-1" /> Accepted</Badge>;
      case "expired":
        return <Badge variant="destructive"><XCircle className="w-3 h-3 mr-1" /> Expired</Badge>;
      case "revoked":
        return <Badge variant="outline"><XCircle className="w-3 h-3 mr-1" /> Revoked</Badge>;
      default:
        return <Badge variant="secondary">{status}</Badge>;
    }
  };

  return (
    <AuthenticatedPageShell>
      <header className="border-b border-border bg-card/50 backdrop-blur-sm sticky top-0 z-50">
        <div className="container mx-auto px-4 py-4">
          <div className="flex justify-between items-center gap-4">
            <div className="flex items-center gap-4">
              <div>
                <h1 className="text-2xl font-bold text-foreground" data-testid="text-page-title">
                  User Management
                </h1>
                <p className="text-sm text-muted-foreground">Manage team members and invitations</p>
              </div>
            </div>
            <Dialog open={isInviteDialogOpen} onOpenChange={setIsInviteDialogOpen}>
              <DialogTrigger asChild>
                <Button data-testid="button-invite-member">
                  <UserPlus className="w-4 h-4 mr-2" />
                  Invite Team Member
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Invite Team Member</DialogTitle>
                  <DialogDescription>
                    Send an invitation to join as a team member. They'll need to set up TOTP for secure access.
                  </DialogDescription>
                </DialogHeader>
                <form onSubmit={handleInvite}>
                  <div className="space-y-4 py-4">
                    <div className="space-y-2">
                      <Label htmlFor="email">Email Address</Label>
                      <div className="relative">
                        <Mail className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
                        <Input
                          id="email"
                          type="email"
                          placeholder="team@example.com"
                          value={inviteEmail}
                          onChange={(e) => setInviteEmail(e.target.value)}
                          className="pl-10"
                          required
                          data-testid="input-invite-email"
                        />
                      </div>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="role">Role</Label>
                      <Select value={inviteRole} onValueChange={setInviteRole}>
                        <SelectTrigger data-testid="select-invite-role">
                          <SelectValue placeholder="Select role" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="team_member">Team Member</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <DialogFooter>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setIsInviteDialogOpen(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      disabled={createInviteMutation.isPending}
                      data-testid="button-send-invite"
                    >
                      {createInviteMutation.isPending ? "Sending..." : "Send Invitation"}
                    </Button>
                  </DialogFooter>
                </form>
              </DialogContent>
            </Dialog>
          </div>
          <div className="mt-2">
            <PageBreadcrumbs items={[{ label: "User Management" }]} />
          </div>
        </div>
      </header>

      <div className="container mx-auto px-4 py-8">
        <div className="grid gap-8">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Users className="w-5 h-5" />
                Team Members
              </CardTitle>
              <CardDescription>
                Active team members with platform access
              </CardDescription>
            </CardHeader>
            <CardContent>
              {loadingTeamMembers ? (
                <div className="text-center py-8 text-muted-foreground">Loading...</div>
              ) : (teamMembers ?? []).length === 0 ? (
                <div className="text-center py-8 text-muted-foreground">
                  No team members yet. Send an invitation to get started.
                </div>
              ) : (
                <div className="space-y-4">
                  {(teamMembers ?? []).map((member) => (
                    <div
                      key={member.id}
                      className="flex flex-col sm:flex-row sm:items-center justify-between p-4 border rounded-lg gap-3"
                      data-testid={`member-${member.id}`}
                    >
                      <div className="flex items-center gap-4">
                        <div className="w-10 h-10 bg-primary/10 rounded-full flex items-center justify-center shrink-0">
                          <Shield className="w-5 h-5 text-primary" />
                        </div>
                        <div className="min-w-0">
                          <p className="font-medium truncate">
                            {member.firstName && member.lastName
                              ? `${member.firstName} ${member.lastName}`
                              : member.email}
                          </p>
                          <p className="text-sm text-muted-foreground truncate">{member.email}</p>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <div className="flex gap-2 flex-wrap">
                          <Badge variant={member.isActive ? "secondary" : "outline"} data-testid={`status-member-${member.id}`}>
                            {member.isActive ? "Active" : "Disabled"}
                          </Badge>
                          {member.emailVerified ? (
                            <Badge variant="secondary">
                              <CheckCircle className="w-3 h-3 mr-1" /> Email Verified
                            </Badge>
                          ) : (
                            <Badge variant="outline">Email Pending</Badge>
                          )}
                          {member.totpVerified ? (
                            <Badge variant="secondary">
                              <Shield className="w-3 h-3 mr-1" /> TOTP Enabled
                            </Badge>
                          ) : (
                            <Badge variant="outline">TOTP Pending</Badge>
                          )}
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setAuditTarget(member);
                            setAuditCategory("all");
                          }}
                          data-testid={`button-audit-${member.id}`}
                        >
                          <History className="mr-2 h-4 w-4" />
                          Audit history
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setMfaResetTarget(member);
                            setMfaResetReason("");
                            setMfaResetCode("");
                          }}
                          data-testid={`button-reset-mfa-${member.id}`}
                        >
                          Reset 2FA
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => toggleUserStatusMutation.mutate({ 
                            id: member.id, 
                            isActive: !member.isActive 
                          })}
                          data-testid={`button-toggle-${member.id}`}
                        >
                          {member.isActive ? (
                            <ToggleRight className="w-5 h-5 text-primary" />
                          ) : (
                            <ToggleLeft className="w-5 h-5 text-muted-foreground" />
                          )}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Dialog
            open={Boolean(auditTarget)}
            onOpenChange={(open) => {
              if (!open) setAuditTarget(null);
            }}
          >
            <DialogContent className="max-h-[85vh] max-w-4xl overflow-y-auto">
              <DialogHeader>
                <DialogTitle>Authentication audit history</DialogTitle>
                <DialogDescription>
                  Read-only account events. Passwords, authenticator secrets, and recovery-code values are never shown.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="font-medium truncate" data-testid="text-audit-account-email">
                      {auditData?.target.email || auditTarget?.email}
                    </p>
                    <p className="text-sm text-muted-foreground" data-testid="text-audit-reactivated-at">
                      Last reactivated: {auditData?.target.reactivatedAt
                        ? new Date(auditData.target.reactivatedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })
                        : "Never recorded"}
                    </p>
                  </div>
                  <div className="w-full sm:max-w-xs space-y-1">
                    <Label htmlFor="audit-category">Category</Label>
                    <Select value={auditCategory} onValueChange={setAuditCategory}>
                      <SelectTrigger id="audit-category" data-testid="select-audit-category">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {AUDIT_CATEGORY_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {loadingAudit ? (
                  <div className="py-8 text-center text-muted-foreground" data-testid="status-audit-loading">
                    Loading audit history…
                  </div>
                ) : auditError ? (
                  <div className="py-8 text-center text-destructive" data-testid="status-audit-error">
                    Audit history could not be loaded.
                  </div>
                ) : (auditData?.events ?? []).length === 0 ? (
                  <div className="py-8 text-center text-muted-foreground" data-testid="status-audit-empty">
                    No retained events in this category.
                  </div>
                ) : (
                  <div className="divide-y rounded-md border" data-testid="list-audit-events">
                    {auditData?.events.map((event) => (
                      <div
                        key={event.id}
                        className="grid gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
                        data-testid={`row-audit-event-${event.id}`}
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium capitalize" data-testid={`text-audit-event-${event.id}`}>
                              {event.eventType.replaceAll("_", " ")}
                            </span>
                            <Badge variant={event.outcome === "success" ? "secondary" : "outline"}>
                              {event.outcome}
                            </Badge>
                            <Badge variant="outline">
                              {event.eventCategory.replaceAll("_", " ")}
                            </Badge>
                          </div>
                          <p className="text-sm text-muted-foreground">
                            {new Date(event.occurredAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}
                            {" · "}Method: {event.authMethod?.replaceAll("_", " ") || "not recorded"}
                          </p>
                          <p className="text-sm text-muted-foreground break-all">
                            IP: {event.ipAddress || "cleared or not captured"}
                            {event.actorEmail ? ` · Actor: ${event.actorEmail}` : ""}
                            {event.reasonCode ? ` · Reason: ${event.reasonCode.replaceAll("_", " ")}` : ""}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </DialogContent>
          </Dialog>

          <Dialog
            open={Boolean(mfaResetTarget)}
            onOpenChange={(open) => {
              if (!open && !resetMfaMutation.isPending) {
                setMfaResetTarget(null);
                setMfaResetReason("");
                setMfaResetCode("");
              }
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Reset team member 2FA?</DialogTitle>
                <DialogDescription>
                  This signs out {mfaResetTarget?.email}, revokes their current recovery codes,
                  and requires new authenticator enrollment at their next login. The reset cannot
                  reveal or restore old codes.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="mfa-reset-reason">Reason</Label>
                  <Select value={mfaResetReason} onValueChange={setMfaResetReason}>
                    <SelectTrigger id="mfa-reset-reason">
                      <SelectValue placeholder="Choose a reason" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="user_lost_authenticator">Authenticator lost</SelectItem>
                      <SelectItem value="user_lost_backup_codes">Recovery codes lost</SelectItem>
                      <SelectItem value="suspected_compromise">Possible compromise</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="mfa-reset-code">Your current SuperAdmin authenticator code</Label>
                  <Input
                    id="mfa-reset-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={mfaResetCode}
                    onChange={(event) => setMfaResetCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                    placeholder="000000"
                    maxLength={6}
                    className="text-center text-xl tracking-widest"
                  />
                </div>
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setMfaResetTarget(null)}
                  disabled={resetMfaMutation.isPending}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => resetMfaMutation.mutate()}
                  disabled={
                    resetMfaMutation.isPending ||
                    !mfaResetReason ||
                    mfaResetCode.length !== 6 ||
                    !mfaResetTarget
                  }
                  data-testid="button-confirm-mfa-reset"
                >
                  {resetMfaMutation.isPending ? "Resetting…" : "Confirm reset and sign out"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Mail className="w-5 h-5" />
                Pending Invitations
              </CardTitle>
              <CardDescription>
                Invitations waiting to be accepted
              </CardDescription>
            </CardHeader>
            <CardContent>
              {loadingInvitations ? (
                <div className="text-center py-8 text-muted-foreground">Loading...</div>
              ) : (invitations ?? []).filter(i => i.status === "pending").length === 0 ? (
                <div className="text-center py-8 text-muted-foreground">
                  No pending invitations
                </div>
              ) : (
                <div className="space-y-4">
                  {(invitations ?? [])
                    .filter((inv) => inv.status === "pending")
                    .map((invitation) => (
                      <div
                        key={invitation.id}
                        className="flex flex-col sm:flex-row sm:items-center justify-between p-4 border rounded-lg gap-3"
                        data-testid={`invitation-${invitation.id}`}
                      >
                        <div className="flex-1 min-w-0">
                          <p className="font-medium truncate">{invitation.email}</p>
                          <div className="flex flex-wrap items-center gap-2 mt-1">
                            <span className="text-sm text-muted-foreground">
                              Expires: {new Date(invitation.expiresAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}
                            </span>
                            {invitation.emailSent ? (
                              <Badge variant="secondary" className="text-xs">
                                <MailCheck className="w-3 h-3 mr-1" />
                                Email Sent {invitation.emailSentAt && (
                                  <span className="ml-1 opacity-75">
                                    ({new Date(invitation.emailSentAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })})
                                  </span>
                                )}
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="text-xs">
                                <MailX className="w-3 h-3 mr-1" />
                                Email Not Sent
                              </Badge>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 flex-shrink-0">
                          {getStatusBadge(invitation.status)}
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => handleResendInvite(invitation.id)}
                            disabled={resendingId === invitation.id}
                            title="Resend invitation email"
                            data-testid={`button-resend-${invitation.id}`}
                          >
                            {resendingId === invitation.id ? (
                              <RefreshCw className="w-4 h-4 animate-spin" />
                            ) : (
                              <Send className="w-4 h-4" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => copyInviteUrl(invitation.token)}
                            title="Copy invitation URL"
                            data-testid={`button-copy-${invitation.id}`}
                          >
                            {copiedUrl === invitation.token ? (
                              <CheckCircle className="w-4 h-4 text-primary" />
                            ) : (
                              <Copy className="w-4 h-4" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => revokeInviteMutation.mutate(invitation.id)}
                            title="Revoke invitation"
                            data-testid={`button-revoke-${invitation.id}`}
                          >
                            <Trash2 className="w-4 h-4 text-destructive" />
                          </Button>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
      <PageFooter />
    </AuthenticatedPageShell>
  );
}
