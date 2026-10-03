import type { VercelRequest, VercelResponse } from "@vercel/node";
import { checkPassword, makeSessionCookie, clearSessionCookie } from "../_lib";

/** POST {password} → signed session cookie. DELETE → logout. */
export default function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === "DELETE") {
    res.setHeader("Set-Cookie", clearSessionCookie());
    return res.status(200).json({ ok: true });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const pw = String((req.body as { password?: unknown })?.password ?? "");
  if (!pw || !checkPassword(pw)) {
    return res.status(401).json({ error: "wrong password" });
  }
  res.setHeader("Set-Cookie", makeSessionCookie());
  return res.status(200).json({ ok: true });
}
