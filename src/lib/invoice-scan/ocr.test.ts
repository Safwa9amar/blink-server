import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatWordsForPrompt, mapVisionPage, normalizeBox, runOcr, type VisionPageResponse } from "./ocr";
import type { OcrWord } from "./types";

const v = (x: number, y: number) => ({ x, y });
const sym = (...t: string[]) => t.map((text) => ({ text }));
const rect = (x0: number, y0: number, x1: number, y1: number) => ({ vertices: [v(x0, y0), v(x1, y0), v(x1, y1), v(x0, y1)] });

// A trimmed real-shaped Vision response: 1000x2000 px page, French + Arabic words.
const fixture: VisionPageResponse = {
  fullTextAnnotation: {
    pages: [
      {
        width: 1000,
        height: 2000,
        blocks: [
          {
            paragraphs: [
              {
                words: [
                  { boundingBox: rect(100, 100, 300, 140), symbols: sym("F", "a", "c", "t", "u", "r", "e") },
                  { boundingBox: rect(320, 100, 400, 140), symbols: sym("N", "°", "1", "2") },
                  { boundingBox: rect(700, 100, 900, 140), symbols: sym("ف", "ا", "ت", "و", "ر", "ة") },
                  { boundingBox: { vertices: [{ y: 300 }, { x: 500, y: 300 }, { x: 500, y: 340 }, { y: 340 }] }, symbols: sym("1", "5", "0", "0") },
                  { boundingBox: rect(0, 0, 10, 10), symbols: [] },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
};

describe("normalizeBox", () => {
  it("normalises and clamps", () => {
    assert.deepEqual(normalizeBox([v(100, 200), v(300, 200), v(300, 400), v(100, 400)], 1000, 2000, 2), { page: 2, x: 0.1, y: 0.1, w: 0.2, h: 0.1 });
    assert.deepEqual(normalizeBox([v(-50, 0), v(1200, 0), v(1200, 10), v(-50, 10)], 1000, 2000, 0), { page: 0, x: 0, y: 0, w: 1, h: 0.005 });
  });
  it("missing coordinates count as 0; no size = null", () => {
    assert.equal(normalizeBox([{ x: 500 }, { x: 500, y: 100 }], 1000, 1000, 0)?.x, 0.5);
    assert.equal(normalizeBox([v(1, 1)], 0, 100, 0), null);
    assert.equal(normalizeBox(undefined, 100, 100, 0), null);
  });
});

describe("mapVisionPage", () => {
  const m = mapVisionPage(fixture, 1, 10);
  it("numbers words from firstId, skipping empty ones", () => {
    assert.deepEqual(m.words.map((w) => [w.id, w.text, w.page]), [[10, "Facture", 1], [11, "N°12", 1], [12, "فاتورة", 1], [13, "1500", 1]]);
  });
  it("keeps the page size and normalised boxes", () => {
    assert.deepEqual([m.width, m.height], [1000, 2000]);
    assert.deepEqual(m.words[0].box, { page: 1, x: 0.1, y: 0.05, w: 0.2, h: 0.02 });
    assert.equal(m.words[3].box.x, 0);
  });
  it("empty page", () => assert.deepEqual(mapVisionPage({}, 0, 1), { words: [], width: 0, height: 0 }));
});

describe("runOcr", () => {
  const ok = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  it("numbers words across pages", async () => {
    const r = await runOcr([{ base64: "a" }, { base64: "b" }], "KEY", ok({ responses: [fixture, fixture] }));
    assert.equal(r.words.length, 8);
    assert.equal(r.words[4].id, 5);
    assert.equal(r.words[4].page, 1);
    assert.deepEqual(r.sizes, [{ width: 1000, height: 2000 }, { width: 1000, height: 2000 }]);
  });
  it("sends DOCUMENT_TEXT_DETECTION with fr/ar hints", async () => {
    let sent: any;
    const f = (async (_u: string, init: any) => {
      sent = JSON.parse(init.body);
      return new Response(JSON.stringify({ responses: [{}] }));
    }) as unknown as typeof fetch;
    await runOcr([{ base64: "zzz" }], "KEY", f);
    assert.equal(sent.requests[0].features[0].type, "DOCUMENT_TEXT_DETECTION");
    assert.deepEqual(sent.requests[0].imageContext.languageHints, ["fr", "ar"]);
    assert.equal(sent.requests[0].image.content, "zzz");
  });
  it("maps failures to ocr_failed", async () => {
    for (const f of [ok({}, 403), ok({ responses: [{ error: { message: "bad" } }] }), ok({ responses: [] })]) {
      await assert.rejects(() => runOcr([{ base64: "a" }], "KEY", f), (e: any) => e.code === "ocr_failed" && e.status === 502);
    }
  });
});

describe("formatWordsForPrompt", () => {
  const w = (id: number, text: string, x: number, y: number, page = 0): OcrWord => ({ id, page, text, box: { page, x, y, w: 0.05, h: 0.02 } });
  it("groups words into lines, left to right, per page", () => {
    const out = formatWordsForPrompt([w(2, "B", 0.5, 0.101), w(1, "A", 0.1, 0.1), w(3, "C", 0.1, 0.3), w(4, "D", 0.1, 0.1, 1)]);
    assert.equal(out, ["--- page 1 ---", "[1]A [2]B", "[3]C", "--- page 2 ---", "[4]D"].join("\n"));
  });
  it("empty", () => assert.equal(formatWordsForPrompt([]), ""));
});
