import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { searchTexts, type TextDoc } from "./app-text-search";

const doc = (key: string, ...texts: string[]): TextDoc<string> => ({ item: key, key, texts });
const DOCS = [
  doc("activities.items_few", "{{count}} عناصر"),
  doc("checkout.place_order", "Place Order", "تأكيد الطلب", "Passer la commande"),
  doc("checkout.success_title", "Request sent!", "تم إرسال الطلب", "Demande envoyée !"),
  doc("news.challenges", "Go to Challenges", "اذهب إلى التحديات", "Aller aux Défis"),
  doc("order.help", "Need help with an order?", "هل تحتاج مساعدة؟", "Besoin d'aide ?"),
];
const find = (q?: string) => searchTexts(DOCS, q);

describe("searchTexts", () => {
  it("returns everything, in order, without a query", () => {
    assert.deepEqual(find("  "), { items: DOCS.map((d) => d.key), fuzzy: false });
  });
  it("finds words in any order, across key and languages", () => {
    assert.deepEqual(find("order place").items, ["checkout.place_order"]);
    assert.deepEqual(find("checkout commande").items, ["checkout.place_order"]);
  });
  it("finds a key with or without its dots and underscores", () => {
    assert.equal(find("place_order").items[0], "checkout.place_order");
    assert.equal(find("checkout.place").items[0], "checkout.place_order");
    assert.equal(find("place order").items[0], "checkout.place_order");
  });
  it("ignores accents, case and Arabic letter forms", () => {
    assert.deepEqual(find("DEFIS").items, ["news.challenges"]);
    assert.deepEqual(find("envoyee").items, ["checkout.success_title"]);
    assert.deepEqual(find("ارسال").items, ["checkout.success_title"]);
    assert.deepEqual(find("الي").items, ["news.challenges"]);
  });
  it("puts better matches first", () => {
    assert.deepEqual(find("order").items, ["order.help", "checkout.place_order"]);
    const docs = [doc("cart.note", "Place your order now"), doc("checkout.place_order", "Place Order")];
    assert.deepEqual(searchTexts(docs, "order place").items, ["checkout.place_order", "cart.note"]);
  });
  it("falls back to the closest words for a typo, and says so", () => {
    assert.deepEqual(find("chalenges"), { items: ["news.challenges"], fuzzy: true });
    assert.equal(find("comande qqqqzz").items[0], "checkout.place_order");
    assert.deepEqual(find("comande"), { items: ["checkout.place_order"], fuzzy: true });
  });
  it("finds nothing for nonsense or very short unknown text", () => {
    assert.deepEqual(find("zzzzqq"), { items: [], fuzzy: false });
    assert.deepEqual(find("zq"), { items: [], fuzzy: false });
  });
});
