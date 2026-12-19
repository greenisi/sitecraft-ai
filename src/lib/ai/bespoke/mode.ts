import type { ModelTier } from '../models';

/**
 * Which builds take the bespoke path.
 *
 * Bespoke generation makes several model calls instead of one and writes far
 * more code, so it costs more and takes longer. It is on for the paid tiers
 * and off for the free one. `SITECRAFT_BESPOKE` overrides that without a
 * deploy: `off` sends every build down the standard path, `all` sends every
 * build down the bespoke one.
 */
export const BESPOKE_TIERS: readonly ModelTier[] = ['pro-build', 'architect'];

export function isBespokeBuild(tier: ModelTier | undefined, env: string | undefined = process.env.SITECRAFT_BESPOKE): boolean {
  const setting = (env ?? '').trim().toLowerCase();
  if (setting === 'off' || setting === '0' || setting === 'false') return false;
  if (setting === 'all') return true;
  return tier !== undefined && BESPOKE_TIERS.includes(tier);
}
