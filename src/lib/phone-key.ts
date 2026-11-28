/** Last 9 digits — matches 0555…, +213555…, 213 555… alike. */
export const phoneKey = (phone: string) => phone.replace(/\D/g, "").slice(-9);

/** "0550123412" → "0550 •• •• 12": first 4 and last 2 digits, rest masked. */
export function maskPhone(phone: string): string {
  const d = phone.replace(/\D/g, "");
  if (d.length <= 6) return d;
  return `${d.slice(0, 4)} •• •• ${d.slice(-2)}`;
}
