import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { summarizeInStore } from "./pos-in-store";

describe("summarizeInStore", () => {
  it("is all zeros with no sales", () => {
    assert.deepEqual(summarizeInStore([]), { revenue: 0, sales_count: 0, avg_ticket: 0 });
  });
  it("sums revenue and averages the ticket (numeric strings from PostgREST ok)", () => {
    assert.deepEqual(summarizeInStore([{ total_amount: 1000 }, { total_amount: "250.50" }, { total_amount: 100 }]), {
      revenue: 1350.5,
      sales_count: 3,
      avg_ticket: 450.17,
    });
  });
});
