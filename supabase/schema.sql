-- Create users table used by app/lib/server/user-store.ts
create extension if not exists pgcrypto;

create table if not exists public.users (
  id text primary key default gen_random_uuid()::text,
  username text not null unique,
  password_hash text not null,
  name text,
  role text not null default 'staff' check (role in ('owner', 'manager', 'staff')),
  created_at timestamptz not null default now()
);
-- The application keeps the same scrypt/bcrypt-compatible hash in both fields
-- while older deployments may still expose the legacy `password` column.
alter table public.users add column if not exists password text;
alter table public.users add column if not exists role text not null default 'staff';
update public.users set role = 'staff' where role is null;

-- Hash password with bcrypt (bf)
create or replace function public.hash_password(plain_password text)
returns text
language sql
security definer
as $$
  select crypt(plain_password, gen_salt('bf', 10));
$$;

-- Verify password against stored bcrypt hash
create or replace function public.verify_password(plain_password text, stored_hash text)
returns boolean
language sql
security definer
as $$
  select crypt(plain_password, stored_hash) = stored_hash;
$$;

revoke all on function public.hash_password(text) from public;
revoke all on function public.verify_password(text, text) from public;
grant execute on function public.hash_password(text) to service_role;
grant execute on function public.verify_password(text, text) to service_role;
create table if not exists public.data_spider_contacts (
  id text primary key default gen_random_uuid()::text,
  company_name text,
  person_name text,
  address text,
  phone text,
  fax text,
  email text,
  website_url text,
  source_url text,
  memo text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists data_spider_contacts_fax_idx on public.data_spider_contacts (fax);
create index if not exists data_spider_contacts_email_idx on public.data_spider_contacts (email);
create index if not exists data_spider_contacts_created_at_idx on public.data_spider_contacts (created_at desc);

-- Shared FAX controls must be persisted in Supabase because deployed servers
-- do not provide a writable, durable local filesystem.
create table if not exists public.fax_control (
  id text primary key,
  enabled boolean not null default true,
  mode text not null default 'server' check (mode in ('server', 'nexlink')),
  document integer not null default 0,
  template integer not null default 0,
  failed integer not null default 0,
  updated_at timestamptz
);

insert into public.fax_control (id)
values ('singleton')
on conflict (id) do nothing;

create table if not exists public.desktop_fax_jobs (
  id text primary key default gen_random_uuid()::text,
  agent_id text not null,
  fax_number text not null,
  subject text,
  body_text text,
  document_url text,
  document_name text,
  document_base64 text,
  document_mime_type text,
  status text not null default 'pending' check (status in ('pending', 'processing', 'sent', 'failed')),
  error text,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  completed_at timestamptz
);

create index if not exists desktop_fax_jobs_agent_status_idx
  on public.desktop_fax_jobs (agent_id, status, created_at);

alter table public.desktop_fax_jobs add column if not exists document_base64 text;
alter table public.desktop_fax_jobs add column if not exists document_mime_type text;

-- ---------------------------------------------------------------------------
-- Desktop fax agent: direct Supabase access (no Vercel function per poll).
--
-- The Windows agent calls these RPCs with the project's anon/publishable key
-- plus its own agent key. Because the anon key ends up on the PC, every table
-- must have RLS enabled with no anon policies; the web app uses the
-- service_role key, which bypasses RLS, so it is unaffected.
-- ---------------------------------------------------------------------------
alter table public.users enable row level security;
alter table public.data_spider_contacts enable row level security;
alter table public.fax_control enable row level security;
alter table public.desktop_fax_jobs enable row level security;

-- Older setups added open policies that let anyone with the anon key read and
-- write users (including password hashes) and contacts. The app only uses the
-- service_role key, so no anon/authenticated policies are needed.
drop policy if exists "Allow all users" on public.users;
drop policy if exists "Allow all for anon users" on public.data_spider_contacts;
drop policy if exists "Allow all for authenticated users" on public.data_spider_contacts;
revoke execute on function public.hash_password(text) from public, anon, authenticated;
revoke execute on function public.verify_password(text, text) from public, anon, authenticated;

create table if not exists public.desktop_fax_agent_keys (
  key_hash text primary key,
  label text,
  created_at timestamptz not null default now()
);
alter table public.desktop_fax_agent_keys enable row level security;

-- Register an agent key (run once in the SQL editor, same value as DESKTOP_FAX_AGENT_KEY):
--   insert into public.desktop_fax_agent_keys (key_hash, label)
--   values (encode(digest('<agent-key>', 'sha256'), 'hex'), 'office')
--   on conflict do nothing;

create or replace function public.desktop_fax_agent_key_valid(p_agent_key text)
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select exists (
    select 1 from public.desktop_fax_agent_keys
    where key_hash = encode(digest(coalesce(p_agent_key, ''), 'sha256'), 'hex')
  );
$$;

create or replace function public.desktop_fax_claim_job(p_agent_key text, p_agent_id text)
returns setof public.desktop_fax_jobs
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not public.desktop_fax_agent_key_valid(p_agent_key) then
    raise exception 'invalid agent key' using errcode = '28000';
  end if;
  return query
  update public.desktop_fax_jobs j
     set status = 'processing', claimed_at = now()
   where j.id = (
     select id from public.desktop_fax_jobs
      where agent_id = p_agent_id and status = 'pending'
      order by created_at
      limit 1
      for update skip locked
   )
  returning j.*;
end;
$$;

create or replace function public.desktop_fax_complete_job(
  p_agent_key text, p_job_id text, p_status text, p_error text default null
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not public.desktop_fax_agent_key_valid(p_agent_key) then
    raise exception 'invalid agent key' using errcode = '28000';
  end if;
  if p_status not in ('sent', 'failed') then
    raise exception 'invalid status %', p_status using errcode = '22023';
  end if;
  update public.desktop_fax_jobs
     set status = p_status, error = left(p_error, 2000), completed_at = now()
   where id = p_job_id and status = 'processing';
end;
$$;

revoke all on function public.desktop_fax_agent_key_valid(text) from public, anon, authenticated;
revoke all on function public.desktop_fax_claim_job(text, text) from public;
revoke all on function public.desktop_fax_complete_job(text, text, text, text) from public;
grant execute on function public.desktop_fax_claim_job(text, text) to anon, service_role;
grant execute on function public.desktop_fax_complete_job(text, text, text, text) to anon, service_role;
