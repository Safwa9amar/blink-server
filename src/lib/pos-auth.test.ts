import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAccessClaims,
  handoffUrl,
  holdsMerchant,
  isValidStaffPin,
  notificationFeedRole,
  POS_ACCESS_TTL_S,
  posRoleAllowed,
  randomToken,
  sha256Hex,
  signJwt,
  verifyJwt,
} from "./pos-auth";

const SECRET = "x".repeat(40);
const now = 1_800_000_000;

describe("POS JWT", () => {
  it("round-trips a signed token", () => {
    const claims = buildAccessClaims({ userId: "u1", sessionId: "s1", storeId: "st1" }, now);
    const out = verifyJwt<typeof claims>(signJwt(claims as any, SECRET), SECRET, now + 10);
    assert.equal(out?.sub, "u1");
    assert.equal(out?.store_id, "st1");
    assert.equal(out?.typ, "pos");
    assert.equal(out?.exp, now + POS_ACCESS_TTL_S);
    assert.equal(out?.staff_id, undefined);
  });
  it("carries staff claims", () => {
    const c = buildAccessClaims({ userId: "u", sessionId: "s", storeId: "t", staff: { id: "f1", role: "cashier" } }, now);
    assert.equal(c.staff_id, "f1");
    assert.equal(c.staff_role, "cashier");
  });
  it("rejects expired, tampered, wrong-secret and alg=none tokens", () => {
    const claims = buildAccessClaims({ userId: "u1", sessionId: "s1", storeId: "st1" }, now);
    const tok = signJwt(claims as any, SECRET);
    assert.equal(verifyJwt(tok, SECRET, now + POS_ACCESS_TTL_S + 1), null);
    assert.equal(verifyJwt(tok, "y".repeat(40), now), null);
    const [h, p, s] = tok.split(".");
    const forged = Buffer.from(JSON.stringify({ ...claims, store_id: "other" })).toString("base64url");
    assert.equal(verifyJwt(`${h}.${forged}.${s}`, SECRET, now), null);
    const none = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    assert.equal(verifyJwt(`${none}.${p}.`, SECRET, now), null);
    assert.equal(verifyJwt("garbage", SECRET, now), null);
  });
});

describe("POS roles", () => {
  it("owner always passes, staff only when listed", () => {
    assert.equal(posRoleAllowed(null, ["manager"]), true);
    assert.equal(posRoleAllowed({ role: "cashier" }, ["manager"]), false);
    assert.equal(posRoleAllowed({ role: "cashier" }, ["manager", "cashier"]), true);
  });
  it("a merchant is found in granted roles even when the active role is customer", () => {
    assert.equal(holdsMerchant({ role: "customer", granted_roles: ["customer", "merchant"] }), true);
    assert.equal(holdsMerchant({ role: "merchant", granted_roles: [] }), true);
    assert.equal(holdsMerchant({ role: "rider", granted_roles: ["customer", "rider"] }), false);
  });
});

describe("POS tokens & links", () => {
  it("hashes deterministically and generates distinct random tokens", () => {
    assert.equal(sha256Hex("abc"), sha256Hex("abc"));
    assert.notEqual(randomToken(), randomToken());
    assert.match(randomToken(), /^[A-Za-z0-9_-]{43}$/);
  });
  it("builds the handoff url", () => {
    assert.equal(handoffUrl("https://pos.blink.dz/", "a b"), "https://pos.blink.dz/auth/handoff?code=a%20b");
  });
  it("staff PIN is 4–6 digits", () => {
    assert.equal(isValidStaffPin("1234"), true);
    assert.equal(isValidStaffPin("123"), false);
    assert.equal(isValidStaffPin("1234567"), false);
    assert.equal(isValidStaffPin("12a4"), false);
  });
});

it("a locked till only reaches the lock-screen endpoints", async () => {
  const { allowedWhileLocked } = await import("./pos-auth");
  for (const p of ["/pos/staff/pick", "/pos/staff/unlock", "/pos/staff/lock", "/pos/me", "/pos/auth/logout", "/blink/pos/me"]) {
    assert.equal(allowedWhileLocked(p, p.startsWith("/blink") ? "/blink" : ""), true, p);
  }
  for (const p of ["/pos/sales", "/pos/staff/lock-screen", "/pos/staff", "/pos/catalog/products", "/merchant/orders", "/pos/auth/switch-store", "/pos/staff/unlock/x"]) {
    assert.equal(allowedWhileLocked(p), false, p);
  }
});

it("a locked till keeps syncing, but cannot manage tills", async () => {
  const { allowedWhileLocked } = await import("./pos-auth");
  for (const p of ["/pos/sync/push", "/pos/sync/pull", "/pos/sync/heartbeat", "/blink/pos/sync/push"]) {
    assert.equal(allowedWhileLocked(p, p.startsWith("/blink") ? "/blink" : ""), true, p);
  }
  for (const p of ["/pos/sync/devices", "/pos/sync/devices/x", "/pos/sync", "/pos/sync/push/x"]) {
    assert.equal(allowedWhileLocked(p), false, p);
  }
});

it("lets POS tokens reach only the app endpoints the POS reuses", async () => {
  const { posMerchantAccess, isOwnerWideRead } = await import("./pos-auth");
  const cases: [string, string, string | null][] = [
    ["GET", "/merchant/orders", "orders"],
    ["GET", "/merchant/orders/o1/riders", "orders"],
    ["POST", "/merchant/orders/o1/assign", "orders"],
    ["GET", "/merchant/stores", "manage"],
    ["POST", "/merchant/stores", "account"],
    ["PATCH", "/merchant/stores/s1", "manage"],
    ["PUT", "/merchant/stores/s1/categories", "manage"],
    ["POST", "/merchant/stores/s1/packs", "manage"],
    ["GET", "/merchant/stores/s1/drivers", "manage"],
    ["POST", "/merchant/stores/s1/customers", "manage"],
    ["GET", "/merchant/stores/s1/invite-link", "manage"],
    ["POST", "/merchant/stores/s1/invite-link/reset", "manage"],
    ["PATCH", "/merchant/drivers/d1", "manage"],
    ["DELETE", "/merchant/store-customers/c1", "manage"],
    ["GET", "/merchant/riders/lookup", "manage"],
    ["GET", "/merchant/dashboard", "manage"],
    ["GET", "/merchant/dashboard/global", "account"],
    ["GET", "/merchant/stores/s1/pack-suggestions", "manage"],
    ["PATCH", "/merchant/packs/p1", "manage"],
    ["GET", "/merchant/products/p1/price-history", "manage"],
    ["GET", "/merchant/library", "manage"],
    ["GET", "/merchant/required-actions", "manage"],
    ["POST", "/merchant/strategy/chat", "manage"],
    ["POST", "/merchant/uploads", "manage"],
    ["GET", "/notifications", "manage"],
    ["PATCH", "/notifications/n1/read", "manage"],
    ["GET", "/merchant/dues", "account"],
    ["POST", "/merchant/dues/pay", "account"],
    ["GET", "/merchant/earnings", "account"],
    ["GET", "/payments/methods", "account"],
    ["GET", "/blink-cash/settings", "account"],
    ["GET", "/blink-cash/admin/settings", null],
    ["GET", "/payments/pay1", "account"],
    ["GET", "/transactions", "account"],
    ["POST", "/transactions/quote", "account"],
    ["POST", "/transactions/withdrawal", "account"],
    ["GET", "/transactions/t1", "account"],
    ["POST", "/transactions/t1/cancel", "account"],
    ["POST", "/transactions/deposit", null],
    ["POST", "/transactions/process", null],
    ["POST", "/transactions/scan-qr", null],
    ["POST", "/transactions/t1/rate", null],
    ["PATCH", "/transactions/t1/shop", null],
    ["GET", "/blink-cash/wallet", null],
    ["GET", "/auth/profile", "account"],
    ["PATCH", "/auth/profile", "account"],
    ["POST", "/auth/pin/setup", "account"],
    ["POST", "/auth/pin/reset/send", "account"],
    ["POST", "/auth/pin/reset/verify", "account"],
    ["GET", "/auth/pin/reset/send", null],
    ["POST", "/auth/pin/reset", null],
    ["POST", "/auth/account/deletion-request", "account"],
    ["POST", "/support-chat/conversations", "account"],
    ["GET", "/support-chat/conversations/c1/messages", "account"],
    ["POST", "/support-chat/conversations/c1/messages", "account"],
    ["POST", "/support-chat/conversations/c1/escalate", "account"],
    ["POST", "/support-chat/conversations/c1/rate", "account"],
    ["GET", "/support-chat/staff/conversations", null],
    ["POST", "/support-chat/conversations/c1/assign", null],
    ["POST", "/support-chat/conversations/c1/resolve", null],
    ["DELETE", "/support-chat/conversations/c1/messages", null],
    ["GET", "/support-chat/conversations", null],
    ["POST", "/notifications/devices", null],
    ["DELETE", "/notifications/n1", null],
    ["GET", "/merchant/admin/dues", null],
    ["POST", "/auth/role", null],
    ["POST", "/payments/admin/x/sync", null],
    ["GET", "/trips", null],
    ["GET", "/blink/merchant/library", "manage"],
  ];
  for (const [m, p, want] of cases) {
    assert.equal(posMerchantAccess(m, p, p.startsWith("/blink/") ? "/blink" : ""), want, `${m} ${p}`);
    // A "/blink" base path must not eat "/blink-cash".
    if (!p.startsWith("/blink/")) assert.equal(posMerchantAccess(m, p, "/blink"), want, `base /blink: ${m} ${p}`);
  }
  assert.equal(isOwnerWideRead("GET", "/merchant/stores"), true);
  assert.equal(isOwnerWideRead("GET", "/merchant/stores/s2"), true);
  assert.equal(isOwnerWideRead("GET", "/merchant/dashboard"), true);
  assert.equal(isOwnerWideRead("PATCH", "/merchant/stores/s2"), false);
  assert.equal(isOwnerWideRead("GET", "/merchant/stores/s2/packs"), false);
});

it("a POS session is the merchant owner on the support chat, never Blink staff", async () => {
  const { supportChatCaller } = await import("./pos-auth");
  const pos = { storeId: "s1", sessionId: "x1", staff: null };
  assert.deepEqual(supportChatCaller({ id: "u1", role: "customer", staff_role: "admin" }, pos), {
    id: "u1",
    role: "merchant",
    isStaff: false,
  });
  assert.deepEqual(supportChatCaller({ id: "u1", role: "rider", staff_role: null }, undefined), {
    id: "u1",
    role: "rider",
    isStaff: false,
  });
  assert.equal(supportChatCaller({ id: "u1", role: "customer", staff_role: "admin" }, undefined).isStaff, true);
});

it("a POS session reads the merchant feed, the app the active role's", () => {
  const pos = { storeId: "s1", sessionId: "x1", staff: null };
  assert.equal(notificationFeedRole({ role: "customer" }, pos), "merchant");
  assert.equal(notificationFeedRole({ role: "merchant" }, pos), "merchant");
  assert.equal(notificationFeedRole({ role: "customer" }, undefined), "customer");
  assert.equal(notificationFeedRole({ role: "rider" }, undefined), "rider");
});
