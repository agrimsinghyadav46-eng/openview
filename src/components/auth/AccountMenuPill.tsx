import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  KeyRound,
  Laptop,
  Loader2,
  LogOut,
  Shield,
  Trash2,
} from 'lucide-react';
import { apiClient, type AuthSessionSummary } from '../../lib/apiClient';
import { useAuthStore } from '../../state/authStore';
import { useWorkspaceStore } from '../../state/workspaceStore';

function getInitials(displayName: string, email: string): string {
  const cleaned = displayName.trim();
  if (cleaned.length > 0) {
    const parts = cleaned.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
    }
    return cleaned.slice(0, 2).toUpperCase();
  }
  return email.slice(0, 2).toUpperCase();
}

function summarizeUserAgent(ua: string | null): string {
  if (!ua) return 'Browser Session';
  if (/Edg\//i.test(ua)) return 'Microsoft Edge';
  if (/Chrome\//i.test(ua)) return 'Chrome';
  if (/Firefox\//i.test(ua)) return 'Firefox';
  if (/Safari\//i.test(ua)) return 'Safari';
  if (/Node|undici|curl/i.test(ua)) return 'API Client';
  return ua.length > 26 ? `${ua.slice(0, 26)}…` : ua;
}

function formatShortDate(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function AccountMenuPill() {
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const openConnectionsModal = useWorkspaceStore((s) => s.openConnectionsModal);

  const [open, setOpen] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [sessions, setSessions] = useState<AuthSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingSessions(true);

    void apiClient
      .getSessions()
      .then((res) => {
        if (!cancelled && res.ok) {
          setSessions(res.sessions);
        }
      })
      .catch(() => {
        // Ignore transient session fetch errors
      })
      .finally(() => {
        if (!cancelled) setLoadingSessions(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!user) return null;

  const initials = getInitials(user.displayName, user.email);
  const isAdmin = user.role === 'admin';

  const handleRevokeSession = async (sessionId: string) => {
    setRevokingId(sessionId);
    try {
      await apiClient.revokeSession(sessionId);
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
    } catch {
      // Non-fatal
    } finally {
      setRevokingId(null);
    }
  };

  const handleSignOut = async () => {
    setSigningOut(true);
    setOpen(false);
    try {
      await logout();
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        data-testid="account-menu-btn"
        aria-label="Account menu"
        aria-expanded={open}
        title={`${user.displayName} (${user.email})`}
        onClick={() => setOpen((v) => !v)}
        className="h-[30px] px-2 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] hover:border-[var(--tv-border-strong)] flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--tv-text-primary)] whitespace-nowrap shrink-0 transition-colors cursor-pointer"
      >
        <span className="w-[18px] h-[18px] rounded-[4px] bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] text-[10px] font-semibold font-mono flex items-center justify-center shrink-0">
          {initials}
        </span>
        <span className="hidden xl:inline max-w-[92px] truncate text-[var(--tv-text-secondary)]">
          {user.displayName}
        </span>
        {isAdmin && (
          <span className="hidden 2xl:inline px-1 py-[1px] rounded-[4px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-active)] text-[9px] font-mono font-semibold uppercase tracking-[0.04em] text-[var(--tv-text-secondary)] leading-none">
            Admin
          </span>
        )}
      </button>

      {open && (
        <div
          data-testid="account-menu-dropdown"
          className="absolute top-[38px] right-0 z-50 w-[280px] rounded-[10px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-elevated)] shadow-[0_18px_48px_rgba(0,0,0,0.45)] overflow-hidden text-[12px]"
        >
          {/* User Identity Header */}
          <div className="px-3.5 py-3 border-b border-[var(--tv-border)] bg-[var(--tv-bg-panel)]/70">
            <div className="flex items-start gap-2.5">
              <div className="w-8 h-8 rounded-[7px] bg-[var(--tv-bg-active)] border border-[var(--tv-border)] flex items-center justify-center font-mono text-[11.5px] font-semibold text-[var(--tv-text-primary)] shrink-0">
                {initials}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-[12.5px] text-[var(--tv-text-primary)] truncate">
                    {user.displayName}
                  </span>
                  <span
                    className={`px-1.5 py-[1px] rounded-[4px] text-[9.5px] font-mono uppercase tracking-[0.04em] shrink-0 ${
                      isAdmin
                        ? 'bg-[var(--tv-cta-bg)] text-[var(--tv-cta-text)] font-semibold'
                        : 'bg-[var(--tv-bg-active)] text-[var(--tv-text-secondary)]'
                    }`}
                  >
                    {user.role}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--tv-text-muted)] truncate mt-0.5">
                  {user.email}
                </div>
              </div>
            </div>

            <div className="mt-2.5 pt-2 border-t border-[var(--tv-border-subtle)] flex items-center justify-between text-[10.5px] text-[var(--tv-text-muted)]">
              <span>Daily AI Quota</span>
              <span className="font-mono tabular-nums text-[var(--tv-text-secondary)]">
                {user.dailyTokenQuota.toLocaleString()} tok
              </span>
            </div>
          </div>

          {/* Active Sessions Accordion */}
          <div className="py-1 border-b border-[var(--tv-border)]">
            <button
              type="button"
              data-testid="account-sessions-toggle"
              onClick={() => setSessionsOpen((v) => !v)}
              className="w-full px-3.5 py-2 flex items-center justify-between hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Shield className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
                <span>Active Sessions</span>
              </span>
              <span className="flex items-center gap-1.5">
                <span className="px-1.5 py-[1px] rounded bg-[var(--tv-bg-active)] font-mono tabular-nums text-[10.5px] text-[var(--tv-text-secondary)]">
                  {loadingSessions ? '…' : sessions.length}
                </span>
                {sessionsOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
                )}
              </span>
            </button>

            {sessionsOpen && (
              <div className="px-3 pb-2 pt-1 flex flex-col gap-1.5 max-h-[176px] overflow-y-auto">
                {loadingSessions && sessions.length === 0 ? (
                  <div className="py-2 flex items-center justify-center gap-1.5 text-[11px] text-[var(--tv-text-muted)]">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    <span>Loading sessions…</span>
                  </div>
                ) : sessions.length === 0 ? (
                  <div className="py-1.5 text-[11px] text-[var(--tv-text-muted)] text-center">
                    No active session records found.
                  </div>
                ) : (
                  sessions.map((session) => (
                    <div
                      key={session.id}
                      className="px-2.5 py-1.5 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-panel)] flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--tv-text-primary)]">
                          <Laptop className="w-3 h-3 text-[var(--tv-text-muted)] shrink-0" />
                          <span className="truncate">
                            {summarizeUserAgent(session.userAgent)}
                          </span>
                          {session.current && (
                            <span className="text-[9.5px] font-mono text-[var(--tv-bull)] shrink-0">
                              Current
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] font-mono text-[var(--tv-text-muted)] truncate mt-0.5 tabular-nums">
                          {formatShortDate(session.createdAt)}
                        </div>
                      </div>
                      {!session.current && (
                        <button
                          type="button"
                          disabled={revokingId === session.id}
                          title="Revoke session"
                          aria-label="Revoke session"
                          onClick={() => void handleRevokeSession(session.id)}
                          className="p-1 rounded text-[var(--tv-text-muted)] hover:text-[var(--tv-bear)] hover:bg-[var(--tv-bear)]/10 disabled:opacity-40 cursor-pointer transition-colors shrink-0"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Quick Actions */}
          <div className="py-1">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                openConnectionsModal();
              }}
              className="w-full px-3.5 py-2 flex items-center gap-2 hover:bg-[var(--tv-bg-hover)] text-[var(--tv-text-primary)] transition-colors cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5 text-[var(--tv-text-muted)]" />
              <span>Encrypted Vault &amp; Providers</span>
            </button>

            <div className="my-1 tv-divider-h" />

            <button
              type="button"
              data-testid="account-signout-btn"
              disabled={signingOut}
              onClick={() => void handleSignOut()}
              className="w-full px-3.5 py-2 flex items-center gap-2 text-[var(--tv-bear)] hover:bg-[var(--tv-bear)]/10 disabled:opacity-50 font-medium transition-colors cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>{signingOut ? 'Signing out…' : 'Sign Out'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
