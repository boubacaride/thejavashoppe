import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sb, sbConfigured, isAdmin, validDate, OPEN_HOUR, CLOSE_HOUR } from "../_lib";

/**
 * POST /api/admin/block  (admin only) — Troy blocks a date/time for personal
 * use (Boubacar, 2026-10-03). A block is a bookings row with kind='block'
 * whose hours are claimed in booked_slots, so it grays out for customers
 * exactly like a real booking and the PK(date,hour) gate stops any overlap.
 * No cleanup buffer on blocks — Troy blocks precisely what he wants.
 *
 * Body: { date, allDay? , start_hour?, hours?, reason? }
 *  - allDay:true  → blocks the whole day (OPEN..CLOSE)
 *  - otherwise    → blocks [start_hour, start_hour+hours)
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!isAdmin(req.headers.cookie)) return res.status(401).json({ error: "sign in" });
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!sbConfigured()) return res.status(503).json({ error: "backend unavailable" });

  const b = (req.body ?? {}) as Record<string, unknown>;
  const date = String(b.date ?? "").trim();
  const reason = String(b.reason ?? "").trim().slice(0, 120) || "Blocked by owner";
  if (!validDate(date)) return res.status(400).json({ error: "pick a valid date" });

  let start: number;
  let hours: number;
  if (b.allDay === true) {
    start = OPEN_HOUR;
    hours = CLOSE_HOUR - OPEN_HOUR;
  } else {
    start = Number(b.start_hour);
    hours = Math.min(CLOSE_HOUR - OPEN_HOUR, Math.max(1, Number(b.hours) || 1));
    if (!Number.isInteger(start) || start < OPEN_HOUR || start + hours > CLOSE_HOUR) {
      return res.status(400).json({ error: `start must be ${OPEN_HOUR}:00–${CLOSE_HOUR - 1}:00 and fit before close` });
    }
  }

  const ins = await sb("bookings", {
    method: "POST",
    prefer: "return=representation",
    body: JSON.stringify({
      name: reason,
      phone: "—",
      email: "owner@thejavashoppe.org",
      date,
      start_hour: start,
      hours,
      summary: "Owner block",
      kind: "block",
    }),
  });
  if (!ins.ok) return res.status(503).json({ error: "could not save the block" });
  const block = (ins.body as { id: string }[])[0];

  const slots = Array.from({ length: hours }, (_, i) => ({ date, hour: start + i, booking_id: block.id }));
  const claim = await sb("booked_slots", { method: "POST", body: JSON.stringify(slots) });
  if (!claim.ok) {
    await sb(`bookings?id=eq.${block.id}`, { method: "DELETE" });
    return res.status(409).json({ error: "that time overlaps an existing booking or block" });
  }

  console.log(JSON.stringify({ src: "admin", event: "time_blocked", date, start, hours }));
  return res.status(200).json({ ok: true, id: block.id });
}
