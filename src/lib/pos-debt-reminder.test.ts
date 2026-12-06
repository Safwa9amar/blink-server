import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDailyCap, debtReminderSms, remindedRecently, reminderAmount } from "./pos-debt-reminder";

describe("debt reminder SMS", () => {
  it("writes the amount the way each language reads it", () => {
    assert.equal(reminderAmount(11510, "ar"), "11\u00a0510,00\u00a0دج");
    assert.equal(reminderAmount(11510, "fr"), "11 510,00 DA");
    assert.equal(reminderAmount(1234567.5, "en"), "1,234,567.50 DA");
    // Arabic: no ordinary space inside an amount, so a phone cannot wrap or reorder it.
    assert.equal(reminderAmount(14630, "ar"), "14\u00a0630,00\u00a0دج");
    assert.equal(/ /.test(reminderAmount(14630, "ar")), false);
    // French and English stay plain GSM text (one SMS part).
    assert.equal(/\u00a0/.test(reminderAmount(14630, "fr") + reminderAmount(14630, "en")), false);
    assert.equal(reminderAmount(20, "ar"), "20,00\u00a0دج");
  });
  it("names the customer, the amount and the shop, in Arabic by default wording", () => {
    const t = debtReminderSms({ name: " hamza ", balance: 750, shop: "Sinta tmtm" }, "ar");
    assert.equal(t, "مرحبا hamza، نذكّركم بلطف أن المبلغ الباقي عليكم لدى «Sinta tmtm» هو 750,00\u00a0دج. شكرا لكم.");
  });
  it("still reads well without a shop name, in French and English", () => {
    assert.equal(debtReminderSms({ name: "Ali", balance: 100, shop: null }, "fr"), "Bonjour Ali, petit rappel : il vous reste 100,00 DA à régler chez nous. Merci.");
    assert.equal(debtReminderSms({ name: "Ali", balance: 100, shop: "" }, "en"), "Hello Ali, a friendly reminder: you still owe 100.00 DA at our shop. Thank you.");
  });
  it("never exceeds 480 characters", () => {
    assert.ok(debtReminderSms({ name: "x".repeat(900), balance: 1, shop: null }, "ar").length <= 480);
  });
  it("refuses a second reminder within the hour, allows it after", () => {
    const now = new Date("2026-12-06T12:00:00Z");
    assert.equal(remindedRecently("2026-12-06T11:30:00Z", now), true);
    assert.equal(remindedRecently("2026-12-06T10:59:00Z", now), false);
    assert.equal(remindedRecently(null, now), false);
    assert.equal(remindedRecently("not a date", now), false);
  });
  it("caps a store's reminders per day, per store, and gives a slot back on failure", () => {
    const cap = createDailyCap(2);
    const d1 = new Date("2026-12-06T08:00:00Z");
    assert.equal(cap.take("a", d1), true);
    assert.equal(cap.take("a", d1), true);
    assert.equal(cap.take("a", d1), false);
    assert.equal(cap.take("b", d1), true);
    cap.release("a", d1);
    assert.equal(cap.take("a", d1), true);
    assert.equal(cap.take("a", new Date("2026-12-07T08:00:00Z")), true);
  });
});
