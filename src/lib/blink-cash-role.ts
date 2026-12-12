// Which Blink Cash wallet a caller operates on. blink_wallets is keyed (user_id, role) and
// transactions.wallet_role (20261219120000_blink_cash_customer_wallet.sql, + 'merchant' in
// 20261220120000_blink_cash_order_payments.sql) records the wallet a row belongs to, so an account
// that is both a rider and a customer keeps two separate wallets.
// Pure helpers (unit-tested in blink-cash-role.test.ts) shared by the /transactions routes.

export type WalletRole = "rider" | "customer" | "merchant";
export const WALLET_ROLES: readonly WalletRole[] = ["rider", "customer", "merchant"];

/** The wallet an ACTIVE role owns: rider / customer / merchant; null for any other role (agent, ...). */
export function walletRoleFor(role: string | null | undefined): WalletRole | null {
  return role === "rider" || role === "customer" || role === "merchant" ? role : null;
}

/**
 * The wallet of a request that already passed requireRole("rider", "customer", "merchant"): the
 * middleware guarantees the role, so anything that is neither a customer nor a merchant is the rider wallet.
 */
export const cashWalletRole = (role: string | null | undefined): WalletRole =>
  role === "customer" ? "customer" : role === "merchant" ? "merchant" : "rider";

/**
 * The role a request acts as on Blink Cash. A Blink POS session (`pos` set by the auth middleware) is always the
 * merchant, whatever role the owner's account is switched to in the app; the app itself acts as its active role.
 */
export const cashCallerRole = (user: { role: string }, pos: unknown): string => (pos ? "merchant" : user.role);

/** The app role (notification audience) of the owner of a wallet: the wallet role itself. */
export const walletOwnerRole = (walletRole: string | null | undefined): WalletRole =>
  walletRole === "customer" ? "customer" : walletRole === "merchant" ? "merchant" : "rider";

/** The Blink Cash screen of the role that owns a wallet (where its notifications open). */
export const walletBlinkCashHref = (walletRole: string | null | undefined): string => `/(${walletOwnerRole(walletRole)})/blink-cash`;

type TxLike = { user_id?: string | null; agent_id?: string | null; wallet_role?: string | null };

/** What an active role may see of a transaction: the agent who processes it, or the owner on the row's own wallet. */
export function transactionViewer(
  user: { id: string; role: string },
  tx: TxLike
): "agent" | "owner" | null {
  if (user.role === "agent" && tx.agent_id === user.id) return "agent";
  const wallet = walletRoleFor(user.role);
  if (wallet && tx.user_id === user.id && (tx.wallet_role ?? "rider") === wallet) return "owner";
  return null;
}

/** How GET /transactions scopes its rows for an active role, or null when the role has none. */
export function listScope(role: string): { column: "agent_id" } | { column: "user_id"; walletRole: WalletRole } | null {
  if (role === "agent") return { column: "agent_id" };
  const walletRole = walletRoleFor(role);
  return walletRole ? { column: "user_id", walletRole } : null;
}

/** Deposits stay rider / customer: a merchant tops up through Chargily (POS), never at an agent. */
export const canDeposit = (walletRole: WalletRole): boolean => walletRole !== "merchant";
