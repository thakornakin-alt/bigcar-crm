import assert from "node:assert/strict";
import test from "node:test";
import { emptyCatalogJob, queueCatalogJob, claimCatalogJob, finishCatalogJob } from "../scripts/chatfuel-catalog-job.mjs";

test("job lease prevents duplicate processing and discards a result superseded by a new event", () => {
  const queued = queueCatalogJob(emptyCatalogJob, "first", false);
  const claimed = claimCatalogJob(queued, "worker-a", 1000);
  assert.equal(claimCatalogJob(claimed, "worker-b", 1001), null);
  const next = queueCatalogJob(claimed, "new-booking", false);
  const released = finishCatalogJob(next, claimed, { result: { totalEligible: 100 } }, 1002);
  assert.equal(released.generation, "new-booking");
  assert.equal(released.result, null);
  assert.equal(released.pending, true);
  assert.ok(claimCatalogJob(released, "worker-b", 1003));
  const regained = claimCatalogJob(claimed, "new-worker", 181001);
  assert.equal(finishCatalogJob(regained, claimed, { result: { totalEligible: 100 } }, 181002), null);
});

test("failed plan clears old results, records pause count and retries with backoff", () => {
  const claimed = claimCatalogJob(queueCatalogJob(emptyCatalogJob, "first", false), "worker", 1000);
  const failure = finishCatalogJob(claimed, claimed, { error: "source-unavailable:line", pause: 12 }, 1001);
  assert.equal(failure.result, null);
  assert.equal(failure.pause, 12);
  assert.equal(claimCatalogJob(failure, "too-early", 61000), null);
  assert.equal(queueCatalogJob(failure, "periodic", true), null);
  assert.ok(claimCatalogJob(failure, "retry", 61001));
  const retry = claimCatalogJob(failure, "retry", 61001);
  const done = finishCatalogJob(retry, retry, { result: { totalEligible: 8 } }, 61002);
  assert.equal(done.error, null);
  assert.equal(done.pause, null);
  assert.equal(done.result.totalEligible, 8);
});
