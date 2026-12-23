import { Router } from 'express';
import { z } from 'zod';
import type {
  MasterPromptRequest,
  OHLCVBar,
  PaperFirewallConfig,
  PaperManualOrderRequest,
  StrategyBacktestRequest,
  StrategyExplainRequest,
  StrategyRefineRequest,
  StrategyRuleSpec,
  StrategySweepRequest,
  Timeframe,
} from '../../shared/types.js';
import {
  SandboxError,
  runSandboxedBacktest,
  runSandboxedSweep,
  type SweepMetric,
} from '../sandbox/sandboxRunner.js';
import type { CacheBus } from '../cache/redisBus.js';
import {
  getRequestDb,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import {
  WorkspaceNotFoundError,
  recordBacktestRun,
} from '../services/workspaceService.js';
import { runWithUserConnectionsContext } from '../services/connectionsStore.js';
import {
  MAX_ULTRA_BARS,
  getOHLCVBars,
  getUltraOHLCVBars,
  isValidTimeframe,
} from '../services/marketData.js';
import {
  closePaperPositionForUser,
  deletePaperBotForUser,
  deployPaperBotForUser,
  evaluatePaperBotsForSymbolForUser,
  executeManualPaperTradeForUser,
  getPaperAccountStateForUser,
  placeManualPaperOrderForUser,
  resetPaperAccountForUser,
  togglePaperBotStatusForUser,
  triggerPaperKillSwitchForUser,
  updatePaperFirewallForUser,
  updatePaperPositionBracketsForUser,
  type PaperTradingContext,
} from '../services/paperTrader.js';
import { runWithUserProviderContext } from '../services/providerRegistry.js';
import {
  auditStrategyDescriptionAndSpec,
  explainStrategyDecision,
  generateMasterPromptDraft,
  reconcileMasterPromptEditsToSpec,
  refineMasterPromptDraft,
} from '../services/strategyCompiler.js';

export const strategyRouter = Router();

// All strategy & paper-trading routes require an authenticated session
strategyRouter.use(requireAuth);

const masterPromptBodySchema = z
  .object({
    description: z.string().trim().min(1),
    symbol: z.string().max(32).optional(),
    timeframe: z.string().max(16).optional(),
    provider: z.string().max(64).optional(),
    model: z.string().max(120).optional(),
    applyStrictFixes: z.boolean().optional(),
    requireAi: z.boolean().optional(),
  })
  .passthrough();

const refineBodySchema = z
  .object({
    draft: z
      .object({
        compiledSpec: z.record(z.string(), z.unknown()),
      })
      .passthrough(),
    editedMasterPrompt: z.string().max(40_000).optional(),
    userFollowup: z.string().max(10_000).optional(),
    provider: z.string().max(64).optional(),
    model: z.string().max(120).optional(),
  })
  .passthrough();

const backtestBodySchema = z
  .object({
    spec: z.record(z.string(), z.unknown()),
    masterPrompt: z.string().max(40_000).optional(),
    approved: z.boolean(),
    symbol: z.string().max(32).optional(),
    timeframe: z.string().max(16).optional(),
    bars: z.array(z.unknown()).max(MAX_ULTRA_BARS).optional(),
    historyLimit: z.number().int().min(10).max(MAX_ULTRA_BARS).optional(),
    fromTime: z.number().finite().optional(),
    toTime: z.number().finite().optional(),
    descriptionForAudit: z.string().max(20_000).optional(),
    strategyScriptId: z.string().trim().min(1).max(128).optional(),
    customExpression: z.string().max(32_768).optional(),
  })
  .passthrough();

const sweepBodySchema = z
  .object({
    spec: z.record(z.string(), z.unknown()),
    symbol: z.string().max(32).optional(),
    timeframe: z.string().max(16).optional(),
    bars: z.array(z.unknown()).max(MAX_ULTRA_BARS).optional(),
    metric: z
      .enum(['sharpeRatio', 'netProfitPercent', 'profitFactor', 'maxDrawdownPercent'])
      .optional(),
    descriptionForAudit: z.string().max(20_000).optional(),
    stopLossCandidates: z.array(z.number().finite().positive()).max(50).optional(),
    takeProfitCandidates: z.array(z.number().finite().positive()).max(50).optional(),
  })
  .passthrough();

const explainBodySchema = z
  .object({
    spec: z
      .object({
        symbol: z.string().max(32),
        timeframe: z.string().max(16),
      })
      .passthrough(),
    question: z.string().trim().min(1).max(8000),
    bars: z.array(z.unknown()).max(MAX_ULTRA_BARS).optional(),
  })
  .passthrough();

const deployBotSchema = z
  .object({
    name: z.string().max(120).optional(),
    symbol: z.string().trim().min(1).max(32),
    timeframe: z.string().max(16),
    spec: z.record(z.string(), z.unknown()),
    approvedMasterPrompt: z.string().max(40_000),
  })
  .passthrough();

const evaluatePaperSchema = z.object({
  symbol: z.string().trim().min(1).max(32),
  timeframe: z.string().max(16).optional(),
  bars: z.array(z.unknown()).max(MAX_ULTRA_BARS).optional(),
  livePrice: z.number().finite().positive().optional(),
});

const killSwitchSchema = z
  .object({
    reason: z.string().max(500).optional(),
    latestPrices: z.record(z.string(), z.number().finite().positive()).optional(),
  })
  .optional();

const resetPaperSchema = z
  .object({
    initialCash: z.number().finite().positive().max(100_000_000).optional(),
  })
  .optional();

const manualTradeSchema = z.object({
  symbol: z.string().trim().min(1).max(32),
  side: z.enum(['long', 'short']),
  notionalUsd: z.number().finite().positive().optional(),
  quantity: z.number().finite().positive().optional(),
  livePrice: z.number().finite().positive(),
  reason: z.string().max(500).optional(),
});

const manualOrderSchema = z
  .object({
    symbol: z.string().trim().min(1).max(32),
    side: z.enum(['long', 'short']),
  })
  .passthrough();

const closePositionSchema = z.object({
  botId: z.string().max(128).optional(),
  symbol: z.string().trim().min(1).max(32),
  exitPrice: z.number().finite().positive().optional(),
});

const updateBracketsSchema = z.object({
  botId: z.string().trim().min(1).max(128),
  symbol: z.string().trim().min(1).max(32),
  stopLossPrice: z.number().finite().positive().optional(),
  takeProfitPrice: z.number().finite().positive().optional(),
});

const firewallSchema = z
  .object({
    maxPositionPct: z.number().finite().min(1).max(100).optional(),
    maxDailyDrawdownPct: z.number().finite().min(0.5).max(100).optional(),
    maxOpenPositions: z.number().int().min(1).max(100).optional(),
    allowShorting: z.boolean().optional(),
  })
  .passthrough()
  .optional();

async function resolveBars(
  symbol: string,
  timeframe: Timeframe,
  supplied?: OHLCVBar[],
  deepOpts?: { historyLimit?: number; fromTime?: number; toTime?: number },
): Promise<OHLCVBar[]> {
  if (
    !deepOpts?.historyLimit &&
    deepOpts?.fromTime === undefined &&
    deepOpts?.toTime === undefined &&
    Array.isArray(supplied) &&
    supplied.length >= 10
  ) {
    return supplied;
  }
  const tf: Timeframe = isValidTimeframe(timeframe) ? timeframe : '1D';
  const sym = symbol.trim().toUpperCase() || 'AAPL';

  if (deepOpts?.historyLimit || deepOpts?.fromTime !== undefined || deepOpts?.toTime !== undefined) {
    const targetLimit = Math.min(MAX_ULTRA_BARS, Math.max(100, deepOpts.historyLimit ?? 5000));
    const ultra = await getUltraOHLCVBars({
      symbol: sym,
      timeframe: tf,
      limit: targetLimit,
      fromTime: deepOpts.fromTime,
      toTime: deepOpts.toTime,
    });
    if (ultra.bars.length >= 10) return ultra.bars;
  }

  if (Array.isArray(supplied) && supplied.length >= 10) return supplied;

  const res = await getOHLCVBars({ symbol: sym, timeframe: tf, limit: 300 });
  return res.bars;
}

strategyRouter.post('/strategy/master-prompt', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = masterPromptBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        message: 'Please describe your strategy in plain English before generating a Master Prompt.',
      });
      return;
    }

    const userId = req.auth!.user.id;
    const db = getRequestDb(req);
    const result = await runWithUserConnectionsContext(
      userId,
      () =>
        runWithUserProviderContext(
          userId,
          () => generateMasterPromptDraft(parsed.data as unknown as MasterPromptRequest),
          db,
        ),
      db,
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/strategy/refine', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = refineBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'Existing MasterPromptDraft is required.' });
      return;
    }

    const userId = req.auth!.user.id;
    const db = getRequestDb(req);
    const result = await runWithUserConnectionsContext(
      userId,
      () =>
        runWithUserProviderContext(
          userId,
          () => refineMasterPromptDraft(parsed.data as unknown as StrategyRefineRequest),
          db,
        ),
      db,
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
});

function handleSandboxRouteError(
  err: unknown,
  res: import('express').Response,
  next: import('express').NextFunction,
): void {
  if (err instanceof SandboxError) {
    res.status(err.statusCode).json({
      ok: false,
      code: err.code,
      ...(err.auditIssues ? { auditIssues: err.auditIssues } : {}),
      message: err.message,
    });
    return;
  }
  if (err instanceof WorkspaceNotFoundError) {
    res.status(err.statusCode).json({
      ok: false,
      code: err.code,
      message: err.message,
    });
    return;
  }
  next(err);
}

strategyRouter.post('/strategy/backtest', async (req: AuthenticatedRequest, res, next) => {
  try {
    const raw = req.body as StrategyBacktestRequest | undefined;
    if (!raw || typeof raw !== 'object' || !raw.spec) {
      res.status(400).json({ ok: false, message: 'Compiled StrategyRuleSpec is required.' });
      return;
    }
    if (!raw.approved) {
      res.status(400).json({
        ok: false,
        message: 'Master Prompt confirmation is required before running the backtest.',
      });
      return;
    }
    const parsed = backtestBodySchema.safeParse(raw);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        message: parsed.error.issues[0]?.message || 'Invalid backtest payload.',
      });
      return;
    }

    const body = parsed.data as unknown as StrategyBacktestRequest & {
      strategyScriptId?: string;
      customExpression?: string;
    };
    const reconciledSpec = body.masterPrompt
      ? reconcileMasterPromptEditsToSpec(body.masterPrompt, body.spec)
      : body.spec;
    const descriptionForAudit =
      body.descriptionForAudit ?? body.masterPrompt ?? reconciledSpec.summary ?? '';
    const issues = auditStrategyDescriptionAndSpec(descriptionForAudit, reconciledSpec);
    const critical = issues.filter((i) => i.severity === 'critical');
    if (critical.length > 0) {
      res.status(422).json({
        ok: false,
        code: critical[0]?.code ?? 'ZERO_LOOKAHEAD_VIOLATION',
        auditIssues: issues,
        message: `Strict Rule Audit blocked execution: ${critical.map((c) => c.explanation).join(' | ')}`,
      });
      return;
    }

    const symbol = (body.symbol ?? reconciledSpec.symbol ?? 'AAPL').trim().toUpperCase();
    const timeframe = (body.timeframe ?? reconciledSpec.timeframe ?? '1D') as Timeframe;
    const bars = await resolveBars(symbol, timeframe, body.bars, {
      historyLimit: body.historyLimit,
      fromTime: body.fromTime,
      toTime: body.toTime,
    });

    const sandboxResult = await runSandboxedBacktest(
      bars,
      {
        ...reconciledSpec,
        symbol,
        timeframe,
      },
      {
        descriptionForAudit,
        customExpression: body.customExpression,
      },
    );

    const report = sandboxResult.report;
    if (report.equityCurve.length > 1600) {
      const stride = Math.ceil(report.equityCurve.length / 1400);
      report.equityCurve = report.equityCurve.filter(
        (_pt, idx) => idx === 0 || idx === report.equityCurve.length - 1 || idx % stride === 0,
      );
    }

    // Persist completed zero-lookahead backtest run into PostgreSQL `backtest_runs`
    const db = getRequestDb(req);
    const persistedRun = await recordBacktestRun(
      req.auth!.user.id,
      {
        strategyId: body.strategyScriptId ?? null,
        symbol,
        timeframe,
        params: {
          strategyId: report.strategyId,
          strategyName: report.strategyName,
          direction: report.spec.direction,
          risk: report.spec.risk,
          execution: report.spec.execution,
          barCount: report.barCount,
          startTime: report.startTime,
          endTime: report.endTime,
        },
        metrics: {
          initialCapital: report.initialCapital,
          finalEquity: report.finalEquity,
          netProfit: report.all.netProfit,
          netProfitPercent: report.all.netProfitPercent,
          profitFactor: report.all.profitFactor,
          totalTrades: report.all.totalTrades,
          percentProfitable: report.all.percentProfitable,
          sharpeRatio: report.sharpeRatio,
          sortinoRatio: report.sortinoRatio,
          calmarRatio: report.calmarRatio,
          maxDrawdown: report.maxDrawdown,
          maxDrawdownPercent: report.maxDrawdownPercent,
          buyHoldReturnPercent: report.buyHoldReturnPercent,
          strategyOutperformancePercent: report.strategyOutperformancePercent,
          scorecard: report.scorecard ?? null,
        },
        trades: report.trades.slice(0, 500),
        equityCurve: report.equityCurve,
        zeroLookaheadPassed: sandboxResult.zeroLookaheadPassed,
      },
      db,
    );

    res.json({
      ok: true,
      report,
      auditIssues: issues,
      runId: persistedRun.id,
      zeroLookaheadPassed: sandboxResult.zeroLookaheadPassed,
    });
  } catch (err) {
    handleSandboxRouteError(err, res, next);
  }
});

strategyRouter.post('/strategy/sweep', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = sweepBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'StrategyRuleSpec is required for sweep.' });
      return;
    }
    const body = parsed.data as unknown as StrategySweepRequest & {
      descriptionForAudit?: string;
      stopLossCandidates?: number[];
      takeProfitCandidates?: number[];
    };
    const symbol = (body.symbol ?? body.spec.symbol ?? 'AAPL').trim().toUpperCase();
    const timeframe = (body.timeframe ?? body.spec.timeframe ?? '1D') as Timeframe;
    const bars = await resolveBars(symbol, timeframe, body.bars);

    const { sweep } = await runSandboxedSweep(
      bars,
      {
        ...body.spec,
        symbol,
        timeframe,
      },
      {
        metric: (body.metric ?? 'sharpeRatio') as SweepMetric,
        descriptionForAudit: body.descriptionForAudit ?? body.spec.summary ?? '',
        stopLossCandidates: body.stopLossCandidates,
        takeProfitCandidates: body.takeProfitCandidates,
      },
    );
    res.json(sweep);
  } catch (err) {
    handleSandboxRouteError(err, res, next);
  }
});

strategyRouter.post('/strategy/explain', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = explainBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        message: 'StrategyRuleSpec and a question are required.',
      });
      return;
    }
    const body = parsed.data as unknown as StrategyExplainRequest;
    const bars = await resolveBars(body.spec.symbol, body.spec.timeframe, body.bars);
    const userId = req.auth!.user.id;
    const db = getRequestDb(req);
    const explained = await runWithUserConnectionsContext(
      userId,
      () =>
        runWithUserProviderContext(
          userId,
          () => explainStrategyDecision(body, bars),
          db,
        ),
      db,
    );
    res.json(explained);
  } catch (err) {
    next(err);
  }
});

function paperCtx(req: AuthenticatedRequest): PaperTradingContext {
  const cacheBus = req.app?.locals?.cacheBus as CacheBus | undefined;
  return {
    userId: req.auth!.user.id,
    db: getRequestDb(req),
    ...(cacheBus ? { cacheBus } : {}),
  };
}

// Paper Trading Engine Routes (all protected by requireAuth, persisted in PostgreSQL per user)
strategyRouter.get('/paper/state', async (req: AuthenticatedRequest, res, next) => {
  try {
    const state = await getPaperAccountStateForUser(req.auth!.user.id, paperCtx(req));
    res.json({ ok: true, state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/bots', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = deployBotSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'Strategy spec is required.' });
      return;
    }
    const body = parsed.data as unknown as {
      name?: string;
      symbol: string;
      timeframe: Timeframe;
      spec: StrategyRuleSpec;
      approvedMasterPrompt: string;
    };
    const result = await deployPaperBotForUser(req.auth!.user.id, body, paperCtx(req));
    if (!result.ok) {
      res.status(400).json({ ok: false, message: result.error, state: result.state });
      return;
    }
    res.json({ ok: true, bot: result.bot, state: result.state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/bots/:id/toggle', async (req: AuthenticatedRequest, res, next) => {
  try {
    const result = await togglePaperBotStatusForUser(
      req.auth!.user.id,
      req.params.id,
      paperCtx(req),
    );
    if (!result.ok) {
      res.status(400).json({ ok: false, message: result.error, state: result.state });
      return;
    }
    res.json({ ok: true, state: result.state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.delete('/paper/bots/:id', async (req: AuthenticatedRequest, res, next) => {
  try {
    const state = await deletePaperBotForUser(req.auth!.user.id, req.params.id, paperCtx(req));
    res.json({ ok: true, state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/evaluate', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = evaluatePaperSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'symbol is required.' });
      return;
    }
    const tf: Timeframe =
      parsed.data.timeframe && isValidTimeframe(parsed.data.timeframe)
        ? parsed.data.timeframe
        : '1D';
    const bars = await resolveBars(
      parsed.data.symbol,
      tf,
      parsed.data.bars as OHLCVBar[] | undefined,
    );
    const state = await evaluatePaperBotsForSymbolForUser(
      req.auth!.user.id,
      {
        symbol: parsed.data.symbol,
        timeframe: tf,
        bars,
        livePrice: parsed.data.livePrice,
      },
      paperCtx(req),
    );
    res.json({ ok: true, state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/kill-switch', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = killSwitchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'Invalid kill-switch request.' });
      return;
    }
    const state = await triggerPaperKillSwitchForUser(
      req.auth!.user.id,
      parsed.data?.reason,
      parsed.data?.latestPrices,
      paperCtx(req),
    );
    res.json({ ok: true, state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/reset', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = resetPaperSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'Invalid reset request.' });
      return;
    }
    const state = await resetPaperAccountForUser(
      req.auth!.user.id,
      parsed.data?.initialCash,
      paperCtx(req),
    );
    res.json({ ok: true, state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/manual-trade', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = manualTradeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'symbol and side (long|short) are required.' });
      return;
    }
    const result = await executeManualPaperTradeForUser(
      req.auth!.user.id,
      parsed.data,
      paperCtx(req),
    );
    if (!result.ok) {
      res.status(400).json({ ok: false, message: result.error, state: result.state });
      return;
    }
    res.json({ ok: true, state: result.state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/order', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = manualOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'symbol and side (long|short) are required.' });
      return;
    }
    const result = await placeManualPaperOrderForUser(
      req.auth!.user.id,
      parsed.data as unknown as PaperManualOrderRequest,
      paperCtx(req),
    );
    if (!result.ok) {
      res.status(400).json({ ok: false, message: result.error, state: result.state });
      return;
    }
    res.json({ ok: true, state: result.state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/positions/close', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = closePositionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'symbol is required.' });
      return;
    }
    const result = await closePaperPositionForUser(
      req.auth!.user.id,
      parsed.data.botId || '*',
      parsed.data.symbol,
      parsed.data.exitPrice,
      paperCtx(req),
    );
    if (!result.ok) {
      res.status(400).json({ ok: false, message: result.error, state: result.state });
      return;
    }
    res.json({ ok: true, state: result.state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/positions/brackets', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = updateBracketsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'botId and symbol are required.' });
      return;
    }
    const result = await updatePaperPositionBracketsForUser(
      req.auth!.user.id,
      parsed.data.botId,
      parsed.data.symbol,
      parsed.data.stopLossPrice,
      parsed.data.takeProfitPrice,
      paperCtx(req),
    );
    if (!result.ok) {
      res.status(400).json({ ok: false, message: result.error, state: result.state });
      return;
    }
    res.json({ ok: true, state: result.state });
  } catch (err) {
    next(err);
  }
});

strategyRouter.post('/paper/firewall', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = firewallSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, message: 'Invalid firewall configuration.' });
      return;
    }
    const state = await updatePaperFirewallForUser(
      req.auth!.user.id,
      (parsed.data ?? {}) as Partial<PaperFirewallConfig> & {
        maxPositionPct?: number;
        maxDailyDrawdownPct?: number;
        maxLeverage?: number;
      },
      paperCtx(req),
    );
    res.json({ ok: true, state });
  } catch (err) {
    next(err);
  }
});
