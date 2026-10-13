import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sb, sbConfigured, hashPassword, sha256hex, sendMail } from "../_lib";
import crypto from "node:crypto";

/** Forgot-password flow (Boubacar's order, 2026-10-13).
 *
 *  POST { action:"request" }
 *    → one-time token (30 min, stored hashed) emailed as a reset link to
 *      the Shoppe's inbox. Always answers ok (nothing to enumerate).
 *  POST { action:"set", token, password }
 *    → verifies the token, stores the new password (scrypt) in admin_auth.
 *      From then on the stored password is the one that logs in.
 */
const OWNER_INBOX = process.env.RESET_INBOX || "info@thejavashoppe.org";
const SITE = "https://thejavashoppe.com";

// Per-IP guard: 5 reset requests per 15 minutes (per instance, best effort).
const WINDOW_MS = 15 * 60_000;
const hits = new Map<string, number[]>();
function overLimit(ip: string): boolean {
  const now = Date.now();
  const bucket = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (bucket.length >= 5) { hits.set(ip, bucket); return true; }
  bucket.push(now);
  hits.set(ip, bucket);
  return false;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!sbConfigured()) return res.status(503).json({ error: "backend unavailable" });
  const b = (req.body ?? {}) as Record<string, unknown>;

  if (b.action === "request") {
    const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || "unknown";
    if (overLimit(ip)) return res.status(429).json({ error: "too many requests — try later" });

    const token = crypto.randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + 30 * 60_000).toISOString();
    const up = await sb("admin_auth?on_conflict=id", {
      method: "POST",
      prefer: "resolution=merge-duplicates",
      body: JSON.stringify({ id: 1, reset_token_hash: sha256hex(token), reset_expires: expires }),
    });
    if (!up.ok) return res.status(503).json({ error: "could not start the reset" });

    const link = `${SITE}/reset.html?token=${token}`;
    const html = `<h2>The Java Shoppe — admin password reset</h2>
      <p>Someone (hopefully you) asked to reset the admin panel password.</p>
      <p><a href="${link}">Set a new password</a> — this link works once and expires in 30 minutes.</p>
      <p>If you didn't ask for this, you can ignore it; nothing changes until the link is used.</p>`;
    let mailed = false;
    try { mailed = await sendMail(OWNER_INBOX, "Reset your admin password", html); } catch { /* fallback below */ }
    if (!mailed) {
      try {
        await fetch("https://formsubmit.co/ajax/" + OWNER_INBOX, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            _subject: "Reset your admin password — The Java Shoppe",
            message: `Reset link (works once, 30 minutes): ${link}`,
          }),
        });
      } catch { /* the token still stands; they can request again */ }
    }
    return res.status(200).json({ ok: true });
  }

  if (b.action === "set") {
    const token = String(b.token ?? "");
    const password = String(b.password ?? "");
    if (!/^[a-f0-9]{64}$/.test(token)) return res.status(400).json({ error: "bad link — request a new one" });
    if (password.length < 8) return res.status(400).json({ error: "password must be at least 8 characters" });

    const r = await sb("admin_auth?id=eq.1&select=reset_token_hash,reset_expires");
    const row = (r.body as { reset_token_hash: string | null; reset_expires: string | null }[] | null)?.[0];
    if (!r.ok || !row?.reset_token_hash || !row.reset_expires) {
      return res.status(400).json({ error: "no reset in progress — request a new link" });
    }
    if (new Date(row.reset_expires).getTime() < Date.now()) {
      return res.status(400).json({ error: "that link expired — request a new one" });
    }
    if (sha256hex(token) !== row.reset_token_hash) {
      return res.status(400).json({ error: "bad link — request a new one" });
    }

    const upd = await sb("admin_auth?id=eq.1", {
      method: "PATCH",
      prefer: "return=representation",
      body: JSON.stringify({
        password_hash: hashPassword(password),
        reset_token_hash: null,
        reset_expires: null,
        updated_at: new Date().toISOString(),
      }),
    });
    if (!upd.ok || !(upd.body as unknown[]).length) return res.status(503).json({ error: "could not save the password" });
    return res.status(200).json({ ok: true });
  }

  return res.status(400).json({ error: "action must be request or set" });
}
