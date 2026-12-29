/**
 * Split dispatch groups into waves for bounded concurrency. Each wave holds the
 * groups that can run at the same time.
 *
 * @param {Array<unknown>} groups
 * @param {number} maxParallel - Concurrency cap
 * @returns {Array<Array<unknown>>} Array of waves
 */
export function scheduleParallelWaves<T>(groups: T[], maxParallel = 3): T[][] {
  if (groups.length === 0) return [];

  const waves: T[][] = [];
  let i = 0;

  while (i < groups.length) {
    const wave = [];
    while (wave.length < maxParallel && i < groups.length) {
      wave.push(groups[i]);
      i++;
    }
    waves.push(wave);
  }

  return waves;
}
