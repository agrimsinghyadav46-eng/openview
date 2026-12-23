import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Mail,
  Moon,
  ShieldCheck,
  Sun,
  User,
} from 'lucide-react';
import { useAuthStore } from '../../state/authStore';
import { useWorkspaceStore } from '../../state/workspaceStore';

type AuthMode = 'login' | 'register';

export interface AuthGateProps {
  loadingLabel?: string;
  forceLoading?: boolean;
}

function BrandMark({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect x="2.5" y="10.5" width="3.2" height="7" rx="1" fill="currentColor" opacity="0.48" />
      <rect x="8.4" y="5.5" width="3.2" height="12" rx="1" fill="currentColor" opacity="0.82" />
      <rect x="14.3" y="2.5" width="3.2" height="15" rx="1" fill="currentColor" />
    </svg>
  );
}

export function AuthGate({ loadingLabel, forceLoading = false }: AuthGateProps) {
  const status = useAuthStore((s) => s.status);
  const storeError = useAuthStore((s) => s.error);
  const submitting = useAuthStore((s) => s.submitting);
  const login = useAuthStore((s) => s.login);
  const register = useAuthStore((s) => s.register);
  const clearError = useAuthStore((s) => s.clearError);

  const theme = useWorkspaceStore((s) => s.theme);
  const toggleTheme = useWorkspaceStore((s) => s.toggleTheme);

  const [mode, setMode] = useState<AuthMode>('login');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setValidationError(null);
    clearError();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setValidationError(null);
    clearError();

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setValidationError('Enter a valid email address.');
      return;
    }

    if (mode === 'register') {
      if (displayName.trim().length < 1) {
        setValidationError('Enter a display name.');
        return;
      }
      if (password.length < 10) {
        setValidationError('Password must be at least 10 characters.');
        return;
      }
      await register(trimmedEmail, password, displayName.trim());
    } else {
      if (!password) {
        setValidationError('Enter your password.');
        return;
      }
      await login(trimmedEmail, password);
    }
  };

  if (forceLoading || status === 'loading') {
    return (
      <div
        data-testid="auth-loading"
        className="w-screen h-screen bg-[var(--tv-bg-canvas)] text-[var(--tv-text-primary)] flex flex-col items-center justify-center p-6 select-none"
      >
        <div className="flex flex-col items-center gap-4">
          <div className="w-10 h-10 rounded-[10px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-panel)] shadow-[var(--tv-specular)] flex items-center justify-center text-[var(--tv-text-primary)]">
            <BrandMark size={19} />
          </div>
          <div className="flex items-center gap-2 text-[12px] text-[var(--tv-text-muted)]">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--tv-text-secondary)]" />
            <span>{loadingLabel ?? 'Verifying session…'}</span>
          </div>
        </div>
      </div>
    );
  }

  const displayedError = validationError ?? storeError;

  return (
    <div
      data-testid="auth-gate"
      className="w-screen h-screen bg-[var(--tv-bg-canvas)] text-[var(--tv-text-primary)] flex flex-col overflow-y-auto"
    >
      {/* Top Institutional Chrome Strip */}
      <header className="h-[48px] px-4 border-b border-[var(--tv-border)] bg-[var(--tv-bg-panel)] flex items-center justify-between shrink-0 select-none">
        <div className="flex items-center gap-2.5">
          <div className="w-[30px] h-[30px] rounded-[7px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] flex items-center justify-center text-[var(--tv-text-primary)]">
            <BrandMark size={16} />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-[13.5px] font-bold tracking-[-0.02em] text-[var(--tv-text-primary)]">
              TV Ultra
            </span>
            <span className="hidden sm:inline text-[11px] text-[var(--tv-text-muted)] font-medium">
              Autonomous Trading Terminal
            </span>
          </div>
        </div>

        <button
          type="button"
          data-testid="auth-theme-toggle"
          aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
          title={`Switch to ${theme === 'dark' ? 'Swiss Alabaster Light' : 'Noir Carbon Dark'}`}
          onClick={toggleTheme}
          className="h-[30px] px-2.5 rounded-[6px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] hover:bg-[var(--tv-bg-hover)] hover:border-[var(--tv-border-strong)] flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] transition-colors cursor-pointer"
        >
          {theme === 'dark' ? (
            <>
              <Sun className="w-3.5 h-3.5" strokeWidth={1.65} />
              <span>Light</span>
            </>
          ) : (
            <>
              <Moon className="w-3.5 h-3.5" strokeWidth={1.65} />
              <span>Dark</span>
            </>
          )}
        </button>
      </header>

      {/* Main Centered Auth Card */}
      <main className="flex-1 flex items-center justify-center px-4 py-10">
        <div className="w-full max-w-[404px] rounded-[12px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-panel)] shadow-[0_24px_64px_rgba(0,0,0,0.32)] overflow-hidden">
          <div className="p-6 flex flex-col gap-5">
            {/* Heading */}
            <div className="space-y-1.5">
              <div className="inline-flex items-center gap-1.5 text-[10.5px] font-mono uppercase tracking-[0.08em] text-[var(--tv-text-muted)]">
                <span className="w-[5px] h-[5px] rounded-full bg-[var(--tv-bull)]" />
                <span>Encrypted Workspace Access</span>
              </div>
              <h1 className="text-[19px] font-semibold tracking-[-0.025em] text-[var(--tv-text-primary)] leading-snug">
                {mode === 'login' ? 'Sign in to your desk' : 'Create terminal account'}
              </h1>
              <p className="text-[12px] text-[var(--tv-text-secondary)] leading-relaxed">
                {mode === 'login'
                  ? 'Resume your persisted layouts, watchlists, live alerts, and encrypted provider keys.'
                  : 'Provision an isolated multi-tenant workspace with a $100,000 paper trading account.'}
              </p>
            </div>

            {/* Segmented Mode Tabs */}
            <div
              role="tablist"
              aria-label="Authentication mode"
              className="grid grid-cols-2 p-[3px] rounded-[8px] bg-[var(--tv-bg-canvas)] border border-[var(--tv-border)]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                data-testid="auth-tab-login"
                onClick={() => switchMode('login')}
                className={`h-[30px] rounded-[6px] text-[12px] transition-colors cursor-pointer ${
                  mode === 'login'
                    ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                    : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] font-medium'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                data-testid="auth-tab-register"
                onClick={() => switchMode('register')}
                className={`h-[30px] rounded-[6px] text-[12px] transition-colors cursor-pointer ${
                  mode === 'register'
                    ? 'bg-[var(--tv-bg-active)] text-[var(--tv-text-primary)] font-semibold'
                    : 'text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] font-medium'
                }`}
              >
                Create Account
              </button>
            </div>

            {/* Form */}
            <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5" noValidate>
              {mode === 'register' && (
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="auth-name-input"
                    className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                  >
                    Display Name
                  </label>
                  <div className="relative">
                    <User className="w-3.5 h-3.5 text-[var(--tv-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="auth-name-input"
                      data-testid="auth-name-input"
                      type="text"
                      autoComplete="name"
                      required
                      value={displayName}
                      onChange={(e) => {
                        setDisplayName(e.target.value);
                        if (validationError) setValidationError(null);
                      }}
                      placeholder="Desk Analyst"
                      className="w-full h-[38px] pl-9 pr-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)] transition-colors"
                    />
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="auth-email-input"
                  className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                >
                  Email Address
                </label>
                <div className="relative">
                  <Mail className="w-3.5 h-3.5 text-[var(--tv-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="auth-email-input"
                    data-testid="auth-email-input"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      if (validationError) setValidationError(null);
                    }}
                    placeholder="trader@firm.com"
                    className="w-full h-[38px] pl-9 pr-3 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)] transition-colors"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <label
                    htmlFor="auth-password-input"
                    className="text-[11.5px] font-medium text-[var(--tv-text-secondary)]"
                  >
                    Password
                  </label>
                  {mode === 'register' && (
                    <span className="text-[10.5px] text-[var(--tv-text-muted)] font-mono">
                      Min. 10 chars
                    </span>
                  )}
                </div>
                <div className="relative">
                  <Lock className="w-3.5 h-3.5 text-[var(--tv-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="auth-password-input"
                    data-testid="auth-password-input"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                    required
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (validationError) setValidationError(null);
                    }}
                    placeholder={mode === 'login' ? '••••••••••••' : 'Create a strong password'}
                    className="w-full h-[38px] pl-9 pr-9 rounded-[7px] bg-[var(--tv-bg-elevated)] border border-[var(--tv-border)] text-[12.5px] text-[var(--tv-text-primary)] placeholder:text-[var(--tv-text-muted)] focus:outline-none focus:border-[var(--tv-accent)] transition-colors"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    onClick={() => setShowPassword((v) => !v)}
                    className="w-7 h-7 rounded-[5px] flex items-center justify-center text-[var(--tv-text-muted)] hover:text-[var(--tv-text-primary)] absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer transition-colors"
                  >
                    {showPassword ? (
                      <EyeOff className="w-3.5 h-3.5" />
                    ) : (
                      <Eye className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>

              {displayedError && (
                <div
                  role="alert"
                  data-testid="auth-error-banner"
                  className="px-3 py-2.5 rounded-[7px] border border-[var(--tv-bear)]/40 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)] text-[12px] flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="leading-snug">{displayedError}</span>
                </div>
              )}

              <button
                type="submit"
                data-testid="auth-submit-btn"
                disabled={submitting}
                className="mt-1 w-full h-[38px] rounded-[7px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] disabled:opacity-50 text-[var(--tv-cta-text)] text-[12.5px] font-semibold tracking-[-0.01em] flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>{mode === 'login' ? 'Signing in…' : 'Provisioning workspace…'}</span>
                  </>
                ) : (
                  <>
                    <span>{mode === 'login' ? 'Sign In' : 'Create Account'}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </>
                )}
              </button>
            </form>
          </div>

          {/* Quiet Security Footer */}
          <div className="px-6 py-3 border-t border-[var(--tv-border)] bg-[var(--tv-bg-canvas)]/55 flex items-center justify-between gap-2 text-[11px] text-[var(--tv-text-muted)]">
            <span className="flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[var(--tv-text-secondary)] shrink-0" />
              <span>HTTP-only session · AES-256-GCM</span>
            </span>
            <button
              type="button"
              onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}
              className="text-[var(--tv-text-secondary)] hover:text-[var(--tv-text-primary)] font-medium cursor-pointer transition-colors"
            >
              {mode === 'login' ? 'Create account' : 'Sign in'}
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
