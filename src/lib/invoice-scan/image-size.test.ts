import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { imageSize } from "./image-size";

describe("imageSize", () => {
  it("PNG", () => {
    const b = new Uint8Array(33);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(b.buffer).setUint32(16, 640);
    new DataView(b.buffer).setUint32(20, 480);
    assert.deepEqual(imageSize(b), { width: 640, height: 480 });
  });
  it("JPEG (SOF0 after an APP0 segment)", () => {
    const b = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0xe8, 0x07, 0xd0, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(imageSize(b), { width: 2000, height: 1000 });
  });
  it("WebP VP8X", () => {
    const b = new Uint8Array(34);
    b.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58]);
    b[24] = 99; b[25] = 0; b[26] = 0; // width-1 = 99
    b[27] = 49; // height-1 = 49
    assert.deepEqual(imageSize(b), { width: 100, height: 50 });
  });
  it("unknown", () => assert.equal(imageSize(new Uint8Array([1, 2, 3])), null));
});
