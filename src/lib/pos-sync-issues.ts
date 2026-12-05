// Blink POS offline sync — the owner's review list (pos_sync_issues). Pure shaping; routes in routes/pos/sync.

export const ISSUE_SELECT =
  "id, kind, severity, details, created_at, resolved_at, device:pos_devices(name, code), op:pos_sync_ops(occurred_at, staff:pos_staff!staff_id(name))";

/** A pos_sync_issues row (ISSUE_SELECT) as the POS shows it. `details` depends on `kind` (src/lib/pos-sync-sales.ts). */
export function toSyncIssue(row: any) {
  return {
    id: row.id as string,
    kind: row.kind as string,
    severity: row.severity as "info" | "review" | "rejected",
    details: (row.details && typeof row.details === "object" ? row.details : {}) as Record<string, unknown>,
    created_at: row.created_at as string,
    resolved_at: (row.resolved_at as string | null) ?? null,
    till_name: (row.device?.name as string | undefined) ?? null,
    occurred_at: (row.op?.occurred_at as string | undefined) ?? null,
    staff_name: (row.op?.staff?.name as string | undefined) ?? null,
  };
}
