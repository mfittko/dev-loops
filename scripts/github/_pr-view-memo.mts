// Per-invocation memo for `gh pr view --json` reads. The caller owns the Map, so
// nothing is shared across invocations. With no memo, `load` runs on every call.
export function readPrViewOnce<T>({ repo, pr, fields }: { repo: string; pr: number | string; fields: string }, memo: Map<string, Promise<T>> | null | undefined, load: () => T | Promise<T>): T | Promise<T> {
  if (!memo) return load();
  // The key ignores how `load` fetches, so the first loader's result (including a REST fallback) serves later identical reads.
  const key = `${repo}#${pr}#${fields}`;
  if (!memo.has(key)) {
    // A rejected read is evicted so a retry fetches again.
    memo.set(key, Promise.resolve().then(load).catch((error) => { memo.delete(key); throw error; }));
  }
  return memo.get(key)!; // cast: set above when it was missing.
}
