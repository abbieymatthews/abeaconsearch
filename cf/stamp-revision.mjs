/* eslint-disable no-console */
import { readFileSync, writeFileSync } from 'node:fs';
const sha = process.env.GITHUB_SHA;
if (!/^[a-f0-9]{40}$/.test(sha ?? '')) throw new Error('Missing valid GITHUB_SHA');
for (const [file, before, after] of [
  ['cf/worker.js', "const CONTAINER_NAMESPACE = 'primary-development';", "const CONTAINER_NAMESPACE = 'primary-" + sha + "';"],
  ['cf/worker.js', "const CONTAINER_REVISION = 'development';", "const CONTAINER_REVISION = '" + sha + "';"],
  ['src/core/build-revision.ts', "export const BUILD_REVISION = 'development';", "export const BUILD_REVISION = '" + sha + "';"],
  ['Dockerfile.cloudflare', 'org.opencontainers.image.revision="development"', 'org.opencontainers.image.revision="' + sha + '"'],
]) {
  const original = readFileSync(file, 'utf8');
  if (original.split(before).length !== 2) throw new Error('Missing or ambiguous revision marker: ' + file);
  writeFileSync(file, original.replace(before, after));
}
console.log('Stamped Worker and container build ' + sha);
