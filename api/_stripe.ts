import crypto from "node:crypto";

/** Stripe over raw fetch, same no-SDK discipline as _lib.ts. The key is a
 *  RESTRICTED live key (payments/checkout/customers/refunds, no payouts,
 *  no account changes) held only in Vercel env. */

const STRIPE_KEY = process.env.STRIPE_SECRET_KEY ?? "";

export function stripeConfigured(): boolean {
  return Boolean(STRIPE_KEY);
}

/** POST a form-encoded call to the Stripe API. */
export async function stripe(
  path: string,
  params: Record<string, string>,
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${STRIPE_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params).toString(),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { ok: res.ok, status: res.status, body };
}

/** Verify a Stripe webhook signature (v1 scheme, 5-minute tolerance). */
export function verifyStripeSignature(
  rawBody: string,
  sigHeader: string | undefined,
  secret: string,
): boolean {
  if (!sigHeader || !secret) return false;
  const parts = Object.fromEntries(
    sigHeader.split(",").map((kv) => kv.split("=") as [string, string]),
  );
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${t}.${rawBody}`)
    .digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
  } catch {
    return false;
  }
}
