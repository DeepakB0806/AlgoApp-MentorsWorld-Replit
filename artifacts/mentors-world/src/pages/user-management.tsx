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
  Clock, Copy, Trash2, ArrowLeft, Home, Archive, RotateCcw,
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
import { Checkbox } from "@/components/ui/checkbox";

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
  archivedAt: string | null;
  lastStatusEvent: {
    eventType: string;
    outcome: string;
    occurredAt: string;
    reasonCode: string | null;
  } | null;
  lastRecoveryEvent: {
    action: string;
    occurredAt: string;
    reasonCode: string;
  } | null;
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
  target: {
    id: string;
    email: string | null;
    reactivatedAt: string | null;
    archivedAt: string | null;
    isActive: boolean | null;
  };
  events: AuthAuditEvent[];
}

type AccountAction = "disable" | "reactivate" | "archive" | "restore";

const AUDIT_CATEGORY_OPTIONS = [
  { value: "all", label: "All categories" },
  { value: "login_attempt", label: "Login attempts" },
  { value: "password_lifecycle", label: "Password lifecycle" },
  { value: "mfa_lifecycle", label: "Authenticator setup" },
  { value: "backup_code", label: "Backup codes" },
  { value: "account_status", label: "Account status" },
  { value: "mfa_recovery", label: "MFA recovery" },
];

const ACCOUNT_ACTION_REASON_OPTIONS: Record<AccountAction, { value: string; label: string }[]> = {
  disable: [
    { value: "temporary_suspension", label: "Temporary suspension" },
    { value: "suspected_compromise", label: "Possible account compromise" },
    { value: "policy_review", label: "Policy review" },
  ],
  reactivate: [
    { value: "review_completed", label: "Review completed" },
    { value: "suspension_lifted", label: "Suspension lifted" },
    { value: "access_restored", label: "Access restored" },
  ],
  archive: [
    { value: "user_departed", label: "User no longer needs access" },
    { value: "duplicate_account", label: "Duplicate account" },
    { value: "administrative_cleanup", label: "Administrative cleanup" },
  ],
  restore: [
    { value: "archive_reversed", label: "Archive reversed" },
    { value: "user_reinstated", label: "User reinstated" },
    { value: "incorrect_archive", label: "Archived in error" },
  ],
};

function formatAccountDate(value: string | Date | null | undefined): string {
  return value
    ? new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })
    : "Never recorded";
}

export default function UserManagement() {
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("team_member");
  const [isInviteDialogOpen, setIsInviteDialogOpen] = useState(false);
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [mfaResetTarget, setMfaResetTarget] = useState<TeamMember | null>(null);
  const [mfaResetReason, setMfaResetReason] = useState("");
  const [mfaResetCode, setMfaResetCode] = useState("");
  const [mfaResetIdentityVetted, setMfaResetIdentityVetted] = useState(false);
  const [accountAction, setAccountAction] = useState<{ member: TeamMember; action: AccountAction } | null>(null);
  const [accountActionReason, setAccountActionReason] = useState("");
  const [accountActionCode, setAccountActionCode] = useState("");
  const [auditTarget, setAuditTarget] = useState<TeamMember | null>(null);
  const [auditCategory, setAuditCategory] = useState("all");
  const { toast } = useToast();

  const { data: invitations = [], isLoading: loadingInvitations } = useQuery<Invitation[]>({
    queryKey: ["/api/auth/invitations"],
  });

  const { data: teamMembers = [], isLoading: loadingTeamMembers } = useQuery<TeamMember[]>({
    queryKey: ["/api/auth/team-members"],
  });

  const { data: archivedTeamMembers = [], isLoading: loadingArchivedMembers } = useQuery<TeamMember[]>({
    queryKey: ["/api/auth/team-members/archived"],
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

  const accountLifecycleMutation = useMutation({
    mutationFn: async () => {
      if (!accountAction) throw new Error("Choose a team member");
      const { member, action } = accountAction;
      const body = {
        reasonCode: accountActionReason,
        totpCode: accountActionCode,
        ...(action === "disable" || action === "reactivate" ? { isActive: action === "reactivate" } : {}),
      };
      const method = action === "disable" || action === "reactivate" ? "PATCH" : "POST";
      const endpoint = action === "disable" || action === "reactivate"
        ? "status"
        : action;
      const response = await apiRequest(method, `/api/auth/team-members/${member.id}/${endpoint}`, body);
      return response.json() as Promise<{ message: string; notificationSent: boolean | null }>;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/team-members"] });
      queryClient.invalidateQueries({ queryKey: ["/api/auth/team-members/archived"] });
      if (accountAction) {
        queryClient.invalidateQueries({ queryKey: ["/api/auth/team-members", accountAction.member.id, "audit"] });
      }
      toast({
        title: accountAction?.action === "archive"
          ? "Account archived"
          : accountAction?.action === "restore"
            ? "Account restored"
            : accountAction?.action === "reactivate"
              ? "Account reactivated"
              : "Account disabled",
        description: data.notificationSent === true
          ? `${data.message}. An email notice was sent to the registered login address.`
          : data.notificationSent === false
            ? `${data.message}. The email notice could not be sent.`
            : data.message,
      });
      setAccountAction(null);
      setAccountActionReason("");
      setAccountActionCode("");
    },
    onError: (error: any) => {
      toast({
        title: "Could not update account",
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
        {
          reasonCode: mfaResetReason,
          totpCode: mfaResetCode,
          identityVetted: mfaResetIdentityVetted,
        },
      );
      return response.json() as Promise<{ message: string; notificationSent: boolean }>;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/team-members"] });
      queryClient.invalidateQueries({ queryKey: ["/api/auth/team-members/archived"] });
      toast({
        title: "Two-factor authentication reset",
        description: data.notificationSent
          ? `${data.message} An email notice was sent.`
          : `${data.message} Email notification could not be sent.`,
      });
      setMfaResetTarget(null);
      setMfaResetReason("");
      setMfaResetCode("");
      setMfaResetIdentityVetted(false);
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
                Non-archived accounts. Disabled accounts remain here until they are restored or archived.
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
                        <div className="min-w-0 space-y-1">
                          <p className="font-medium truncate">
                            {member.firstName && member.lastName
                              ? `${member.firstName} ${member.lastName}`
                              : member.email}
                          </p>
                          <p className="text-sm text-muted-foreground truncate">{member.email}</p>
                          <p className="text-xs text-muted-foreground">
                            Last reactivated: {formatAccountDate(member.reactivatedAt)}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            Last status: {member.lastStatusEvent
                              ? `${member.lastStatusEvent.eventType.replaceAll("_", " ")} · ${formatAccountDate(member.lastStatusEvent.occurredAt)}`
                              : "No retained status event"}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            Last recovery: {member.lastRecoveryEvent
                              ? `${member.lastRecoveryEvent.action.replaceAll("_", " ")} · ${formatAccountDate(member.lastRecoveryEvent.occurredAt)}`
                              : "No retained recovery event"}
                          </p>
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
                            setMfaResetIdentityVetted(false);
                          }}
                          data-testid={`button-reset-mfa-${member.id}`}
                        >
                          Reset 2FA
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setAccountAction({ member, action: member.isActive ? "disable" : "reactivate" });
                            setAccountActionReason("");
                            setAccountActionCode("");
                          }}
                          data-testid={`button-status-${member.id}`}
                        >
                          {member.isActive ? "Disable" : "Reactivate"}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setAccountAction({ member, action: "archive" });
                            setAccountActionReason("");
                            setAccountActionCode("");
                          }}
                          data-testid={`button-archive-${member.id}`}
                        >
                          <Archive className="mr-2 h-4 w-4" />
                          Archive
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Archive className="w-5 h-5" />
                Archived Team Members
              </CardTitle>
              <CardDescription>
                Reversible archive. Restoring removes the archive but leaves the account disabled.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {loadingArchivedMembers ? (
                <div className="text-center py-8 text-muted-foreground">Loading archived accounts...</div>
              ) : archivedTeamMembers.length === 0 ? (
                <div className="text-center py-8 text-muted-foreground">No archived team members.</div>
              ) : (
                <div className="space-y-4">
                  {archivedTeamMembers.map((member) => (
                    <div
                      key={member.id}
                      className="flex flex-col sm:flex-row sm:items-center justify-between p-4 border rounded-lg gap-3"
                      data-testid={`archived-member-${member.id}`}
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-medium truncate">
                            {member.firstName && member.lastName
                              ? `${member.firstName} ${member.lastName}`
                              : member.email}
                          </p>
                          <Badge variant="outline">Archived</Badge>
                          <Badge variant="outline">Disabled</Badge>
                        </div>
                        <p className="text-sm text-muted-foreground truncate">{member.email}</p>
                        <p className="text-xs text-muted-foreground">
                          Archived: {formatAccountDate(member.archivedAt)}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Last status: {member.lastStatusEvent
                            ? `${member.lastStatusEvent.eventType.replaceAll("_", " ")} · ${formatAccountDate(member.lastStatusEvent.occurredAt)}`
                            : "No retained status event"}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Last recovery: {member.lastRecoveryEvent
                            ? `${member.lastRecoveryEvent.action.replaceAll("_", " ")} · ${formatAccountDate(member.lastRecoveryEvent.occurredAt)}`
                            : "No retained recovery event"}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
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
                            setMfaResetIdentityVetted(false);
                          }}
                          data-testid={`button-reset-mfa-${member.id}`}
                        >
                          Reset 2FA
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setAccountAction({ member, action: "restore" });
                            setAccountActionReason("");
                            setAccountActionCode("");
                          }}
                          data-testid={`button-restore-${member.id}`}
                        >
                          <RotateCcw className="mr-2 h-4 w-4" />
                          Restore
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Dialog
            open={Boolean(accountAction)}
            onOpenChange={(open) => {
              if (!open && !accountLifecycleMutation.isPending) {
                setAccountAction(null);
                setAccountActionReason("");
                setAccountActionCode("");
              }
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  {accountAction?.action === "disable" && "Disable this account?"}
                  {accountAction?.action === "reactivate" && "Reactivate this account?"}
                  {accountAction?.action === "archive" && "Archive this account?"}
                  {accountAction?.action === "restore" && "Restore this account?"}
                </DialogTitle>
                <DialogDescription>
                  {accountAction?.action === "disable" &&
                    `This will sign out ${accountAction.member.email} and prevent further sign-in. The account and its history remain.`}
                  {accountAction?.action === "reactivate" &&
                    `This will allow ${accountAction.member.email} to sign in again. The account is not archived.`}
                  {accountAction?.action === "archive" &&
                    `This will disable ${accountAction.member.email}, revoke active sessions, and move the account to the archived list. It does not delete the account or history.`}
                  {accountAction?.action === "restore" &&
                    `This removes ${accountAction.member.email} from the archive. The account will remain disabled until you reactivate it separately.`}
                </DialogDescription>
              </DialogHeader>
              {accountAction && (
                <div className="space-y-4">
                  <div className="space-y-2">
                    <Label htmlFor="account-action-reason">Reason</Label>
                    <Select value={accountActionReason} onValueChange={setAccountActionReason}>
                      <SelectTrigger id="account-action-reason" data-testid="select-account-action-reason">
                        <SelectValue placeholder="Choose a reason" />
                      </SelectTrigger>
                      <SelectContent>
                        {ACCOUNT_ACTION_REASON_OPTIONS[accountAction.action].map((option) => (
                          <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="account-action-code">Current SuperAdmin authenticator code</Label>
                    <Input
                      id="account-action-code"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={accountActionCode}
                      onChange={(event) => setAccountActionCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                      placeholder="000000"
                      maxLength={6}
                      className="text-center text-xl tracking-widest"
                    />
                  </div>
                </div>
              )}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setAccountAction(null)}
                  disabled={accountLifecycleMutation.isPending}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant={accountAction?.action === "disable" || accountAction?.action === "archive" ? "destructive" : "default"}
                  onClick={() => accountLifecycleMutation.mutate()}
                  disabled={
                    accountLifecycleMutation.isPending ||
                    !accountAction ||
                    !accountActionReason ||
                    accountActionCode.length !== 6
                  }
                  data-testid="button-confirm-account-action"
                >
                  {accountLifecycleMutation.isPending
                    ? "Saving…"
                    : `Confirm ${accountAction?.action || "change"}`}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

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
                    <p className="text-sm text-muted-foreground" data-testid="text-audit-account-state">
                      Account state: {auditData?.target.archivedAt
                        ? `Archived · disabled since ${formatAccountDate(auditData.target.archivedAt)}`
                        : auditData?.target.isActive
                          ? "Active"
                          : "Disabled"}
                    </p>
                    <p className="text-sm text-muted-foreground" data-testid="text-audit-reactivated-at">
                      Last reactivated: {formatAccountDate(auditData?.target.reactivatedAt)}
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
                setMfaResetIdentityVetted(false);
              }
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Reset team member 2FA?</DialogTitle>
                <DialogDescription>
                  This signs out {mfaResetTarget?.email}, revokes their current recovery codes,
                  and requires new authenticator enrollment at their next login. The reset cannot
                  reveal or restore old codes. It preserves the account email, password, role, and
                  active/archive state.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="flex items-start gap-3 rounded-md border p-3">
                  <Checkbox
                    id="mfa-reset-identity-vetted"
                    checked={mfaResetIdentityVetted}
                    onCheckedChange={(checked) => setMfaResetIdentityVetted(checked === true)}
                    data-testid="checkbox-identity-vetted"
                  />
                  <Label htmlFor="mfa-reset-identity-vetted" className="leading-5">
                    I confirm the person was vetted and verified as the genuine holder of this existing account.
                  </Label>
                </div>
                <p className="text-xs text-muted-foreground">
                  Do not enter identity-document images, government ID numbers, or private verification details here.
                </p>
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
                    !mfaResetIdentityVetted ||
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
