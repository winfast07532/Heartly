-- Private Storage bucket for the big base64 blobs that used to live inside couple_state
-- (photo of the day, pixel-art grids). See js/media.js. Objects are content-addressed
-- (blobs/<sha256>) and are never updated or deleted by the app, so no UPDATE/DELETE policies.
-- Do NOT prune this bucket: backups in couple_state_backups and the GitHub repo reference these hashes.
-- Additive and safe to apply before the new client ships (old clients simply never touch it).

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('heartly-media', 'heartly-media', false, 5242880, array['text/plain'])
on conflict (id) do nothing;

drop policy if exists "heartly media members read"   on storage.objects;
drop policy if exists "heartly media members insert" on storage.objects;

create policy "heartly media members read" on storage.objects for select to authenticated
  using (bucket_id = 'heartly-media' and (select public.heartly_member_role()) is not null);
create policy "heartly media members insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'heartly-media' and (select public.heartly_member_role()) is not null);
