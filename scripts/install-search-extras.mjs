import { spawnSync } from 'node:child_process';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const result = spawnSync(npm, [
  'install', '--no-save', '--package-lock=false',
  '@orama/orama@3', '@huggingface/transformers@3', 'pdf-parse@2',
  'mammoth@1', 'exceljs@4', 'jszip@3',
], { stdio: 'inherit', shell: process.platform === 'win32' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
