import { Router } from 'express';
import { z } from 'zod';
import type { ConnectionsUpdateRequest } from '../../shared/types.js';
import {
  getRequestDb,
  requireAuth,
  type AuthenticatedRequest,
} from '../middleware/auth.js';
import { SsrfBlockedError, type DnsLookupFn } from '../security/ssrf.js';
import {
  ConnectionConfigError,
  getMaskedConnectionsConfigForUser,
  updateConnectionsConfigForUser,
} from '../services/connectionsStore.js';
import {
  deleteUserSecretById,
  listUserSecrets,
  SecretsStoreError,
  upsertUserSecret,
} from '../services/secretsStore.js';

const secretCategorySchema = z.enum(['ai', 'market_data', 'broker', 'webhook']);

const listSecretsQuerySchema = z.object({
  category: secretCategorySchema.optional(),
});

const upsertSecretBodySchema = z.object({
  providerId: z
    .string()
    .trim()
    .min(1, 'providerId is required.')
    .max(64)
    .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, 'Invalid providerId format.'),
  category: secretCategorySchema,
  label: z.string().trim().min(1).max(64).optional(),
  apiKey: z.string().max(4096).optional(),
  apiSecret: z.string().max(4096).optional(),
  baseUrl: z.string().max(2048).optional(),
  model: z.string().max(120).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

const deleteSecretParamsSchema = z.object({
  id: z.string().trim().min(1).max(128),
});

const connectionsUpdateSchema = z
  .object({
    deepseek: z
      .object({
        enabled: z.boolean().optional(),
        apiKey: z.string().max(4096).optional(),
        baseUrl: z.string().max(2048).optional(),
        model: z.string().max(120).optional(),
      })
      .optional(),
    opencode: z
      .object({
        enabled: z.boolean().optional(),
        serverUrl: z.string().max(2048).optional(),
        authMode: z.enum(['none', 'basic', 'bearer']).optional(),
        username: z.string().max(120).optional(),
        secret: z.string().max(4096).optional(),
        providerId: z.string().max(120).optional(),
        modelId: z.string().max(120).optional(),
        timeoutMs: z.number().finite().min(200).max(120_000).optional(),
      })
      .optional(),
    byok: z
      .object({
        enabled: z.boolean().optional(),
        providerName: z.string().max(120).optional(),
        baseUrl: z.string().max(2048).optional(),
        apiKey: z.string().max(4096).optional(),
        model: z.string().max(120).optional(),
      })
      .optional(),
    gemini: z
      .object({
        enabled: z.boolean().optional(),
        authMode: z.enum(['apiKey', 'envKey', 'vertexai']).optional(),
        apiKey: z.string().max(4096).optional(),
        baseUrl: z.string().max(2048).optional(),
        apiVersion: z.enum(['v1beta', 'v1']).optional(),
        model: z
          .enum([
            'gemini-4-hydrogen',
            'gemini-4-neon',
            'gemini-4-carbon',
            'gemini-4-argon',
            'gemini-3.1-flash-lite',
          ])
          .optional(),
        vertexProject: z.string().max(256).optional(),
        vertexLocation: z.string().max(128).optional(),
      })
      .optional(),
    bigquery: z
      .object({
        mode: z.enum(['sandbox', 'live']).optional(),
        projectId: z.string().max(256).optional(),
        datasetId: z.string().max(256).optional(),
        tableId: z.string().max(256).optional(),
        location: z.string().max(64).optional(),
        authMethod: z
          .enum(['adc', 'serviceAccountPath', 'serviceAccountJson', 'serviceAccount'])
          .optional(),
        credentialsPath: z.string().max(512).optional(),
        credentialsJson: z.string().max(65_536).optional(),
        connectionId: z.string().max(256).optional(),
        maxBytesBilled: z.number().finite().positive().optional(),
      })
      .optional(),
  })
  .strict();

function getRequestDnsLookup(req: AuthenticatedRequest): DnsLookupFn | undefined {
  return req.app?.locals?.dnsLookup as DnsLookupFn | undefined;
}

function formatZodMessage(err: z.ZodError): string {
  const issue = err.issues[0];
  if (!issue) return 'Invalid request payload.';
  const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return `${path}${issue.message}`;
}

export const connectionsRouter = Router();

connectionsRouter.get('/connections', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const masked = await getMaskedConnectionsConfigForUser(
      req.auth!.user.id,
      getRequestDb(req),
    );
    res.json(masked);
  } catch (err) {
    next(err);
  }
});

connectionsRouter.post('/connections', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = connectionsUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        error: 'BAD_REQUEST',
        message: formatZodMessage(parsed.error),
      });
      return;
    }

    const updated = await updateConnectionsConfigForUser(
      req.auth!.user.id,
      parsed.data as ConnectionsUpdateRequest,
      {
        db: getRequestDb(req),
        dnsLookup: getRequestDnsLookup(req),
      },
    );
    res.json(updated);
  } catch (err) {
    if (err instanceof ConnectionConfigError || err instanceof SsrfBlockedError || err instanceof SecretsStoreError) {
      res.status(err.statusCode).json({
        ok: false,
        code: err.code,
        error: err.code,
        message: err.message,
      });
      return;
    }
    next(err);
  }
});

connectionsRouter.get('/secrets', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsedQuery = listSecretsQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      res.status(400).json({
        ok: false,
        error: 'VALIDATION_ERROR',
        message: formatZodMessage(parsedQuery.error),
      });
      return;
    }

    const secrets = await listUserSecrets(req.auth!.user.id, {
      category: parsedQuery.data.category,
      db: getRequestDb(req),
    });
    res.json({ ok: true, secrets });
  } catch (err) {
    next(err);
  }
});

connectionsRouter.put('/secrets', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = upsertSecretBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: 'VALIDATION_ERROR',
        message: formatZodMessage(parsed.error),
      });
      return;
    }

    const secret = await upsertUserSecret(req.auth!.user.id, parsed.data, {
      db: getRequestDb(req),
      dnsLookup: getRequestDnsLookup(req),
    });
    res.json({ ok: true, secret });
  } catch (err) {
    if (err instanceof SsrfBlockedError || err instanceof SecretsStoreError) {
      res.status(err.statusCode).json({
        ok: false,
        code: err.code,
        error: err.code,
        message: err.message,
      });
      return;
    }
    next(err);
  }
});

connectionsRouter.delete('/secrets/:id', requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = deleteSecretParamsSchema.safeParse(req.params);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: 'VALIDATION_ERROR',
        message: 'Valid secret id is required.',
      });
      return;
    }

    const deleted = await deleteUserSecretById(
      req.auth!.user.id,
      parsed.data.id,
      getRequestDb(req),
    );
    if (!deleted) {
      res.status(404).json({
        ok: false,
        error: 'NOT_FOUND',
        message: 'Secret configuration not found.',
      });
      return;
    }

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
