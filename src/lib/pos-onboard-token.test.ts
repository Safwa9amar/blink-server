// Own file (own process): the secret must be set before ./pos-auth loads config/env.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

process.env.POS_JWT_SECRET = "y".repeat(40);

describe("onboarding token", () => {
  it("never works as a till token or pick token", async () => {
    process.env.POS_JWT_SECRET = "y".repeat(40);
    const m = await import("./pos-auth");
    const secret = process.env.POS_JWT_SECRET;
    const now = Math.floor(Date.now() / 1000);
    const tok = m.signOnboardToken("u1");
    assert.equal(m.verifyOnboardToken(tok)?.sub, "u1");
    assert.equal(m.verifyPosAccess(tok), null);
    assert.equal(m.verifyPickToken(tok), null);
    const pos = m.signJwt({ typ: "pos", sub: "u1", sid: "s", store_id: "t", iat: now, exp: now + 60 }, secret);
    assert.equal(m.verifyOnboardToken(pos), null);
    assert.equal(m.verifyOnboardToken(m.signPickToken("u1")), null);
    assert.equal(m.verifyOnboardToken(m.signJwt({ typ: "pos_onboard", sub: "u1", iat: now - 99, exp: now - 1 }, secret)), null);
  });
});
