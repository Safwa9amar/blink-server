// Phone OTP via Supabase Auth, shared by /auth/otp/* (the app) and /pos/auth/* (the till).
// Supabase generates the code and hands it to the Send SMS hook (POST /hooks/send-sms).
import type { Session, User } from "@supabase/supabase-js";
import { createAuthClient } from "./supabase";

export type OtpFailure = { ok: false; status: 400 | 429; error: string };

/** Text a one-time code to `phone` (E.164, with +). */
export async function sendPhoneOtp(phone: string): Promise<{ ok: true } | OtpFailure> {
  const { error } = await createAuthClient().auth.signInWithOtp({ phone });
  if (!error) return { ok: true };
  // Supabase throttles per number (sms max_frequency) and per project.
  return { ok: false, status: error.status === 429 ? 429 : 400, error: error.message };
}

/** Check a code. On success returns the Supabase session (the POS discards it). */
export async function verifyPhoneOtp(
  phone: string,
  token: string
): Promise<{ ok: true; session: Session; user: User } | OtpFailure> {
  const { data, error } = await createAuthClient().auth.verifyOtp({ phone, token, type: "sms" });
  if (error || !data.session || !data.user) {
    return { ok: false, status: error?.status === 429 ? 429 : 400, error: error?.message ?? "Verification failed" };
  }
  return { ok: true, session: data.session, user: data.user };
}
