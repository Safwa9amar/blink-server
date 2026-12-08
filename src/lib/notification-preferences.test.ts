import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_NOTIFICATION_PREFERENCES as DEFAULTS,
  notificationAllowed,
  type NotificationPreferences,
} from "./notification-preferences";

const prefs = (patch: Partial<NotificationPreferences>): NotificationPreferences => ({ ...DEFAULTS, ...patch });

describe("notificationAllowed", () => {
  it("lets everything through by default", () => {
    for (const channel of ["push", "sms", "email"] as const) {
      for (const type of ["order", "offer", "benefit", "news"]) {
        assert.equal(notificationAllowed(DEFAULTS, channel, type), true);
      }
    }
  });

  it("mute all stops every channel for marketing notifications", () => {
    const p = prefs({ mute_all: true });
    assert.equal(notificationAllowed(p, "push", "offer"), false);
    assert.equal(notificationAllowed(p, "sms", "promo"), false);
    assert.equal(notificationAllowed(p, "email", "news"), false);
    assert.equal(notificationAllowed(p, "push", "announcement"), false);
  });

  it("never stops transactional or security notifications", () => {
    const p = prefs({ mute_all: true, push_enabled: false, sms_enabled: false, email_enabled: false });
    for (const channel of ["push", "sms", "email"] as const) {
      for (const type of ["order", "ride", "courier", "security", "alert"]) {
        assert.equal(notificationAllowed(p, channel, type), true, `${channel}/${type}`);
      }
    }
  });

  it("a channel switch only stops that channel", () => {
    const p = prefs({ sms_enabled: false });
    assert.equal(notificationAllowed(p, "sms", "offer"), false);
    assert.equal(notificationAllowed(p, "push", "offer"), true);
    assert.equal(notificationAllowed(p, "sms", "order"), true);
  });

  it("special offers stops offers and promos only", () => {
    const p = prefs({ special_offers: false });
    assert.equal(notificationAllowed(p, "push", "offer"), false);
    assert.equal(notificationAllowed(p, "push", "promo"), false);
    assert.equal(notificationAllowed(p, "push", "order"), true);
    assert.equal(notificationAllowed(p, "push", "benefit"), true);
  });

  it("rewards stops benefits and bonus deposits only", () => {
    const p = prefs({ rewards: false });
    assert.equal(notificationAllowed(p, "push", "benefit"), false);
    assert.equal(notificationAllowed(p, "sms", "deposit"), false);
    assert.equal(notificationAllowed(p, "push", "offer"), true);
  });
});
