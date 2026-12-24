-- Daily AI request counter for the paid (Azure) mode. Only the service role can read or change it.
create table if not exists public.ai_usage (
  tool text not null,
  day date not null,
  requests integer not null default 0,
  primary key (tool, day)
);
alter table public.ai_usage enable row level security; -- no policies: anon and signed-in users get nothing

-- Takes one of today's slots. Returns the number used so far, or NULL when the cap is already reached.
create or replace function public.ai_usage_take(p_tool text, p_cap integer)
returns integer language sql security definer set search_path = public as $$
  insert into public.ai_usage as u (tool, day, requests)
  select p_tool, (now() at time zone 'Asia/Singapore')::date, 1 where p_cap > 0
  on conflict (tool, day) do update set requests = u.requests + 1 where u.requests < p_cap
  returning requests;
$$;
revoke all on function public.ai_usage_take(text, integer) from public, anon, authenticated;
grant execute on function public.ai_usage_take(text, integer) to service_role;
revoke all on table public.ai_usage from public, anon, authenticated;
