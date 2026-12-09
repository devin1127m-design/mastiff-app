// Step 7: QuickBooks Online, read only. OAuth with the owner's own login; vendors
// and unpaid bills pulled in; nothing written back, ever. The only calls made are
// the token exchange and `query`. There is no code path that POSTs to the company.
//
// Env: QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_ENV ("sandbox" or "production").

import type { SupabaseClient } from "@supabase/supabase-js";
import { check, nameKey, type Vendor, type Org } from "@/lib/rules";

export const qboConfigured = () => !!process.env.QBO_CLIENT_ID && !!process.env.QBO_CLIENT_SECRET;
const API = () => (process.env.QBO_ENV === "production" ? "https://quickbooks.api.intuit.com" : "https://sandbox-quickbooks.api.intuit.com");
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const MINOR = 75;

export function authorizeUrl(redirectUri: string, state: string): string {
  const u = new URL("https://appcenter.intuit.com/connect/oauth2");
  u.searchParams.set("client_id", process.env.QBO_CLIENT_ID!);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", "com.intuit.quickbooks.accounting");
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("state", state);
  return u.toString();
}

type Tokens = { access_token: string; refresh_token: string; expires_in: number; x_refresh_token_expires_in: number };

async function tokenCall(body: Record<string, string>): Promise<Tokens> {
  const basic = Buffer.from(`${process.env.QBO_CLIENT_ID}:${process.env.QBO_CLIENT_SECRET}`).toString("base64");
  const res = await fetch(TOKEN_URL, { method: "POST", headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(body) });
  if (!res.ok) throw new Error(`QuickBooks token ${res.status}: ${(await res.text()).slice(0, 120)}`);
  return res.json();
}
export const exchangeCode = (code: string, redirectUri: string) => tokenCall({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
export const refresh = (refreshToken: string) => tokenCall({ grant_type: "refresh_token", refresh_token: refreshToken });

type Conn = { org_id: string; realm_id: string; access_token: string; refresh_token: string; expires_at: string };

// Where the pull reads and writes. The owner's tap goes through the signed-in
// client (RLS: owner only). The nightly cron has no session, so it goes through
// the secret-checked functions in 019_qbo_nightly.sql. The pull itself is one routine.
export type Store = {
  conn(orgId: string): Promise<Conn | null>;
  org(orgId: string): Promise<Org | null>;
  saveTokens(orgId: string, t: Tokens): Promise<void>;
  applyVendors(orgId: string, v: { name: string; name_key: string; phone: string | null }[]): Promise<Vendor[]>;
  seen(orgId: string): Promise<Set<string>>;
  applyBills(orgId: string, byName: string, bills: BillRow[]): Promise<{ new: number; held: number }>;
  result(orgId: string, text: string): Promise<void>;
};
type BillRow = { payee: string; amount: number; invoice_no: string | null; note: string | null; verdict: "pass" | "hold"; reasons: string[]; cautions: string[]; vendor_id: string | null; external_id: string; due_date: string | null };

const VENDOR_COLS = "id, name, name_key, account_last4, usual_min, usual_max, callback_phone";

export function sessionStore(supabase: SupabaseClient): Store {
  return {
    async conn(orgId) {
      const { data } = await supabase.from("connections").select("org_id, realm_id, access_token, refresh_token, expires_at").eq("org_id", orgId).eq("provider", "qbo").maybeSingle();
      return (data as Conn | null) ?? null;
    },
    async org(orgId) {
      const { data } = await supabase.from("orgs").select("single_cap, range_multiple, hours_start, hours_end, timezone").eq("id", orgId).single();
      return (data as Org | null) ?? null;
    },
    async saveTokens(orgId, t) {
      await supabase.from("connections").update({
        access_token: t.access_token, refresh_token: t.refresh_token,
        expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString(),
        refresh_expires_at: new Date(Date.now() + t.x_refresh_token_expires_in * 1000).toISOString(),
      }).eq("org_id", orgId).eq("provider", "qbo");
    },
    async applyVendors(orgId, list) {
      const { data: existing } = await supabase.from("vendors").select(VENDOR_COLS).eq("org_id", orgId);
      const have = new Map((existing ?? []).map((v) => [v.name_key, v]));
      for (const v of list) {
        const cur = have.get(v.name_key);
        if (!cur) {
          const { data: row } = await supabase.from("vendors").insert({ org_id: orgId, name: v.name, name_key: v.name_key, callback_phone: v.phone, phone_on_file_since: null, notes: "From QuickBooks; number not yet confirmed by voice" }).select(VENDOR_COLS).single();
          if (row) have.set(v.name_key, row);
        } else if (!cur.callback_phone && v.phone) {
          await supabase.from("vendors").update({ callback_phone: v.phone }).eq("id", cur.id); // on file from QuickBooks, not yet confirmed
          cur.callback_phone = v.phone;
        }
      }
      return [...have.values()] as Vendor[];
    },
    async seen(orgId) {
      const { data } = await supabase.from("requests").select("external_id").eq("org_id", orgId).like("external_id", "qbo:%");
      return new Set((data ?? []).map((r) => r.external_id as string));
    },
    async applyBills(orgId, byName, bills) {
      let n = 0, held = 0;
      for (const b of bills) {
        const { error } = await supabase.from("requests").insert({
          org_id: orgId, payee: b.payee, amount: b.amount, account_last4: null, invoice_no: b.invoice_no, note: b.note,
          source: "qbo", submitted_by: `QuickBooks (pulled by ${byName})`, verdict: b.verdict, reasons: b.reasons, cautions: b.cautions,
          vendor_id: b.vendor_id, status: b.verdict === "pass" ? "passed" : "open", external_id: b.external_id, due_date: b.due_date,
        });
        if (!error) { n++; if (b.verdict === "hold") held++; }
      }
      return { new: n, held };
    },
    async result(orgId, text) {
      await supabase.from("connections").update({ last_pulled_at: new Date().toISOString(), last_result: text }).eq("org_id", orgId).eq("provider", "qbo");
    },
  };
}

// The cron's way in: every call carries the shared secret; nothing else can reach the tables.
export function secretStore(db: SupabaseClient, secret: string, conns: Map<string, Conn & Org>): Store {
  return {
    async conn(orgId) { return conns.get(orgId) ?? null; },
    async org(orgId) { return conns.get(orgId) ?? null; },
    async saveTokens(orgId, t) {
      await db.rpc("qbo_connection_tokens", { p_secret: secret, p_org: orgId, p_access: t.access_token, p_refresh: t.refresh_token,
        p_expires: new Date(Date.now() + t.expires_in * 1000).toISOString(), p_refresh_expires: new Date(Date.now() + t.x_refresh_token_expires_in * 1000).toISOString() });
    },
    async applyVendors(orgId, list) {
      const { data, error } = await db.rpc("qbo_apply_vendors", { p_secret: secret, p_org: orgId, p_vendors: list });
      if (error) throw new Error(error.message);
      return (data ?? []) as Vendor[];
    },
    async seen(orgId) {
      const { data } = await db.rpc("qbo_seen", { p_secret: secret, p_org: orgId });
      return new Set(((data ?? []) as string[]));
    },
    async applyBills(orgId, _byName, bills) {
      const { data, error } = await db.rpc("qbo_apply_bills", { p_secret: secret, p_org: orgId, p_bills: bills });
      if (error) throw new Error(error.message);
      return data as { new: number; held: number };
    },
    async result(orgId, text) { await db.rpc("qbo_connection_result", { p_secret: secret, p_org: orgId, p_result: text }); },
  };
}

export async function connectionsForCron(db: SupabaseClient, secret: string): Promise<Map<string, Conn & Org>> {
  const { data, error } = await db.rpc("qbo_connections_take", { p_secret: secret });
  if (error) throw new Error(error.message);
  return new Map(((data ?? []) as (Conn & Org)[]).map((c) => [c.org_id, c]));
}

async function freshToken(store: Store, c: Conn): Promise<string> {
  if (new Date(c.expires_at).getTime() - Date.now() > 120000) return c.access_token;
  const t = await refresh(c.refresh_token);
  await store.saveTokens(c.org_id, t);
  return t.access_token;
}

async function query<T>(token: string, realm: string, q: string, key: string): Promise<T[]> {
  const u = `${API()}/v3/company/${realm}/query?query=${encodeURIComponent(q)}&minorversion=${MINOR}`;
  const res = await fetch(u, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (!res.ok) throw new Error(`QuickBooks ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const j = await res.json() as { QueryResponse?: Record<string, T[]> };
  return j.QueryResponse?.[key] ?? [];
}

type QVendor = { Id: string; DisplayName: string; PrimaryPhone?: { FreeFormNumber?: string }; Active?: boolean };
type QBill = { Id: string; VendorRef?: { value: string; name?: string }; TotalAmt: number; Balance: number; DueDate?: string; TxnDate?: string; DocNumber?: string; PrivateNote?: string };

// Pull vendors and unpaid bills for one office. Returns a plain-words result for the settings page.
export async function pull(store: Store, orgId: string, byName: string): Promise<string> {
  const c = await store.conn(orgId);
  if (!c) return "QuickBooks is not connected.";
  const token = await freshToken(store, c);
  const [qv, qb] = await Promise.all([
    query<QVendor>(token, c.realm_id, "select Id, DisplayName, PrimaryPhone, Active from Vendor maxresults 1000", "Vendor"),
    query<QBill>(token, c.realm_id, "select * from Bill where Balance > '0' orderby TxnDate desc maxresults 500", "Bill"),
  ]);

  // Vendors: add the ones not on file. Never overwrite a phone or last four the office already has.
  const before = await store.applyVendors(orgId, []);
  const had = new Set(before.map((v) => v.name_key));
  const incoming = qv.filter((v) => v.Active !== false && v.DisplayName).map((v) => ({ name: v.DisplayName, name_key: nameKey(v.DisplayName), phone: v.PrimaryPhone?.FreeFormNumber?.trim() || null }));
  const vendors = await store.applyVendors(orgId, incoming);
  const added = vendors.filter((v) => !had.has(v.name_key)).length;

  // Bills: each unpaid bill not seen before is checked like any other request.
  const org = await store.org(orgId);
  if (!org) return "Office settings could not be read.";
  const seenIds = await store.seen(orgId);
  const rows: BillRow[] = [];
  for (const b of qb) {
    const ext = `qbo:${c.realm_id}:${b.Id}`;
    if (seenIds.has(ext) || !b.VendorRef?.name || !(b.Balance > 0)) continue;
    const note = b.PrivateNote ? b.PrivateNote.replace(/\d(?:[ -]?\d){7,}/g, (run) => "****" + run.replace(/\D/g, "").slice(-4)) : null;
    const input = { payee: b.VendorRef.name, amount: Math.round(b.Balance * 100) / 100, account_last4: null, note, submittedAt: new Date() };
    const v = check(input, vendors, org);
    rows.push({ payee: input.payee, amount: input.amount, invoice_no: b.DocNumber ?? null, note, verdict: v.verdict, reasons: v.reasons, cautions: v.cautions, vendor_id: v.vendor?.id ?? null, external_id: ext, due_date: b.DueDate ?? null });
  }
  const done = rows.length ? await store.applyBills(orgId, byName, rows) : { new: 0, held: 0 };
  const result = `Pulled ${qv.length} vendors (${added} added) and ${qb.length} unpaid bills (${done.new} new, ${done.held} would hold). Nothing was written to QuickBooks.`;
  await store.result(orgId, result);
  return result;
}

// The nightly run: every connected office, one after another; one failure never stops the rest.
export async function pullAll(db: SupabaseClient, secret: string): Promise<{ offices: number; results: Record<string, string> }> {
  const conns = await connectionsForCron(db, secret);
  const store = secretStore(db, secret, conns);
  const results: Record<string, string> = {};
  for (const orgId of conns.keys()) {
    try { results[orgId] = await pull(store, orgId, "nightly"); }
    catch (e) {
      const msg = "The pull did not finish: " + (e instanceof Error ? e.message.slice(0, 120) : "error");
      results[orgId] = msg;
      try { await store.result(orgId, msg); } catch { /* the result line is best effort */ }
    }
  }
  return { offices: conns.size, results };
}
