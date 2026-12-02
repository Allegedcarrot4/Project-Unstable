-- Unstable AI allowance
--
-- Run this once in the Supabase dashboard: SQL Editor -> New query -> paste ->
-- Run. It is idempotent, so running it again after an update is safe.
--
-- Model: 10 credits per UTC day per account, no carry-over, and a prompt costs
-- a credit per 320 characters (Think mode costs double). The API server is the
-- only writer: it prices the prompt, calls `ai_consume` atomically, and refunds
-- the credits if the upstream model fails. Clients can read their counter
-- through `GET /api/ai/quota`, never directly.

create table if not exists public.ai_usage (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  day        date        not null,
  used       integer     not null default 0 check (used >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, day)
);

comment on table public.ai_usage is
  'Daily AI credit counter per account. Written only by the API server (service role).';

-- Deny everything to browser roles. The API server connects with the service
-- role, which bypasses RLS, so no policy is needed for it to work.
alter table public.ai_usage enable row level security;
revoke all on public.ai_usage from anon, authenticated;
grant select, insert, update on public.ai_usage to service_role;

-- Atomically spend (positive p_cost) or refund (negative p_cost) credits.
-- Returns whether the spend was allowed and the resulting counter, so callers
-- never need a separate read and can never overspend under concurrency.
create or replace function public.ai_consume(
  p_user_id uuid,
  p_cost    integer,
  p_limit   integer default 10
)
returns table (allowed boolean, used integer, usage_day date)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_day  date := (now() at time zone 'utc')::date;
  v_used integer;
begin
  -- Always make sure today's row exists so the read below is meaningful.
  insert into public.ai_usage (user_id, day, used)
  values (p_user_id, v_day, 0)
  on conflict (user_id, day) do nothing;

  if p_cost > 0 then
    update public.ai_usage t
       set used = t.used + p_cost,
           updated_at = now()
     where t.user_id = p_user_id
       and t.day = v_day
       and t.used + p_cost <= p_limit
    returning t.used into v_used;

    if v_used is null then
      select t.used into v_used
        from public.ai_usage t
       where t.user_id = p_user_id and t.day = v_day;
      return query select false, coalesce(v_used, 0), v_day;
      return;
    end if;
  elsif p_cost < 0 then
    update public.ai_usage t
       set used = greatest(t.used + p_cost, 0),
           updated_at = now()
     where t.user_id = p_user_id
       and t.day = v_day
    returning t.used into v_used;
  else
    select t.used into v_used
      from public.ai_usage t
     where t.user_id = p_user_id and t.day = v_day;
  end if;

  return query select true, coalesce(v_used, 0), v_day;
end;
$$;

comment on function public.ai_consume(uuid, integer, integer) is
  'Atomic AI credit spend/refund. Positive p_cost fails when the daily limit would be exceeded.';

-- Only the server may call it; the browser roles must not be able to write or
-- probe the counter directly.
revoke all on function public.ai_consume(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.ai_consume(uuid, integer, integer) to service_role;
