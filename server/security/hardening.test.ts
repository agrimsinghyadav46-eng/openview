import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHelmetMiddleware } from '../middleware/security.js';
import { findPollutionKey, protoPollutionGuard } from '../middleware/protoGuard.js';
import {
  SsrfBlockedError,
  createSsrfSafeLookup,
  isPrivateOrReservedIp,
  ssrfSafeFetch,
  validatePublicHttpsUrl,
  type DnsLookupFn,
} from './ssrf.js';

test('SSRF: IPv6-mapped / translated / encoded IPv4 forms of private hosts are blocked', () => {
  for (const ip of [
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a00:1',
    '::ffff:169.254.169.254',
    '0:0:0:0:0:ffff:c0a8:101',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '::127.0.0.1',
    'fd00::1',
    'fe80::1',
  ]) {
    assert.equal(isPrivateOrReservedIp(ip), true, ip);
  }
  assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);

  for (const url of [
    'https://[::ffff:7f00:1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://127.1/',
    'https://0x7f.0.0.1/',
    'https://2130706433/',
    'https://0177.0.0.1/',
    'https://169.254.169.254/latest/meta-data',
    'https://metadata.google.internal/',
    'https://user:pw@example.com/',
    'http://example.com/',
  ]) {
    assert.equal(validatePublicHttpsUrl(url).ok, false, url);
  }
});

test('SSRF: connect-time lookup rejects DNS rebinding answers, including mixed public+private', async () => {
  const run = (answers: Array<{ address: string; family: number }>) =>
    new Promise<Error | null>((resolve) => {
      const lookupFn: DnsLookupFn = async () => answers;
      createSsrfSafeLookup(lookupFn)('rebind.example.com', {}, (err) => resolve(err));
    });

  assert.equal(await run([{ address: '93.184.216.34', family: 4 }]), null);
  assert.ok((await run([{ address: '127.0.0.1', family: 4 }])) instanceof SsrfBlockedError);
  assert.ok(
    (await run([
      { address: '93.184.216.34', family: 4 },
      { address: '::ffff:10.0.0.5', family: 6 },
    ])) instanceof SsrfBlockedError,
  );
});

test('SSRF: ssrfSafeFetch refuses http, private literals and rebinding hostnames before any request', async () => {
  const rebind: DnsLookupFn = async () => [{ address: '10.0.0.7', family: 4 }];
  await assert.rejects(() => ssrfSafeFetch('http://example.com/'), SsrfBlockedError);
  await assert.rejects(() => ssrfSafeFetch('https://[::ffff:7f00:1]/'), SsrfBlockedError);
  await assert.rejects(
    () => ssrfSafeFetch('https://rebind.example.com/', {}, { lookup: rebind }),
    (err: Error) => /private or restricted/.test(err.message),
  );
});

test('prototype pollution guard rejects __proto__ and constructor.prototype in body and query', async () => {
  assert.equal(findPollutionKey(JSON.parse('{"a":{"__proto__":{"admin":true}}}')), 'a.__proto__');
  assert.equal(findPollutionKey({ constructor: { prototype: { x: 1 } } }), 'constructor.prototype');
  assert.equal(findPollutionKey({ constructor: 'fine', prototype: 'fine', list: [{ ok: 1 }] }), null);

  const app = express();
  app.use(express.json());
  app.use(protoPollutionGuard);
  app.post('/echo', (req, res) => res.json({ ok: true, body: req.body }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const bad = await fetch(`${base}/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"settings":{"__proto__":{"isAdmin":true}}}',
    });
    assert.equal(bad.status, 400);
    assert.equal(({} as Record<string, unknown>).isAdmin, undefined);
    const good = await fetch(`${base}/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"settings":{"theme":"dark"}}',
    });
    assert.equal(good.status, 200);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
  }
});

test('production CSP is strict: no unsafe-eval, no inline script, same-origin connect, no framing', async () => {
  const app = express();
  app.use(createHelmetMiddleware({ isProduction: true }));
  app.get('/', (_req, res) => res.send('ok'));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    const csp = res.headers.get('content-security-policy') ?? '';
    const directive = (name: string) =>
      csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? '';
    assert.ok(!csp.includes('unsafe-eval'));
    assert.equal(directive('script-src'), "script-src 'self'");
    assert.equal(directive('script-src-attr'), "script-src-attr 'none'");
    assert.equal(directive('connect-src'), "connect-src 'self'");
    assert.equal(directive('default-src'), "default-src 'none'");
    assert.equal(directive('frame-ancestors'), "frame-ancestors 'none'");
    assert.ok(csp.includes('upgrade-insecure-requests'));
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
  }
});
