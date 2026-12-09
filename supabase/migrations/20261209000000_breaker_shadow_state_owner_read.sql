-- Zone Story → Breakers shows when the breaker shadow last checked each pair, and warns when it has stopped recording
-- (2026-12-09: it had silently written nothing since 2026-11-04 with the switch on). The owner may read their OWN state rows;
-- still written only by the breaker-shadow function (service role). Read-only for the client; no insert/update/delete grant.
grant select on public.breaker_shadow_state to authenticated;
drop policy if exists breaker_shadow_state_owner_read on public.breaker_shadow_state;
create policy breaker_shadow_state_owner_read on public.breaker_shadow_state for select to authenticated using (user_id = auth.uid());
