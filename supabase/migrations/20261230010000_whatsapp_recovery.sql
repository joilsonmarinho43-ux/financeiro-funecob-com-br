-- Campos aditivos. Nenhuma mensagem histórica é reenfileirada.
alter table public.whatsapp_instances
  add column if not exists recovery_attempts smallint not null default 0,
  add column if not exists recovery_after timestamptz,
  add column if not exists send_after timestamptz;
alter table public.whatsapp_queue
  add column if not exists claimed_at timestamptz,
  add column if not exists dispatch_started_at timestamptz;
notify pgrst, 'reload schema';
