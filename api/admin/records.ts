import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sb, sbConfigured, isAdmin, validDate } from "../_lib";

/** Admin-only record book (Charlie's ask, 2026-10-13): one ledger that
 *  captures EVERYTHING — online bookings, cash/owner bookings, and
 *  hand-entered expenses — plus the dashboard totals.
 *
 *  GET  ?month=YYYY-MM → { entries, totals } for that month (default: current)
 *  POST { label, amount, date?, method?, notes? } → add an expense
 *  PATCH { booking_id, paid } → mark a booking collected / uncollected
 *  DELETE ?id=<ledger id> → remove a hand-entered row (expenses only)
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!isAdmin(req.headers.cookie)) return res.status(401).json({ error: "sign in" });
  if (!sbConfigured()) return res.status(503).json({ error: "backend unavailable" });

  if (req.method === "GET") {
    const m = String(req.query.month ?? "").trim();
    const month = /^\d{4}-\d{2}$/.test(m) ? m : new Date().toISOString().slice(0, 7);
    const [y, mo] = month.split("-").map(Number);
    const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
    const from = `${month}-01`;
    const to = `${next}-01`;

    const [books, ledg] = await Promise.all([
      sb(
        `bookings?select=id,name,date,start_hour,hours,total,amount_cents,payment_method,paid,kind,status&date=gte.${from}&date=lt.${to}&order=date.asc,start_hour.asc&limit=1000`,
      ),
      sb(`ledger?select=*&entry_date=gte.${from}&entry_date=lt.${to}&order=entry_date.asc&limit=1000`),
    ]);
    if (!books.ok || !ledg.ok) return res.status(503).json({ error: "could not load records" });

    type B = {
      id: string; name: string; date: string; start_hour: number; hours: number;
      total: string | null; amount_cents: number | null; payment_method: string | null;
      paid: boolean; kind: string | null; status: string | null;
    };
    type L = {
      id: string; entry_type: string; label: string; amount_cents: number;
      method: string; entry_date: string; notes: string;
    };
    const bookings = (books.body as B[]).filter(
      (b) => b.kind !== "block" && b.status !== "cancelled",
    );
    const ledger = ledg.body as L[];

    let collected = 0;
    let pending = 0;
    let expenses = 0;
    for (const b of bookings) {
      const cents = b.amount_cents ?? parseTotal(b.total);
      if (b.paid) collected += cents;
      else pending += cents;
    }
    for (const l of ledger) {
      if (l.entry_type === "expense") expenses += l.amount_cents;
      else collected += l.amount_cents;
    }

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      month,
      bookings,
      ledger,
      totals: { collected, pending, expenses, net: collected - expenses },
    });
  }

  if (req.method === "POST") {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const label = String(b.label ?? "").trim().slice(0, 160);
    const amount = Math.round(Number(b.amount) * 100);
    const date = String(b.date ?? "").trim();
    const method = String(b.method ?? "cash").slice(0, 24);
    const notes = String(b.notes ?? "").slice(0, 500);
    if (!label) return res.status(400).json({ error: "what was the expense for?" });
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_00) {
      return res.status(400).json({ error: "enter a valid amount" });
    }
    const row = {
      entry_type: "expense",
      label,
      amount_cents: amount,
      method,
      notes,
      ...(validDate(date) ? { entry_date: date } : {}),
    };
    const ins = await sb("ledger", {
      method: "POST",
      prefer: "return=representation",
      body: JSON.stringify(row),
    });
    if (!ins.ok) return res.status(503).json({ error: "could not save the expense" });
    return res.status(200).json({ entry: (ins.body as unknown[])[0] });
  }

  if (req.method === "PATCH") {
    const { booking_id, paid } = (req.body ?? {}) as { booking_id?: string; paid?: boolean };
    if (!booking_id || typeof paid !== "boolean") {
      return res.status(400).json({ error: "booking_id + paid required" });
    }
    const upd = await sb(`bookings?id=eq.${encodeURIComponent(booking_id)}`, {
      method: "PATCH",
      prefer: "return=representation",
      body: JSON.stringify({ paid }),
    });
    if (!upd.ok || !(upd.body as unknown[]).length) return res.status(404).json({ error: "booking not found" });
    return res.status(200).json({ ok: true });
  }

  if (req.method === "DELETE") {
    const id = String(req.query.id ?? "");
    if (!id) return res.status(400).json({ error: "id required" });
    const del = await sb(`ledger?id=eq.${encodeURIComponent(id)}&entry_type=eq.expense`, {
      method: "DELETE",
      prefer: "return=representation",
    });
    if (!del.ok || !(del.body as unknown[]).length) return res.status(404).json({ error: "entry not found" });
    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ error: "GET, POST, PATCH or DELETE" });
}

/** "$1,250" / "1250.50" → cents; unparseable → 0 (shows as $0, honest). */
function parseTotal(total: string | null): number {
  if (!total) return 0;
  const n = Number(String(total).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}
