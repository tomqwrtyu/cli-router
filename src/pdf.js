import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { HttpError } from './errors.js';

const execFileAsync = promisify(execFile);
export const DEFAULT_PDF_RENDER = Object.freeze({
  maxPages: 12,
  maxEdge: 1536,
  maxImageBytes: 16 * 1024 * 1024,
  timeoutMs: 30_000,
  popplerRoot: '/usr'
});

export function createPdfBudget(options) {
  const config = { ...DEFAULT_PDF_RENDER, ...options };
  return { config, remainingPages: config.maxPages, remainingBytes: config.maxImageBytes, deadline: null };
}

function renderLimit(budget, reason) {
  return new HttpError(413, 'INVALID_ARGUMENT', 'PDF page images exceed the request limit. Split the PDF into smaller documents and send them separately.', {
    reason,
    ...(reason === 'pdf_page_limit' ? { maxPages: budget.config.maxPages } : { maxBytes: budget.config.maxImageBytes })
  });
}

function cancelled() {
  return new HttpError(499, 'CANCELLED', 'PDF preparation was cancelled', { reason: 'provider_cancelled' });
}

function renderTimeout() {
  return new HttpError(408, 'DEADLINE_EXCEEDED', 'PDF preparation timed out. Try a smaller PDF.', { reason: 'pdf_render_timeout' });
}

async function runPoppler(tool, args, inputPath, budget, signal, maxBuffer) {
  if (signal?.aborted) throw cancelled();
  const timeout = Math.floor(budget.deadline - performance.now());
  if (timeout < 1) throw renderTimeout();

  const { popplerRoot } = budget.config;
  const bundled = popplerRoot !== '/usr';
  const root = bundled ? '/opt/poppler' : '/usr';
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  try {
    await fs.access(path.join(popplerRoot, 'bin', tool));
    const result = await execFileAsync('/usr/bin/bwrap', [
      '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--clearenv', '--setenv', 'LC_ALL', 'C', '--setenv', 'HOME', '/tmp',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind-try', '/etc/fonts', '/etc/fonts', '--ro-bind-try', '/var/cache/fontconfig', '/var/cache/fontconfig',
      '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--chdir', '/tmp',
      '--ro-bind', inputPath, '/document.pdf',
      ...(bundled ? [
        '--ro-bind', popplerRoot, root,
        '--setenv', 'LD_LIBRARY_PATH', `${root}/lib/${arch}-linux-gnu:${root}/lib`
      ] : []),
      '--', '/usr/bin/prlimit', '--as=402653184', '--cpu=12', '--', `${root}/bin/${tool}`, ...args
    ], { env: {}, encoding: 'buffer', timeout, maxBuffer, signal, killSignal: 'SIGKILL' });
    return result.stdout;
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      if (tool === 'pdftoppm') throw renderLimit(budget, 'pdf_render_size_limit');
      if (tool === 'pdftotext') {
        throw new HttpError(413, 'INVALID_ARGUMENT', 'The extracted PDF text exceeds the input limit. Split the PDF and try again.', {
          reason: 'context_length_exceeded'
        });
      }
    }
    if (error.killed || error.signal === 'SIGXCPU') throw renderTimeout();
    if (['ENOENT', 'EACCES'].includes(error.code) || /^(?:bwrap:|prlimit:)|error while loading shared libraries/m.test(String(error.stderr || ''))) {
      throw new HttpError(503, 'UNAVAILABLE', 'The PDF renderer is unavailable', { reason: 'pdf_renderer_unavailable' });
    }
    throw new HttpError(422, 'INVALID_ARGUMENT', 'Could not render the PDF. Check that the file is valid and does not require a password.', {
      reason: 'pdf_render_failed'
    });
  }
}

export async function renderPdf(buffer, { runDir, budget, signal, maxPageBytes, onPage }) {
  if (budget.remainingPages < 1) throw renderLimit(budget, 'pdf_page_limit');
  if (budget.remainingBytes < 1) throw renderLimit(budget, 'pdf_render_size_limit');
  budget.deadline ??= performance.now() + budget.config.timeoutMs;
  const workDir = await fs.mkdtemp(path.join(runDir, 'pdf-'));
  const inputPath = path.join(workDir, 'source.pdf');
  try {
    await fs.writeFile(inputPath, buffer, { mode: 0o600 });
    const info = await runPoppler('pdfinfo', ['/document.pdf'], inputPath, budget, signal, 64 * 1024);
    const pageCount = Number(/^Pages:\s+(\d+)\s*$/m.exec(info.toString('utf8'))?.[1]);
    if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
      throw new HttpError(422, 'INVALID_ARGUMENT', 'Could not determine the PDF page count', { reason: 'pdf_render_failed' });
    }
    if (pageCount > budget.remainingPages) throw renderLimit(budget, 'pdf_page_limit');
    budget.remainingPages -= pageCount;

    for (let page = 1; page <= pageCount; page += 1) {
      const maxBuffer = Math.min(maxPageBytes, budget.remainingBytes);
      if (maxBuffer < 1) throw renderLimit(budget, 'pdf_render_size_limit');
      const png = await runPoppler('pdftoppm', [
        '-f', String(page), '-l', String(page), '-singlefile', '-scale-to', String(budget.config.maxEdge), '-png', '/document.pdf'
      ], inputPath, budget, signal, maxBuffer);
      budget.remainingBytes -= png.length;
      await onPage(page, png);
    }

    let text = '';
    try {
      const extracted = await runPoppler('pdftotext', ['-enc', 'UTF-8', '/document.pdf', '-'], inputPath, budget, signal, 4 * 1024 * 1024);
      text = extracted.toString('utf8');
    } catch (error) {
      // Page images are already complete. The text layer is optional.
      if (error.statusCode === 499 || error.statusCode === 413) throw error;
    }
    return { pageCount, text };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}
