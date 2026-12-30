import assert from "node:assert/strict";
import test from "node:test";
import { createBackup, planImport } from "../scripts/tracker-backup.mjs";

const job = {
  id: "fixture-1", company: "Example Workshop", title: "Technician",
  applyUrl: "https://jobs.example.invalid/1", status: "Interview",
  interviewAt: "2027-06-03T12:00:00Z", appliedAt: null, matchScore: 80,
  matchedKeywords: ["maintenance"], actionNeeded: true, outcomeReason: "Call scheduled",
};

test("portable job details round trip without configuration, files or approvals", () => {
  const backup = createBackup([{
    ...job, privateSetting: "omit", tailoredPdfFile: "fixture.pdf",
    tailoredCvApproval: { fileName: "fixture.pdf" }, googleEventId: "local", caldavSynced: true,
  }]);
  assert.deepEqual(backup, { version: 1, jobs: [job] });
  assert.deepEqual(planImport(JSON.parse(JSON.stringify(backup)), []), { added: [job], duplicates: 0 });
});

test("skip matching IDs or normalized URLs, including repeats within the file", () => {
  const existing = [{ ...job, applyUrl: "https://jobs.example.invalid/" }];
  const manual = { ...job, id: "manual", applyUrl: "" };
  const next = { ...manual, id: "next" };
  const incoming = { ...job, id: "new" };
  const backup = createBackup([
    job, { ...job, id: "other", applyUrl: "https://JOBS.example.invalid:443" },
    manual, next, incoming, incoming, { ...incoming, id: "another" },
  ]);
  assert.deepEqual(planImport(backup, existing), { added: [manual, next, incoming], duplicates: 4 });
  assert.equal(existing.length, 1);
});

test("reject malformed backups and validate every row, even a duplicate", () => {
  for (const bad of [null, [], { version: 2, jobs: [] }, { version: 1, jobs: {} },
    { version: 1, jobs: [], profile: {} }]) {
    assert.throws(() => planImport(bad, []), /version 1/);
  }
  for (const invalid of [null, {}, { id: "" }, { title: " " }, { status: "unknown" },
    { applyUrl: "file:///tmp/fixture" }, { applyUrl: "https://user@jobs.example.invalid" },
    { matchedKeywords: [42] }, { actionNeeded: "true" }, { matchScore: -1 },
    { interviewAt: "invalid" }, { tailoredCvApproval: {} }, { extra: "unexpected" }]) {
    const row = invalid === null || !Object.keys(invalid).length ? invalid : { ...job, ...invalid };
    assert.throws(() => planImport({ version: 1, jobs: [job, row] }, []), /row 2/);
  }
});
