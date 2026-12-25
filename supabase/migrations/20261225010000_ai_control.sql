-- Owner controls and token accounting for the paid AI. Only the service role can read or change any of it.
alter table public.ai_usage add column if not exists input_tokens bigint not null default 0;
alter table public.ai_usage add column if not exists output_tokens bigint not null default 0;

create table if not exists public.ai_settings (
  tool text primary key,
  ai_on boolean not null default true,
  daily_cap integer not null default 150 check (daily_cap >= 0),
  monthly_budget_usd numeric not null default 30 check (monthly_budget_usd >= 0),
  updated_at timestamptz not null default now()
);
alter table public.ai_settings enable row level security;
revoke all on table public.ai_settings from public, anon, authenticated;

-- Settings and usage in one object. Prices are US$ per million tokens, passed in by the function.
create or replace function public.ai_status(p_tool text, p_in_price numeric, p_out_price numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.ai_settings;
  today date := (now() at time zone 'Asia/Singapore')::date;
  t public.ai_usage;
  m_in bigint; m_out bigint; m_req bigint;
begin
  insert into public.ai_settings (tool) values (p_tool) on conflict (tool) do nothing;
  select * into s from public.ai_settings where tool = p_tool;
  select * into t from public.ai_usage where tool = p_tool and day = today;
  select coalesce(sum(input_tokens), 0), coalesce(sum(output_tokens), 0), coalesce(sum(requests), 0) into m_in, m_out, m_req
    from public.ai_usage where tool = p_tool and day >= date_trunc('month', today)::date;
  return jsonb_build_object(
    'on', s.ai_on, 'cap', s.daily_cap, 'budgetUsd', s.monthly_budget_usd,
    'usedToday', coalesce(t.requests, 0), 'tokensToday', coalesce(t.input_tokens, 0) + coalesce(t.output_tokens, 0),
    'monthRequests', m_req, 'monthInputTokens', m_in, 'monthOutputTokens', m_out,
    'monthUsd', round((m_in * p_in_price + m_out * p_out_price) / 1000000.0, 4));
end $$;

-- Asks for one AI request. "reason" is ok, off, budget or cap; a slot is taken only when it is ok.
create or replace function public.ai_gate(p_tool text, p_in_price numeric, p_out_price numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  st jsonb := public.ai_status(p_tool, p_in_price, p_out_price);
  used integer;
begin
  if not (st->>'on')::boolean then return st || jsonb_build_object('reason', 'off'); end if;
  if (st->>'monthUsd')::numeric >= (st->>'budgetUsd')::numeric then return st || jsonb_build_object('reason', 'budget'); end if;
  used := public.ai_usage_take(p_tool, (st->>'cap')::integer);
  if used is null then return st || jsonb_build_object('reason', 'cap'); end if;
  return st || jsonb_build_object('reason', 'ok', 'usedToday', used);
end $$;

create or replace function public.ai_usage_add(p_tool text, p_in bigint, p_out bigint)
returns void language sql security definer set search_path = public as $$
  update public.ai_usage set input_tokens = input_tokens + greatest(p_in, 0), output_tokens = output_tokens + greatest(p_out, 0)
  where tool = p_tool and day = (now() at time zone 'Asia/Singapore')::date;
$$;

-- Null leaves a setting as it is.
create or replace function public.ai_settings_set(p_tool text, p_on boolean, p_cap integer, p_budget numeric)
returns void language sql security definer set search_path = public as $$
  insert into public.ai_settings (tool) values (p_tool) on conflict (tool) do nothing;
  update public.ai_settings set ai_on = coalesce(p_on, ai_on), daily_cap = coalesce(p_cap, daily_cap),
    monthly_budget_usd = coalesce(p_budget, monthly_budget_usd), updated_at = now() where tool = p_tool;
$$;

do $$ declare f text; begin
  foreach f in array array['ai_status(text,numeric,numeric)', 'ai_gate(text,numeric,numeric)', 'ai_usage_add(text,bigint,bigint)', 'ai_settings_set(text,boolean,integer,numeric)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
