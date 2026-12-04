import type { ToolDef } from "../registry";
import { findUsers, getUser } from "./users";
import { getOrder, listOrders } from "./orders";
import { getTrip, listTrips } from "./trips";
import { getTransaction, getWallet, listTransactions } from "./cash";
import { getStore, listStores } from "./stores";
import { getSupportConversation, listSupportConversations } from "./support";
import { opsSummary, serverInfo } from "./ops";
import { FIELD_OPS_TOOLS } from "./field-ops";
import { FINANCE_TOOLS } from "./finance";
import { COMMERCE_TOOLS } from "./commerce";
import { PLATFORM_TOOLS } from "./platform";
import { POS_TOOLS } from "./pos";
import { FINANCE_ACTION_TOOLS } from "./finance-actions";
import { CATALOG_ACTION_TOOLS } from "./catalog-actions";
import { PEOPLE_ACTION_TOOLS } from "./people-actions";
import { PRICING_TOOLS } from "./pricing-admin";
import { PLATFORM_ADMIN_TOOLS } from "./platform-admin";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const ALL_TOOLS: ToolDef<any>[] = [
  findUsers,
  getUser,
  listOrders,
  getOrder,
  listTrips,
  getTrip,
  listTransactions,
  getTransaction,
  getWallet,
  listStores,
  getStore,
  listSupportConversations,
  getSupportConversation,
  opsSummary,
  serverInfo,
  ...FIELD_OPS_TOOLS,
  ...FINANCE_TOOLS,
  ...COMMERCE_TOOLS,
  ...PLATFORM_TOOLS,
  ...POS_TOOLS,
  ...FINANCE_ACTION_TOOLS,
  ...CATALOG_ACTION_TOOLS,
  ...PEOPLE_ACTION_TOOLS,
  ...PRICING_TOOLS,
  ...PLATFORM_ADMIN_TOOLS,
];

/** Side-effect-free tools only — what the dashboard assistant gets. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const READ_TOOLS: ToolDef<any>[] = ALL_TOOLS.filter((t) => !t.write);
