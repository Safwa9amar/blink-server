// Mapping of the SQL function's duplicate error to the 409 body.
/** `code:duplicate_invoice:<kind>:<id>:<date>:<invoice number>` -> the 409 body. */
export function parseDuplicate(message: string | undefined) {
  const m = /code:duplicate_invoice:(supplier|direct):([0-9a-f-]{36}):([^:]*):(.*)$/s.exec(message ?? "");
  if (!m) return null;
  return { kind: m[1] as "supplier" | "direct", id: m[2], date: m[3], invoice_number: m[4].trim() };
}
