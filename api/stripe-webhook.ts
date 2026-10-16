import type { VercelRequest, VercelResponse } from "@vercel/node";
import { sb } from "./_lib";
import { verifyStripeSignature } from "./_stripe";

/** POST /api/stripe-webhook — Stripe calls this when a checkout finishes.
 *  checkout.session.completed → the booking flips to paid in Charlie's
 *  book, automatically. Signature-verified; bad or missing signatures
 *  are refused without touching the database. */

export const config = { api: { bodyParser: false } };

async function readRaw(req: VercelRequest): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const secret = process.env.STRIPE_WEBHOOK_SECRET ?? "";
  const raw = await readRaw(req);
  if (!verifyStripeSignature(raw, req.headers["stripe-signature"] as string | undefined, secret)) {
    return res.status(400).json({ error: "bad signature" });
  }

  let event: { type?: string; data?: { object?: Record<string, unknown> } } = {};
  try {
    event = JSON.parse(raw);
  } catch {
    return res.status(400).json({ error: "bad payload" });
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data?.object ?? {};
    const bookingId = (session.metadata as Record<string, string> | undefined)?.booking_id;
    const paymentStatus = session.payment_status as string | undefined;
    if (bookingId && paymentStatus === "paid") {
      await sb(`bookings?id=eq.${bookingId}`, {
        method: "PATCH",
        body: JSON.stringify({ paid: true, payment_method: "card_online" }),
      });
    }
  }

  // Always 200 for verified events so Stripe doesn't retry forever.
  return res.status(200).json({ received: true });
}
