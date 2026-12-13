import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const file = new URL('./catalog-2026-12-13.json', import.meta.url);
const expected = '19804ce6c69920aa0d8aed3b938ac58d5bae0519e7f84f6f28951164fbb58960';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function compare(request = fetch, now = Date.now()) {
  const snapshot = await readFile(file);
  if (digest(snapshot) !== expected) return 'invalid snapshot';
  if (now >= Date.parse('2027-01-12T00:00:00Z')) return 'expired';
  try {
    const response = await request('https://invokeport.com/.well-known/mcp/server-card.json',
      { signal: AbortSignal.timeout(15000), redirect: 'error' });
    if (!response.ok) return 'unavailable';
    const { tools } = await response.json();
    if (!Array.isArray(tools)) return 'unavailable';
    const live = JSON.stringify({ tools }, null, 2) + '\n';
    return digest(live) === expected ? 'same snapshot' : 'different snapshot';
  } catch {
    return 'unavailable';
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = await compare();
  console.log('Server card comparison | ' + result);
  if (result !== 'same snapshot') process.exitCode = 1;
}
