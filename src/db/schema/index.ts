// Schema barrel — every table + enum the Blink DB exposes.
// `drizzle.config.ts` points here; consumers import types from `../index`.
//
// The 9 baseline tables already live in the Supabase DB (snapshot 0000).
// `news` (below) is the first table authored in Drizzle and shipped as the
// additive 0001 migration.

export * from "./enums";
export * from "./users";
export * from "./rider-profiles";
export * from "./vehicles";
export * from "./trips";
export * from "./transactions";
export * from "./blink-cash";
export * from "./payments";
export * from "./agent-shops";
export * from "./agent-profiles";
export * from "./agent";
export * from "./account-deletion-requests";
export * from "./merchant-profiles";
export * from "./customer-profiles";
export * from "./business-phones";
export * from "./orders";
export * from "./notifications";
export * from "./notification-recipients";
export * from "./notification-preferences";
export * from "./scheduled-notifications";
export * from "./device-tokens";
export * from "./addresses";
export * from "./news";
export * from "./deep-links";
export * from "./alert-rules";
export * from "./alert-events";
export * from "./email-threads";
export * from "./email-messages";
export * from "./marketplace";
export * from "./promotions";
export * from "./customer-favorites";
export * from "./merchant";
export * from "./store-customers";
export * from "./rider-order-declines";
export * from "./rider-perks";
export * from "./merchant-perks";
export * from "./tutorial-videos";
export * from "./staff-access-events";
export * from "./support-desk";
export * from "./referrals";
export * from "./referral-settings";
export * from "./pricing";
export * from "./staff-notifications";
export * from "./staff-mcp-tokens";
export * from "./staff-mcp-audit";
export * from "./staff-assistant-threads";
export * from "./staff-assistant-messages";
export * from "./pos";
export * from "./flexy";
export * from "./app-text";
export * from "./order-staff-actions";
