// In-memory sliding-window limiter (same approach as the repair receipt scan): per key,
// `limit` hits per `windowMs`. Returns 0 when allowed (and records the hit), else the seconds to wait.
export function createThrottle(limit: number, windowMs: number, now: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  return {
    hit(key: string): number {
      const t = now();
      const recent = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return Math.max(1, Math.ceil((recent[0] + windowMs - t) / 1000));
      }
      recent.push(t);
      hits.set(key, recent);
      // Opportunistic cleanup so idle keys do not pile up.
      if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((x) => t - x < windowMs)) hits.delete(k);
      return 0;
    },
    /** Undo the last hit of a key (e.g. the request was rejected before any costly work). */
    release(key: string) {
      hits.get(key)?.pop();
    },
  };
}
