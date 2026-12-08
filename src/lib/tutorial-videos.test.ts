import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseYoutubeId } from "./tutorial-videos";

describe("parseYoutubeId", () => {
  it("accepts a bare id and the common link shapes", () => {
    assert.equal(parseYoutubeId("abcDEF12345"), "abcDEF12345");
    assert.equal(parseYoutubeId("https://www.youtube.com/watch?v=abcDEF12345&t=3"), "abcDEF12345");
    assert.equal(parseYoutubeId("https://youtu.be/abcDEF12345?si=x"), "abcDEF12345");
    assert.equal(parseYoutubeId("https://www.youtube.com/shorts/abcDEF12345"), "abcDEF12345");
    assert.equal(parseYoutubeId("youtube.com/embed/abcDEF12345"), "abcDEF12345");
  });
  it("rejects junk and the old placeholder ids", () => {
    assert.equal(parseYoutubeId("not a link"), null);
    assert.equal(parseYoutubeId("https://example.com/watch?v=abcDEF12345"), null);
    assert.equal(parseYoutubeId("dQw4w9WgXcQ"), null);
  });
});
