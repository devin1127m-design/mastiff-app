// The nightly QuickBooks pull. Hit by the Vercel cron; no session, no service key.
// Every connected office is pulled through the secret-checked functions in
// 019_qbo_nightly.sql, each new bill is checked, and any hold queues its email
// through the same trigger as every other door. Only `query` is ever called.
import { NextResponse } from "next/server";
import { plainClient, SECRET, flushNotifications } from "@/lib/mail";
import { pullAll, qboConfigured } from "@/lib/qbo";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function GET(req: Request) {
  const auth = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!qboConfigured() || !SECRET()) return NextResponse.json({ offices: 0, configured: false });
  const out = await pullAll(plainClient(), SECRET());
  const mail = await flushNotifications(200); // holds found tonight go out now, not at the daily sweep
  return NextResponse.json({ ...out, mail });
}
