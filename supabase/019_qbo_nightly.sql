-- Nightly QuickBooks pull. The cron has no session and this app never uses the
-- service key, so the pull reaches the tables through secret-checked functions,
-- the same way the email door does. Each function checks webhook_secrets.inbound.
-- Only `query` is ever called on QuickBooks; nothing here writes back.

-- Every connected office, with the settings the rules need. Tokens leave the
-- database only to the server route that holds the secret.
create or replace function qbo_connections_take(p_secret text)
returns table (org_id uuid, realm_id text, access_token text, refresh_token text, expires_at timestamptz,
               single_cap numeric, range_multiple numeric, hours_start int, hours_end int, timezone text)
language plpgsql security definer set search_path = public as $$
begin
  if p_secret is distinct from (select value from webhook_secrets where name = 'inbound') then
    raise exception 'not allowed';
  end if;
  return query
    select c.org_id, c.realm_id, c.access_token, c.refresh_token, c.expires_at,
           o.single_cap, o.range_multiple, o.hours_start, o.hours_end, o.timezone
    from connections c join orgs o on o.id = c.org_id
    where c.provider = 'qbo' and (c.refresh_expires_at is null or c.refresh_expires_at > now());
end $$;

-- Refreshed tokens go back the same way.
create or replace function qbo_connection_tokens(p_secret text, p_org uuid, p_access text, p_refresh text, p_expires timestamptz, p_refresh_expires timestamptz)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_secret is distinct from (select value from webhook_secrets where name = 'inbound') then
    raise exception 'not allowed';
  end if;
  update connections set access_token = p_access, refresh_token = p_refresh, expires_at = p_expires, refresh_expires_at = p_refresh_expires
  where org_id = p_org and provider = 'qbo';
end $$;

create or replace function qbo_connection_result(p_secret text, p_org uuid, p_result text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_secret is distinct from (select value from webhook_secrets where name = 'inbound') then
    raise exception 'not allowed';
  end if;
  update connections set last_pulled_at = now(), last_result = left(p_result, 400) where org_id = p_org and provider = 'qbo';
end $$;

-- Vendors from QuickBooks: add the ones not on file; fill a phone only where the
-- office had none. Never touch a last four or a usual range. Returns the office's
-- vendor file afterwards, which the rules run against.
create or replace function qbo_apply_vendors(p_secret text, p_org uuid, p_vendors jsonb)
returns setof vendors language plpgsql security definer set search_path = public as $$
declare v jsonb;
begin
  if p_secret is distinct from (select value from webhook_secrets where name = 'inbound') then
    raise exception 'not allowed';
  end if;
  for v in select * from jsonb_array_elements(coalesce(p_vendors, '[]'::jsonb)) loop
    insert into vendors (org_id, name, name_key, callback_phone, notes)
    values (p_org, v->>'name', v->>'name_key', nullif(v->>'phone', ''), 'From QuickBooks; number not yet confirmed by voice')
    on conflict (org_id, name_key) do update
      set callback_phone = coalesce(vendors.callback_phone, excluded.callback_phone);
  end loop;
  return query select * from vendors where org_id = p_org;
end $$;

-- Already-pulled bills, so a bill is never filed twice.
create or replace function qbo_seen(p_secret text, p_org uuid)
returns setof text language plpgsql security definer set search_path = public as $$
begin
  if p_secret is distinct from (select value from webhook_secrets where name = 'inbound') then
    raise exception 'not allowed';
  end if;
  return query select external_id from requests where org_id = p_org and external_id like 'qbo:%';
end $$;

-- Checked bills become requests. The verdict was worked out in plain code before
-- this call; the hold trigger queues the email as it does for every other door.
create or replace function qbo_apply_bills(p_secret text, p_org uuid, p_bills jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare b jsonb; n_new int := 0; n_held int := 0;
begin
  if p_secret is distinct from (select value from webhook_secrets where name = 'inbound') then
    raise exception 'not allowed';
  end if;
  for b in select * from jsonb_array_elements(coalesce(p_bills, '[]'::jsonb)) loop
    begin
      insert into requests (org_id, payee, amount, account_last4, invoice_no, note, source, submitted_by, verdict, reasons, cautions, vendor_id, status, external_id, due_date)
      values (p_org, b->>'payee', (b->>'amount')::numeric, null, b->>'invoice_no', nullif(mask_last4(b->>'note'), ''), 'qbo', 'QuickBooks (nightly pull)',
              b->>'verdict', coalesce((select array_agg(x) from jsonb_array_elements_text(b->'reasons') x), '{}'),
              coalesce((select array_agg(x) from jsonb_array_elements_text(b->'cautions') x), '{}'),
              nullif(b->>'vendor_id', '')::uuid, case when b->>'verdict' = 'pass' then 'passed' else 'open' end,
              b->>'external_id', nullif(b->>'due_date', '')::date);
      n_new := n_new + 1;
      if b->>'verdict' = 'hold' then n_held := n_held + 1; end if;
    exception when unique_violation then
      null; -- pulled by someone's tap between our read and this write
    end;
  end loop;
  return jsonb_build_object('new', n_new, 'held', n_held);
end $$;

revoke execute on function qbo_connections_take(text) from authenticated;
revoke execute on function qbo_connection_tokens(text, uuid, text, text, timestamptz, timestamptz) from authenticated;
revoke execute on function qbo_connection_result(text, uuid, text) from authenticated;
revoke execute on function qbo_apply_vendors(text, uuid, jsonb) from authenticated;
revoke execute on function qbo_seen(text, uuid) from authenticated;
revoke execute on function qbo_apply_bills(text, uuid, jsonb) from authenticated;
