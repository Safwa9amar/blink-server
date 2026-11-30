import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildIlikeOr,
  buildInOr,
  customerHit,
  detectIntent,
  expenseHit,
  fuzzyMatches,
  hrefs,
  likeTerms,
  mergeHits,
  orderHit,
  orderStatusCode,
  packHit,
  poRef,
  productHit,
  purchaseOrderHit,
  RANK,
  rankHit,
  repairHit,
  saleHit,
  sanitizeTerm,
  sortByRank,
  stockStatus,
  supplierHit,
  trigramSimilarity,
} from "./pos-search";

describe("detectIntent", () => {
  it("barcode: 8-14 digits", () => {
    for (const q of ["12345678", "6111035000430", "12345678901234"]) {
      const i = detectIntent(q);
      assert.equal(i.type, "barcode");
      assert.equal(i.barcode, q);
      assert.equal(i.filter, null);
    }
  });
  it("7 or 15 digits are plain text", () => {
    assert.equal(detectIntent("1234567").type, "text");
    assert.equal(detectIntent("123456789012345").type, "text");
  });
  it("barcode with Arabic-Indic digits", () => {
    const i = detectIntent("٦١١١٠٣٥٠٠٠٤٣٠");
    assert.equal(i.type, "barcode");
    assert.equal(i.barcode, "6111035000430");
  });
  it("phone: 0 + mobile", () => {
    for (const q of ["0555123456", "0666123456", "0777123456", "0555 12 34 56", "0555-12-34-56", "0555.12.34.56"]) {
      const i = detectIntent(q);
      assert.equal(i.type, "phone", q);
      assert.equal(i.phoneKey, q.replace(/\D/g, "").slice(-9));
    }
  });
  it("phone: +213 / 213 / 00213 forms", () => {
    for (const q of ["+213555123456", "+213 555 12 34 56", "213555123456", "00213555123456", "+213 (555) 123 456"]) {
      const i = detectIntent(q);
      assert.equal(i.type, "phone", q);
      assert.equal(i.phoneKey, "555123456", q);
    }
  });
  it("phone with Arabic-Indic digits and +213", () => {
    const i = detectIntent("+٢١٣ ٥٥٥ ١٢٣ ٤٥٦");
    assert.equal(i.type, "phone");
    assert.equal(i.phoneKey, "555123456");
    const j = detectIntent("٠٥٥٥١٢٣٤٥٦");
    assert.equal(j.type, "phone");
    assert.equal(j.phoneKey, "555123456");
  });
  it("a 10-digit number starting 05-07 is a phone but also a barcode candidate", () => {
    const i = detectIntent("0555123456");
    assert.equal(i.type, "phone");
    assert.equal(i.barcode, "0555123456");
  });
  it("not a mobile: 0 + 4/8/9 prefix, wrong length", () => {
    assert.equal(detectIntent("0455123456").phoneKey, null);
    assert.equal(detectIntent("055512345").phoneKey, null);
    assert.equal(detectIntent("05551234567").phoneKey, null);
    assert.equal(detectIntent("0555123456").phoneKey, "555123456");
  });
  it("ref: #token", () => {
    const i = detectIntent("#A1B2C3");
    assert.equal(i.type, "ref");
    assert.equal(i.ref, "a1b2c3");
    assert.equal(detectIntent("#123").ref, "123");
    assert.equal(detectIntent("#٤٢").ref, "42");
  });
  it("ref: bare token with s: o: r: prefix", () => {
    assert.equal(detectIntent("r:42").type, "ref");
    assert.equal(detectIntent("r:42").ref, "42");
    assert.deepEqual(detectIntent("s:AB12CD34").filter, ["sale"]);
    assert.equal(detectIntent("s:AB12CD34").ref, "ab12cd34");
    assert.equal(detectIntent("o:a1b2c3").type, "ref");
  });
  it("s:john is text, not a ref (no digit)", () => {
    const i = detectIntent("s:john");
    assert.equal(i.type, "text");
    assert.equal(i.text, "john");
  });
  it("prefix filters", () => {
    assert.deepEqual(detectIntent("p: iphone").filter, ["product"]);
    assert.deepEqual(detectIntent("k:summer").filter, ["pack"]);
    assert.deepEqual(detectIntent("c:ahmed").filter, ["customer"]);
    assert.deepEqual(detectIntent("s:ahmed").filter, ["sale"]);
    assert.deepEqual(detectIntent("o:ahmed").filter, ["order"]);
    assert.deepEqual(detectIntent("r:ahmed").filter, ["repair"]);
    assert.deepEqual(detectIntent("f:acme").filter, ["supplier", "purchase_order"]);
    assert.deepEqual(detectIntent("e:rent").filter, ["expense"]);
    assert.equal(detectIntent("p: iPhone  13").text, "iphone 13");
  });
  it("unknown prefix stays text", () => {
    const i = detectIntent("x:foo");
    assert.equal(i.filter, null);
    assert.equal(i.text, "x:foo");
  });
  it("barcode under a prefix", () => {
    const i = detectIntent("p:6111035000430");
    assert.equal(i.type, "barcode");
    assert.deepEqual(i.filter, ["product"]);
  });
  it("normalises and caps the query at 100 chars", () => {
    const i = detectIntent("é".repeat(300));
    assert.equal(i.text.length, 100);
    assert.equal(i.text, "e".repeat(100));
  });
  it("plain text", () => {
    const i = detectIntent("  Café  Latte ");
    assert.equal(i.type, "text");
    assert.equal(i.text, "cafe latte");
    assert.equal(i.barcode, null);
    assert.equal(i.phoneKey, null);
    assert.equal(i.ref, null);
  });
  it("empty", () => {
    assert.equal(detectIntent("").text, "");
    assert.equal(detectIntent("").type, "text");
  });
});

describe("rankHit", () => {
  it("orders exact > starts-with > word-start > contains > none", () => {
    assert.equal(rankHit("rice", ["Rice"]), RANK.exact);
    assert.equal(rankHit("rice", ["Rice basmati"]), RANK.startsWith);
    assert.equal(rankHit("rice", ["Basmati rice"]), RANK.wordStart);
    assert.equal(rankHit("rice", ["Licerice"]), RANK.contains);
    assert.equal(rankHit("rice", ["Pasta"]), RANK.none);
    assert.ok(RANK.exact > RANK.startsWith && RANK.startsWith > RANK.wordStart && RANK.wordStart > RANK.contains && RANK.contains > RANK.none);
  });
  it("takes the best field", () => {
    assert.equal(rankHit("6111", ["Biscuit", "6111035000430"]), RANK.startsWith);
    assert.equal(rankHit("biscuit", ["Biscuit", "x"]), RANK.exact);
  });
  it("is accent / case / Arabic-insensitive", () => {
    assert.equal(rankHit("cafe", ["CAFÉ"]), RANK.exact);
    assert.equal(rankHit("احمد", ["أحمد بن علي"]), RANK.startsWith);
    assert.equal(rankHit("٥٥٥", ["0555123456"]), RANK.contains);
  });
  it("multi-word queries match when every word is present", () => {
    assert.equal(rankHit("13 iphone", ["iPhone 13 Pro"]), RANK.wordStart);
    assert.equal(rankHit("iphone 15", ["iPhone 13 Pro"]), RANK.none);
    assert.equal(rankHit("pho 13", ["iPhone 13 Pro"]), RANK.contains);
  });
  it("empty query / fields match nothing", () => {
    assert.equal(rankHit("", ["x"]), 0);
    assert.equal(rankHit("x", [null, undefined, ""]), 0);
  });
  it("sortByRank sorts by rank then label, stably", () => {
    const items = ["Basmati rice", "Rice", "Rice basmati", "Brown rice", "Arborio rice"].map((t) => ({ t, r: rankHit("rice", [t]) }));
    const sorted = sortByRank(items, (x) => x.r, (x) => x.t).map((x) => x.t);
    assert.deepEqual(sorted, ["Rice", "Rice basmati", "Arborio rice", "Basmati rice", "Brown rice"]);
  });
});

describe("trigramSimilarity / fuzzyMatches", () => {
  it("identical = 1, disjoint = 0", () => {
    assert.equal(trigramSimilarity("rice", "RICE"), 1);
    assert.equal(trigramSimilarity("abc", "xyz"), 0);
    assert.equal(trigramSimilarity("", "abc"), 0);
  });
  it("typos stay above the threshold, unrelated words below", () => {
    assert.ok(trigramSimilarity("samsung", "samsng") >= 0.35);
    assert.ok(trigramSimilarity("iphone", "ifone") >= 0.2);
    assert.ok(trigramSimilarity("samsung", "pasta") < 0.35);
  });
  it("is symmetric and accent-insensitive", () => {
    assert.equal(trigramSimilarity("cafe", "Café"), 1);
    assert.equal(trigramSimilarity("lait", "laid"), trigramSimilarity("laid", "lait"));
  });
  it("fuzzyMatches keeps >= 0.35 and sorts best first", () => {
    const cands = ["Samsung Galaxy", "Samsonite bag", "Pasta penne", "Sam's tea"].map((t) => ({ item: t, fields: [t] }));
    const out = fuzzyMatches("samsng galaxy", cands);
    assert.equal(out[0].item, "Samsung Galaxy");
    assert.ok(out.every((m) => m.score >= 0.35));
    assert.ok(!out.some((m) => m.item === "Pasta penne"));
  });
  it("custom threshold", () => {
    const cands = [{ item: "a", fields: ["lait"] }];
    assert.equal(fuzzyMatches("laid", cands, 0.9).length, 0);
    assert.equal(fuzzyMatches("laid", cands, 0.1).length, 1);
  });
  it("word-level match inside a long name", () => {
    const out = fuzzyMatches("ifone", [{ item: 1, fields: ["Apple iPhone 13 Pro Max 256GB"] }], 0.3);
    assert.equal(out.length, 1);
  });
  it("matches across fields", () => {
    const out = fuzzyMatches("mohamed", [{ item: "c1", fields: ["Mohammed Ali", "0555"] }]);
    assert.equal(out.length, 1);
  });
  it("empty query matches nothing", () => {
    assert.deepEqual(fuzzyMatches("", [{ item: 1, fields: ["a"] }]), []);
  });
});

describe("safe or() filters", () => {
  it("sanitizeTerm strips PostgREST / LIKE syntax", () => {
    assert.equal(sanitizeTerm("a,b"), "a b");
    assert.equal(sanitizeTerm("x),id.eq.1,(y"), "x id.eq.1 y");
    assert.equal(sanitizeTerm("100%"), "100");
    assert.equal(sanitizeTerm("a*b_c\\d"), "a b c d");
    assert.equal(sanitizeTerm('say "hi"'), "say hi");
    assert.equal(sanitizeTerm("a\nb\u0000c"), "a b c");
    assert.equal(sanitizeTerm("a:b;c&d|e"), "a b c d e");
  });
  it("buildIlikeOr never lets user text add a filter", () => {
    const f = buildIlikeOr(["title", "brand"], ["x),store_id.neq.0,(y"])!;
    assert.equal(f, "title.ilike.*x store id.neq.0 y*,brand.ilike.*x store id.neq.0 y*");
    // exactly one top-level comma per (column, term) pair
    assert.equal(f.split(",").length, 2);
    assert.ok(!/[()]/.test(f));
  });
  it("buildIlikeOr handles several terms and dedupes", () => {
    assert.equal(buildIlikeOr(["name"], ["café", "cafe", "café"]), "name.ilike.*café*,name.ilike.*cafe*");
  });
  it("buildIlikeOr returns null for nothing to match", () => {
    assert.equal(buildIlikeOr(["name"], ["", "  ", "%%", ",,"]), null);
    assert.equal(buildIlikeOr(["name"], []), null);
  });
  it("buildIlikeOr rejects non-identifier columns", () => {
    assert.throws(() => buildIlikeOr(["a.b"], ["x"]));
    assert.throws(() => buildIlikeOr(["a,b"], ["x"]));
  });
  it("likeTerms gives raw + normalised spelling", () => {
    assert.deepEqual(likeTerms("Café"), ["Café", "cafe"]);
    assert.deepEqual(likeTerms("cafe"), ["cafe"]);
    assert.deepEqual(likeTerms("أحمد"), ["أحمد", "احمد"]);
    assert.deepEqual(likeTerms(",,"), []);
  });
  it("buildInOr only accepts uuids", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    assert.equal(buildInOr("id", [id, "1),x.eq.1", id]), `id.in.(${id})`);
    assert.equal(buildInOr("id", ["nope"]), null);
    assert.throws(() => buildInOr("id)", [id]));
  });
});

describe("hit builders", () => {
  it("product", () => {
    const h = productHit({ id: "p1", title: "Rice", brand: "Tau", barcode: "611", price: "100", pos_price: 90, stock: "0", min_stock: 5, sale_unit: "kg", image: "u" });
    assert.equal(h.kind, "product");
    assert.equal(h.amount, 90);
    assert.equal(h.status, "out_of_stock");
    assert.equal(h.ref, "611");
    assert.deepEqual(h.actions, ["add_to_till"]);
    assert.equal(h.href, "/inventory?product=p1");
    assert.equal(h.subtitle, "Tau · 611 · 0 kg");
    assert.equal(Object.keys(h).includes("cost_price"), false);
  });
  it("product falls back to price, hides empty image/ref", () => {
    const h = productHit({ id: "p2", title: "X", barcode: "", price: 10, stock: 3, image: "" });
    assert.equal(h.amount, 10);
    assert.equal(h.ref, undefined);
    assert.equal(h.image, undefined);
    assert.equal(h.status, "in_stock");
  });
  it("stockStatus", () => {
    assert.equal(stockStatus(0, 0), "out_of_stock");
    assert.equal(stockStatus(5, 5), "low_stock");
    assert.equal(stockStatus(6, 5), "in_stock");
    assert.equal(stockStatus(3, 0), "in_stock");
  });
  it("pack: add_to_till only when active", () => {
    const names = new Map([["a", "Rice"], ["b", "Oil"]]);
    const h = packHit({ id: "k1", name: "Ramadan", status: "active", items: [{ product_id: "a" }, { product_id: "b" }] }, names);
    assert.deepEqual(h.actions, ["add_to_till"]);
    assert.equal(h.subtitle, "2 · Rice, Oil");
    assert.deepEqual(packHit({ id: "k2", name: "Old", status: "inactive", items: [] }).actions, []);
  });
  it("customer: owing / in credit", () => {
    const h = customerHit({ id: "c1", name: "Ali", phone: "0555123456", balance: "250" });
    assert.equal(h.status, "owing");
    assert.equal(h.amount, 250);
    assert.deepEqual(h.actions, ["record_payment"]);
    assert.equal(h.href, "/customers/c1");
    assert.equal(customerHit({ id: "c2", name: "B", balance: -5 }).status, "in_credit");
    const clean = customerHit({ id: "c3", name: "C", balance: 0 });
    assert.equal(clean.status, undefined);
    assert.equal(clean.amount, undefined);
  });
  it("sale: paid vs unpaid, reprint", () => {
    const paid = saleHit({ id: "s1", receipt_no: "AB12CD34", total_amount: 100, amount_paid: 100, payment_type: "cash", sale_date: "2026-11-30T10:00:00Z" }, "Ali");
    assert.equal(paid.status, "paid");
    assert.equal(paid.title, "#AB12CD34");
    assert.equal(paid.subtitle, "2026-11-30 · Ali · cash");
    assert.deepEqual(paid.actions, ["reprint"]);
    assert.equal(saleHit({ id: "s2", receipt_no: "X", total_amount: 100, amount_paid: 40 }).status, "unpaid");
    assert.equal(saleHit({ id: "s3", receipt_no: "X", total_amount: 100, amount_paid: 100, cancelled_at: "2026-11-30T11:00:00Z" }).status, "cancelled");
  });
  it("order: ref + status codes", () => {
    const id = "a1b2c3d4-0000-0000-0000-000000000000";
    const h = orderHit({ id, status: "processing", merchant_status: "pending", total: 1200, created_at: "2026-11-30T08:00:00Z" }, "Sara");
    assert.equal(h.ref, "#A1B2C3");
    assert.equal(h.status, "pending");
    assert.equal(h.href, `/orders?order=${id}`);
    assert.equal(orderStatusCode({ status: "preparation", merchant_status: "accepted" }), "preparation");
    assert.equal(orderStatusCode({ status: "processing", merchant_status: "rejected" }), "rejected");
    assert.equal(orderStatusCode({ status: null, merchant_status: null }), "pending");
  });
  it("repair", () => {
    const h = repairHit({ id: "r1", ticket_number: 42, customer_name: "Ali", customer_phone: "0555", device_model: "iPhone 13", status: "READY", estimated_cost: 50, final_cost: null });
    assert.equal(h.ref, "#42");
    assert.equal(h.title, "iPhone 13");
    assert.equal(h.amount, 50);
    assert.equal(h.href, "/repairs/r1");
  });
  it("supplier and purchase order", () => {
    const s = supplierHit({ id: "u1", name: "Acme", contact_name: "Bob", phone: "021", balance: 0, status: "active" });
    assert.equal(s.href, "/suppliers/u1");
    assert.equal(s.amount, undefined);
    const id = "deadbeef-0000-0000-0000-000000000000";
    assert.equal(poRef(id), "DEADBEEF");
    const po = purchaseOrderHit({ id, supplier_id: "u1", status: "pending", total_cost: 900, order_date: "2026-11-01T00:00:00Z" }, "Acme");
    assert.equal(po.href, `/suppliers/u1?po=${id}`);
    assert.equal(po.subtitle, "#DEADBEEF · 2026-11-01");
  });
  it("expense", () => {
    const h = expenseHit({ id: "e1", description: "Rent", amount: 5000, expense_date: "2026-11-01T00:00:00Z", person_name: "Landlord", category: { name: "Premises" } });
    assert.equal(h.subtitle, "Premises · Landlord · 2026-11-01");
    assert.equal(h.href, "/expenses?expense=e1");
  });
  it("hrefs encode ids", () => {
    assert.equal(hrefs.customer("a b"), "/customers/a%20b");
  });
  it("mergeHits: primary first, fuzzy deduped, capped", () => {
    const mk = (id: string, fuzzy = false) => ({ ...productHit({ id, title: id }), fuzzy });
    const out = mergeHits([mk("a"), mk("b")], [mk("b", true), mk("c", true), mk("d", true), mk("e", true)], 4);
    assert.deepEqual(out.map((h) => h.id), ["a", "b", "c", "d"]);
    assert.equal(out[1].fuzzy, false);
    assert.equal(out[2].fuzzy, true);
  });
});

describe("detectIntent raw", () => {
  it("keeps the user's spelling without the prefix", () => {
    assert.equal(detectIntent("c: Café Noir").raw, "Café Noir");
    assert.equal(detectIntent("  Café  Noir").raw, "Café Noir");
  });
});

import { isTooShort, kindsForIntent, kindsForRole, parseKinds, resolveKinds, roleSeesCost } from "./pos-search";

describe("roles and kinds", () => {
  it("cashier: no repairs, expenses, packs, purchase orders", () => {
    assert.deepEqual(kindsForRole("cashier"), ["product", "customer", "sale", "order", "supplier"]);
  });
  it("repair staff: no sales/packs/POs", () => {
    assert.deepEqual(kindsForRole("repair"), ["product", "customer", "order", "repair", "supplier", "expense"]);
  });
  it("owner and manager see everything", () => {
    assert.equal(kindsForRole("owner").length, 9);
    assert.equal(kindsForRole("manager").length, 9);
  });
  it("only owner/manager see cost", () => {
    assert.equal(roleSeesCost("owner"), true);
    assert.equal(roleSeesCost("manager"), true);
    assert.equal(roleSeesCost("cashier"), false);
    assert.equal(roleSeesCost("repair"), false);
  });
  it("parseKinds ignores junk", () => {
    assert.equal(parseKinds(""), null);
    assert.equal(parseKinds(undefined), null);
    assert.deepEqual(parseKinds("product, nope ,sale"), ["product", "sale"]);
  });
  it("resolveKinds intersects role, filter and request", () => {
    assert.deepEqual(resolveKinds("cashier", ["repair"], null), []);
    assert.deepEqual(resolveKinds("owner", ["supplier", "purchase_order"], null), ["supplier", "purchase_order"]);
    assert.deepEqual(resolveKinds("manager", null, ["sale", "pack"]), ["pack", "sale"]);
    assert.deepEqual(resolveKinds("manager", ["product"], ["sale"]), []);
  });
  it("kindsForIntent", () => {
    assert.deepEqual(kindsForIntent(detectIntent("0555123456")), ["product", "customer", "order", "repair", "supplier"]);
    assert.deepEqual(kindsForIntent(detectIntent("#12")), ["sale", "order", "repair", "purchase_order"]);
    assert.equal(kindsForIntent(detectIntent("rice")), null);
    assert.equal(kindsForIntent(detectIntent("12345678")), null);
  });
  it("isTooShort: 0-1 char text only", () => {
    assert.equal(isTooShort(detectIntent("")), true);
    assert.equal(isTooShort(detectIntent("a")), true);
    assert.equal(isTooShort(detectIntent("ab")), false);
    assert.equal(isTooShort(detectIntent("12345678")), false);
    assert.equal(isTooShort(detectIntent("#1")), false);
    assert.equal(isTooShort(detectIntent("p:a")), true);
  });
});
