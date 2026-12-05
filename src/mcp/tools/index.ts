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

/** Domain each tool belongs to — drives the dashboard's MCP tool catalog. */
export const TOOL_GROUPS = [
  "core",
  "field_ops",
  "finance",
  "commerce",
  "platform",
  "pos",
  "finance_actions",
  "catalog_actions",
  "people_actions",
  "pricing",
  "platform_admin",
] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const GROUPED: Record<ToolGroup, ToolDef<any>[]> = {
  core: [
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
  ],
  field_ops: FIELD_OPS_TOOLS,
  finance: FINANCE_TOOLS,
  commerce: COMMERCE_TOOLS,
  platform: PLATFORM_TOOLS,
  pos: POS_TOOLS,
  finance_actions: FINANCE_ACTION_TOOLS,
  catalog_actions: CATALOG_ACTION_TOOLS,
  people_actions: PEOPLE_ACTION_TOOLS,
  pricing: PRICING_TOOLS,
  platform_admin: PLATFORM_ADMIN_TOOLS,
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const ALL_TOOLS: ToolDef<any>[] = TOOL_GROUPS.flatMap((g) => GROUPED[g]);

/** tool name → its domain. */
export const TOOL_GROUP_OF: ReadonlyMap<string, ToolGroup> = new Map(
  TOOL_GROUPS.flatMap((g) => GROUPED[g].map((t) => [t.name, g] as const))
);

/** Side-effect-free tools only — what the dashboard assistant gets. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const READ_TOOLS: ToolDef<any>[] = ALL_TOOLS.filter((t) => !t.write);
