import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { sendJson, sendSseHeaders } from '../src/http.js';
import { createRequestHandler } from '../src/server.js';

function fakeResponse() {
  return {
    statusCode: null,
    headers: null,
    body: '',
    ended: false,
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = headers;
    },
    end(body = '') {
      this.body = body;
      this.ended = true;
    }
  };
}

function assertSecurityHeaders(headers) {
  assert.equal(headers['strict-transport-security'], 'max-age=31536000');
  assert.equal(headers['x-content-type-options'], 'nosniff');
}

test('JSON responses include security headers', () => {
  const res = fakeResponse();
  sendJson(res, 200, { ok: true });

  assertSecurityHeaders(res.headers);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.body, '{"ok":true}');
});

test('SSE handshakes include security headers', () => {
  const res = fakeResponse();
  sendSseHeaders(res);

  assertSecurityHeaders(res.headers);
  assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(res.headers['x-accel-buffering'], 'no');
});

test('direct generation routes reject oversized documents before opening a stream', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'router-doc-http-'));
  try {
    const handler = createRequestHandler({
      config: {
        tmpDir, maxRequestBytes: 200_000, providers: { codex: true },
        attachments: { allowedDocMime: ['text/plain'], allowedImageMime: [], maxDocBytes: 100_000 }
      },
      registry: { 'gpt-test': { cliModel: 'gpt-test', provider: 'codex', inputCharLimit: 55_000 } },
      verifyJwt: async () => ({}),
      limiter: { enter() {}, leave() {} },
      callbackClient: { enabled: false }
    });
    const data = Buffer.from('x'.repeat(60_000)).toString('base64');
    const body = Buffer.from(JSON.stringify({ contents: [{ parts: [{ inlineData: { mimeType: 'text/plain', data } }] }] }));
    for (const action of ['generateContent', 'streamGenerateContent?alt=sse']) {
      const req = Object.assign(Readable.from([body]), { method: 'POST', url: `/v1beta/models/gpt-test:${action}`, headers: {} });
      const res = fakeResponse();
      await handler(req, res);
      assert.equal(res.statusCode, 413);
      assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(JSON.parse(res.body).error.details[0].reason, 'context_length_exceeded');
    }
    assert.deepEqual(await readdir(tmpDir), []);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
