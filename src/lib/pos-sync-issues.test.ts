import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toSyncIssue } from "./pos-sync-issues";

describe("pos-sync-issues", () => {
  it("shapes a row for the review list, with the till's name and who made the sale", () => {
    const issue = toSyncIssue({
      id: "i1", kind: "price_differs", severity: "review", details: { receipt_no: "2-000481", sale_id: "s1" },
      created_at: "2026-12-06T10:00:00Z", resolved_at: null,
      device: { name: "Counter 2", code: 2 },
      op: { occurred_at: "2026-12-06T09:00:00Z", staff: { name: "Amine" } },
    });
    assert.deepEqual(issue, {
      id: "i1", kind: "price_differs", severity: "review", details: { receipt_no: "2-000481", sale_id: "s1" },
      created_at: "2026-12-06T10:00:00Z", resolved_at: null,
      till_name: "Counter 2", occurred_at: "2026-12-06T09:00:00Z", staff_name: "Amine",
    });
  });
  it("copes with a retired till, a deleted staff member and odd details", () => {
    const issue = toSyncIssue({ id: "i2", kind: "late_offline", severity: "review", details: null, created_at: "c", resolved_at: "r", device: null, op: null });
    assert.deepEqual([issue.till_name, issue.occurred_at, issue.staff_name, issue.details], [null, null, null, {}]);
  });
});
