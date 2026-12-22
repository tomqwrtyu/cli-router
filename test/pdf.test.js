import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { claudeStreamInput, providerCommand } from '../src/cli.js';
import { assertPromptWithinModelLimits, normalizeGeminiRequest } from '../src/gemini.js';

const popplerRoot = process.env.TEST_PDF_POPPLER_ROOT || '/usr';
const rendererAvailable = [
  '/usr/bin/bwrap', '/usr/bin/prlimit', ...['pdfinfo', 'pdftoppm', 'pdftotext'].map((bin) => path.join(popplerRoot, 'bin', bin))
].every(existsSync);
const pdfIntegration = { skip: rendererAvailable || process.env.REQUIRE_PDF_TESTS === '1' ? false : 'Poppler/bubblewrap tools are not installed' };

function makePdf(drawings) {
  const pixels = 'ff0000ff00000000ff0000ff>';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${drawings.map((_, i) => `${5 + 2 * i} 0 R`).join(' ')}] /Count ${drawings.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`
  ];
  for (const drawing of drawings) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 3 0 R >> /XObject << /Scan 4 0 R >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`
    );
  }
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  return Buffer.from(pdf + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

const pdf = makePdf([
  'BT /F1 20 Tf 30 150 Td (TEXT LAYER LABEL) Tj ET\n0 1 0 rg 30 20 100 80 re f',
  'q 240 0 0 160 30 20 cm /Scan Do Q'
]);
const pdfPart = { inlineData: { mimeType: 'application/pdf', data: pdf.toString('base64') } };
const request = (...parts) => ({ contents: [{ role: 'user', parts }] });
const model = { provider: 'codex', cliModel: 'test-model', supportsImages: true, inputCharLimit: 20_000, inputTokenLimit: 20_000 };
const configFor = (tmpDir, pdfOptions = {}) => ({
  tmpDir,
  providerBinaries: { codex: 'test-codex' },
  usage: { imageSmallMaxPixels: 384, imageTileSize: 768, imageTileTokens: 258, imageMaxTokens: 0 },
  attachments: {
    allowedDocMime: ['application/pdf'], allowedImageMime: ['image/png'],
    maxPdfBytes: 100_000, maxImageBytes: 100_000,
    pdf: { popplerRoot, maxEdge: 800, ...pdfOptions }
  }
});

test('PDF is rejected for models without images and when the renderer is missing', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'router-pdf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = configFor(dir, { popplerRoot: path.join(dir, 'missing-tools') });
  await assert.rejects(normalizeGeminiRequest(request(pdfPart), config, { ...model, supportsImages: false }),
    (error) => error.details.reason === 'model_does_not_support_images');
  await assert.rejects(normalizeGeminiRequest(request(pdfPart), config, model),
    (error) => error.statusCode === 503 && error.details.reason === 'pdf_renderer_unavailable');
  assert.deepEqual(await readdir(dir), []);
});

test('renders every PDF page for both providers, including pages without a text layer', pdfIntegration, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'router-pdf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = configFor(dir);
  const normalized = await normalizeGeminiRequest(request(pdfPart), config, model);
  assert.equal(normalized.images.length, 2);
  assert.equal(normalized.images[0].mimeType, 'image/png');
  assert.notEqual(normalized.images[0].base64Data, normalized.images[1].base64Data);
  assert.deepEqual(normalized.images[0].dimensions, { width: 800, height: 534 });
  assert.match(normalized.prompt, /Page 1; attached image #1\]\nTEXT LAYER LABEL/);
  assert.match(normalized.prompt, /Page 2; attached image #2\]\n\(No extracted text/);
  assert.equal((await readdir(normalized.runDir)).filter((name) => name.endsWith('.pdf')).length, 0);

  const claude = JSON.parse(claudeStreamInput(normalized));
  assert.deepEqual(claude.message.content.map((part) => part.type), ['image', 'image', 'text']);
  const codex = providerCommand(normalized, model, config);
  assert.deepEqual(codex.args.flatMap((arg, index) => arg === '--image' ? [codex.args[index + 1]] : []), normalized.imagePaths);
  const estimate = assertPromptWithinModelLimits(normalized, model, config);
  assert.ok(estimate.imageTokens > 0);
  assert.throws(() => assertPromptWithinModelLimits(normalized, { ...model, inputTokenLimit: estimate.estimatedInputTokens - 1 }, config),
    (error) => error.details.reason === 'context_length_exceeded');
});

test('PDF page and rendered-byte budgets reject incomplete documents and clean staged files', pdfIntegration, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'router-pdf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [parts, budget, reason] of [
    [[pdfPart], { maxPages: 1 }, 'pdf_page_limit'],
    [[pdfPart, pdfPart], { maxPages: 3 }, 'pdf_page_limit'],
    [[pdfPart], { maxImageBytes: 48 }, 'pdf_render_size_limit']
  ]) {
    await assert.rejects(normalizeGeminiRequest(request(...parts), configFor(dir, budget), model),
      (error) => error.statusCode === 413 && error.details.reason === reason);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('PDF preparation respects background cancellation', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'router-pdf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(normalizeGeminiRequest(request(pdfPart), configFor(dir), model, { signal: AbortSignal.abort() }),
    (error) => error.statusCode === 499 && error.details.reason === 'provider_cancelled');
  assert.deepEqual(await readdir(dir), []);
});
