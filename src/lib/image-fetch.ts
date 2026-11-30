// Server-side image download with SSRF protection (see image-import.ts for the pure checks).
// The connection is pinned to the address that was checked (no second DNS lookup between
// check and connect), every redirect hop is re-validated, no cookies/auth are ever sent.
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import {
  baseContentType,
  hostLiteral,
  ImageImportError,
  IMPORT_TIMEOUT_MS,
  isAllowedImageType,
  isBlockedIp,
  MAX_IMPORT_BYTES,
  MAX_REDIRECTS,
  sniffImage,
  validateImageUrl,
  type ImageType,
} from "./image-import";

export interface HopResponse {
  status: number;
  headers: Record<string, string | undefined>;
  /** Body chunks; iteration must stop (and `destroy` be called) when the caller aborts. */
  body: AsyncIterable<Uint8Array>;
  destroy(): void;
}

export interface FetchDeps {
  /** All A/AAAA addresses of a host. */
  resolve(host: string): Promise<string[]>;
  /** One GET to `url`, connecting to `address` (TLS name stays the URL host). */
  get(url: URL, address: string, signal: AbortSignal): Promise<HopResponse>;
}

const defaultDeps: FetchDeps = {
  async resolve(host) {
    const rows = await lookup(host, { all: true, verbatim: true });
    return rows.map((r) => r.address);
  },
  get(url, address, signal) {
    return new Promise<HopResponse>((resolve, reject) => {
      const req = httpsRequest(
        {
          host: address,
          servername: hostLiteral(url.hostname),
          port: 443,
          method: "GET",
          path: `${url.pathname}${url.search}`,
          headers: { Host: url.host, Accept: "image/*", "User-Agent": "BlinkPOS-ImageImport/1.0", "Accept-Encoding": "identity" },
          signal,
        },
        (res: IncomingMessage) => {
          const headers: Record<string, string | undefined> = {};
          for (const [k, v] of Object.entries(res.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
          resolve({ status: res.statusCode ?? 0, headers, body: res, destroy: () => res.destroy() });
        }
      );
      req.on("error", reject);
      req.end();
    });
  },
};

/** Resolves the host and returns an address to connect to; throws blocked_host if ANY answer is non-public. */
async function pickAddress(url: URL, deps: FetchDeps): Promise<string> {
  const host = hostLiteral(url.hostname);
  if (isIP(host)) {
    if (isBlockedIp(host)) throw new ImageImportError("blocked_host");
    return host;
  }
  let addrs: string[];
  try {
    addrs = await deps.resolve(host);
  } catch {
    throw new ImageImportError("fetch_failed", "The host could not be resolved");
  }
  if (addrs.length === 0) throw new ImageImportError("fetch_failed", "The host could not be resolved");
  if (addrs.some((a) => isBlockedIp(a))) throw new ImageImportError("blocked_host");
  return addrs[0];
}

export interface DownloadedImage {
  bytes: Buffer;
  contentType: ImageType;
}

/** Downloads an image: https only, <=3 re-checked redirects, 8 s, <=8 MB, content-type + magic bytes verified. */
export async function downloadImage(rawUrl: string, deps: FetchDeps = defaultDeps): Promise<DownloadedImage> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), IMPORT_TIMEOUT_MS);
  try {
    let url = validateImageUrl(rawUrl);
    for (let hop = 0; ; hop++) {
      const address = await pickAddress(url, deps);
      let res: HopResponse;
      try {
        res = await deps.get(url, address, ac.signal);
      } catch {
        throw new ImageImportError(ac.signal.aborted ? "timeout" : "fetch_failed");
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        res.destroy();
        const loc = res.headers.location;
        if (!loc || hop >= MAX_REDIRECTS) throw new ImageImportError("fetch_failed", "Too many redirects");
        let next: string;
        try {
          next = new URL(loc, url).toString();
        } catch {
          throw new ImageImportError("fetch_failed", "Bad redirect");
        }
        url = validateImageUrl(next);
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        res.destroy();
        throw new ImageImportError("fetch_failed", `The server answered ${res.status}`);
      }
      const type = baseContentType(res.headers["content-type"]);
      if (!isAllowedImageType(type)) {
        res.destroy();
        throw new ImageImportError("not_image");
      }
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > MAX_IMPORT_BYTES) {
        res.destroy();
        throw new ImageImportError("too_large");
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for await (const chunk of res.body) {
          total += chunk.length;
          if (total > MAX_IMPORT_BYTES) {
            res.destroy();
            throw new ImageImportError("too_large");
          }
          chunks.push(chunk);
        }
      } catch (e) {
        if (e instanceof ImageImportError) throw e;
        res.destroy();
        throw new ImageImportError(ac.signal.aborted ? "timeout" : "fetch_failed");
      }
      const bytes = Buffer.concat(chunks);
      const sniffed = sniffImage(bytes);
      if (!sniffed) throw new ImageImportError("not_image");
      return { bytes, contentType: sniffed };
    }
  } finally {
    clearTimeout(timer);
  }
}
