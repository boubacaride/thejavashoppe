import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sb, sbConfigured, isAdmin, validDate, OPEN_HOUR, CLOSE_HOUR, BUFFER_HOURS } from "../_lib";

/** POST /api/admin/cashbook (admin only) — Charlie books an event from the
 *  counter: for himself, or for a customer paying cash (Boubacar's order,
 *  2026-10-13). Same race-proof slot claim as online bookings (PK
 *  date,hour) so the calendar grays out identically; money lands on the
 *  booking row so the record book captures it next to online bookings.
 *
 *  Body: { date, start_hour, hours, name, phone?, amount?, method?
 *          ('cash'|'house'), paidNow?, notes? }
 *  method 'house' = Charlie's own event: no money expected, auto-paid.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!isAdmin(req.headers.cookie)) return res.status(401).json({ error: "sign in" });
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!sbConfigured()) return res.status(503).json({ error: "backend unavailable" });

  const b = (req.body ?? {}) as Record<string, unknown>;
  const date = String(b.date ?? "").trim();
  const name = String(b.name ?? "").trim().slice(0, 120);
  const phone = String(b.phone ?? "").trim().slice(0, 40) || "—";
  const notes = String(b.notes ?? "").slice(0, 2000);
  const method = b.method === "house" ? "house" : "cash";
  const start = Number(b.start_hour);
  const hours = Math.min(14, Math.max(1, Number(b.hours) || 1));
  const amount = method === "house" ? 0 : Math.round(Number(b.amount) * 100);
  const paidNow = b.paidNow === true || method === "house";

  if (!name) return res.status(400).json({ error: "whose event is it?" });
  if (!validDate(date)) return res.status(400).json({ error: "pick a valid date" });
  if (!Number.isInteger(start) || start < OPEN_HOUR || start + hours > CLOSE_HOUR) {
    return res.status(400).json({ error: `start must be ${OPEN_HOUR}:00–${CLOSE_HOUR - 1}:00 and fit before close` });
  }
  if (method === "cash" && (!Number.isFinite(amount) || amount < 0 || amount > 100_000_00)) {
    return res.status(400).json({ error: "enter a valid amount" });
  }

  const ins = await sb("bookings", {
    method: "POST",
    prefer: "return=representation",
    body: JSON.stringify({
      name,
      phone,
      email: "counter@thejavashoppe.org",
      date,
      start_hour: start,
      hours,
      summary: notes || (method === "house" ? "Owner's event (booked at the counter)" : "Cash booking (booked at the counter)"),
      total: amount ? `$${(amount / 100).toFixed(2)}` : "",
      amount_cents: amount,
      payment_method: method,
      paid: paidNow,
      kind: "counter",
    }),
  });
  if (!ins.ok) return res.status(503).json({ error: "could not save the booking" });
  const booking = (ins.body as { id: string }[])[0];

  // Claim event hours + the same cleanup buffer online bookings get.
  const eventHours = Array.from({ length: hours }, (_, i) => start + i);
  const cleanupHours: number[] = [];
  for (let h = start + hours; h < start + hours + BUFFER_HOURS && h < CLOSE_HOUR; h++) cleanupHours.push(h);
  const slots = [...eventHours, ...cleanupHours].map((h) => ({ date, hour: h, booking_id: booking.id }));
  const claim = await sb("booked_slots", { method: "POST", body: JSON.stringify(slots) });
  if (!claim.ok) {
    await sb(`bookings?id=eq.${booking.id}`, { method: "DELETE" });
    return res.status(409).json({ error: "that time is already taken — check the calendar" });
  }

  return res.status(200).json({ ok: true, booking_id: booking.id });
}
