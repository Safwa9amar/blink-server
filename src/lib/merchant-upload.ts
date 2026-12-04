// Stores an image/document in the public `merchant` bucket (shared by /merchant/uploads
// and the POS image import). Returns the public URL.
import { supabaseAdmin } from "./supabase";

const BUCKET = "merchant";

export const UPLOAD_EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "application/pdf": "pdf",
};

export async function storeMerchantFile(
  userId: string,
  folder: "images" | "documents",
  bytes: Uint8Array,
  contentType: string
): Promise<{ url: string } | { error: string }> {
  const ext = UPLOAD_EXT_BY_TYPE[contentType];
  if (!ext) return { error: "Unsupported file type" };
  const path = `${userId}/${folder}/${Date.now()}-${Math.round(Math.random() * 1e6)}.${ext}`;
  const { error } = await supabaseAdmin.storage.from(BUCKET).upload(path, bytes, { contentType, upsert: false });
  if (error) return { error: error.message };
  const {
    data: { publicUrl },
  } = supabaseAdmin.storage.from(BUCKET).getPublicUrl(path);
  return { url: publicUrl };
}

const UPLOAD_ALLOWED = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "application/pdf"]);
const UPLOAD_MAX_BYTES = 8 * 1024 * 1024; // 8MB decoded cap

/** Core of POST /merchant/uploads (also POS onboarding): validate, decode, store. */
export async function uploadMerchantFile(
  userId: string,
  body: { base64: string; content_type: string; kind: "image" | "document" }
): Promise<{ status: 200; body: { url: string } } | { status: 400 | 413; body: { error: string } }> {
  if (!UPLOAD_ALLOWED.has(body.content_type)) return { status: 400, body: { error: "Unsupported file type" } };
  const bytes = Buffer.from(body.base64, "base64");
  if (bytes.length === 0) return { status: 400, body: { error: "Empty file" } };
  if (bytes.length > UPLOAD_MAX_BYTES) return { status: 413, body: { error: "File too large (max 8MB)" } };
  const res = await storeMerchantFile(userId, body.kind === "document" ? "documents" : "images", bytes, body.content_type);
  if ("error" in res) return { status: 400, body: { error: res.error } };
  return { status: 200, body: { url: res.url } };
}
