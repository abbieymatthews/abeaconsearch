import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fitIdentityCalibration, identityCalibration } from '../core/entities/confidence.js';
import { writeJsonAtomic } from '../core/fs-atomic.js';

const [trainingFile, evaluationFile, outputFile] = process.argv.slice(2);
if (
  !trainingFile ||
  !evaluationFile ||
  !outputFile ||
  new Set([trainingFile, evaluationFile, outputFile].map((file) => path.resolve(file))).size < 3
)
  throw new Error('Usage: calibrate-identity TRAIN.json EVALUATION.json OUTPUT.json');
const training = JSON.parse(await readFile(trainingFile, 'utf8'));
const evaluation = JSON.parse(await readFile(evaluationFile, 'utf8')) as {
  score: number;
  sameEntity: boolean;
}[];
const artifact = fitIdentityCalibration(training);
fitIdentityCalibration(evaluation);
const calibrator = identityCalibration(artifact);
const brier = (estimate: (score: number) => number) =>
  evaluation.reduce((sum, row) => sum + (estimate(row.score) - Number(row.sameEntity)) ** 2, 0) /
  evaluation.length;
process.stdout.write(
  JSON.stringify({
    pairs: evaluation.length,
    rawBrier: brier((score) => score),
    calibratedBrier: brier(calibrator.estimate),
  }) + '\n',
);
await writeJsonAtomic(outputFile, artifact);
