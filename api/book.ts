import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sb, sbConfigured, validDate, sendMail, esc, OPEN_HOUR, CLOSE_HOUR, BUFFER_HOURS } from "./_lib";
import { stripe, stripeConfigured } from "./_stripe";

const TROY_INBOX = "info@thejavashoppe.org";

/** POST /api/book — create a booking atomically.
 *  Double-booking guard: booked_slots has PRIMARY KEY (date, hour); the
 *  slot insert fails with 409 if any requested hour is already taken, and
 *  the booking row is rolled back. Emails: Troy always (SMTP, FormSubmit
 *  fallback), the CUSTOMER gets a receipt (Troy's ask — they got nothing
 *  before). */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const b = (req.body ?? {}) as Record<string, unknown>;
  const name = String(b.name ?? "").trim().slice(0, 120);
  const phone = String(b.phone ?? "").trim().slice(0, 40);
  const email = String(b.email ?? "").trim().slice(0, 160);
  const date = String(b.date ?? "").trim();
  const start = Number(b.start_hour);
  const hours = Math.min(14, Math.max(1, Number(b.hours) || 1));
  const summary = String(b.summary ?? "").slice(0, 2000);
  const total = String(b.total ?? "").slice(0, 40);

  if (!name || !phone) return res.status(400).json({ error: "name and phone are required" });
  if (!/.+@.+\..+/.test(email)) return res.status(400).json({ error: "a valid email is required for your receipt" });
  if (!validDate(date)) return res.status(400).json({ error: "pick a valid date" });
  if (!Number.isInteger(start) || start < OPEN_HOUR || start + hours > CLOSE_HOUR) {
    return res.status(400).json({ error: `start must be between ${OPEN_HOUR}:00 and ${CLOSE_HOUR - 1}:00 and fit before close` });
  }
  if (!sbConfigured()) return res.status(503).json({ error: "booking is temporarily down — please call (330) 310-8535" });

  // 1) booking row — amount_cents parsed from the estimator total so the
  // record book captures online bookings automatically (Charlie, 2026-10-13)
  const amountCents = (() => {
    const n = Number(total.replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) ? Math.round(n * 100) : 0;
  })();
  const ins = await sb("bookings", {
    method: "POST",
    prefer: "return=representation",
    body: JSON.stringify({
      name, phone, email, date, start_hour: start, hours, summary, total,
      amount_cents: amountCents, payment_method: "online",
    }),
  });
  if (!ins.ok) return res.status(503).json({ error: "could not save the booking — please call us" });
  const booking = (ins.body as { id: string }[])[0];

  // 2) slot claims — PK(date,hour) makes this the race-proof gate.
  // Event hours PLUS a cleanup buffer after: the buffer hours are claimed
  // as real slots, so they gray out for the next customer AND a neighbouring
  // booking that would butt against this one hits the PK and is refused.
  const eventHours = Array.from({ length: hours }, (_, i) => start + i);
  const cleanupHours: number[] = [];
  for (let h = start + hours; h < start + hours + BUFFER_HOURS && h < CLOSE_HOUR; h++) cleanupHours.push(h);
  const slots = [...eventHours, ...cleanupHours].map((h) => ({ date, hour: h, booking_id: booking.id }));
  const claim = await sb("booked_slots", { method: "POST", body: JSON.stringify(slots) });
  if (!claim.ok) {
    await sb(`bookings?id=eq.${booking.id}`, { method: "DELETE" });
    return res.status(409).json({ error: "that time was just taken — pick another slot" });
  }

  const hh = (h: number) => `${((h + 11) % 12) + 1}:00 ${h < 12 ? "AM" : "PM"}`;
  const windowStr = `${date}, ${hh(start)}–${hh(start + hours)}`;

  // 2.5) Stripe Checkout — the money routes itself (Boubacar, 2026-10-16).
  // Estimator totals are provisional, so the booking stands either way:
  // paid flips via the webhook when the card clears. No Stripe configured
  // or a $0 estimate → the flow behaves exactly as before.
  let checkoutUrl: string | null = null;
  if (stripeConfigured() && amountCents >= 50) {
    try {
      const session = await stripe("checkout/sessions", {
        mode: "payment",
        customer_email: email,
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": String(amountCents),
        "line_items[0][price_data][product_data][name]": `The Java Shoppe — room rental ${windowStr}`,
        "line_items[0][quantity]": "1",
        "metadata[booking_id]": booking.id,
        "payment_intent_data[metadata][booking_id]": booking.id,
        success_url: "https://thejavashoppe.com/rentals.html?paid=1",
        cancel_url: "https://thejavashoppe.com/rentals.html?paylater=1",
      });
      if (session.ok && typeof session.body.url === "string") checkoutUrl = session.body.url;
    } catch { /* booking stands; Troy collects at the counter */ }
  }
  const detailsHtml = `
    <p><b>${esc(name)}</b> — ${esc(phone)} — ${esc(email)}</p>
    <p><b>When:</b> ${esc(windowStr)}</p>
    ${summary ? `<p><b>Booking:</b><br>${esc(summary).replace(/\n/g, "<br>")}</p>` : ""}
    ${total ? `<p><b>Estimated total:</b> ${esc(total)}</p>` : ""}\n    ${checkoutUrl ? `<p><b>Payment:</b> customer was sent to card checkout.</p>` : ""}`;

  // 3) notify Troy (never blocks the booking)
  let troyMailed = false;
  try {
    troyMailed = await sendMail(TROY_INBOX, `New booking — ${name} — ${windowStr}`, `<h2>New booking request</h2>${detailsHtml}<p>Manage it in the admin panel: https://thejavashoppe.com/admin.html</p>`);
  } catch { /* fall through */ }
  if (!troyMailed) {
    try {
      await fetch("https://formsubmit.co/ajax/" + TROY_INBOX, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ _subject: `New booking — ${name} — ${windowStr}`, name, phone, email, when: windowStr, booking: summary, total }),
      });
    } catch { /* booking stands regardless */ }
  }

  // 4) customer receipt (SMTP only — FormSubmit can't send to arbitrary inboxes)
  let receiptSent = false;
  try {
    receiptSent = await sendMail(
      email,
      "Your booking request — The Java Shoppe",
      `<h2>Thanks, ${esc(name)}!</h2>
       <p>We received your booking request for <b>${esc(windowStr)}</b>.</p>
       ${summary ? `<p>${esc(summary).replace(/\n/g, "<br>")}</p>` : ""}
       ${total ? `<p><b>Estimated total:</b> ${esc(total)} (final price confirmed by us)</p>` : ""}
       ${checkoutUrl ? `<p><a href="${checkoutUrl}">Pay securely by card</a> — or pay at the counter.</p>` : ""}
       <p>We'll confirm shortly. Questions? Call (330) 310-8535.</p>
       <p>— The Java Shoppe, Akron</p>`,
    );
  } catch { /* receipt is best-effort */ }

  return res.status(200).json({ ok: true, id: booking.id, receiptSent, checkout_url: checkoutUrl });
}
