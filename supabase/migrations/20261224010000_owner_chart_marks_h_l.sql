-- My Levels: H / L swing labels (owner 2026-12-24) — H = the potential first high of a new uptrend after LH/LL,
-- L = the potential first low of a new downtrend after HH/HL. Widens the label check only.
alter table public.owner_chart_marks drop constraint if exists owner_chart_marks_label_check;
alter table public.owner_chart_marks add constraint owner_chart_marks_label_check check (label in ('HH', 'HL', 'LH', 'LL', 'H', 'L'));
