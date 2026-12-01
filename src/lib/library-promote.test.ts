import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  libraryRowFromProduct,
  pickLibraryCategory,
  promoteBlocker,
  resolveLibraryCategory,
  type PromoteProduct,
} from "./library-promote";

const product = (over: Partial<PromoteProduct> = {}): PromoteProduct => ({
  id: "p1",
  title: "Lait Candia 1L",
  description: null,
  barcode: "613",
  brand: "Candia",
  category: "dairy",
  unit: null,
  photos: [],
  image: "",
  review_status: "approved",
  library_product_id: null,
  ...over,
});

describe("promoteBlocker", () => {
  it("allows an approved, unlinked product", () => {
    assert.equal(promoteBlocker(product()), null);
  });
  it("refuses an unapproved one", () => {
    assert.equal(promoteBlocker(product({ review_status: "pending" }))?.code, "not_approved");
  });
  it("refuses one already linked", () => {
    assert.equal(promoteBlocker(product({ library_product_id: "x" }))?.code, "already_in_library");
  });
});

describe("categories", () => {
  const cats = ["Dairy", "Snacks"];
  it("resolves case-insensitively to the canonical name", () => {
    assert.equal(resolveLibraryCategory(" dairy ", cats), "Dairy");
    assert.equal(resolveLibraryCategory("nope", cats), null);
    assert.equal(resolveLibraryCategory("", cats), null);
  });
  it("prefers the body's category and does not fall back when it is unknown", () => {
    assert.equal(pickLibraryCategory("snacks", "dairy", cats), "Snacks");
    assert.equal(pickLibraryCategory("nope", "dairy", cats), null);
    assert.equal(pickLibraryCategory(undefined, "dairy", cats), "Dairy");
    assert.equal(pickLibraryCategory(undefined, null, cats), null);
  });
});

describe("libraryRowFromProduct", () => {
  it("defaults every field from the product", () => {
    assert.deepEqual(libraryRowFromProduct(product({ image: "i.jpg" }), {}, "Dairy"), {
      name_en: "Lait Candia 1L",
      name_fr: "Lait Candia 1L",
      name_ar: "",
      description_en: "",
      description_fr: "",
      description_ar: "",
      barcode: "613",
      brand: "Candia",
      category: "Dairy",
      unit: "",
      sold_by: "unit",
      photos: ["i.jpg"],
      status: "published",
      source: "merchant",
      source_ref: "p1",
      store_count: 1,
    });
  });
  it("lets staff override names, descriptions and status; caps photos at 5", () => {
    const row = libraryRowFromProduct(
      product({ description: "d", photos: ["1", "2", "3", "4", "5", "6"] }),
      { name_en: "Milk", name_ar: "حليب", description_fr: "lait", status: "draft" },
      "Dairy"
    );
    assert.equal(row.name_en, "Milk");
    assert.equal(row.name_fr, "Lait Candia 1L");
    assert.equal(row.name_ar, "حليب");
    assert.equal(row.description_en, "d");
    assert.equal(row.description_fr, "lait");
    assert.equal(row.status, "draft");
    assert.deepEqual(row.photos, ["1", "2", "3", "4", "5"]);
  });
  it("has no photos when the product has no image", () => {
    assert.deepEqual(libraryRowFromProduct(product({ photos: null }), {}, "Dairy").photos, []);
  });
});
