import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BACKUP_VERSION,
  BackupError,
  buildBackup,
  canonicalJson,
  checksumOf,
  mapRestoreError,
  POS_BACKUP_TABLES,
  TABLE_PARENTS,
  totalChanges,
  validateBackup,
} from "./pos-backup";

const S = "10000000-0000-0000-0000-000000000001";
const ID1 = "30000000-0000-0000-0000-000000000001";
const ID2 = "30000000-0000-0000-0000-000000000002";
const mk = () =>
  JSON.parse(
    JSON.stringify(
      buildBackup(
        { id: S, name: "Shop" },
        {
          pos_staff: [{ id: ID1, store_id: S, name: "Ali", pin_hash: "x", pin_failed_attempts: 2, pin_locked_until: null }],
          pos_customers: [{ id: ID2, store_id: S, name: "C" }],
          store_settings: [{ id: S, store_id: S, pos_settings: {}, menu_categories: [] }],
        },
        new Date("2026-11-30T10:00:00Z")
      )
    )
  );
const fails = (doc: unknown, code: string, store = S) =>
  assert.throws(() => validateBackup(doc, store), (e: unknown) => e instanceof BackupError && e.code === code);

describe("manifest + checksum", () => {
  it("builds the manifest", () => {
    const d = mk();
    assert.equal(d.format, "blink-pos-backup");
    assert.equal(d.version, BACKUP_VERSION);
    assert.deepEqual(d.counts, { pos_staff: 1, pos_customers: 1, store_settings: 1 });
    assert.equal(d.checksum, checksumOf(d.data));
  });
  it("checksum ignores key order", () => {
    assert.equal(checksumOf({ a: 1, b: { c: 2, d: 3 } }), checksumOf({ b: { d: 3, c: 2 }, a: 1 }));
    assert.equal(canonicalJson({ b: 1, a: [2, { z: 1, y: 2 }] }), '{"a":[2,{"y":2,"z":1}],"b":1}');
  });
  it("checksum changes when data changes", () => {
    assert.notEqual(checksumOf({ a: 1 }), checksumOf({ a: 2 }));
  });
});

describe("validateBackup", () => {
  it("accepts a good file and strips staff secrets", () => {
    const { data } = validateBackup(mk(), S);
    assert.equal("pin_hash" in data.pos_staff[0], false);
    assert.equal("pin_failed_attempts" in data.pos_staff[0], false);
    assert.equal(data.pos_customers.length, 1);
  });
  it("rejects wrong format / version / shape", () => {
    fails({ foo: 1 }, "invalid_file");
    fails(null, "invalid_file");
    fails({ ...mk(), version: 2 }, "unsupported_version");
    fails({ ...mk(), data: undefined }, "invalid_file");
  });
  it("rejects a tampered file", () => {
    const d = mk();
    d.data.pos_customers[0].name = "Evil";
    fails(d, "checksum_mismatch");
  });
  it("rejects another store", () => {
    fails(mk(), "wrong_store", "10000000-0000-0000-0000-000000000002");
  });
  it("rejects rows of a foreign store, bad ids, duplicates, unknown sections", () => {
    const rebuild = (data: any) => ({ ...mk(), data, checksum: checksumOf(data) });
    fails(rebuild({ pos_customers: [{ id: ID1, store_id: "other" }] }), "foreign_rows");
    fails(rebuild({ pos_customers: [{ id: "nope", store_id: S }] }), "invalid_rows");
    fails(rebuild({ pos_customers: [{ id: ID1, store_id: S }, { id: ID1, store_id: S }] }), "invalid_rows");
    fails(rebuild({ pos_sessions: [] }), "invalid_rows");
    fails(rebuild({ pos_customers: {} }), "invalid_rows");
    fails(rebuild({ store_settings: [{ id: S, store_id: S, pos_settings: [], menu_categories: [] }] }), "invalid_rows");
  });
});

describe("FK ordering", () => {
  it("lists every table once, parents before children", () => {
    assert.equal(new Set(POS_BACKUP_TABLES).size, POS_BACKUP_TABLES.length);
    const pos = new Map(POS_BACKUP_TABLES.map((t, i) => [t, i]));
    for (const t of POS_BACKUP_TABLES) {
      for (const p of TABLE_PARENTS[t]) assert.ok(pos.get(p)! < pos.get(t)!, `${p} must precede ${t}`);
    }
  });
  it("never lists session / handoff tables", () => {
    assert.ok(!POS_BACKUP_TABLES.some((t) => /session|handoff/.test(t)));
  });
});

describe("diff + errors", () => {
  it("totals new+changed", () => {
    assert.equal(totalChanges({ a: { new: 1, changed: 2, unchanged: 9 }, b: { new: 0, changed: 0, unchanged: 4 } }), 3);
  });
  it("maps SQL errors", () => {
    assert.equal(mapRestoreError({ message: "foreign_store:pos_sales" }).code, "foreign_rows");
    assert.equal(mapRestoreError({ message: "duplicate_id:pos_sales" }).code, "invalid_rows");
    assert.equal(mapRestoreError({ code: "23505", message: "x" }).status, 409);
    assert.equal(mapRestoreError({ message: "boom" }).code, "restore_failed");
  });
});
