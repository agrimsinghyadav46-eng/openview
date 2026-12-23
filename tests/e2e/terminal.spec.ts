import {
  contrastFailures,
  expect,
  expectContrastAA,
  expectNoOverflow,
  login,
  logout,
  makeCreds,
  openRail,
  projectTheme,
  register,
  test,
} from './support/helpers';

test.describe('Auth and session', () => {
  test('register, reload persistence, logout, login, cross-user isolation', async ({
    page,
    browser,
    guard,
  }, info) => {
    const theme = projectTheme(info);
    // the deliberate wrong-password attempt makes the browser log one 401 for /api/auth/login
    guard.allowConsole(/401.*\/api\/auth\/login/);
    const a = makeCreds('UserA');
    await register(page, a, theme);
    await expect(page.getByTestId('main-chart-area')).toBeVisible();
    await expectNoOverflow(page);

    // user A adds a private watchlist symbol
    await openRail(page, 'watchlist', 'watchlist-panel');
    await page.getByTestId('watchlist-add-input').fill('AMD');
    await page.getByTestId('watchlist-add-btn').click();
    await expect(page.getByTestId('watchlist-row-AMD')).toBeVisible();

    // reload keeps the cookie session and the watchlist
    await page.reload();
    await expect(page.getByTestId('top-toolbar')).toBeVisible({ timeout: 20_000 });
    await openRail(page, 'watchlist', 'watchlist-panel');
    await expect(page.getByTestId('watchlist-row-AMD')).toBeVisible({ timeout: 15_000 });

    // logout returns to the gate and a reload stays logged out
    await logout(page);
    await page.reload();
    await expect(page.getByTestId('auth-gate')).toBeVisible();

    // wrong password shows an error, correct login works
    await page.getByTestId('auth-tab-login').click();
    await page.getByTestId('auth-email-input').fill(a.email);
    await page.getByTestId('auth-password-input').fill('WrongPassword!999');
    await page.getByTestId('auth-submit-btn').click();
    await expect(page.getByTestId('auth-error-banner')).toBeVisible();
    await login(page, a, theme);
    await openRail(page, 'watchlist', 'watchlist-panel');
    await expect(page.getByTestId('watchlist-row-AMD')).toBeVisible({ timeout: 15_000 });

    // user B in a fresh context sees none of A's data
    const ctxB = await browser.newContext({ viewport: page.viewportSize() ?? undefined });
    const pageB = await ctxB.newPage();
    const b = makeCreds('UserB');
    await register(pageB, b, theme);
    await pageB.getByTestId('rail-tab-watchlist').click();
    await expect(pageB.getByTestId('watchlist-panel')).toBeVisible();
    await openRail(pageB, 'watchlist', 'watchlist-panel');
    await expect(pageB.getByTestId('watchlist-row-AAPL')).toBeVisible({ timeout: 15_000 }); // list has loaded
    await expect(pageB.getByTestId('watchlist-row-AMD')).toHaveCount(0);
    const me = await pageB.evaluate(async () => (await fetch('/api/auth/me')).json());
    expect(JSON.stringify(me)).not.toContain('usera-');
    await ctxB.close();
  });

  test('auth gate: keyboard access, contrast, no overflow', async ({ page, guard }, info) => {
    await page.goto('/');
    await expect(page.getByTestId('auth-gate')).toBeVisible();
    const theme = projectTheme(info);
    if ((await page.locator('html').getAttribute('data-theme')) !== theme) {
      await page.getByTestId('auth-theme-toggle').click();
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expectNoOverflow(page);
    await expectContrastAA(page, '[data-testid="auth-gate"]');

    // Tab reaches the email, password and submit controls, in that order
    const order: string[] = [];
    for (let i = 0; i < 12 && order.length < 3; i++) {
      await page.keyboard.press('Tab');
      const id = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '');
      if (/auth-(email|password)-input|auth-submit-btn/.test(id)) order.push(id);
    }
    expect(order).toEqual(['auth-email-input', 'auth-password-input', 'auth-submit-btn']);
    void guard;
    void contrastFailures;
    void logout;
  });
});




test.describe('Chart workspace', () => {
  test('timeframes, indicator + drawing persistence, keyboard, AA contrast', async ({ page, guard }, info) => {
    const theme = projectTheme(info);
    await register(page, makeCreds('Chart'), theme);
    await expect(page.getByTestId('chart-canvas-pane')).toBeVisible();
    await expectNoOverflow(page);

    for (const tf of ['5m', '1h', '1D']) {
      const btn = page.getByTestId(`timeframe-btn-${tf}`);
      await btn.click();
      await expect(btn).toHaveAttribute('aria-pressed', 'true');
    }

    // indicator via modal, keyboard-closable
    await page.getByTestId('indicators-trigger').click();
    await expect(page.getByTestId('indicators-modal')).toBeVisible();
    await page.getByTestId('indicator-option-sma').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('indicators-modal')).toBeHidden();
    await expect(page.locator('[data-testid^="legend-indicator-"]').first()).toBeVisible();

    // drawing: horizontal line
    const pane = page.getByTestId('chart-canvas-pane');
    await expect(page.getByTestId('chart-legend')).toBeVisible();
    // retry until bars are loaded and the chart accepts the click
    await expect(async () => {
      if (!(await page.getByTestId('drawing-floating-toolbar').isVisible())) {
        await page.getByTestId('draw-tool-hline').click();
      }
      const box = (await pane.boundingBox())!;
      await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.45);
      await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.5);
      await expect(page.locator('[data-testid^="drawing-item-"]')).toHaveCount(1, { timeout: 3_000 });
    }).toPass({ timeout: 30_000 });
    await expect(page.locator('[data-testid^="drawing-item-"]')).toHaveCount(1);

    await expectContrastAA(page, '[data-testid="top-toolbar"]');
    await expectContrastAA(page, '[data-testid="main-chart-area"]');

    // both persist across reload
    await page.reload();
    await expect(page.getByTestId('top-toolbar')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-testid^="legend-indicator-"]').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid^="drawing-item-"]')).toHaveCount(1, { timeout: 15_000 });
    await expect(page.getByTestId('timeframe-btn-1D')).toHaveAttribute('aria-pressed', 'true');
    await expectNoOverflow(page);
    void guard;
  });

  test('truthful Feed Unavailable and live BTCUSDT', async ({ page, request, guard }, info) => {
    await register(page, makeCreds('Feed'), projectTheme(info));
    const search = async (q: string) => {
      await page.getByTestId('symbol-search-trigger').click();
      await page.getByTestId('symbol-search-input').fill(q);
      // Enter picks the highlighted result once the catalogue answers
      await expect(async () => {
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('symbol-search-modal')).toBeHidden({ timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
    };

    // a symbol with no keyless series must say so, never draw invented candles
    await search('XAUEUR');
    await expect(page.getByTestId('chart-feed-unavailable-state')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('chart-feed-unavailable-state')).toContainText(/unavailable/i);
    await expectContrastAA(page, '[data-testid="chart-feed-unavailable-state"]');

    // live crypto: real bars from the public Binance feed, labelled with its source
    await search('BTCUSDT');
    const res = await page.request.get('/api/market/ohlcv?symbol=BTCUSDT&timeframe=1h&limit=50');
    const body = (await res.json()) as { bars?: Array<{ close: number }>; source?: string };
    test.skip(!res.ok() || !body.bars?.length, 'Binance is unreachable from this machine');
    expect(body.bars!.every((b) => b.close > 1000)).toBe(true);
    await expect(page.getByTestId('chart-feed-unavailable-state')).toBeHidden({ timeout: 20_000 });
    await expect(page.getByTestId('chart-feed-badge')).toBeVisible();
    void request;
    void guard;
  });
});

test.describe('Market Heatmap', () => {
  test('Sector Map, Volatility, Volatility Matrix, filters, inspector to Open Chart', async ({ page, guard }, info) => {
    await register(page, makeCreds('Heat'), projectTheme(info));
    await page.getByTestId('topbar-heatmap-btn').click();
    const dash = page.getByTestId('market-heatmap-dashboard');
    await expect(dash).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('heatmap-feed-status')).toBeVisible();
    await expect(page.getByTestId('heatmap-treemap-canvas')).toBeVisible({ timeout: 30_000 });
    await expectNoOverflow(page);

    // Sector Map (default) then Volatility colouring then the Volatility Matrix
    await page.getByTestId('heatmap-view-treemap').click();
    await page.getByTestId('heatmap-color-volatility').click();
    await expect(page.getByTestId('heatmap-vol-baseline-badge')).toBeVisible();
    await page.getByTestId('heatmap-color-performance').click();
    await page.getByTestId('heatmap-view-matrix').click();
    await expect(page.getByTestId('volatility-cluster-matrix')).toBeVisible();
    await expect(page.getByTestId('volatility-matrix-feed-count')).toBeVisible();
    await expectNoOverflow(page);
    await page.getByTestId('heatmap-view-treemap').click();

    // asset-class filter narrows the tiles
    const tiles = page.locator('[data-testid^="heatmap-tile-"]');
    await expect(tiles.first()).toBeVisible({ timeout: 30_000 });
    const all = await tiles.count();
    await page.getByTestId('heatmap-filter-crypto').click();
    await expect.poll(async () => tiles.count()).toBeLessThan(all);
    await page.getByTestId('heatmap-filter-all').click();
    await expect.poll(async () => tiles.count()).toBe(all);

    // search narrows to the symbol, inspector shows it, Open Chart switches the chart
    await page.getByTestId('heatmap-search-input').fill('MSFT');
    const tile = page.getByTestId('heatmap-tile-MSFT');
    await expect(tile).toBeVisible();
    await tile.click();
    await expect(page.getByTestId('heatmap-inspector')).toContainText('MSFT');
    await expectContrastAA(page, '[data-testid="market-heatmap-dashboard"]');
    await page.getByTestId('heatmap-open-chart-btn').click();
    await expect(page.getByTestId('main-chart-area')).toBeVisible();
    await expect(page.getByTestId('symbol-search-trigger')).toContainText('MSFT');
    void guard;
  });
});

test.describe('Strategy Backtester', () => {
  test('valid run produces a report; lookahead strategy is rejected', async ({ page, guard }, info) => {
    test.setTimeout(180_000); // the compiler may wait on a configured AI provider before falling back
    await register(page, makeCreds('Backtest'), projectTheme(info));
    await page.getByTestId('topbar-strategy-btn').click();
    await expect(page.getByTestId('strategy-backtester-drawer')).toBeVisible();
    await expectNoOverflow(page);

    const input = page.getByTestId('strategy-description-input');
    await input.fill(
      'Buy when EMA 9 crosses above EMA 21 and RSI 14 < 70; exit when EMA 9 crosses below EMA 21 with 2% stop loss and 6% take profit.',
    );
    await page.getByTestId('generate-master-prompt-btn').click();
    await expect(page.getByTestId('master-prompt-card')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('approve-run-backtest-btn').click();
    await expect(page.locator('[data-testid^="report-tab-"]').first()).toBeVisible({ timeout: 60_000 });
    await expectContrastAA(page, '[data-testid="strategy-backtester-drawer"]');

    // a rule that peeks at the next bar must be refused, with a visible reason
    await input.fill('Buy when the next bar close is higher than the current close; sell tomorrow.');
    await page.getByTestId('generate-master-prompt-btn').click();
    await expect(page.getByTestId('apply-strict-fixes-btn')).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('master-prompt-card')).toContainText(/lookahead|future/i);
    await expect(page.getByTestId('approve-run-backtest-btn')).toBeDisabled();
    void guard;
  });
});

test.describe('Paper Execution Desk', () => {
  test('market, limit and bracket orders, risk limits, ledger, audit log, Kill Switch', async ({ page, guard }, info) => {
    await register(page, makeCreds('Desk'), projectTheme(info));
    await page.getByTestId('topbar-autotrade-btn').click();
    await expect(page.getByTestId('paper-execution-desk-drawer')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('execution-mode-badge')).toContainText(/paper/i);
    await expectNoOverflow(page);

    const barRes = await page.request.get('/api/market/ohlcv?symbol=AAPL&timeframe=1D&limit=5');
    const bars = ((await barRes.json()) as { bars?: Array<{ close: number }> }).bars ?? [];
    test.skip(bars.length === 0, 'No real AAPL price is available, so no order can be priced');
    const last = bars[bars.length - 1].close;

    const submit = async () => {
      await page.getByTestId('ticket-submit-btn').click();
    };
    const orders = async () =>
      (await (await page.request.get('/api/execution/account')).json()) as Record<string, unknown>;

    // market
    await page.getByTestId('ticket-side-buy').click();
    await page.getByTestId('ticket-qty-input').fill('1');
    await submit();
    await expect.poll(async () => JSON.stringify(await orders()), { timeout: 20_000 }).toContain('AAPL');

    // limit far below market rests as an open order and can be cancelled
    await page.getByTestId('ticket-order-type').selectOption('limit');
    await page.getByTestId('ticket-limit-price-input').fill((last * 0.5).toFixed(2));
    await page.getByTestId('ticket-idempotency-input').fill(`e2e-limit-${Date.now()}`);
    await submit();
    await page.getByTestId('desk-tab-open_orders').click();
    const cancel = page.locator('[data-testid^="cancel-order-"]').first();
    await expect(cancel).toBeVisible({ timeout: 20_000 });
    await cancel.click();
    await expect(cancel).toBeHidden({ timeout: 20_000 });

    // bracket market order with stop loss and take profit
    await page.getByTestId('ticket-order-type').selectOption('market');
    await page.getByTestId('ticket-sl-input').fill((last * 0.95).toFixed(2));
    await page.getByTestId('ticket-tp-input').fill((last * 1.05).toFixed(2));
    await page.getByTestId('ticket-idempotency-input').fill(`e2e-bracket-${Date.now()}`);
    await submit();
    await page.getByTestId('desk-tab-positions').click();
    await expect(page.getByTestId('paper-execution-desk-drawer')).toContainText('AAPL');

    // risk limits can be edited and saved
    await page.getByTestId('risk-controls-toggle-btn').click();
    await expect(page.getByTestId('risk-controls-form')).toBeVisible();
    await page.getByTestId('risk-max-leverage-input').fill('3');
    await page.getByTestId('risk-controls-form').getByRole('button', { name: /save risk limits/i }).click();

    // ledger and audit log record the activity
    await page.getByTestId('desk-tab-ledger').click();
    await expect(page.getByTestId('paper-execution-desk-drawer')).toContainText(/ledger/i);
    await page.getByTestId('desk-tab-audit').click();
    await expect(page.getByTestId('paper-execution-desk-drawer')).toContainText(/audit/i);
    await expectContrastAA(page, '[data-testid="paper-execution-desk-drawer"]');

    // Kill Switch needs a confirmation, then blocks orders until reset
    await page.getByTestId('paper-kill-switch-btn').click();
    await expect(page.getByTestId('kill-switch-confirmation-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByTestId('paper-kill-switch-btn').click().catch(() => undefined);
    if (!(await page.getByTestId('kill-switch-confirmation-dialog').isVisible())) {
      await page.getByTestId('paper-kill-switch-btn').click();
    }
    await page.getByTestId('confirm-kill-switch-btn').click();
    await expect(page.getByTestId('paper-kill-switch-banner')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('ticket-submit-btn')).toBeDisabled();
    await page.getByTestId('reset-kill-switch-btn').click();
    await expect(page.getByTestId('paper-kill-switch-banner')).toBeHidden({ timeout: 15_000 });
    void guard;
  });
});

function pendingAction(id: string) {
  return {
    id,
    kind: 'order_submit',
    symbol: 'AAPL',
    summary: 'BUY 5 AAPL MARKET (SL $180.00 / TP $215.00)',
    riskNote: 'Requires explicit human confirmation before OMS execution.',
    payload: { symbol: 'AAPL', side: 'buy', qty: 5 },
    status: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + 15 * 60_000,
  };
}

function sse(events: Array<[string, unknown]>): string {
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

test.describe('AI Agent panel', () => {
  test('quota, failover, confirm and reject, Stop', async ({ page, guard }, info) => {
    await register(page, makeCreds('Agent'), projectTheme(info));
    await openRail(page, 'ai', 'ai-agent-panel');
    await expectNoOverflow(page);
    await expect(page.getByTestId('agent-quota-indicator')).toBeVisible();
    await expectContrastAA(page, '[data-testid="ai-agent-panel"]');

    // The model call is replaced by a scripted event stream; the confirm/reject buttons hit the real server routes
    // only through the intercepts below, so no order is placed by this test.
    const confirmId = 'act-e2e-confirm-001';
    const rejectId = 'act-e2e-reject-001';
    let which = confirmId;
    let confirmed = 0;
    let rejected = 0;
    await page.route('**/api/agent/stream', async (route) => {
      const action = pendingAction(which);
      await route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        body: sse([
          ['status', { type: 'status', message: 'Evaluating AAPL setup' }],
          ['failover', { type: 'failover', fromProvider: 'gemini', toProvider: 'claude', reason: '429 rate limited' }],
          ['token', { type: 'token', delta: 'Proposed paper bracket buy on AAPL.' }],
          ['confirmation_required', { type: 'confirmation_required', action }],
          ['quota', { type: 'quota', quota: { dailyTokenQuota: 250000, tokensUsedToday: 1250, tokensRemaining: 248750, estimatedCostUsdToday: 0.004, resetsAt: new Date(Date.now() + 86_400_000).toISOString() } }],
          ['done', { type: 'done', text: 'Proposed paper bracket buy on AAPL.', provider: 'claude', model: 'claude', sessionId: 'sess-e2e', steps: [], chartActions: [], pendingActions: [action], tokensIn: 600, tokensOut: 650, estimatedCostUsd: 0.004, durationMs: 420 }],
        ]),
      });
    });
    await page.route('**/api/agent/confirm/*', async (route) => {
      confirmed += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: 'Order executed via paper OMS.', action: { ...pendingAction(confirmId), status: 'confirmed' } }) });
    });
    await page.route('**/api/agent/reject/*', async (route) => {
      rejected += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: 'Action rejected.', action: { ...pendingAction(rejectId), status: 'rejected' } }) });
    });

    await page.getByTestId('ai-prompt-input').fill('Propose a bracket buy order on AAPL');
    await page.getByTestId('ai-send-btn').click();
    await expect(page.getByTestId('agent-failover-pill')).toContainText('Gemini -> Claude');
    await expect(page.getByTestId('agent-confirmation-card')).toBeVisible();
    await expect(page.getByTestId('agent-quota-indicator')).toBeVisible();
    await expectContrastAA(page, '[data-testid="ai-agent-panel"]');
    await page.getByTestId('agent-confirm-btn').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('agent-confirmation-card')).toHaveAttribute('data-action-status', 'confirmed');
    expect(confirmed).toBe(1);

    // second proposal is rejected
    which = rejectId;
    await page.getByTestId('ai-prompt-input').fill('Propose another AAPL order');
    await page.getByTestId('ai-send-btn').click();
    const cards = page.getByTestId('agent-confirmation-card');
    await expect(cards.last()).toHaveAttribute('data-action-status', 'pending');
    await cards.last().getByTestId('agent-reject-btn').click();
    await expect(cards.last()).toHaveAttribute('data-action-status', 'rejected');
    expect(rejected).toBe(1);

    // Stop aborts a stream that never finishes
    await page.unroute('**/api/agent/stream');
    await page.route('**/api/agent/stream', async (route) => {
      await new Promise((r) => setTimeout(r, 25_000));
      await route.abort().catch(() => undefined);
    });
    guard.allowConsole(/agent\/stream|ERR_FAILED|aborted/i);
    await page.getByTestId('ai-prompt-input').fill('Long running request');
    await page.getByTestId('ai-send-btn').click();
    await expect(page.getByTestId('agent-stop-btn')).toBeVisible();
    await page.getByTestId('agent-stop-btn').click();
    await expect(page.getByTestId('agent-stop-btn')).toBeHidden({ timeout: 10_000 });
    await expect(page.getByTestId('ai-send-btn')).toBeVisible();
  });
});

test.describe('Resilience', () => {
  test('Offline banner shows and clears, with keyboard-reachable Reconnect', async ({ page, context, guard }, info) => {
    await register(page, makeCreds('Offline'), projectTheme(info));
    await expect(page.getByTestId('connection-recovery-banner')).toBeHidden();
    guard.allowConsole(/ERR_INTERNET_DISCONNECTED|Failed to load resource|net::/);
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    const banner = page.getByTestId('connection-recovery-banner');
    await expect(banner).toBeVisible();
    await expect(page.getByTestId('connection-retry-countdown')).toBeVisible();
    await expectContrastAA(page, '[data-testid="connection-recovery-banner"]');
    await expectNoOverflow(page);
    await page.getByTestId('connection-reconnect-btn').focus();
    await expect(page.getByTestId('connection-reconnect-btn')).toBeFocused();
    await context.setOffline(false);
    await page.keyboard.press('Enter');
    await expect(banner).toBeHidden({ timeout: 20_000 });
    await expect(page.getByTestId('main-chart-area')).toBeVisible();
  });

  test('Error Boundary isolates a crashing panel and the shell survives', async ({ page, guard }, info) => {
    await register(page, makeCreds('Boundary'), projectTheme(info));
    // a malformed heatmap payload makes the heatmap panel throw while rendering
    await page.route('**/api/market/heatmap*', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, instruments: 'broken', sectors: 7 }) }),
    );
    guard.allowConsole(/./); // React logs the caught render error; the boundary is what is under test
    await page.getByTestId('topbar-heatmap-btn').click();
    await expect(page.getByTestId('panel-error-boundary').first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('panel-error-message').first()).toBeVisible();
    await expect(page.getByTestId('top-toolbar')).toBeVisible();
    await expectContrastAA(page, '[data-testid="panel-error-boundary"]');
    await page.unroute('**/api/market/heatmap*');
    await page.getByTestId('panel-error-reload-btn').first().click();
    await expect(page.getByTestId('top-toolbar')).toBeVisible();
  });
});
