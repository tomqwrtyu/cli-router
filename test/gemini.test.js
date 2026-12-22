import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertPromptWithinModelLimits, estimateTextTokens, normalizeGeminiRequest } from '../src/gemini.js';

const usageConfig = {
  usage: {
    imageSmallMaxPixels: 384,
    imageTileSize: 768,
    imageTileTokens: 258,
    imageMaxTokens: 0,
    imageFallbackTokens: 258
  }
};

const attachmentConfig = (tmpDir) => ({
  tmpDir,
  attachments: {
    allowedFileUriHosts: [],
    allowInsecureFileUris: false,
    downloadTimeoutMs: 1_000,
    maxImageBytes: 15 * 1024 * 1024,
    maxDocBytes: 10 * 1024 * 1024,
    maxPdfBytes: 10 * 1024 * 1024,
    allowedImageMime: ['image/png', 'image/jpeg', 'image/webp'],
    allowedDocMime: ['application/json', 'text/plain', 'application/pdf']
  }
});

const inlineDocument = (mimeType, text) => ({ inlineData: { mimeType, data: Buffer.from(text).toString('base64') } });

function syntheticPdf(text) {
  const drawing = `BT /F1 12 Tf 10 100 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  return pdf + `xref\n0 6\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

test('long TXT, JSON, and PDF attachments keep text past the old document cutoff', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'router-full-documents-'));
  try {
    const documents = [
      inlineDocument('text/plain', '測'.repeat(60_000) + 'TAIL_TXT'),
      inlineDocument('application/json', JSON.stringify({ value: 'x'.repeat(60_000) + 'TAIL_JSON' })),
      inlineDocument('application/pdf', syntheticPdf('x'.repeat(60_000) + 'TAIL_PDF'))
    ];
    const config = { ...attachmentConfig(tmpDir), ...usageConfig };
    const model = { cliModel: 'test-model', inputCharLimit: 200_000, inputTokenLimit: 200_000 };
    const normalized = await normalizeGeminiRequest({ contents: [{ parts: documents }] }, config, model);
    assert.ok(assertPromptWithinModelLimits(normalized, model, config).inputChars >= 180_000);
    for (const tail of ['TAIL_TXT', 'TAIL_JSON', 'TAIL_PDF']) assert.ok(normalized.prompt.includes(tail), `missing ${tail}`);
    assert.equal((normalized.prompt.match(/truncated="false"/g) || []).length, 3);
    assert.doesNotMatch(normalized.prompt, /truncated="true"/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('combined history, system text, and full documents honor both exact limits', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'router-full-document-limits-'));
  try {
    const body = {
      systemInstruction: { parts: [{ text: 'System instruction' }] },
      contents: [
        { role: 'model', parts: [{ text: 'Prior reply' }] },
        { role: 'user', parts: [inlineDocument('text/plain', '測'.repeat(60_000)), { text: 'Read it' }] }
      ]
    };
    const config = { ...attachmentConfig(tmpDir), ...usageConfig };
    const normalized = await normalizeGeminiRequest(body, config, {});
    const estimate = assertPromptWithinModelLimits(normalized, {}, config);
    await rm(normalized.runDir, { recursive: true, force: true });
    const exact = { inputCharLimit: estimate.inputChars, inputTokenLimit: estimate.estimatedInputTokens };
    const accepted = await normalizeGeminiRequest(body, config, exact);
    await rm(accepted.runDir, { recursive: true, force: true });

    for (const limit of ['inputCharLimit', 'inputTokenLimit']) {
      await assert.rejects(normalizeGeminiRequest(body, config, { ...exact, [limit]: exact[limit] - 1 }),
        (error) => error.statusCode === 413 && error.details.reason === 'context_length_exceeded' &&
          error.message.includes('split/remove attachments'));
      assert.deepEqual(await readdir(tmpDir), []);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('token estimation accounts for UTF-8 text more conservatively than chars/4', () => {
  assert.equal(estimateTextTokens(' x'.repeat(10)), 10);
  assert.equal(estimateTextTokens('測'.repeat(10)), 15);
});

test('prompt preflight enforces character and estimated token limits', () => {
  const normalized = {
    systemInstruction: 'system',
    prompt: ' x'.repeat(10),
    images: []
  };

  assert.throws(
    () => assertPromptWithinModelLimits(normalized, {
      cliModel: 'test-model',
      inputCharLimit: 100,
      inputTokenLimit: 12
    }, usageConfig),
    (error) => error.statusCode === 413 && error.details.reason === 'context_length_exceeded'
  );

  assert.throws(
    () => assertPromptWithinModelLimits(normalized, {
      cliModel: 'test-model',
      inputCharLimit: 10,
      inputTokenLimit: 100
    }, usageConfig),
    (error) => error.statusCode === 413 && error.details.inputChars > 10
  );
});

test('Gemini normalization materializes the system instruction in the run directory', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cli-router-test-'));
  let normalized;
  try {
    normalized = await normalizeGeminiRequest({
      systemInstruction: { parts: [{ text: 'Application system instruction' }] },
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }]
    }, { tmpDir }, { provider: 'claude', supportsImages: false });

    assert.equal(normalized.systemInstruction, 'Application system instruction');
    assert.equal(
      await readFile(normalized.systemInstructionPath, 'utf8'),
      normalized.systemInstruction
    );
    assert.equal(path.dirname(normalized.systemInstructionPath), normalized.runDir);
  } finally {
    if (normalized?.runDir) await rm(normalized.runDir, { recursive: true, force: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Gemini normalization retains verified image bytes for Claude stream-json stdin', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cli-router-image-test-'));
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  let normalized;
  try {
    normalized = await normalizeGeminiRequest({
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: pngBase64 } },
          { text: 'Describe this image' }
        ]
      }]
    }, attachmentConfig(tmpDir), { provider: 'claude', supportsImages: true });

    assert.equal(normalized.images.length, 1);
    assert.equal(normalized.images[0].mimeType, 'image/png');
    assert.equal(normalized.images[0].base64Data, pngBase64);
    assert.equal(normalized.imagePaths.length, 1);
    assert.match(normalized.prompt, /Describe this image/);
  } finally {
    if (normalized?.runDir) await rm(normalized.runDir, { recursive: true, force: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Gemini normalization accepts an explicit router web-search preference', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cli-router-test-'));
  let normalized;
  try {
    normalized = await normalizeGeminiRequest({
      routerConfig: { webSearchEnabled: false },
      contents: [{ role: 'user', parts: [{ text: 'Extract this document' }] }]
    }, { tmpDir }, { provider: 'codex', supportsImages: true });

    assert.equal(normalized.webSearchEnabled, false);
  } finally {
    if (normalized?.runDir) await rm(normalized.runDir, { recursive: true, force: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Gemini normalization rejects a non-boolean router web-search preference', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cli-router-test-'));
  try {
    await assert.rejects(
      normalizeGeminiRequest({
        routerConfig: { webSearchEnabled: 'false' },
        contents: [{ role: 'user', parts: [{ text: 'Extract this document' }] }]
      }, { tmpDir }, { provider: 'codex', supportsImages: true }),
      (error) => error.statusCode === 400 && error.details.reason === 'invalid_router_config'
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('aggregate attachment budget counts inline documents across all messages', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'router-batch-budget-'));
  const part = { inlineData: { mimeType: 'text/plain', data: Buffer.from('12345').toString('base64') } };
  try {
    await assert.rejects(normalizeGeminiRequest({ routerConfig: { maxAttachmentBytes: 9 },
      contents: [{ role: 'user', parts: [part] }, { role: 'user', parts: [part] }]
    }, attachmentConfig(tmpDir), {}), error => error.statusCode === 413);
    assert.deepEqual(await readdir(tmpDir), []);
    const normalized = await normalizeGeminiRequest({ routerConfig: { maxAttachmentBytes: 10 },
      contents: [{ role: 'user', parts: [part, part] }]
    }, attachmentConfig(tmpDir), {});
    assert.match(normalized.prompt, /12345/);
  } finally { await rm(tmpDir, { recursive: true, force: true }); }
});

test('download budget checks actual bytes even when Content-Length lies', async () => {
  const originalFetch = globalThis.fetch;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'router-fetch-budget-'));
  const config = attachmentConfig(tmpDir);
  config.attachments.allowedFileUriHosts = ['storage.invalid'];
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('12345', { headers: { 'content-length': '1' } }); };
  const part = { fileData: { mimeType: 'text/plain', fileUri: 'https://storage.invalid/test.txt' } };
  try {
    await assert.rejects(normalizeGeminiRequest({ routerConfig: { maxAttachmentBytes: 9 },
      contents: [{ role: 'user', parts: [part, part] }]
    }, config, {}), error => error.statusCode === 413);
    assert.equal(calls, 2);
    assert.deepEqual(await readdir(tmpDir), []);
  } finally { globalThis.fetch = originalFetch; await rm(tmpDir, { recursive: true, force: true }); }
});

test('invalid aggregate attachment budgets are rejected before materialization', async () => {
  for (const maxAttachmentBytes of [0, -1, 1.5, '30', 30 * 1024 * 1024 + 1]) {
    await assert.rejects(normalizeGeminiRequest({ routerConfig: { maxAttachmentBytes },
      contents: [{ role: 'user', parts: [{ text: 'test' }] }]
    }, {}, {}), error => error.statusCode === 400 && error.details.reason === 'invalid_router_config');
  }
});
