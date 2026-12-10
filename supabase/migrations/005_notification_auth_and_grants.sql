-- Stage 2 of the security hardening. Apply in this order (see docs/AUDIT.md):
--   1. Deploy the new client (it sends the member token to send-push).
--   2. Deploy the send-push and evening-check functions from this repo.
--   3. Run this migration (same moment as step 2 for evening-check: its cron job must send the secret).
--
-- evening-check now requires the same Vault secret as pet-notifications. Update its cron job to send it.
select cron.alter_job(
  job_id := (select jobid from cron.job where jobname = 'heartly-evening-check'),
  command := $job$
    select net.http_post(
      url := 'https://kwtcdaapoqknerwvplze.supabase.co/functions/v1/evening-check',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-pet-cron', (select decrypted_secret from vault.decrypted_secrets where name = 'heartly_pet_cron')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 30000
    );
  $job$
);

-- Defence in depth: Supabase grants the anon role full table privileges by default. RLS already blocks these,
-- but the anon key is public, so remove the grants the app never uses. (push_subscriptions is handled in 003.)
revoke all on public.couple_state         from anon;
revoke all on public.couple_state_backups from anon;
revoke all on public.push_log             from anon;
