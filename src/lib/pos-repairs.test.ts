import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_RECEIPT_BYTES,
  computeRepairStats,
  collectCredit,
  computeRepairTotals,
  creditExceeds,
  formatTicket,
  isOpenStatus,
  median,
  nextStatus,
  parseImageDataUrl,
  parseTicketQuery,
  warrantyStatus,
  type RepairStatsJob,
} from "./pos-repairs";

describe("computeRepairTotals", () => {
  const base = { laborCost: 0, discount: 0, creditAmount: 0, parts: [], payments: [] };
  it("adds labour and parts, less the discount", () => {
    const t = computeRepairTotals({
      ...base,
      laborCost: 1500,
      discount: 500,
      parts: [
        { quantity: 1, unitCost: 4000, unitPrice: 6000 },
        { quantity: 2, unitCost: 100, unitPrice: 250 },
      ],
    });
    assert.deepEqual([t.partsPrice, t.partsCost, t.total, t.profit], [6500, 4200, 7500, 3300]);
  });
  it("nets deposits, payments and refunds, and subtracts credit", () => {
    const t = computeRepairTotals({
      ...base,
      laborCost: 3000,
      creditAmount: 1000,
      payments: [
        { kind: "deposit", amount: 1500 },
        { kind: "payment", amount: 700 },
        { kind: "refund", amount: 200 },
      ],
    });
    assert.equal(t.paid, 2000);
    assert.equal(t.balanceDue, 0);
  });
  it("reports a refund owed when the deposit exceeds the bill", () => {
    const t = computeRepairTotals({ ...base, laborCost: 1000, payments: [{ kind: "deposit", amount: 1500 }] });
    assert.equal(t.balanceDue, -500);
  });
  it("never lets a discount make the total negative", () => {
    assert.equal(computeRepairTotals({ ...base, laborCost: 100, discount: 500 }).total, 0);
  });
});

describe("workflow", () => {
  it("steps through the repair", () => {
    assert.equal(nextStatus("RECEIVED"), "DIAGNOSING");
    assert.equal(nextStatus("WAITING_PARTS"), "IN_REPAIR");
    assert.equal(nextStatus("IN_REPAIR"), "READY");
    assert.equal(nextStatus("READY"), null);
  });
  it("knows which jobs are still open", () => {
    assert.equal(isOpenStatus("READY"), true);
    assert.equal(isOpenStatus("COLLECTED"), false);
    assert.equal(isOpenStatus("CANCELLED"), false);
  });
});

describe("warrantyStatus", () => {
  const collectedAt = new Date("2026-09-01T10:00:00Z");
  it("covers the device for the warranty period after collection", () => {
    const w = warrantyStatus({ collectedAt, warrantyDays: 30 }, new Date("2026-09-20T00:00:00Z"));
    assert.equal(w.active, true);
    assert.equal(w.until?.toISOString(), "2026-10-01T10:00:00.000Z");
  });
  it("expires after it", () => {
    assert.equal(warrantyStatus({ collectedAt, warrantyDays: 30 }, new Date("2026-10-02T00:00:00Z")).active, false);
  });
  it("has no cover before collection or without warranty days", () => {
    assert.equal(warrantyStatus({ collectedAt: null, warrantyDays: 30 }).until, null);
    assert.equal(warrantyStatus({ collectedAt, warrantyDays: 0 }).active, false);
  });
});

describe("tickets", () => {
  it("formats with padding", () => {
    assert.equal(formatTicket(42), "R-0042");
    assert.equal(formatTicket(12345), "R-12345");
  });
  it("parses what staff type or scan, never phone numbers", () => {
    for (const q of ["R-0042", "r42", "#42", "42", " R-42 "]) assert.equal(parseTicketQuery(q), 42);
    assert.equal(parseTicketQuery("0661223344"), null);
    assert.equal(parseTicketQuery("iphone"), null);
    assert.equal(parseTicketQuery("0"), null);
  });
});

describe("parseImageDataUrl", () => {
  it("accepts a JPEG data URL and measures it", () => {
    assert.deepEqual(parseImageDataUrl("data:image/jpeg;base64,/9j/4AAQ"), { mimeType: "image/jpeg", base64: "/9j/4AAQ", bytes: 6 });
  });
  it("refuses other types and malformed input", () => {
    assert.equal(parseImageDataUrl("data:image/svg+xml;base64,PHN2Zz4="), null);
    assert.equal(parseImageDataUrl("data:text/html;base64,PGh0bWw+"), null);
    assert.equal(parseImageDataUrl("https://example.com/r.jpg"), null);
    assert.equal(parseImageDataUrl("data:image/png;base64,not base64!"), null);
  });
  it("refuses images over the size limit", () => {
    const big = "A".repeat(Math.ceil((MAX_RECEIPT_BYTES * 4) / 3) + 8);
    assert.equal(parseImageDataUrl(`data:image/png;base64,${big}`), null);
  });
});

const d = (s: string) => new Date(`${s}T12:00:00Z`);
function job(o: Partial<RepairStatsJob>): RepairStatsJob {
  return {
    status: "RECEIVED",
    deviceModel: "iPhone 13",
    warrantyOfId: null,
    createdAt: d("2026-09-10"),
    readyAt: null,
    collectedAt: null,
    laborCost: 0,
    discount: 0,
    creditAmount: 0,
    parts: [],
    payments: [],
    ...o,
  };
}
const range = { from: new Date("2026-09-01T00:00:00Z"), to: new Date("2026-09-30T23:59:59Z") };
const now = d("2026-09-29");

describe("median", () => {
  it("handles empty, odd and even lists", () => {
    assert.equal(median([]), null);
    assert.equal(median([5, 1, 3]), 3);
    assert.equal(median([4, 1, 3, 2]), 2.5);
  });
});

describe("computeRepairStats", () => {
  it("counts money on collection, not on drop-off", () => {
    const s = computeRepairStats(
      [
        job({
          status: "COLLECTED",
          createdAt: d("2026-08-28"),
          readyAt: d("2026-09-01"),
          collectedAt: d("2026-09-02"),
          laborCost: 1000,
          parts: [{ quantity: 1, unitCost: 3000, unitPrice: 5000 }],
          creditAmount: 500,
        }),
        job({ status: "IN_REPAIR", laborCost: 2000 }),
      ],
      [],
      range,
      now
    );
    assert.equal(s.received, 1);
    assert.equal(s.collected, 1);
    assert.equal(s.revenue, 6000);
    assert.equal(s.partsCost, 3000);
    assert.equal(s.profit, 3000);
    assert.equal(s.averageTicket, 6000);
    assert.equal(s.creditGiven, 500);
    assert.equal(s.medianTurnaroundDays, 4);
    assert.equal(s.seriesUnit, "day");
    assert.equal(s.series.length, 30);
    assert.equal(s.series.find((b) => b.key === "2026-09-02")?.revenue, 6000);
    assert.equal(s.series.find((b) => b.key === "2026-09-10")?.received, 1);
  });
  it("nets counter payments by method and ignores those outside the period", () => {
    const s = computeRepairStats(
      [],
      [
        { kind: "deposit", amount: 1000, method: "cash", createdAt: d("2026-09-05") },
        { kind: "refund", amount: 200, method: "cash", createdAt: d("2026-09-06") },
        { kind: "payment", amount: 700, method: "card", createdAt: d("2026-09-07") },
        { kind: "payment", amount: 999, method: "cash", createdAt: d("2026-08-31") },
      ],
      range,
      now
    );
    assert.equal(s.cashTaken, 800);
    assert.equal(s.cardTaken, 700);
  });
  it("groups device models regardless of case and spacing", () => {
    const s = computeRepairStats(
      [job({ deviceModel: "iPhone 13 Pro" }), job({ deviceModel: " iphone  13 pro" }), job({ deviceModel: "Galaxy S22" })],
      [],
      range,
      now
    );
    assert.equal(s.topDevices[0].model, "iPhone 13 Pro");
    assert.equal(s.topDevices[0].count, 2);
    assert.equal(s.topDevices.length, 2);
  });
  it("reports what is in the shop right now", () => {
    const s = computeRepairStats(
      [
        job({ status: "READY", createdAt: d("2026-09-01"), readyAt: d("2026-09-10"), laborCost: 1500, payments: [{ kind: "deposit", amount: 500 }] }),
        job({ status: "READY", readyAt: d("2026-09-27") }),
        job({ status: "WAITING_PARTS", payments: [{ kind: "deposit", amount: 800 }] }),
        job({ status: "CANCELLED" }),
      ],
      [],
      range,
      now
    );
    assert.equal(s.openCount, 3);
    assert.deepEqual(s.openByStatus, [
      { status: "WAITING_PARTS", count: 1 },
      { status: "READY", count: 2 },
    ]);
    assert.equal(s.openBalanceDue, 1000);
    assert.equal(s.stalePickups, 1);
    assert.equal(s.oldestOpenDays, 28);
    assert.equal(s.cancelled, 1);
  });
  it("counts warranty returns opened in the period", () => {
    assert.equal(computeRepairStats([job({ warrantyOfId: "abc" }), job({})], [], range, now).warrantyReturns, 1);
  });
  it("switches to monthly buckets for a long period", () => {
    const s = computeRepairStats(
      [job({ status: "COLLECTED", collectedAt: d("2026-03-15"), laborCost: 100 })],
      [],
      { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2026-12-31T23:59:59Z") },
      now
    );
    assert.equal(s.seriesUnit, "month");
    assert.equal(s.series.length, 12);
    assert.equal(s.series[2].key, "2026-03");
    assert.equal(s.series[2].collected, 1);
  });
  it("buckets by the caller's clock", () => {
    // 23:30 UTC on the 2nd is already the 3rd in Algeria (UTC+1).
    const s = computeRepairStats(
      [job({ status: "COLLECTED", createdAt: d("2026-09-01"), collectedAt: new Date("2026-09-02T23:30:00Z"), laborCost: 100 })],
      [],
      range,
      now,
      60
    );
    assert.equal(s.series.find((b) => b.key === "2026-09-03")?.collected, 1);
  });
});

describe("collectCredit", () => {
  const job = { laborCost: 1000, discount: 0, partsPrice: 500, paidAmount: 0, creditAmount: 0, amountNow: 0 };
  it("is 0 when the ticket is fully paid at the counter", () => {
    assert.equal(collectCredit({ ...job, amountNow: 1500 }), 0);
    assert.equal(collectCredit({ ...job, paidAmount: 1500 }), 0);
  });
  it("is the remainder when part-paid", () => {
    assert.equal(collectCredit({ ...job, paidAmount: 400, amountNow: 600 }), 500);
    assert.equal(collectCredit({ ...job, discount: 100 }), 1400);
  });
  it("is 0 when a deposit covers everything (refund instead)", () => {
    assert.equal(collectCredit({ ...job, paidAmount: 2000 }), 0);
  });
  it("refund-only ticket: net-negative paid is owed as credit, a discount-wiped bill is 0", () => {
    assert.equal(collectCredit({ laborCost: 0, discount: 0, partsPrice: 0, paidAmount: -50, creditAmount: 0, amountNow: 0 }), 50);
    assert.equal(collectCredit({ laborCost: 100, discount: 500, partsPrice: 0, paidAmount: 0, creditAmount: 0, amountNow: 0 }), 0);
  });
  it("counts credit already on the ticket as settled", () => {
    assert.equal(collectCredit({ ...job, creditAmount: 1500 }), 0);
  });
  it("rounds to cents like the SQL function", () => {
    assert.equal(collectCredit({ ...job, partsPrice: 0.1 + 0.2, laborCost: 0, amountNow: 0.1 }), 0.2);
  });
  it("never goes negative when amount_now exceeds what is owed", () => {
    assert.equal(collectCredit({ ...job, amountNow: 9999 }), 0);
  });
});

describe("creditExceeds", () => {
  it("max_credit 0 refuses any real credit but tolerates rounding noise", () => {
    assert.equal(creditExceeds(0, 0), false);
    assert.equal(creditExceeds(0.005, 0), false);
    assert.equal(creditExceeds(0.01, 0), true);
  });
  it("max_credit > 0 allows up to it", () => {
    assert.equal(creditExceeds(50, 50), false);
    assert.equal(creditExceeds(50.005, 50), false);
    assert.equal(creditExceeds(50.01, 50), true);
    assert.equal(creditExceeds(20, 50), false);
  });
});
