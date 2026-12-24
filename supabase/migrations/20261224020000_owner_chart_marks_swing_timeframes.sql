-- My Levels: swings on lower timeframes (owner 2026-12-24) — the 1H stays the long-term structure; 30m / 15m / 10m / 5m
-- swings are the short-term structure ("a short-term sell into a long-term buy area"). Widens the timeframe checks and makes
-- "one swing per candle" per timeframe (a 15m candle and a 1H candle can share an open time).
alter table public.owner_chart_marks drop constraint if exists owner_chart_marks_timeframe_check;
alter table public.owner_chart_marks add constraint owner_chart_marks_timeframe_check
  check (timeframe in ('1d', '4h', '1h', '30m', '15m', '10m', '5m'));

alter table public.owner_chart_marks drop constraint if exists owner_chart_marks_shape;
alter table public.owner_chart_marks add constraint owner_chart_marks_shape check (
  (kind = 'level' and timeframe in ('1d', '4h') and label is null and bar_time is null)
  or (kind = 'swing' and timeframe in ('1h', '30m', '15m', '10m', '5m') and label is not null and bar_time is not null)
);

drop index if exists public.uq_owner_chart_marks_swing_bar;
create unique index if not exists uq_owner_chart_marks_swing_bar
  on public.owner_chart_marks (user_id, symbol, timeframe, bar_time) where kind = 'swing';
