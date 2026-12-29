-- Public keys of devices that want change notices. One key may serve several users or apps.
create table devices (
  user_id text not null,
  app text not null,
  pubkey text not null check (pubkey ~ '^[0-9a-f]{64}$'),
  label text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, app, pubkey)
);

-- Work requested by partner organizations over Nostr. The input is removed once the task ends.
create table partner_tasks (
  partner text not null,
  task_id uuid not null,
  instruction text,
  input text,
  status text not null default 'queued' check (status in ('queued', 'succeeded', 'failed')),
  error_code text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (partner, task_id)
);
