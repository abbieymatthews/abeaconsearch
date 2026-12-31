/* eslint-disable no-console */
const expected = process.env.GITHUB_SHA;
if (!/^[a-f0-9]{40}$/.test(expected ?? '')) throw new Error('Missing valid GITHUB_SHA');
const deadline = Date.now() + 180_000;
let last = 'no response';
while (Date.now() < deadline) {
  try {
    const response = await fetch('https://abeaconsearch.com/api/health', {
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    });
    const health = await response.json();
    if (response.ok && health.status === 'ok' && health.buildRevision === expected) {
      console.log('Verified live container build ' + expected);
      process.exit(0);
    }
    last = 'HTTP ' + response.status + '; running revision ' + (health.buildRevision ?? 'missing');
  } catch (error) {
    last = String(error);
  }
  await new Promise((resolve) => setTimeout(resolve, 5000));
}
throw new Error('New container was not verified: ' + last);
