import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { storeAccessCopy, storeAccessHref } from "./store-access-copy";
import { maskPhone, phoneKey } from "./phone-key";

describe("storeAccessCopy", () => {
  it("has en / fr / ar and names the store", () => {
    const events = [
      { kind: "store_access_request", store: "Café Zed", store_id: "s1", customer: "Sara" },
      { kind: "store_access_granted", store: "Café Zed", store_id: "s1" },
    ] as const;
    for (const e of events) {
      const copy = storeAccessCopy(e);
      for (const lang of ["en", "fr", "ar"] as const) {
        assert.ok(copy[lang].title.length > 0);
        assert.ok(copy[lang].description.includes("Café Zed"), `${e.kind} ${lang}`);
      }
    }
    assert.ok(storeAccessCopy(events[0]).en.description.includes("Sara"));
  });
  it("hrefs", () => {
    assert.equal(
      storeAccessHref({ kind: "store_access_request", store: "x", store_id: "s9", customer: "y" }),
      "/(merchant)/my-store/store-settings/customers?store_id=s9"
    );
    assert.equal(
      storeAccessHref({ kind: "store_access_granted", store: "x", store_id: "abc" }),
      "/(customer)/marketplace/store/abc"
    );
  });
});

describe("phone-key", () => {
  it("phoneKey keeps last 9 digits", () => {
    assert.equal(phoneKey("+213 555 12 34 56"), "555123456");
    assert.equal(phoneKey("0555123456"), "555123456");
  });
  it("maskPhone", () => {
    assert.equal(maskPhone("0550123412"), "0550 •• •• 12");
  });
});
