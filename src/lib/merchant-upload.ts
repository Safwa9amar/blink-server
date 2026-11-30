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
