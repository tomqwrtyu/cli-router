import fs from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { DEFAULT_PDF_RENDER } from './pdf.js';

dotenv.config();

function boolEnv(name, fallback = false) {
  const value = process.env[name];
  if (value == null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function intEnv(name, fallback) {
  const value = process.env[name];
  if (value == null || value === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return parsed;
}

function positiveIntEnv(name, fallback) {
  const value = intEnv(name, fallback);
  if (value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function boundedIntEnv(name, fallback, max) {
  const value = positiveIntEnv(name, fallback);
  if (value > max) throw new Error(`${name} must not exceed ${max}`);
  return value;
}

function listEnv(name, fallback = []) {
  const value = process.env[name];
  if (!value) return fallback;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function jsonEnv(name, fallback = null) {
  const value = process.env[name];
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new Error(`${name} must be valid JSON: ${error.message}`);
  }
}

export function loadLocalApiConfig(env = process.env) {
  const enabled = ['1', 'true', 'yes', 'on'].includes(
    String(env.ROUTER_LOCAL_API_ENABLED || '').toLowerCase()
  );
  const host = env.ROUTER_LOCAL_API_HOST || '127.0.0.1';
  const rawPort = env.ROUTER_LOCAL_API_PORT || '8788';
  const port = Number.parseInt(rawPort, 10);
  const token = env.ROUTER_LOCAL_API_TOKEN || '';
  const clientId = env.ROUTER_LOCAL_API_CLIENT_ID || 'life';
  const allowedModels = (env.ROUTER_LOCAL_ALLOWED_MODELS || '')
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);

  if (!enabled) return { enabled, host, port, token, clientId, allowedModels };
  if (!['127.0.0.1', '::1'].includes(host)) {
    throw new Error('ROUTER_LOCAL_API_HOST must be 127.0.0.1 or ::1');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('ROUTER_LOCAL_API_PORT must be an integer from 1 to 65535');
  }
  if (Buffer.byteLength(token) < 32) {
    throw new Error('ROUTER_LOCAL_API_TOKEN must be at least 32 bytes');
  }
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(clientId)) {
    throw new Error('ROUTER_LOCAL_API_CLIENT_ID must contain only letters, numbers, underscores, and hyphens');
  }
  if (allowedModels.length === 0) {
    throw new Error('ROUTER_LOCAL_ALLOWED_MODELS must contain at least one model ID');
  }
  return { enabled, host, port, token, clientId, allowedModels };
}

const MODEL_VISIBILITIES = new Set(['default', 'restricted', 'admin']);
const CODEX_REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function normalizeTrustedClients(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('ROUTER_TRUSTED_CLIENTS_JSON must be a JSON array');
  const identities = new Set();
  const clientIds = new Set();
  return value.map((client, index) => {
    if (!client || typeof client !== 'object') {
      throw new Error(`Trusted client at index ${index} must be an object`);
    }
    for (const field of ['clientId', 'projectRef', 'issuer', 'audience']) {
      if (typeof client[field] !== 'string' || !client[field]) {
        throw new Error(`Trusted client at index ${index} requires ${field}`);
      }
    }
    if (!client.publicJwk || typeof client.publicJwk !== 'object' || !client.publicJwk.kid) {
      throw new Error(`Trusted client ${client.clientId} requires a public JWK with kid`);
    }
    if (client.publicJwk.d) {
      throw new Error(`Trusted client ${client.clientId} must not contain a private JWK`);
    }
    if ((client.alg || 'ES256') !== 'ES256') {
      throw new Error(`Trusted client ${client.clientId} must use ES256`);
    }
    if (clientIds.has(client.clientId)) throw new Error(`Duplicate trusted client ID: ${client.clientId}`);
    clientIds.add(client.clientId);
    const identity = `${client.issuer}\n${client.audience}\n${client.publicJwk.kid}`;
    if (identities.has(identity)) throw new Error(`Duplicate trusted client key identity: ${client.clientId}`);
    identities.add(identity);
    const allowedModels = Array.isArray(client.allowedModels)
      ? client.allowedModels.filter((model) => typeof model === 'string' && model)
      : ['*'];
    if (allowedModels.length === 0) {
      throw new Error(`Trusted client ${client.clientId} must allow at least one model or *`);
    }
    const allowedOrigins = Array.isArray(client.allowedOrigins)
      ? client.allowedOrigins.filter((origin) => typeof origin === 'string' && origin)
      : [];
    return {
      clientId: client.clientId,
      projectRef: client.projectRef,
      issuer: client.issuer,
      audience: client.audience,
      alg: client.alg || 'ES256',
      publicJwk: client.publicJwk,
      allowedModels,
      allowedOrigins,
      allowAutoSummary: client.allowAutoSummary === true,
      quota: {
        launchesPerMinute: Number.isInteger(client.quota?.launchesPerMinute) && client.quota.launchesPerMinute > 0
          ? client.quota.launchesPerMinute
          : 6,
        maxActivePerUser: Number.isInteger(client.quota?.maxActivePerUser) && client.quota.maxActivePerUser > 0
          ? client.quota.maxActivePerUser
          : 1
      }
    };
  });
}

export function loadConfig() {
  const callbackUrl = process.env.ROUTER_CALLBACK_URL || '';
  const callbackSecret = process.env.ROUTER_CALLBACK_SECRET || '';
  if (Boolean(callbackUrl) !== Boolean(callbackSecret)) {
    throw new Error('ROUTER_CALLBACK_URL and ROUTER_CALLBACK_SECRET must be configured together');
  }
  if (callbackUrl) {
    const parsedCallbackUrl = new URL(callbackUrl);
    if (parsedCallbackUrl.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
      throw new Error('ROUTER_CALLBACK_URL must use HTTPS in production');
    }
    if (Buffer.byteLength(callbackSecret) < 32) {
      throw new Error('ROUTER_CALLBACK_SECRET must be at least 32 bytes');
    }
  }

  const backgroundJobsEnabled = boolEnv('ENABLE_BACKGROUND_JOBS', false);
  const projectId = process.env.ROUTER_PROJECT_ID || '';
  const claimUrl = process.env.ROUTER_CLAIM_URL || '';
  const claimSecret = process.env.ROUTER_CLAIM_SECRET || '';
  const streamTokenSecret = process.env.ROUTER_STREAM_TOKEN_SECRET || '';
  const outboxEncryptionKey = process.env.ROUTER_OUTBOX_ENCRYPTION_KEY || '';
  const trustedClients = normalizeTrustedClients(jsonEnv('ROUTER_TRUSTED_CLIENTS_JSON'));
  const alertWebhookUrl = process.env.ROUTER_ALERT_WEBHOOK_URL || '';
  const alertWebhookSecret = process.env.ROUTER_ALERT_WEBHOOK_SECRET || '';
  if (alertWebhookUrl) {
    const parsedAlertUrl = new URL(alertWebhookUrl);
    if (parsedAlertUrl.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
      throw new Error('ROUTER_ALERT_WEBHOOK_URL must use HTTPS in production');
    }
  }
  if (backgroundJobsEnabled) {
    const missing = [
      ['ROUTER_PROJECT_ID', projectId],
      ['ROUTER_CLAIM_URL', claimUrl],
      ['ROUTER_CLAIM_SECRET', claimSecret],
      ['ROUTER_STREAM_TOKEN_SECRET', streamTokenSecret],
      ['ROUTER_OUTBOX_ENCRYPTION_KEY', outboxEncryptionKey]
    ].filter(([, value]) => !value).map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(`Background jobs require: ${missing.join(', ')}`);
    }
    if (Buffer.byteLength(claimSecret) < 32 || Buffer.byteLength(streamTokenSecret) < 32) {
      throw new Error('ROUTER_CLAIM_SECRET and ROUTER_STREAM_TOKEN_SECRET must be at least 32 bytes');
    }
    if (!callbackUrl || !callbackSecret) {
      throw new Error('Background jobs require ROUTER_CALLBACK_URL and ROUTER_CALLBACK_SECRET');
    }
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(projectId)) {
      throw new Error('ROUTER_PROJECT_ID must contain only letters, numbers, underscores, and hyphens');
    }
    const parsedClaimUrl = new URL(claimUrl);
    if (parsedClaimUrl.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
      throw new Error('ROUTER_CLAIM_URL must use HTTPS in production');
    }
  }

  const configuredOrigins = listEnv('CORS_ALLOWED_ORIGINS', []);
  const trustedOrigins = trustedClients.flatMap((client) => client.allowedOrigins);
  const localApi = loadLocalApiConfig();
  const publicHost = process.env.HOST || '127.0.0.1';
  const publicPort = intEnv('PORT', 8787);
  if (localApi.enabled && localApi.host === publicHost && localApi.port === publicPort) {
    throw new Error('Local and public API listeners must use different addresses');
  }

  return {
    env: process.env.NODE_ENV || 'development',
    host: publicHost,
    port: publicPort,
    authMode: process.env.ROUTER_AUTH_MODE || 'jwt',
    jwt: {
      alg: process.env.ROUTER_JWT_ALG || 'ES256',
      issuer: process.env.ROUTER_JWT_ISSUER || '',
      audience: process.env.ROUTER_JWT_AUDIENCE || 'cli-router',
      publicJwk: jsonEnv('ROUTER_JWT_PUBLIC_JWK'),
      maxAgeSeconds: intEnv('ROUTER_JWT_MAX_AGE_SECONDS', 60),
      clockToleranceSeconds: intEnv('ROUTER_JWT_CLOCK_TOLERANCE_SECONDS', 5)
    },
    trustedClients,
    localApi,
    providers: {
      claude: boolEnv('ENABLE_CLAUDE', true),
      codex: boolEnv('ENABLE_CODEX', true)
    },
    providerHealth: {
      fallbackCooldownMs: positiveIntEnv('PROVIDER_QUOTA_FALLBACK_MS', 15 * 60_000),
      maxCooldownMs: positiveIntEnv('PROVIDER_QUOTA_MAX_COOLDOWN_MS', 7 * 24 * 60 * 60_000)
    },
    alerts: {
      webhookUrl: alertWebhookUrl,
      webhookSecret: alertWebhookSecret,
      timeoutMs: positiveIntEnv('ROUTER_ALERT_WEBHOOK_TIMEOUT_MS', 5_000),
      minIntervalMs: positiveIntEnv('ROUTER_ALERT_MIN_INTERVAL_MS', 60_000)
    },
    codexLiveSearch: boolEnv('ENABLE_CODEX_LIVE_SEARCH', false),
    claudeLiveSearch: boolEnv('ENABLE_CLAUDE_LIVE_SEARCH', false),
    providerBinaries: {
      claude: process.env.CLAUDE_BIN || 'claude',
      codex: process.env.CODEX_BIN || 'codex'
    },
    modelRegistryPath: process.env.MODEL_REGISTRY_PATH || './config/models.json',
    defaultModel: process.env.DEFAULT_MODEL || 'claude-sonnet-latest',
    runTimeoutMs: intEnv('RUN_TIMEOUT_MS', 600_000),
    memoryRunTimeoutMs: intEnv('MEMORY_RUN_TIMEOUT_MS', 1_800_000),
    maxRequestBytes: intEnv('MAX_REQUEST_BYTES', 30 * 1024 * 1024),
    maxConcurrentRuns: intEnv('MAX_CONCURRENT_RUNS', 2),
    tmpDir: process.env.TMP_DIR || '/tmp/cli-router',
    maintenanceStateFile: process.env.MAINTENANCE_STATE_FILE ||
      '/var/lib/mirastral-switch-control/public-state.json',
    cors: {
      allowedOrigins: [...new Set([...configuredOrigins, ...trustedOrigins])],
      maxAgeSeconds: intEnv('CORS_MAX_AGE_SECONDS', 600)
    },
    callback: {
      url: callbackUrl,
      secret: callbackSecret,
      timeoutMs: intEnv('ROUTER_CALLBACK_TIMEOUT_MS', 5_000),
      maxAttempts: positiveIntEnv('ROUTER_CALLBACK_MAX_ATTEMPTS', 3)
    },
    backgroundJobs: {
      enabled: backgroundJobsEnabled,
      projectId,
      claim: {
        url: claimUrl,
        secret: claimSecret,
        timeoutMs: intEnv('ROUTER_CLAIM_TIMEOUT_MS', 10_000),
        maxAttempts: positiveIntEnv('ROUTER_CLAIM_MAX_ATTEMPTS', 3),
        maxResponseBytes: intEnv('ROUTER_CLAIM_MAX_RESPONSE_BYTES', 30 * 1024 * 1024)
      },
      streamToken: {
        secret: streamTokenSecret,
        issuer: process.env.ROUTER_STREAM_TOKEN_ISSUER || 'cli-router',
        audience: process.env.ROUTER_STREAM_TOKEN_AUDIENCE || 'mirastral-stream',
        ttlSeconds: positiveIntEnv('ROUTER_STREAM_TOKEN_TTL_SECONDS', 60)
      },
      maxActivePerUser: positiveIntEnv('ROUTER_MAX_ACTIVE_PER_USER', 1),
      maxActiveJobs: positiveIntEnv('ROUTER_MAX_ACTIVE_JOBS', 2),
      maxActiveSummaries: positiveIntEnv('ROUTER_MAX_ACTIVE_SUMMARIES', 1),
      autoSummaryEnabled: boolEnv('ROUTER_AUTO_SUMMARY_ENABLED', false),
      launchesPerMinute: positiveIntEnv('ROUTER_LAUNCHES_PER_MINUTE', 6),
      cancelCooldownMs: intEnv('ROUTER_CANCEL_COOLDOWN_MS', 3_000),
      maxOutputTokens: positiveIntEnv('ROUTER_MAX_OUTPUT_TOKENS', 16_384),
      maxMemoryOutputTokens: positiveIntEnv('ROUTER_MAX_MEMORY_OUTPUT_TOKENS', 131_072),
      heartbeatMs: positiveIntEnv('ROUTER_HEARTBEAT_MS', 30_000),
      terminalRetentionMs: positiveIntEnv('ROUTER_TERMINAL_RETENTION_MS', 15 * 60_000),
      outbox: {
        rootDir: process.env.ROUTER_OUTBOX_DIR || '/var/lib/cli-router/outbox',
        encryptionKey: outboxEncryptionKey,
        retentionMs: positiveIntEnv('ROUTER_OUTBOX_RETENTION_MS', 24 * 60 * 60_000),
        retryIntervalMs: positiveIntEnv('ROUTER_OUTBOX_RETRY_INTERVAL_MS', 5_000),
        maxAttempts: positiveIntEnv('ROUTER_OUTBOX_MAX_ATTEMPTS', 100),
        maxRetryDelayMs: positiveIntEnv('ROUTER_OUTBOX_MAX_RETRY_DELAY_MS', 15 * 60_000)
      }
    },
    usage: {
      imageFallbackTokens: intEnv('IMAGE_PROMPT_TOKEN_ESTIMATE', 258),
      imageTileTokens: intEnv('IMAGE_PROMPT_TILE_TOKENS', 258),
      imageSmallMaxPixels: intEnv('IMAGE_PROMPT_SMALL_MAX_PIXELS', 384),
      imageTileSize: intEnv('IMAGE_PROMPT_TILE_SIZE', 768),
      imageMaxTokens: intEnv('IMAGE_PROMPT_MAX_TOKENS', 0)
    },
    attachments: {
      allowedFileUriHosts: listEnv('ALLOWED_FILE_URI_HOSTS', []),
      allowInsecureFileUris: boolEnv('ALLOW_INSECURE_FILE_URIS', false),
      downloadTimeoutMs: intEnv('ATTACHMENT_DOWNLOAD_TIMEOUT_MS', 10_000),
      maxImageBytes: intEnv('MAX_IMAGE_BYTES', 15 * 1024 * 1024),
      maxDocBytes: intEnv('MAX_DOC_BYTES', 10 * 1024 * 1024),
      maxPdfBytes: intEnv('MAX_PDF_BYTES', 10 * 1024 * 1024),
      pdf: {
        maxPages: boundedIntEnv('MAX_PDF_PAGES', DEFAULT_PDF_RENDER.maxPages, 24),
        maxEdge: boundedIntEnv('PDF_MAX_PAGE_EDGE', DEFAULT_PDF_RENDER.maxEdge, 3072),
        maxImageBytes: boundedIntEnv('MAX_PDF_RENDER_BYTES', DEFAULT_PDF_RENDER.maxImageBytes, 32 * 1024 * 1024),
        timeoutMs: boundedIntEnv('PDF_RENDER_TIMEOUT_MS', DEFAULT_PDF_RENDER.timeoutMs, 60_000),
        popplerRoot: path.resolve(process.env.PDF_POPPLER_ROOT || DEFAULT_PDF_RENDER.popplerRoot)
      },
      allowedImageMime: listEnv('ALLOWED_IMAGE_MIME', ['image/png', 'image/jpeg', 'image/webp']),
      allowedDocMime: listEnv('ALLOWED_DOC_MIME', ['application/json', 'text/plain', 'application/pdf'])
    }
  };
}

export async function loadModelRegistry(config) {
  const registryPath = path.resolve(config.modelRegistryPath);
  const raw = await fs.readFile(registryPath, 'utf8');
  const registry = JSON.parse(raw);
  for (const [modelId, entry] of Object.entries(registry)) {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Invalid model registry entry for ${modelId}`);
    }
    if (!['claude', 'codex'].includes(entry.provider)) {
      throw new Error(`Unsupported provider for ${modelId}: ${entry.provider}`);
    }
    if (!entry.cliModel || typeof entry.cliModel !== 'string') {
      throw new Error(`Missing cliModel for ${modelId}`);
    }
    if (entry.provider === 'codex' && !CODEX_REASONING_EFFORTS.has(entry.reasoningEffort)) {
      throw new Error(`Codex model ${modelId} has an invalid reasoning effort`);
    }
    for (const field of ['contextWindow', 'inputCharLimit', 'inputTokenLimit']) {
      if (!Number.isInteger(entry[field]) || entry[field] < 1) {
        throw new Error(`Model ${modelId} must define a positive integer ${field}`);
      }
    }
    if (entry.inputTokenLimit > entry.contextWindow) {
      throw new Error(`Model ${modelId} input token limit exceeds its context window`);
    }
    if (entry.provider === 'codex') {
      for (const field of ['outputTokenLimit', 'autoCompactTokenLimit']) {
        if (!Number.isInteger(entry[field]) || entry[field] < 1) {
          throw new Error(`Codex model ${modelId} must define a positive integer ${field}`);
        }
      }
      if (entry.inputTokenLimit + entry.outputTokenLimit > entry.contextWindow) {
        throw new Error(`Codex model ${modelId} input and output limits exceed its context window`);
      }
      if (entry.autoCompactTokenLimit > entry.contextWindow) {
        throw new Error(`Codex model ${modelId} auto-compaction limit exceeds its context window`);
      }
    }
    const visibility = entry.access?.visibility;
    if (!MODEL_VISIBILITIES.has(visibility)) {
      throw new Error(`Invalid or missing access.visibility for ${modelId}`);
    }
  }
  if (config.localApi?.enabled) {
    for (const modelId of config.localApi.allowedModels) {
      if (!registry[modelId]) {
        throw new Error(`ROUTER_LOCAL_ALLOWED_MODELS contains unknown model ID: ${modelId}`);
      }
    }
  }
  return registry;
}
