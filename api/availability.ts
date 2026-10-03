import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sb, sbConfigured, validDate, OPEN_HOUR, CLOSE_HOUR } from "./_lib";

/** GET /api/availability?date=YYYY-MM-DD → { open, close, taken: [hours] }
 *  Troy's ask: the whole day shows; already-booked slots come back so the
 *  form can gray them out. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") return res.status(405).json({ error: "GET only" });
  const date = String(req.query.date ?? "");
  if (!validDate(date)) return res.status(400).json({ error: "date must be YYYY-MM-DD, today or later" });
  if (!sbConfigured()) return res.status(200).json({ open: OPEN_HOUR, close: CLOSE_HOUR, taken: [] });

  const r = await sb(`booked_slots?date=eq.${date}&select=hour`);
  if (!r.ok) return res.status(503).json({ error: "availability unavailable right now" });
  const taken = [...new Set((r.body as { hour: number }[]).map((x) => x.hour))].sort((a, b) => a - b);
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({ open: OPEN_HOUR, close: CLOSE_HOUR, taken });
}
