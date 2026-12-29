-- Facts the AI proposes to remember. Nothing becomes a memory until the user accepts it.
create table memory_candidates (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references sources(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null,
  owner_id text not null,
  origin_app text not null,
  level text not null check (level in ('L0', 'L1', 'L2')),
  content text not null,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  created_at timestamptz not null default now(),
  unique (source_id, content)
);
create index memory_candidates_owner_idx on memory_candidates (workspace_id, project_id, owner_id) where status = 'pending';

-- One row per source: extraction runs at most once unless it failed.
create table extractions (
  source_id uuid primary key references sources(id) on delete cascade,
  user_id text not null,
  app text not null,
  status text not null default 'queued' check (status in ('queued', 'succeeded', 'failed')),
  error_code text,
  updated_at timestamptz not null default now()
);

create table usage_daily (
  user_id text not null,
  day date not null default current_date,
  kind text not null,
  used integer not null,
  primary key (user_id, day, kind)
);

create index entities_page_idx on entities (workspace_id, created_at desc, id desc);
create index memories_page_idx on memories (project_id, created_at desc, id desc);
create index outbox_done_idx on outbox (created_at) where status = 'done';
