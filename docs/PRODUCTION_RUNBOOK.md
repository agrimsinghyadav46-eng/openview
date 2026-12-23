# TV Ultra Production Runbook

## Deploy
- CI: `.github/workflows/ci.yml`. Service: `deploy/cloudrun-service.yaml` (`gcloud run services replace`).
- Image: `Dockerfile` (listens on `PORT`, default 8080 in the image; runs as user `node`).
- Secrets live in Secret Manager only: `DATABASE_URL`, `REDIS_URL`, `MASTER_ENCRYPTION_KEY`, `METRICS_TOKEN`, plus any provider keys.

## Environment variables (all read in code; see `.env.example`)
| Variable | Use |
|---|---|
| `NODE_ENV` | `production` makes `MASTER_ENCRYPTION_KEY` mandatory |
| `PORT`, `APP_URL`, `CORS_ORIGIN`, `CORS_ORIGINS`, `LOG_LEVEL` | Server address, allowed origins, log level |
| `DATABASE_URL` | PostgreSQL URL. Unset means local PGlite |
| `PGLITE_MEMORY`, `PGLITE_DATA_DIR` | PGlite mode and folder (dev and test only) |
| `REDIS_URL` | Redis cache and bus. Unset means in-process fallback |
| `MASTER_ENCRYPTION_KEY` | 32+ byte secret (64 hex chars) |
| `MASTER_ENCRYPTION_KEY_V<n>`, `ACTIVE_KEY_VERSION` | Versioned keys for rotation |
| `SESSION_COOKIE_NAME`, `SESSION_TTL_DAYS`, `SESSION_ABSOLUTE_TTL_DAYS`, `SESSION_COOKIE_SECURE` | Session settings |
| `AUTH_RATE_LIMIT_MAX`, `API_RATE_LIMIT_MAX` | Rate limits |
| `ADMIN_EMAIL`, `ALERT_EMAIL_WEBHOOK_URL` | Admin account and alert webhook |
| `METRICS_TOKEN` | Bearer token for `/metrics` |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_TRACING_ENABLED` | Tracing (off unless set) |
| `RETENTION_ENABLED`, `RETENTION_INTERVAL_MS`, `RETENTION_SESSIONS_GRACE_DAYS`, `RETENTION_HEATMAP_DAYS`, `RETENTION_ALERT_EVENTS_DAYS` | Retention sweeps |
| `RECONCILIATION_ENABLED`, `RECONCILIATION_INTERVAL_MS` | Broker reconciliation worker |
| `DISABLE_WORKERS`, `DISABLE_LIVE_FEEDS` | Switch off workers or market feeds |
| `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `OPENCODE_SERVER_URL`, `OPENCODE_AUTH_TOKEN` | Optional AI providers |
| `ALPACA_API_KEY`, `ALPACA_API_SECRET`, `ALPACA_DATA_FEED`, `POLYGON_API_KEY`, `FINNHUB_API_KEY`, `TWELVEDATA_API_KEY`, `OANDA_API_KEY`, `OANDA_ACCOUNT_ID`, `OANDA_ENVIRONMENT` | Optional market and broker data |

## Migrations
- They run on every boot (`runMigrations`, folder `server/db/migrations`, copied into the image). No manual step.
- Deploy one new revision. Old and new revisions may overlap briefly, so keep migrations additive.
- Roll back by redeploying the old image. Schema changes stay, so never drop columns in the same release.

## Master key rotation (`scripts/rotate-master-key.ts`)
1. Add the new secret as `MASTER_ENCRYPTION_KEY_V<n>`. Keep the old ones.
2. Set `ACTIVE_KEY_VERSION=V<n>`.
3. Run `npx tsx scripts/rotate-master-key.ts --dry-run`, then without `--dry-run`. Use the production `DATABASE_URL`.
4. Continue only when the report shows `failed` empty. The script is safe to re-run.
5. Deploy. Retire the old key only after that.

## Kill Switch
- Endpoint: `POST /api/execution/kill-switch` (signed-in user). Body: `accountId`, `reason`, `flattenPositions`, `engage` (set `false` to reset), `latestPrices`.
- Engaged accounts reject new orders. Each change goes to the audit log (`GET /api/execution/audit-logs`).
- Reset only after you know why it was engaged.

## Incident response
1. Check `/readyz`: it names the failing part. 503 means a critical part is down (database or encryption key).
2. Check `/metrics` and logs (JSON, Cloud Logging).
3. Money at risk: engage the Kill Switch first, then investigate.
4. Bad release: route traffic back to the last good revision (`gcloud run services update-traffic --to-revisions REV=100`).
5. Feeds or workers degraded: this shows as `degraded` and does not return 503. The app keeps serving.
6. Write down what happened, the cause and the fix.

## Backup and restore
- Use Cloud SQL automated backups with point-in-time recovery. Take an on-demand backup before risky changes.
- Restore into a new instance (`gcloud sql backups restore` or a clone), point `DATABASE_URL` at it, redeploy.
- Keep every `MASTER_ENCRYPTION_KEY_V<n>` that stored data still uses. Without it, saved provider keys cannot be read.
- Redis holds cache only. Losing it needs no restore.

## Health and metrics
- `/healthz`: the process is alive. Used for startup and liveness probes.
- `/readyz`: per-component state, 503 on a critical failure. Point the uptime check or load balancer at it.
- `/metrics`: Prometheus format. Send `Authorization: Bearer $METRICS_TOKEN` (an admin session also works).

## Warning: PGlite data folder
- With no `DATABASE_URL`, data goes to `PGLITE_DATA_DIR` (default `./data/pglite`). It is single-process only.
- Never run two copies on one folder. Never use it on Cloud Run: the disk is temporary and every instance gets its own copy.
- Production must set `DATABASE_URL`. Do not delete or copy `data/` while the app runs.

## Shutdown
- On SIGTERM the app stops cleanly and forces exit after 10 seconds. Keep deploys from killing instances mid-order.
