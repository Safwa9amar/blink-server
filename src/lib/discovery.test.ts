import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rankBestRated, rankTopDeals, rankTrendingStores } from "./discovery";

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe("rankTopDeals", () => {
  const promos = [
    { id: "a", sort_order: 0 },
    { id: "b", sort_order: 1 },
    { id: "c", sort_order: 2 },
    { id: "d", sort_order: 3 },
  ];
  it("puts the most used first, then the most taken, then staff order", () => {
    const popularity = new Map([
      ["b", { issued: 9, used: 1 }],
      ["c", { issued: 3, used: 5 }],
      ["d", { issued: 20, used: 1 }],
    ]);
    assert.deepEqual(ids(rankTopDeals(promos, popularity)), ["c", "d", "b", "a"]);
  });
  it("keeps staff order when nothing was used", () => {
    assert.deepEqual(ids(rankTopDeals([...promos].reverse(), new Map())), ["a", "b", "c", "d"]);
  });
});

describe("rankTrendingStores", () => {
  const stores = [
    { id: "a", rating: 4.9 },
    { id: "b", rating: 3 },
    { id: "c", rating: 4 },
    { id: "d", rating: 5 },
  ];
  it("lists only stores with orders, busiest first, rating on ties", () => {
    const orders = new Map([
      ["b", 12],
      ["c", 4],
      ["a", 4],
    ]);
    assert.deepEqual(ids(rankTrendingStores(stores, orders)), ["b", "a", "c"]);
  });
  it("is empty when no store had an order", () => {
    assert.deepEqual(rankTrendingStores(stores, new Map()), []);
  });
});

describe("rankBestRated", () => {
  it("drops unrated stores and sorts by rating, then reviews", () => {
    const stores = [
      { id: "a", rating: 4.5, review_count: 2 },
      { id: "b", rating: 0, review_count: 0 },
      { id: "c", rating: 4.8, review_count: 1 },
      { id: "d", rating: 4.5, review_count: 30 },
      { id: "e", rating: 5, review_count: 0 },
    ];
    assert.deepEqual(ids(rankBestRated(stores)), ["c", "d", "a"]);
  });
});
