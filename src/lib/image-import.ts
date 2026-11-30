// Pure checks for importing a product photo from a URL (POST /pos/catalog/image-from-url):
// URL validation, IP-range classification (SSRF guard) and image magic-number sniffing.
// The network side lives in image-fetch.ts.
import { isIP } from "node:net";

export type ImageImportCode =
  | "invalid_url"
  | "blocked_host"
  | "too_large"
  | "not_image"
  | "fetch_failed"
  | "timeout";

export class ImageImportError extends Error {
  constructor(
    readonly code: ImageImportCode,
    message?: string
  ) {
    super(message ?? code);
    this.name = "ImageImportError";
  }
}

export const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const IMPORT_TIMEOUT_MS = 8000;
export const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"] as const;
export type ImageType = (typeof ALLOWED_IMAGE_TYPES)[number];

/** https only, default port only, no credentials, no empty host. Returns the parsed URL. */
export function validateImageUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ImageImportError("invalid_url");
  }
  if (url.protocol !== "https:") throw new ImageImportError("invalid_url", "Only https:// links are allowed");
  if (url.username || url.password) throw new ImageImportError("invalid_url", "Credentials in the URL are not allowed");
  if (url.port && url.port !== "443") throw new ImageImportError("invalid_url", "Only the default https port is allowed");
  if (!url.hostname) throw new ImageImportError("invalid_url");
  const host = hostLiteral(url.hostname);
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal")) {
    throw new ImageImportError("blocked_host");
  }
  if (isIP(host) && isBlockedIp(host)) throw new ImageImportError("blocked_host");
  return url;
}

/** `[::1]` -> `::1` (URL.hostname keeps the brackets for IPv6). */
export function hostLiteral(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function v4Octets(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

function blockedV4([a, b, c]: number[]): boolean {
  return (
    a === 0 || // "this" network, 0.0.0.0
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    a === 127 ||
    (a === 169 && b === 254) || // link-local + cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // 6to4 relay
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Expands an IPv6 literal (incl. `::` and a dotted v4 tail) into 8 16-bit groups. */
export function parseV6(ip: string): number[] | null {
  let s = ip;
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const tail = s.lastIndexOf(":");
  if (s.includes(".")) {
    const o = v4Octets(s.slice(tail + 1));
    if (!o) return null;
    s = `${s.slice(0, tail + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toGroups = (h: string) => (h === "" ? [] : h.split(":"));
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

const embeddedV4 = (hi: number, lo: number) => [hi >> 8, hi & 255, lo >> 8, lo & 255];

function blockedV6(g: number[]): boolean {
  const first96Zero = g.slice(0, 6).every((x) => x === 0);
  if (first96Zero) return true; // ::, ::1, v4-compatible ::a.b.c.d
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return blockedV4(embeddedV4(g[6], g[7])); // v4-mapped
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return blockedV4(embeddedV4(g[6], g[7])); // NAT64
  if (g[0] === 0x2002) return blockedV4(embeddedV4(g[1], g[2])); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard-only
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** True when the address is not a plain public unicast address (or is not an IP at all). */
export function isBlockedIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const o = v4Octets(ip);
    return !o || blockedV4(o);
  }
  if (kind === 6) {
    const g = parseV6(ip);
    return !g || blockedV6(g);
  }
  return true;
}

const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);

/** Detects the image type from magic numbers; null when the bytes are not a supported image. */
export function sniffImage(bytes: Uint8Array): ImageType | null {
  if (bytes.length < 12) return null;
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  if (startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return null;
}

/** `image/JPEG; charset=x` -> `image/jpeg`; null when absent. */
export function baseContentType(header: string | null | undefined): string | null {
  const v = header?.split(";")[0]?.trim().toLowerCase();
  return v || null;
}

export const isAllowedImageType = (t: string | null): t is ImageType =>
  !!t && (ALLOWED_IMAGE_TYPES as readonly string[]).includes(t);

export const EXT_BY_IMAGE_TYPE: Record<ImageType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

export const IMPORT_STATUS: Record<ImageImportCode, string> = {
  invalid_url: "That link is not a valid https image URL.",
  blocked_host: "That address cannot be imported.",
  too_large: "The image is larger than 8 MB.",
  not_image: "That link is not a JPEG, PNG, WebP, GIF or AVIF image.",
  fetch_failed: "The image could not be downloaded.",
  timeout: "The download took too long.",
};
