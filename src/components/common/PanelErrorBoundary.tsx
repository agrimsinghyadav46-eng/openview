import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

export interface PanelErrorBoundaryProps {
  panelName: string;
  onReset?: () => void;
  resetKey?: string | number;
  className?: string;
  children: ReactNode;
}

interface PanelErrorBoundaryState {
  hasError: boolean;
  errorMessage: string | null;
  resetGeneration: number;
}

function extractSafeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim().slice(0, 280);
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return error.trim().slice(0, 280);
  }
  return 'An unexpected rendering fault occurred inside this workspace panel.';
}

export class PanelErrorBoundary extends Component<
  PanelErrorBoundaryProps,
  PanelErrorBoundaryState
> {
  static getDerivedStateFromError(error: unknown): Partial<PanelErrorBoundaryState> {
    return {
      hasError: true,
      errorMessage: extractSafeErrorMessage(error),
    };
  }

  state: PanelErrorBoundaryState = {
    hasError: false,
    errorMessage: null,
    resetGeneration: 0,
  };

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    // Log isolated panel fault for diagnostics without crashing sibling workspaces
    console.error(
      `[TV Ultra][PanelErrorBoundary] Isolated error in "${this.props.panelName}":`,
      error,
      errorInfo.componentStack,
    );
  }

  componentDidUpdate(prevProps: PanelErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      this.props.resetKey !== undefined &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.setState((prev) => ({
        hasError: false,
        errorMessage: null,
        resetGeneration: prev.resetGeneration + 1,
      }));
    }
  }

  private readonly handleReloadPanel = (): void => {
    try {
      this.props.onReset?.();
    } catch {
      // Never allow external reset callbacks to prevent local boundary recovery
    }
    this.setState((prev) => ({
      hasError: false,
      errorMessage: null,
      resetGeneration: prev.resetGeneration + 1,
    }));
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const { panelName, className } = this.props;
    const message =
      this.state.errorMessage ??
      'An unexpected rendering fault occurred inside this workspace panel.';

    return (
      <div
        role="alert"
        data-testid="panel-error-boundary"
        data-panel-name={panelName}
        className={
          className ??
          'h-full w-full flex-1 min-h-[160px] flex items-center justify-center p-5 bg-[var(--tv-bg-canvas)] text-[var(--tv-text-primary)]'
        }
      >
        <div className="w-full max-w-[420px] rounded-[10px] border border-[var(--tv-border-strong)] bg-[var(--tv-bg-panel)] shadow-[var(--tv-specular)] p-5 flex flex-col gap-3.5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-7 h-7 rounded-[7px] border border-[var(--tv-bear)]/35 bg-[var(--tv-bear)]/10 text-[var(--tv-bear)] flex items-center justify-center shrink-0">
                <AlertTriangle className="w-3.5 h-3.5" strokeWidth={1.8} />
              </div>
              <div className="min-w-0">
                <div className="text-[10px] font-mono uppercase tracking-[0.08em] text-[var(--tv-text-muted)]">
                  Panel Fault Isolated
                </div>
                <h2 className="text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--tv-text-primary)] truncate">
                  {panelName}
                </h2>
              </div>
            </div>
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[5px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] text-[10px] font-mono text-[var(--tv-text-secondary)] shrink-0">
              <span className="w-[5px] h-[5px] rounded-full bg-[var(--tv-bear)]" />
              Recovered
            </span>
          </div>

          <div
            data-testid="panel-error-message"
            className="rounded-[7px] border border-[var(--tv-border)] bg-[var(--tv-bg-elevated)] px-3 py-2 font-mono text-[11px] leading-relaxed text-[var(--tv-text-secondary)] break-words max-h-[112px] overflow-y-auto"
          >
            {message}
          </div>

          <div className="flex items-center justify-between gap-3 pt-0.5">
            <span className="text-[11px] text-[var(--tv-text-muted)] leading-snug">
              Other terminal panels remain active.
            </span>
            <button
              type="button"
              data-testid="panel-error-reload-btn"
              onClick={this.handleReloadPanel}
              className="h-[30px] px-3 rounded-[6px] bg-[var(--tv-cta-bg)] hover:bg-[var(--tv-cta-hover)] text-[var(--tv-cta-text)] text-[11.5px] font-semibold tracking-[-0.01em] inline-flex items-center gap-1.5 shrink-0 transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.85} />
              <span>Reload Panel</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
