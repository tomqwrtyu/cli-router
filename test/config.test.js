import assert from 'node:assert/strict';
import test from 'node:test';
import { loadLocalApiConfig, loadModelRegistry } from '../src/config.js';

test('model registry configures per-model reasoning effort', async () => {
  const registry = await loadModelRegistry({ modelRegistryPath: './config/models.json' });

  assert.equal(registry['gpt-6-luna'].reasoningEffort, 'max');
  assert.equal(registry['gpt-6.2-sol'].reasoningEffort, 'high');
  assert.equal(registry['gpt-5.6-terra'].reasoningEffort, 'high');
  assert.equal(registry['gpt-6-luna'].cliModel, 'gpt-6-luna');
  assert.equal(registry['gpt-6.2-sol'].cliModel, 'gpt-6.2-sol');
  assert.equal(registry['gpt-6.1-sol'], undefined);
  assert.equal(registry['gpt-6.3-astra'].cliModel, 'gpt-6.3-astra');
  assert.equal(registry['gpt-6.3-astra'].billing.input, 8);
  assert.equal(registry['gpt-6.3-astra'].billing.output, 40);
  assert.equal(registry['gpt-6-sol'], undefined);
  assert.equal(registry['gpt-5.6-sol'], undefined);
  assert.equal(registry['gpt-5.6-luna'], undefined);
  assert.deepEqual(registry['gpt-6.2-sol'].billing, {
    unit: 'credits_per_1m_tokens', input: 2, output: 10,
    cacheReadInputMultiplier: 0.05, cacheWriteInputMultiplier: 1.25,
    costMultiplier: 2, estimatedUsage: true
  });
  assert.deepEqual(registry['gpt-6-luna'].billing, {
    unit: 'credits_per_1m_tokens', input: 0.1, output: 0.5,
    cacheReadInputMultiplier: 0.1, cacheWriteInputMultiplier: 1.25,
    costMultiplier: 2, estimatedUsage: true
  });
  for (const modelId of ['claude-sonnet-latest', 'claude-opus-latest']) {
    assert.equal(registry[modelId].supportsImages, true);
    assert.equal(registry[modelId].access.visibility, 'default');
  }
  assert.equal(registry['claude-sonnet-latest'].billing.cacheReadInputMultiplier, 0.1);
  assert.equal(registry['claude-opus-latest'].billing.cacheReadInputMultiplier, 0.05);
});

test('model registry rejects unknown local allowlist entries', async () => {
  await assert.rejects(
    () => loadModelRegistry({
      modelRegistryPath: './config/models.json',
      localApi: { enabled: true, allowedModels: ['not-a-model'] }
    }),
    /contains unknown model ID/
  );
});

test('local API config is disabled by default and fails closed when enabled', () => {
  assert.equal(loadLocalApiConfig({}).enabled, false);
  assert.throws(
    () => loadLocalApiConfig({
      ROUTER_LOCAL_API_ENABLED: 'true',
      ROUTER_LOCAL_API_HOST: '0.0.0.0',
      ROUTER_LOCAL_API_TOKEN: 'a'.repeat(32),
      ROUTER_LOCAL_ALLOWED_MODELS: 'gpt-6-luna'
    }),
    /must be 127\.0\.0\.1 or ::1/
  );
  assert.throws(
    () => loadLocalApiConfig({
      ROUTER_LOCAL_API_ENABLED: 'true',
      ROUTER_LOCAL_API_TOKEN: 'short',
      ROUTER_LOCAL_ALLOWED_MODELS: 'gpt-6-luna'
    }),
    /at least 32 bytes/
  );
  assert.throws(
    () => loadLocalApiConfig({
      ROUTER_LOCAL_API_ENABLED: 'true',
      ROUTER_LOCAL_API_TOKEN: 'a'.repeat(32)
    }),
    /at least one model ID/
  );
});

test('local API config parses an explicit model allowlist', () => {
  const config = loadLocalApiConfig({
    ROUTER_LOCAL_API_ENABLED: 'true',
    ROUTER_LOCAL_API_TOKEN: 'a'.repeat(32),
    ROUTER_LOCAL_ALLOWED_MODELS: 'gpt-6.2-sol, gpt-6-luna'
  });
  assert.deepEqual(config.allowedModels, ['gpt-6.2-sol', 'gpt-6-luna']);
});
