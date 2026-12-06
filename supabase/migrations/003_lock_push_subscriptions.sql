-- Lock push_subscriptions to signed-in Heartly members.
-- Before: three policies with `using (true)` let anyone holding the publishable key read every push
-- endpoint (and its p256dh/auth keys) or overwrite them.
-- APPLY ONLY AFTER the client that sends the member's token (js/push.js, js/notifications.js) is live;
-- older cached clients still send the publishable key and will fail to (re)subscribe until refreshed.
-- Edge functions (send-push, evening-check, pet-notifications) use the service role and bypass RLS.

drop policy if exists "public read subs"   on public.push_subscriptions;
drop policy if exists "public upsert subs" on public.push_subscriptions;
drop policy if exists "public update subs" on public.push_subscriptions;

create policy "members read subs"   on public.push_subscriptions for select to authenticated
  using ((select public.heartly_member_role()) is not null);
create policy "members insert subs" on public.push_subscriptions for insert to authenticated
  with check ((select public.heartly_member_role()) is not null);
create policy "members update subs" on public.push_subscriptions for update to authenticated
  using ((select public.heartly_member_role()) is not null)
  with check ((select public.heartly_member_role()) is not null);

-- Defence in depth: the anon role has no business touching this table at all.
revoke all on public.push_subscriptions from anon;
