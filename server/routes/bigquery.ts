import { Router } from 'express';
import { z } from 'zod';
import type { BigQueryExecuteRequest } from '../../shared/types.js';
import {
  getRequestDb,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import {
  executeBigQuerySandbox,
  getBigQueryPresets,
  validateBigQueryAISql,
} from '../services/bigquerySandbox.js';
import { getRawConnectionsConfigForUser } from '../services/connectionsStore.js';
import { getOHLCVBars, isValidTimeframe } from '../services/marketData.js';

const presetsQuerySchema = z.object({
  symbol: z.string().trim().max(32).optional(),
});

const dryRunBodySchema = z.object({
  sql: z.string().max(40_000),
  symbol: z.string().max(32).optional(),
});

const executeBodySchema = z
  .object({
    sql: z.string().max(40_000),
    symbol: z.string().max(32).optional(),
    timeframe: z.string().max(16).optional(),
    bars: z.array(z.unknown()).max(5000).optional(),
    presetType: z.string().max(64).optional(),
    params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  })
  .passthrough();

export const bigqueryRouter = Router();

// All BigQuery routes require an authenticated session
bigqueryRouter.use(requireAuth);

bigqueryRouter.get('/bigquery/presets', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsedQuery = presetsQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        ok: false,
        error: 'VALIDATION_ERROR',
        message: 'Invalid symbol parameter.',
      });
      return;
    }

    const symbol = parsedQuery.data.symbol || 'AAPL';
    const { bigquery } = await getRawConnectionsConfigForUser(
      req.auth!.user.id,
      getRequestDb(req),
    );
    res.json({ presets: getBigQueryPresets(symbol, bigquery) });
  } catch (err) {
    next(err);
  }
});

bigqueryRouter.post('/bigquery/test', (_req: AuthenticatedRequest, res) => {
  res.json({
    ok: true,
    mode: 'sandbox',
    message: 'Quant SQL Analytics Sandbox (AI.FORECAST & AI.DETECT_ANOMALIES) is active.',
  });
});

bigqueryRouter.post('/bigquery/dry-run', (req: AuthenticatedRequest, res) => {
  const parsed = dryRunBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      ok: false,
      mode: 'sandbox',
      valid: false,
      estimatedBytes: 0,
      error: 'SQL query is required.',
    });
    return;
  }
  const validation = validateBigQueryAISql(parsed.data.sql);
  res.json({
    ok: validation.valid,
    mode: 'sandbox',
    valid: validation.valid,
    estimatedBytes: validation.valid ? 1_048_576 : 0,
    queryType: validation.queryType,
    error: validation.error,
  });
});

bigqueryRouter.post('/bigquery/execute', async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = executeBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        executionMode: 'sandbox',
        jobId: 'bq_invalid_req',
        estimatedBytes: 0,
        durationMs: 0,
        queryType: 'CUSTOM',
        columns: [],
        rows: [],
        error: 'SQL query is required.',
      });
      return;
    }
    const body = parsed.data as unknown as BigQueryExecuteRequest;
    const sym = (body.symbol || 'AAPL').trim().toUpperCase();
    const tf = isValidTimeframe(body.timeframe) ? body.timeframe : '1D';
    const data = await getOHLCVBars({ symbol: sym, timeframe: tf, limit: 300 });
    const result = executeBigQuerySandbox({ ...body, symbol: sym, timeframe: tf }, data.bars);
    res.json(result);
  } catch (err) {
    next(err);
  }
});
