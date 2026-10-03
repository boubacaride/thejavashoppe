import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sb, sbConfigured, isAdmin } from "../_lib";

/** Admin-only. GET → bookings newest first. POST {id, action:"cancel"} →
 *  cancel + free the slots (they un-gray immediately). */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!isAdmin(req.headers.cookie)) return res.status(401).json({ error: "sign in" });
  if (!sbConfigured()) return res.status(503).json({ error: "backend unavailable" });

  if (req.method === "GET") {
    const r = await sb("bookings?select=*&order=date.desc,start_hour.desc&limit=500");
    if (!r.ok) return res.status(503).json({ error: "could not load bookings" });
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ bookings: r.body });
  }

  if (req.method === "POST") {
    const { id, action } = (req.body ?? {}) as { id?: string; action?: string };
    if (!id || action !== "cancel") return res.status(400).json({ error: "id + action=cancel required" });
    const upd = await sb(`bookings?id=eq.${encodeURIComponent(id)}`, {
      method: "PATCH",
      prefer: "return=representation",
      body: JSON.stringify({ status: "cancelled" }),
    });
    if (!upd.ok || !(upd.body as unknown[]).length) return res.status(404).json({ error: "booking not found" });
    await sb(`booked_slots?booking_id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });
    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ error: "GET or POST" });
}
