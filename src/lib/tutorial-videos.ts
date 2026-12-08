// Tutorial videos per role (tutorial_videos). Pure rules, tested in tutorial-videos.test.ts.
export const TUTORIAL_ROLES = ["customer", "merchant", "rider", "agent"] as const;
export type TutorialRole = (typeof TUTORIAL_ROLES)[number];

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
/** The ids the app used to ship as placeholders: never accepted. */
export const PLACEHOLDER_IDS = new Set(["dQw4w9WgXcQ", "jNQXAC9IVRw", "M7lc1UVf-VE"]);

/**
 * The 11-character video id from a bare id or any YouTube link (watch, youtu.be, embed, shorts);
 * null when none is found or it is a known placeholder.
 */
export function parseYoutubeId(input: string): string | null {
  const raw = input.trim();
  let id: string | null = null;
  if (YOUTUBE_ID.test(raw)) id = raw;
  else {
    try {
      const url = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
      const host = url.hostname.replace(/^www\.|^m\./, "");
      if (host === "youtu.be") id = url.pathname.split("/")[1] ?? null;
      else if (host === "youtube.com" || host === "youtube-nocookie.com") {
        const m = url.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/]+)/);
        id = url.searchParams.get("v") ?? m?.[1] ?? null;
      }
    } catch {
      id = null;
    }
  }
  return id && YOUTUBE_ID.test(id) && !PLACEHOLDER_IDS.has(id) ? id : null;
}
