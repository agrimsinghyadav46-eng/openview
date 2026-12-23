import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { runParameterSweep, runStrategyBacktest } from '../../shared/strategyEngine.js';
import type { OHLCVBar, StrategyRuleSpec } from '../../shared/types.js';
import { createApp } from '../app.js';
import { MemoryCacheBus } from '../cache/redisBus.js';
import { createDb, runMigrations } from '../db/client.js';
import { registerUser } from '../services/authService.js';
import { parseNaturalLanguageToRuleSpec } from '../services/strategyCompiler.js';
import { listBacktestRuns } from '../services/workspaceService.js';
import {
  MAX_SWEEP_COMBINATIONS,
  SandboxLookaheadError,
  SandboxMemoryError,
  SandboxPayloadError,
  SandboxSecurityError,
  SandboxTimeoutError,
  getActiveSandboxWorkerCount,
  runSandboxedBacktest,
  runSandboxedScript,
  runSandboxedSweep,
  terminateAllSandboxWorkers,
} from './sandboxRunner.js';

function generateSyntheticBars(count: number, startPrice = 120, drift = 0.3): OHLCVBar[] {
  const bars: OHLCVBar[] = [];
  let price = startPrice;
  const baseTime = 1_700_000_000;
  for (let i = 0; i < count; i += 1) {
    const wave = Math.sin(i * 0.35) * (startPrice * 0.015);
    const open = price;
    const close = Math.max(1, startPrice + i * drift + wave);
    const high = Math.max(open, close) + startPrice * 0.009;
    const low = Math.max(0.5, Math.min(open, close) - startPrice * 0.009);
    bars.push({
      time: baseTime + i * 86_400,
      open: Math.round(open * 100) / 100,
      high: Math.round(high * 100) / 100,
      low: Math.round(low * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 1_000_000 + (i % 9) * 125_000,
    });
    price = close;
  }
  return bars;
}

function buildValidSpec(): { description: string; spec: StrategyRuleSpec } {
  const description =
    'Buy when EMA 9 crosses above EMA 21 and RSI 14 > 45; exit when EMA 9 crosses below EMA 21; stop loss 2%, take profit 5%';
  const spec = parseNaturalLanguageToRuleSpec(description, 'AAPL', '1D');
  return { description, spec };
}

test('valid StrategyRuleSpec backtest & sweep run in isolated worker thread and match shared/strategyEngine.ts', async () => {
  const bars = generateSyntheticBars(240, 100, 0.25);
  const { description, spec } = buildValidSpec();

  const expectedReport = runStrategyBacktest(bars, spec);
  const sandboxBacktest = await runSandboxedBacktest(bars, spec, {
    descriptionForAudit: description,
  });

  assert.equal(sandboxBacktest.zeroLookaheadPassed, true);
  assert.deepEqual(sandboxBacktest.report, expectedReport);

  const expectedSweep = runParameterSweep(bars, spec, 'sharpeRatio');
  const sandboxSweep = await runSandboxedSweep(bars, spec, {
    metric: 'sharpeRatio',
    descriptionForAudit: description,
  });

  assert.equal(sandboxSweep.zeroLookaheadPassed, true);
  assert.equal(sandboxSweep.sweep.ok, true);
  assert.equal(sandboxSweep.sweep.metric, expectedSweep.metric);
  assert.deepEqual(sandboxSweep.sweep.results, expectedSweep.results);
  assert.deepEqual(sandboxSweep.sweep.best, expectedSweep.best);
  assert.equal(getActiveSandboxWorkerCount(), 0);
});

test('zero-lookahead validation rejects future-bar bias, non-monotonic bars, and future-bar custom scripts', async () => {
  const bars = generateSyntheticBars(120, 100, 0.2);
  const { spec } = buildValidSpec();

  // 1. Future-bar text description
  await assert.rejects(
    () =>
      runSandboxedBacktest(bars, spec, {
        descriptionForAudit: 'Buy when tomorrow close is higher than today close',
      }),
    (err: unknown) => {
      assert.ok(err instanceof SandboxLookaheadError);
      assert.equal(err.statusCode, 422);
      assert.ok(
        err.auditIssues?.some((i) => i.severity === 'critical' && i.code === 'LOOKAHEAD_BIAS'),
      );
      return true;
    },
  );

  // 2. Non-monotonic timestamps (time-travel lookahead)
  const unorderedBars = [...bars];
  unorderedBars[50] = { ...unorderedBars[50], time: unorderedBars[10].time };
  await assert.rejects(
    () => runSandboxedBacktest(unorderedBars, spec),
    (err: unknown) => err instanceof SandboxLookaheadError && err.statusCode === 422,
  );

  // 3. Future-bar script expression
  await assert.rejects(
    () => runSandboxedScript('bars[i + 1].close > bar.close', { bars, barIndex: 20 }),
    (err: unknown) => err instanceof SandboxLookaheadError && err.statusCode === 422,
  );
});

test('legitimate custom VM script receives strictly historical zero-lookahead slice and no host globals', async () => {
  const bars = generateSyntheticBars(80, 150, 0.4);
  const res = await runSandboxedScript(
    `({
      bullish: bar.close > prevBar.close,
      historyLen: history.length,
      lastHistoryTime: history[history.length - 1].time,
      barTime: bar.time,
      noProcess: typeof process === 'undefined',
      noRequire: typeof require === 'undefined',
      noFetch: typeof fetch === 'undefined',
      noBuffer: typeof Buffer === 'undefined',
      noGlobalThis: typeof globalThis === 'undefined',
    })`,
    { bars, barIndex: 30 },
  );

  const val = res.value as Record<string, unknown>;
  assert.equal(val.historyLen, 31, 'History must include ONLY bars [0..barIndex], never future bars');
  assert.equal(val.lastHistoryTime, bars[30].time);
  assert.equal(val.barTime, bars[30].time);
  assert.equal(val.noProcess, true);
  assert.equal(val.noRequire, true);
  assert.equal(val.noFetch, true);
  assert.equal(val.noBuffer, true);
  assert.equal(val.noGlobalThis, true);
});

test('infinite loop custom script / CPU bomb is forcefully terminated within timeout without hanging host', async () => {
  // 1. VM-level timeout terminates tight infinite loop cleanly
  const startedVm = Date.now();
  await assert.rejects(
    () =>
      runSandboxedScript('while (true) {}', {
        vmTimeoutMs: 200,
        timeoutMs: 2_000,
      }),
    (err: unknown) => {
      assert.ok(err instanceof SandboxTimeoutError, `Expected SandboxTimeoutError, got ${String(err)}`);
      assert.equal(err.statusCode, 408);
      return true;
    },
  );
  const vmElapsed = Date.now() - startedVm;
  assert.ok(vmElapsed < 2_500, `Expected fast termination, took ${vmElapsed}ms`);

  // 2. Host wall-clock timer forces worker.terminate() even when vmTimeoutMs > timeoutMs
  const startedWall = Date.now();
  await assert.rejects(
    () =>
      runSandboxedScript('let x = 0; while (true) { x += 1; }', {
        vmTimeoutMs: 10_000,
        timeoutMs: 350,
      }),
    (err: unknown) => {
      assert.ok(err instanceof SandboxTimeoutError, `Expected SandboxTimeoutError, got ${String(err)}`);
      assert.equal(err.statusCode, 408);
      return true;
    },
  );
  const wallElapsed = Date.now() - startedWall;
  assert.ok(wallElapsed < 2_500, `Wall-clock worker.terminate() took ${wallElapsed}ms`);
  assert.equal(getActiveSandboxWorkerCount(), 0);
});

test('sandbox escape probes (process.env, require, fetch, constructor chain, dynamic import) are strictly blocked', async () => {
  const bars = generateSyntheticBars(40, 100, 0.2);

  const escapeProbes: Array<{ name: string; code: string }> = [
    { name: 'process.env access', code: 'process.env.MASTER_ENCRYPTION_KEY || process.env' },
    { name: 'require("fs")', code: 'require("fs").readFileSync("/etc/passwd", "utf8")' },
    { name: 'fetch metadata SSRF', code: 'fetch("http://169.254.169.254/latest/meta-data/")' },
    {
      name: 'this.constructor.constructor escape',
      code: 'this.constructor.constructor("return process")()',
    },
    {
      name: 'object constructor.constructor escape',
      code: '({}).constructor.constructor("return process")()',
    },
    {
      name: 'arrow function constructor escape',
      code: '(() => {}).constructor("return process")()',
    },
    {
      name: 'injected bar prototype chain escape',
      code: 'bar.constructor.constructor("return process")()',
    },
    {
      name: 'injected history array constructor escape',
      code: 'history.constructor.constructor("return process")()',
    },
    {
      name: 'dynamic import("node:fs")',
      code: 'import("node:fs")',
    },
    {
      name: 'Buffer allocation / access',
      code: 'Buffer.from("secret").toString("hex")',
    },
  ];

  for (const probe of escapeProbes) {
    await assert.rejects(
      () =>
        runSandboxedScript(probe.code, {
          bars,
          barIndex: 20,
          vmTimeoutMs: 500,
          timeoutMs: 3_000,
        }),
      (err: unknown) => {
        assert.ok(
          err instanceof SandboxSecurityError,
          `Probe "${probe.name}" should fail with SandboxSecurityError, got ${
            err instanceof Error ? `${err.name}: ${err.message}` : String(err)
          }`,
        );
        return true;
      },
      `Escape probe "${probe.name}" MUST be blocked`,
    );
  }
});

test('memory-allocation bomb is bounded and terminated cleanly without crashing host process', async () => {
  const memoryBomb = `
    const sink = [];
    while (true) {
      sink.push(new Array(200000).fill('TV_ULTRA_MEM_BOMB_PAYLOAD'));
    }
  `;

  await assert.rejects(
    () =>
      runSandboxedScript(memoryBomb, {
        resourceLimits: {
          maxOldGenerationSizeMb: 48,
          maxYoungGenerationSizeMb: 16,
          codeRangeSizeMb: 16,
        },
        vmTimeoutMs: 8_000,
        timeoutMs: 8_000,
      }),
    (err: unknown) => {
      assert.ok(
        err instanceof SandboxMemoryError,
        `Expected SandboxMemoryError, got ${
          err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        }`,
      );
      assert.equal(err.statusCode, 422);
      return true;
    },
  );

  // Confirm host process & worker pool remain completely healthy after the OOM worker termination
  const sanity = await runSandboxedScript('2 + 2');
  assert.equal(sanity.value, 4);
  assert.equal(getActiveSandboxWorkerCount(), 0);
});

test('payload caps reject oversized bar arrays and sweeps exceeding 250 combinations', async () => {
  const bars = generateSyntheticBars(50, 100, 0.2);
  const { spec } = buildValidSpec();

  await assert.rejects(
    () => runSandboxedBacktest(bars, spec, { maxBars: 25 }),
    (err: unknown) => err instanceof SandboxPayloadError && err.statusCode === 422,
  );

  const twenty = Array.from({ length: 20 }, (_, i) => i + 1); // 20 x 20 = 400 > 250
  await assert.rejects(
    () =>
      runSandboxedSweep(bars, spec, {
        stopLossCandidates: twenty,
        takeProfitCandidates: twenty,
      }),
    (err: unknown) => {
      assert.ok(err instanceof SandboxPayloadError);
      assert.equal(err.statusCode, 422);
      assert.ok(err.message.includes(String(MAX_SWEEP_COMBINATIONS)));
      return true;
    },
  );
});

test('HTTP routes /api/strategy/backtest & /api/strategy/sweep execute in sandbox, return 422 on lookahead, and persist to backtest_runs', async () => {
  const dbHandle = createDb({ memory: true });
  await runMigrations(dbHandle);
  const cacheBus = new MemoryCacheBus();

  const app = createApp({
    dbHandle,
    cacheBus,
    isProduction: false,
    enableLogging: false,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const auth = await registerUser(
      {
        email: 'sandbox-tester@tv-ultra.test',
        password: 'SandboxPassword123!',
        displayName: 'Sandbox Tester',
      },
      dbHandle.db,
    );
    const cookieHeader = `tv_ultra_session=${auth.sessionToken}`;
    const bars = generateSyntheticBars(180, 140, 0.35);
    const { description, spec } = buildValidSpec();

    // 1. Valid backtest -> 200 + persisted in PostgreSQL backtest_runs
    const btRes = await fetch(`${baseUrl}/api/strategy/backtest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        spec,
        approved: true,
        symbol: 'AAPL',
        timeframe: '1D',
        bars,
        descriptionForAudit: description,
      }),
    });

    assert.equal(btRes.status, 200);
    const btJson = (await btRes.json()) as {
      ok: boolean;
      report: { barCount: number; symbol: string; sharpeRatio: number };
      runId: string;
      zeroLookaheadPassed: boolean;
    };
    assert.equal(btJson.ok, true);
    assert.equal(btJson.zeroLookaheadPassed, true);
    assert.equal(btJson.report.barCount, 180);
    assert.ok(typeof btJson.runId === 'string' && btJson.runId.length > 0);

    const persistedRuns = await listBacktestRuns(auth.user.id, 10, dbHandle.db);
    assert.equal(persistedRuns.length, 1);
    assert.equal(persistedRuns[0].id, btJson.runId);
    assert.equal(persistedRuns[0].symbol, 'AAPL');
    assert.equal(persistedRuns[0].timeframe, '1D');
    assert.equal(persistedRuns[0].zeroLookaheadPassed, true);

    // 2. Lookahead-biased strategy -> HTTP 422, not persisted
    const badRes = await fetch(`${baseUrl}/api/strategy/backtest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        spec,
        approved: true,
        symbol: 'AAPL',
        timeframe: '1D',
        bars,
        descriptionForAudit: 'Buy whenever tomorrow high exceeds today close',
      }),
    });
    assert.equal(badRes.status, 422);
    const badJson = (await badRes.json()) as { ok: boolean; auditIssues?: Array<{ code: string }> };
    assert.equal(badJson.ok, false);
    assert.ok(badJson.auditIssues?.some((i) => i.code === 'LOOKAHEAD_BIAS'));

    const persistedAfterBad = await listBacktestRuns(auth.user.id, 10, dbHandle.db);
    assert.equal(persistedAfterBad.length, 1, 'Rejected backtest must NOT be persisted');

    // 3. Valid sweep -> 200 matching StrategySweepResponse
    const sweepRes = await fetch(`${baseUrl}/api/strategy/sweep`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        spec,
        metric: 'sharpeRatio',
        symbol: 'AAPL',
        timeframe: '1D',
        bars,
      }),
    });
    assert.equal(sweepRes.status, 200);
    const sweepJson = (await sweepRes.json()) as {
      ok: boolean;
      metric: string;
      results: unknown[];
      best?: unknown;
    };
    assert.equal(sweepJson.ok, true);
    assert.equal(sweepJson.metric, 'sharpeRatio');
    assert.ok(Array.isArray(sweepJson.results) && sweepJson.results.length > 0);
    assert.ok(sweepJson.best !== undefined);
  } finally {
    await terminateAllSandboxWorkers();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cacheBus.close();
    await dbHandle.close();
  }
});
