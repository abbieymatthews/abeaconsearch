import { expect, it } from 'vitest';
import { fitIdentityCalibration, identityCalibration } from './confidence.js';

it('pools out-of-order observed frequencies and does not extrapolate above observed confidence', () => {
  const artifact = fitIdentityCalibration([
    { score: 0.1, sameEntity: false },
    { score: 0.8, sameEntity: true },
    { score: 0.9, sameEntity: false },
    { score: 0.9, sameEntity: true },
  ]);
  const calibration = identityCalibration(artifact);
  expect(calibration.estimate(0.1)).toBe(0);
  expect(calibration.estimate(0.8)).toBeCloseTo(2 / 3);
  expect(calibration.estimate(0.9)).toBeCloseTo(2 / 3);
  expect(calibration.estimate(1)).toBeCloseTo(2 / 3);
  expect(() =>
    fitIdentityCalibration([
      { score: 0.1, sameEntity: false },
      { score: 0.9, sameEntity: false },
    ]),
  ).toThrow('both');
});
