import assert from 'node:assert/strict';
import test from 'node:test';
import { noteResponseHealth, onServiceDegraded, type ServiceDegradedEvent } from './apiClient.js';

const res = (status: number, retry?: string) =>
  ({ status, ok: status < 400, headers: new Headers(retry ? { 'Retry-After': retry } : {}) }) as Response;

test('503/429 notify degradation with Retry-After; next ok response clears it', () => {
  const seen: Array<ServiceDegradedEvent | null> = [];
  const off = onServiceDegraded((e) => seen.push(e));
  noteResponseHealth('/api/x', res(200)); // not degraded: no event
  noteResponseHealth('/api/x', res(503, '7'));
  noteResponseHealth('/api/x', res(429));
  noteResponseHealth('/api/x', res(200));
  noteResponseHealth('/api/x', res(200)); // already cleared: no event
  off();
  assert.deepEqual(
    seen.map((e) => e && [e.status, e.retryAfterSeconds]),
    [[503, 7], [429, 10], null],
  );
});
