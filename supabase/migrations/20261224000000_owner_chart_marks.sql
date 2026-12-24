-- My Levels (owner request 2026-12-24): the owner's own chart work, which the bot will trade from.
--   level  = a support/resistance line pasted from TradingView: timeframe '1d' (drawn red) or '4h' (drawn dark green).
--            Support vs resistance is NOT stored — it is the line's side of price.
--   swing  = a swing the owner marked (or accepted from the bot's suggestion) on the 1H: HH / HL / LH / LL at a candle.
-- The owner reads and writes only their own rows; the scanner reads them with the service role.
-- Step 1 stores and draws them; nothing trades from them yet.
create table if not exists public.owner_chart_marks (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  symbol      text not null,
  kind        text not null check (kind in ('level', 'swing')),
  timeframe   text not null check (timeframe in ('1d', '4h', '1h')),
  price       numeric not null check (price > 0),
  label       text check (label in ('HH', 'HL', 'LH', 'LL')),
  bar_time    timestamptz,
  status      text not null default 'active' check (status in ('active', 'dead')),
  dead_at     timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint owner_chart_marks_shape check (
    (kind = 'level' and timeframe in ('1d', '4h') and label is null and bar_time is null)
    or (kind = 'swing' and timeframe = '1h' and label is not null and bar_time is not null)
  )
);

create index if not exists idx_owner_chart_marks_user_symbol on public.owner_chart_marks (user_id, symbol, kind);
-- One swing per 1H candle per pair.
create unique index if not exists uq_owner_chart_marks_swing_bar on public.owner_chart_marks (user_id, symbol, bar_time) where kind = 'swing';

alter table public.owner_chart_marks enable row level security;
drop policy if exists owner_chart_marks_owner_all on public.owner_chart_marks;
create policy owner_chart_marks_owner_all on public.owner_chart_marks
  as permissive for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
grant select, insert, update, delete on public.owner_chart_marks to authenticated;

comment on table public.owner_chart_marks is
  'My Levels: the owner''s pasted daily/4H lines and marked 1H swings, per pair. Step 1: stored and drawn only.';
