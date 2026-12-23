import { Suspense, lazy, useEffect, useMemo } from 'react';
import { AIAssistantPanel } from './components/ai/AIAssistantPanel';
import { AuthGate } from './components/auth/AuthGate';
import { ChartCanvas } from './components/chart/ChartCanvas';
import { ChartLegend } from './components/chart/ChartLegend';
import { ConnectionRecoveryBanner } from './components/common/ConnectionRecoveryBanner';
import { PanelErrorBoundary } from './components/common/PanelErrorBoundary';
import { TopBarConnectionPills } from './components/connections/TopBarConnectionPills';
import { LeftDrawingToolbar } from './components/drawings/LeftDrawingToolbar';
import { ShellWorkspace } from './components/shell/ShellWorkspace';
import type { WorkspaceSlots } from './components/shell/slots';
import { AlertsPanel } from './components/watchlist/AlertsPanel';
import { ObjectTreePanel } from './components/watchlist/ObjectTreePanel';
import { WatchlistPanel } from './components/watchlist/WatchlistPanel';
import { useAuthStore } from './state/authStore';
import { useWorkspaceStore } from './state/workspaceStore';

// Lazy-load heavy drawers and modals for fast initial bundle & instant chart first-paint
const StrategyBacktesterDrawer = lazy(() =>
  import('./components/backtester/StrategyBacktesterDrawer').then((m) => ({
    default: m.StrategyBacktesterDrawer,
  })),
);
const ForwardTestDemoDrawer = lazy(() =>
  import('./components/trading/ForwardTestDemoDrawer').then((m) => ({
    default: m.ForwardTestDemoDrawer,
  })),
);
const PineScriptEditorDrawer = lazy(() =>
  import('./components/backtester/PineScriptEditorDrawer').then((m) => ({
    default: m.PineScriptEditorDrawer,
  })),
);
const AIConsoleDrawer = lazy(() =>
  import('./components/ai/AIConsoleDrawer').then((m) => ({
    default: m.AIConsoleDrawer,
  })),
);
const StrategyAlertsLogDrawer = lazy(() =>
  import('./components/watchlist/StrategyAlertsLogDrawer').then((m) => ({
    default: m.StrategyAlertsLogDrawer,
  })),
);
const ConnectionsModal = lazy(() =>
  import('./components/connections/ConnectionsModal').then((m) => ({
    default: m.ConnectionsModal,
  })),
);
const SymbolSearchModal = lazy(() =>
  import('./components/chart/SymbolSearchModal').then((m) => ({
    default: m.SymbolSearchModal,
  })),
);
const IndicatorsModal = lazy(() =>
  import('./components/chart/IndicatorsModal').then((m) => ({
    default: m.IndicatorsModal,
  })),
);
const ChartSettingsModal = lazy(() =>
  import('./components/chart/ChartSettingsModal').then((m) => ({
    default: m.ChartSettingsModal,
  })),
);
const DrawingSettingsModal = lazy(() =>
  import('./components/drawings/DrawingSettingsModal').then((m) => ({
    default: m.DrawingSettingsModal,
  })),
);
const MarketHeatmapDashboard = lazy(() =>
  import('./components/heatmap/MarketHeatmapDashboard').then((m) => ({
    default: m.MarketHeatmapDashboard,
  })),
);

function DrawerFallback() {
  return (
    <div className="h-full w-full flex items-center justify-center text-[12px] text-[var(--tv-text-muted)]">
      Loading workspace module…
    </div>
  );
}

export interface AppProps {
  slots?: WorkspaceSlots;
}

export function App({ slots }: AppProps) {
  const authStatus = useAuthStore((s) => s.status);
  const authUserId = useAuthStore((s) => s.user?.id ?? null);
  const hydrateAuth = useAuthStore((s) => s.hydrate);

  const theme = useWorkspaceStore((s) => s.theme);
  const workspaceHydrated = useWorkspaceStore((s) => s.workspaceHydrated);
  const hydrateFromServer = useWorkspaceStore((s) => s.hydrateFromServer);

  // Apply persisted theme immediately so AuthGate renders in the user's palette without flash
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  // Verify HTTP-only session cookie once on mount (GET /api/auth/me always returns 200)
  useEffect(() => {
    void hydrateAuth();
  }, [hydrateAuth]);

  // Hydrate persisted watchlist, chart layout, drawings, and alerts once authenticated
  useEffect(() => {
    if (authStatus !== 'authenticated' || !authUserId) return;
    void hydrateFromServer();
  }, [authStatus, authUserId, hydrateFromServer]);

  const defaultSlots = useMemo<WorkspaceSlots>(
    () => ({
      topBarPills: <TopBarConnectionPills />,
      leftDrawingToolbar: <LeftDrawingToolbar />,
      chartCanvas: <ChartCanvas />,
      chartLegend: <ChartLegend />,
      heatmapDashboard: (
        <Suspense fallback={<DrawerFallback />}>
          <MarketHeatmapDashboard />
        </Suspense>
      ),
      rightPanels: {
        watchlist: <WatchlistPanel />,
        ai: (
          <PanelErrorBoundary panelName="AI Trading Agent">
            <AIAssistantPanel />
          </PanelErrorBoundary>
        ),
        objects: <ObjectTreePanel />,
        alerts: <AlertsPanel />,
      },
      bottomPanels: {
        backtester: (
          <Suspense fallback={<DrawerFallback />}>
            <StrategyBacktesterDrawer />
          </Suspense>
        ),
        forward_test: (
          <Suspense fallback={<DrawerFallback />}>
            <ForwardTestDemoDrawer />
          </Suspense>
        ),
        autotrade: (
          <Suspense fallback={<DrawerFallback />}>
            <ForwardTestDemoDrawer />
          </Suspense>
        ),
        ai: (
          <Suspense fallback={<DrawerFallback />}>
            <AIConsoleDrawer />
          </Suspense>
        ),
        alerts: (
          <Suspense fallback={<DrawerFallback />}>
            <StrategyAlertsLogDrawer />
          </Suspense>
        ),
        script: (
          <Suspense fallback={<DrawerFallback />}>
            <PineScriptEditorDrawer />
          </Suspense>
        ),
      },
      connectionsModal: (
        <Suspense fallback={null}>
          <ConnectionsModal />
        </Suspense>
      ),
      symbolSearchModal: (
        <Suspense fallback={null}>
          <SymbolSearchModal />
        </Suspense>
      ),
      indicatorsModal: (
        <Suspense fallback={null}>
          <IndicatorsModal />
        </Suspense>
      ),
      chartSettingsModal: (
        <Suspense fallback={null}>
          <ChartSettingsModal />
        </Suspense>
      ),
      ...slots,
    }),
    [slots],
  );

  if (authStatus === 'loading') {
    return (
      <>
        <ConnectionRecoveryBanner />
        <AuthGate loadingLabel="Verifying session…" />
      </>
    );
  }

  if (authStatus !== 'authenticated') {
    return (
      <>
        <ConnectionRecoveryBanner />
        <AuthGate />
      </>
    );
  }

  if (!workspaceHydrated) {
    return (
      <>
        <ConnectionRecoveryBanner />
        <AuthGate forceLoading loadingLabel="Loading workspace…" />
      </>
    );
  }

  return (
    <>
      <ConnectionRecoveryBanner />
      <ShellWorkspace key={authUserId ?? 'authed'} slots={defaultSlots} />
      <Suspense fallback={null}>
        <DrawingSettingsModal />
      </Suspense>
    </>
  );
}

export default App;
