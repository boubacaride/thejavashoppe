import type { VercelRequest, VercelResponse } from "@vercel/node";

/** POST /api/donate — create a Stripe Checkout Session for a donation.
 *  One-time (mode=payment, submit_type=donate) or monthly recurring
 *  (mode=subscription, price_data.recurring.interval=month). Amounts are
 *  whole dollars, $1–$10,000, priced inline (price_data) so no Stripe
 *  products need pre-creating. Stripe is the donation ledger — nothing is
 *  stored on our side and no card data ever touches this server.
 *  Requires STRIPE_SECRET_KEY in the environment; until Troy's Stripe
 *  account is connected this endpoint answers an honest 503. */

const SITE = "https://thejavashoppe.com";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const key = process.env.STRIPE_SECRET_KEY ?? "";
  if (!key) {
    return res.status(503).json({
      error: "Online donations open very soon. For now, please give in person or call (330) 310-8535.",
    });
  }

  const b = (req.body ?? {}) as Record<string, unknown>;
  const amount = Math.floor(Number(b.amount));
  const interval = b.interval === "month" ? "month" : "once";

  // Program sponsorships (nav "Sponsor" dropdown) ride the same endpoint:
  // a valid program changes the Stripe product name + the return URLs.
  const PROGRAMS: Record<string, string> = {
    "grief-support": "Grief Support Group",
    "ladies-unfiltered": "Ladies Unfiltered",
  };
  const program = typeof b.program === "string" && PROGRAMS[b.program] ? b.program : null;

  if (!Number.isFinite(amount) || amount < 1 || amount > 10000) {
    return res.status(400).json({ error: "amount must be between $1 and $10,000" });
  }

  const back = program ? `${SITE}/sponsor?program=${program}&` : `${SITE}/donate?`;
  const label = program
    ? `Sponsorship - ${PROGRAMS[program]} (The Java Shoppe)`
    : "Donation - The Java Shoppe Community Center";

  const p = new URLSearchParams();
  p.set("success_url", `${back}thanks=1`);
  p.set("cancel_url", `${back}canceled=1`);
  p.set("line_items[0][quantity]", "1");
  p.set("line_items[0][price_data][currency]", "usd");
  p.set("line_items[0][price_data][unit_amount]", String(amount * 100));
  if (interval === "month") {
    p.set("mode", "subscription");
    p.set("line_items[0][price_data][product_data][name]", `Monthly ${label.charAt(0).toLowerCase()}${label.slice(1)}`);
    p.set("line_items[0][price_data][recurring][interval]", "month");
  } else {
    p.set("mode", "payment");
    p.set("submit_type", "donate");
    p.set("line_items[0][price_data][product_data][name]", label);
  }

  const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: p.toString(),
  });

  const j = (await r.json()) as { url?: string; error?: { message?: string } };
  if (!r.ok || !j.url) {
    return res.status(502).json({ error: "could not start checkout. Please try again or call (330) 310-8535" });
  }
  return res.status(200).json({ url: j.url });
}
