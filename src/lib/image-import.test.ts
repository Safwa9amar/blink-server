import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { downloadImage, type FetchDeps, type HopResponse } from "./image-fetch";
import { baseContentType, ImageImportError, isBlockedIp, MAX_IMPORT_BYTES, sniffImage, validateImageUrl } from "./image-import";

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ImageImportError ? e.code : "other";
  }
  return null;
};
const codeAsync = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return e instanceof ImageImportError ? e.code : "other";
  }
  return null;
};

describe("isBlockedIp", () => {
  const blocked = [
    "0.0.0.0", "127.0.0.1", "127.255.255.254", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255", "198.18.0.1",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "ff02::1", "2001:db8::1", "::ffff:127.0.0.1",
    "::ffff:7f00:1", "::ffff:10.1.2.3", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "2002:7f00:1::1", "2002:a9fe:a9fe::", "2001:0:4136:e378::1",
    "not-an-ip", "",
  ];
  for (const ip of blocked) it(`blocks ${ip || "(empty)"}`, () => assert.equal(isBlockedIp(ip), true));
  const open = ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "100.63.0.1", "192.167.1.1", "93.184.216.34", "2606:4700:4700::1111", "2a00:1450:4009::200e", "::ffff:8.8.8.8"];
  for (const ip of open) it(`allows ${ip}`, () => assert.equal(isBlockedIp(ip), false));
});

describe("validateImageUrl", () => {
  it("accepts a plain https URL", () => assert.equal(validateImageUrl(" https://cdn.example.com/a.jpg?x=1 ").hostname, "cdn.example.com"));
  it("rejects bad schemes", () => {
    for (const u of ["http://example.com/a.jpg", "ftp://example.com/a", "file:///etc/passwd", "javascript:alert(1)", "data:image/png;base64,AAAA"]) {
      assert.equal(code(() => validateImageUrl(u)), "invalid_url", u);
    }
  });
  it("rejects garbage, credentials and odd ports", () => {
    assert.equal(code(() => validateImageUrl("not a url")), "invalid_url");
    assert.equal(code(() => validateImageUrl("https://user:pw@example.com/a.jpg")), "invalid_url");
    assert.equal(code(() => validateImageUrl("https://example.com:8443/a.jpg")), "invalid_url");
  });
  it("blocks local names and private literals", () => {
    for (const u of ["https://localhost/a.jpg", "https://foo.localhost/a", "https://printer.local/a", "https://svc.internal/a", "https://127.0.0.1/a", "https://[::1]/a", "https://169.254.169.254/latest", "https://10.0.0.5/a", "https://2130706433/a", "https://0x7f.1/a", "https://[::ffff:127.0.0.1]/a"]) {
      assert.equal(code(() => validateImageUrl(u)), "blocked_host", u);
    }
  });
});

describe("sniffImage", () => {
  const pad = (b: number[]) => Uint8Array.from([...b, ...Array(16).fill(0)]);
  it("detects supported formats", () => {
    assert.equal(sniffImage(pad([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
    assert.equal(sniffImage(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
    assert.equal(sniffImage(pad([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), "image/gif");
    assert.equal(sniffImage(pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), "image/webp");
    assert.equal(sniffImage(pad([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])), "image/avif");
  });
  it("rejects html, svg, wav-in-riff, short input", () => {
    assert.equal(sniffImage(new TextEncoder().encode("<!doctype html><html>")), null);
    assert.equal(sniffImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
    assert.equal(sniffImage(pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])), null);
    assert.equal(sniffImage(Uint8Array.from([0xff, 0xd8, 0xff])), null);
  });
  it("normalizes content-type headers", () => {
    assert.equal(baseContentType("Image/JPEG; charset=binary"), "image/jpeg");
    assert.equal(baseContentType(undefined), null);
  });
});

// ─── downloadImage with fake DNS + transport ───────────────────────
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...Array(32).fill(1)]);
async function* chunks(...parts: Uint8Array[]) {
  for (const p of parts) yield p;
}
const res = (status: number, headers: Record<string, string>, body: AsyncIterable<Uint8Array> = chunks(JPEG)): HopResponse => ({
  status,
  headers,
  body,
  destroy() {},
});
function deps(map: Record<string, string[]>, handler: (url: URL, address: string) => HopResponse | Promise<HopResponse>) {
  const calls: { url: string; address: string }[] = [];
  const d: FetchDeps = {
    resolve: async (h) => {
      if (!map[h]) throw new Error("ENOTFOUND");
      return map[h];
    },
    get: async (url, address) => {
      calls.push({ url: url.toString(), address });
      return handler(url, address);
    },
  };
  return { d, calls };
}

describe("downloadImage", () => {
  it("downloads, pins the connection to the checked address", async () => {
    const { d, calls } = deps({ "cdn.example.com": ["93.184.216.34"] }, () => res(200, { "content-type": "image/jpeg" }));
    const out = await downloadImage("https://cdn.example.com/a.jpg", d);
    assert.equal(out.contentType, "image/jpeg");
    assert.equal(out.bytes.length, JPEG.length);
    assert.equal(calls[0].address, "93.184.216.34");
  });
  it("blocks a hostname that resolves to a private address (any answer)", async () => {
    const { d, calls } = deps({ "evil.example.com": ["93.184.216.34", "127.0.0.1"] }, () => res(200, { "content-type": "image/jpeg" }));
    assert.equal(await codeAsync(() => downloadImage("https://evil.example.com/a.jpg", d)), "blocked_host");
    assert.equal(calls.length, 0);
  });
  it("blocks a redirect to a private host and to http", async () => {
    const a = deps({ "a.example.com": ["93.184.216.34"], "b.example.com": ["10.0.0.9"] }, () => res(302, { location: "https://b.example.com/x.jpg" }));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a.jpg", a.d)), "blocked_host");
    const b = deps({ "a.example.com": ["93.184.216.34"] }, () => res(301, { location: "http://a.example.com/x.jpg" }));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a.jpg", b.d)), "invalid_url");
    const c = deps({ "a.example.com": ["93.184.216.34"] }, () => res(302, { location: "https://169.254.169.254/latest" }));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a.jpg", c.d)), "blocked_host");
  });
  it("follows up to 3 redirects, relative ones included, then gives up", async () => {
    let n = 0;
    const ok = deps({ "a.example.com": ["93.184.216.34"] }, () => (n++ < 3 ? res(302, { location: "/next" }) : res(200, { "content-type": "image/png" }, chunks(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(16).fill(0)])))));
    assert.equal((await downloadImage("https://a.example.com/a", ok.d)).contentType, "image/png");
    const loop = deps({ "a.example.com": ["93.184.216.34"] }, () => res(302, { location: "/again" }));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a", loop.d)), "fetch_failed");
    assert.equal(loop.calls.length, 4);
  });
  it("rejects non-image content types and mismatching bytes", async () => {
    const html = deps({ "a.example.com": ["93.184.216.34"] }, () => res(200, { "content-type": "text/html" }));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a", html.d)), "not_image");
    const lie = deps({ "a.example.com": ["93.184.216.34"] }, () => res(200, { "content-type": "image/jpeg" }, chunks(new TextEncoder().encode("<html>not an image at all</html>"))));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a", lie.d)), "not_image");
    const svg = deps({ "a.example.com": ["93.184.216.34"] }, () => res(200, { "content-type": "image/svg+xml" }));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a", svg.d)), "not_image");
  });
  it("aborts oversized bodies (declared and streamed)", async () => {
    const declared = deps({ "a.example.com": ["93.184.216.34"] }, () => res(200, { "content-type": "image/jpeg", "content-length": String(MAX_IMPORT_BYTES + 1) }));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a", declared.d)), "too_large");
    const big = new Uint8Array(5 * 1024 * 1024);
    big.set(JPEG);
    const streamed = deps({ "a.example.com": ["93.184.216.34"] }, () => res(200, { "content-type": "image/jpeg" }, chunks(big, big)));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a", streamed.d)), "too_large");
  });
  it("maps HTTP errors, DNS failures and transport errors to fetch_failed", async () => {
    const e404 = deps({ "a.example.com": ["93.184.216.34"] }, () => res(404, {}));
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a", e404.d)), "fetch_failed");
    const nx = deps({}, () => res(200, {}));
    assert.equal(await codeAsync(() => downloadImage("https://nope.example.com/a", nx.d)), "fetch_failed");
    const boom = deps({ "a.example.com": ["93.184.216.34"] }, () => {
      throw new Error("ECONNRESET");
    });
    assert.equal(await codeAsync(() => downloadImage("https://a.example.com/a", boom.d)), "fetch_failed");
  });
});
