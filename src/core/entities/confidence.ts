import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const probability = z.number().finite().min(0).max(1);
const pairSchema = z.object({ score: probability, sameEntity: z.boolean() });
const artifactSchema = z.object({
  model: z.literal('identity-link-v1'),
  blocks: z
    .array(z.object({ upper: probability, probability }))
    .min(1)
    .max(100_000),
});
type Artifact = z.infer<typeof artifactSchema>;

export interface IdentityCalibration {
  estimate(score: number): number;
}

/** Fit isotonic regression with pooled adjacent violators; equal input scores share a bin. */
export function fitIdentityCalibration(input: unknown): Artifact {
  const pairs = z
    .array(pairSchema)
    .min(2)
    .max(100_000)
    .parse(input)
    .sort((a, b) => a.score - b.score);
  if (!pairs.some(({ sameEntity }) => sameEntity) || !pairs.some(({ sameEntity }) => !sameEntity))
    throw new Error('Calibration requires both same-entity and different-entity examples');
  const bins: { upper: number; positives: number; count: number }[] = [];
  for (const { score, sameEntity } of pairs) {
    const last = bins.at(-1);
    if (last?.upper === score) {
      last.positives += Number(sameEntity);
      last.count += 1;
    } else bins.push({ upper: score, positives: Number(sameEntity), count: 1 });
  }
  const blocks: typeof bins = [];
  for (const bin of bins) {
    blocks.push(bin);
    while (blocks.length > 1) {
      const right = blocks.at(-1)!;
      const left = blocks.at(-2)!;
      if (left.positives * right.count <= right.positives * left.count) break;
      blocks.splice(-2, 2, {
        upper: right.upper,
        positives: left.positives + right.positives,
        count: left.count + right.count,
      });
    }
  }
  return {
    model: 'identity-link-v1',
    blocks: blocks.map(({ upper, positives, count }) => ({
      upper,
      probability: positives / count,
    })),
  };
}

export function identityCalibration(input: unknown): IdentityCalibration {
  const { blocks } = artifactSchema.parse(input);
  if (
    blocks.some(
      (block, i) =>
        i > 0 &&
        (block.upper <= blocks[i - 1]!.upper || block.probability < blocks[i - 1]!.probability),
    )
  )
    throw new Error(
      'Calibration blocks must have increasing score limits and monotone probabilities',
    );
  return {
    estimate(score) {
      // Unobserved high scores must not increase confidence.
      const block = blocks.find(({ upper }) => score <= upper);
      return block?.probability ?? Math.min(score, blocks.at(-1)!.probability);
    },
  };
}

export async function loadIdentityCalibration(file: string): Promise<IdentityCalibration> {
  return identityCalibration(JSON.parse(await readFile(file, 'utf8')));
}
