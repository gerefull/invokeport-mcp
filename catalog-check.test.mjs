import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { compare } from './catalog-check.mjs';

test('dated tool snapshot matches only when available, identical and within 30 days', async () => {
  const now = Date.parse('2026-12-13T10:00:00Z');
  const data = await readFile(new URL('./catalog-2026-12-13.json', import.meta.url));
  assert.equal(await compare(async () => new Response(data), now), 'same snapshot');
  assert.equal(await compare(async () => Response.json({ tools: [] }), now), 'different snapshot');
  assert.equal(await compare(async () => new Response(null, { status: 503 }), now), 'unavailable');
  assert.equal(await compare(async () => { throw Error(); }, now), 'unavailable');
  assert.equal(await compare(null, Date.parse('2027-01-12T00:00:00Z')), 'expired');
});
