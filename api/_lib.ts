import crypto from "node:crypto";

/** Shared helpers for The Java Shoppe booking backend (Troy's asks,
 *  2026-10-03): Supabase REST via fetch (no SDK), HMAC-signed admin
 *  cookie, and the hourly slot model. Open hours 8:00-22:00. */

export const OPEN_HOUR = 8;
export const CLOSE_HOUR = 22; // last bookable start is 21:00
// Cleanup/turnover gap claimed AFTER every booking (Boubacar, 2026-10-03):
// a 10-12 event also locks 12-13 so the next event can't butt against it.
// One number — change to 2 for a two-hour cushion.
export const BUFFER_HOURS = 1;

const SB_URL = process.env.SUPABASE_URL ?? "";
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE ?? "";

export function sbConfigured(): boolean {
  return Boolean(SB_URL && SB_KEY);
}

export async function sb(
  path: string,
  init?: RequestInit & { prefer?: string },
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
      ...(init?.prefer ? { Prefer: init.prefer } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

// ── Admin session cookie ────────────────────────────────────────────────
const COOKIE = "js_admin";

function sign(value: string): string {
  const secret = process.env.ADMIN_SECRET ?? "";
  return crypto.createHmac("sha256", secret).update(value).digest("hex");
}

export function makeSessionCookie(): string {
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  const v = `${exp}.${sign(String(exp))}`;
  return `${COOKIE}=${v}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}`;
}

export function clearSessionCookie(): string {
  return `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

export function isAdmin(cookieHeader: string | undefined): boolean {
  if (!cookieHeader || !process.env.ADMIN_SECRET) return false;
  const m = cookieHeader.match(new RegExp(`${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [expStr, sig] = m[1].split(".");
  if (!expStr || !sig) return false;
  if (Number(expStr) < Date.now()) return false;
  const expected = sign(expStr);
  return (
    sig.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
  );
}

export function checkPassword(pw: string): boolean {
  const real = process.env.ADMIN_PASSWORD ?? "";
  if (!real) return false;
  const a = crypto.createHash("sha256").update(pw).digest();
  const b = crypto.createHash("sha256").update(real).digest();
  return crypto.timingSafeEqual(a, b);
}

// ── Stored admin password (forgot-password flow, 2026-10-13) ───────────
// Once Troy resets his password it lives in admin_auth (scrypt), and the
// ADMIN_PASSWORD env becomes the fallback used only when no row exists.

export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(pw, salt, 32).toString("hex");
  return `s1:${salt}:${hash}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [v, salt, hash] = stored.split(":");
  if (v !== "s1" || !salt || !hash) return false;
  const a = crypto.scryptSync(pw, salt, 32);
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function sha256hex(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

/** DB-first password check: stored hash wins; env is the bootstrap. */
export async function checkPasswordLive(pw: string): Promise<boolean> {
  if (sbConfigured()) {
    try {
      const r = await sb("admin_auth?id=eq.1&select=password_hash");
      const row = (r.body as { password_hash: string | null }[] | null)?.[0];
      if (r.ok && row?.password_hash) return verifyPassword(pw, row.password_hash);
    } catch {
      /* fall through to env */
    }
  }
  return checkPassword(pw);
}

// ── Validation ──────────────────────────────────────────────────────────
export function validDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T23:59:59`);
  // Not in the past (compared in server time; a one-day grace keeps edge
  // timezones from refusing "today").
  return !Number.isNaN(d.getTime()) && d.getTime() >= Date.now() - 24 * 3600 * 1000;
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

// ── Email (Namecheap Private Email SMTP). Missing creds = graceful skip. ─
export async function sendMail(to: string, subject: string, html: string): Promise<boolean> {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return false;
  const nodemailer = await import("nodemailer");
  const transporter = nodemailer.createTransport({
    host,
    port: Number(process.env.SMTP_PORT ?? 465),
    secure: true,
    auth: { user, pass },
  });
  await transporter.sendMail({
    from: `"The Java Shoppe" <${user}>`,
    to,
    subject,
    html,
  });
  return true;
}
