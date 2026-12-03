import { describe, expect, it } from "vitest";
import {
  createExternalCandidateFixture,
  createIncomingRecordFixture,
  RELEASE_BENCHMARK_FIXTURE,
} from "../../scripts/release-benchmark-fixtures.mjs";
import { summarizeSamples } from "../../scripts/run-release-benchmarks.mjs";

describe("release benchmark fixtures", () => {
  it("supplies the release-scale Incoming records without checked-in repository data", () => {
    const records = createIncomingRecordFixture();
    expect(records).toHaveLength(RELEASE_BENCHMARK_FIXTURE.incomingRecordCount);
    expect(records[0]).toMatchObject({
      ownerId: "owner-00",
      path: "src/generated/00000.txt",
      itemStatus: "modified",
    });
    expect(records.at(-1)?.path).toBe("src/generated/09999.txt");
  });

  it("keeps nested, duplicate, cycle and cross-repository scheduler candidates explicit", () => {
    const candidates = createExternalCandidateFixture();
    expect(candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "nested-a", parentId: "external-a" }),
      expect.objectContaining({ id: "duplicate-nested-a", parentId: "external-b" }),
      expect.objectContaining({ id: "cycle-candidate", repositoryUuid: "primary" }),
      expect.objectContaining({ id: "foreign-owner", repositoryUuid: "foreign" }),
    ]));
  });

  it("reports machine-readable p50 and p95 summaries", () => {
    expect(summarizeSamples([4, 1, 3, 2])).toEqual({
      samplesMs: [4, 1, 3, 2],
      p50Ms: 2,
      p95Ms: 4,
    });
    expect(() => summarizeSamples([])).toThrow("Benchmark samples");
  });
});
