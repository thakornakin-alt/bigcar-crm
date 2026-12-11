export const emptyCatalogJob = {
  generation: "", pending: false, lease: null, retryAt: 0, failures: 0,
  checkedAt: null, result: null, error: null, pause: null
};

export function queueCatalogJob(job, generation, periodic) {
  if (periodic && job.pending) return null;
  return { ...job, generation, pending: true, result: null,
    ...(periodic ? {} : { retryAt: 0, failures: 0 }) };
}

export function claimCatalogJob(job, id, now) {
  if (!job.pending || job.retryAt > now || (job.lease && job.lease.expiresAt > now)) return null;
  return { ...job, lease: { id, expiresAt: now + 180_000 } };
}

export function finishCatalogJob(job, claimed, outcome, now) {
  if (!claimed.lease || job.lease?.id !== claimed.lease.id) return null;
  if (job.generation !== claimed.generation) return { ...job, lease: null };
  const checkedAt = new Date(now).toISOString();
  if ("error" in outcome) {
    const failures = Math.min(job.failures + 1, 6);
    return { ...job, lease: null, checkedAt, error: outcome.error, pause: outcome.pause,
      result: null, pending: true, failures, retryAt: now + 60_000 * 2 ** (failures - 1) };
  }
  return { ...job, lease: null, checkedAt, pending: false, retryAt: 0, failures: 0,
    result: outcome.result, error: null, pause: null };
}
