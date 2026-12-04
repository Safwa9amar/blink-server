import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { onboardingPrefill, onboardingStep, splitFullName, } from "./pos-auth";

const merchant = { role: "customer", granted_roles: ["customer", "merchant"] };
const customer = { role: "customer", granted_roles: ["customer"] };

describe("onboardingStep", () => {
  it("no row -> account, not existing", () => {
    assert.deepEqual(onboardingStep(null, []), { step: "account", account_exists: false });
  });
  it("row without merchant -> account, existing", () => {
    assert.deepEqual(onboardingStep(customer, []), { step: "account", account_exists: true });
  });
  it("merchant with no store -> store", () => {
    assert.deepEqual(onboardingStep(merchant, []), { step: "store", account_exists: true });
  });
  it("merchant with only non-active stores -> review", () => {
    assert.deepEqual(onboardingStep({ role: "merchant", granted_roles: null }, [{ status: "under_review" }, { status: "rejected" }]), {
      step: "review",
      account_exists: true,
    });
  });
  it("an active store -> nothing to onboard", () => {
    assert.equal(onboardingStep(merchant, [{ status: "active" }]), null);
    assert.equal(onboardingStep(merchant, [{ status: "under_review" }, { status: "active" }]), null);
  });
});

describe("names & prefill", () => {
  it("splits full names", () => {
    assert.deepEqual(splitFullName("Jane Marie Doe"), { first_name: "Jane", middle_name: "Marie", last_name: "Doe" });
    assert.deepEqual(splitFullName(" Jane  Doe "), { first_name: "Jane", middle_name: null, last_name: "Doe" });
    assert.deepEqual(splitFullName("Jane"), { first_name: "Jane", middle_name: null, last_name: null });
    assert.deepEqual(splitFullName(null), { first_name: null, middle_name: null, last_name: null });
  });
  it("phone identity: E.164 phone, nothing else", () => {
    assert.deepEqual(onboardingPrefill(null, { phone: "213555123456" }), {
      first_name: null, middle_name: null, last_name: null, email: null, phone: "+213555123456",
    });
  });
  it("google identity: names from metadata", () => {
    const p = onboardingPrefill(null, { email: "a@b.c", user_metadata: { full_name: "Ann Lee" } });
    assert.equal(p.first_name, "Ann");
    assert.equal(p.last_name, "Lee");
    assert.equal(p.email, "a@b.c");
    const q = onboardingPrefill(null, { user_metadata: { given_name: "Zed", family_name: "Q", name: "ignored x" } });
    assert.equal(q.first_name, "Zed");
    assert.equal(q.last_name, "Q");
  });
  it("existing row wins", () => {
    const p = onboardingPrefill({ first_name: "A", last_name: "B", phone_number: "+2131" }, { phone: "999", email: "x@y.z" });
    assert.deepEqual(p, { first_name: "A", middle_name: null, last_name: "B", email: "x@y.z", phone: "+2131" });
  });
});
