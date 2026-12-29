-- Loka 基建层初始结构。L3（私钥、证件、账户、信用）不允许进入本库，由 level 约束保证。

create table workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_by text not null,
  created_at timestamptz not null default now()
);

create table workspace_members (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id text not null,
  role text not null check (role in ('owner', 'member')),
  primary key (workspace_id, user_id)
);

-- 本体：实体
create table entities (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  type text not null,
  project_id uuid,
  owner_id text not null,
  origin_app text not null,
  level text not null check (level in ('L0', 'L1', 'L2')),
  data jsonb not null,
  version integer not null default 1,
  source_ids uuid[] not null default '{}',
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, project_id) references entities (workspace_id, id)
);
create index entities_project_idx on entities (workspace_id, project_id, type);

-- 每次修改只追加，用于字段级合并和追溯
create table entity_changes (
  id bigint generated always as identity primary key,
  entity_id uuid not null references entities(id) on delete cascade,
  version integer not null,
  patch jsonb not null,
  user_id text not null,
  app text not null,
  created_at timestamptz not null default now(),
  unique (entity_id, version)
);

create table entity_conflicts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  entity_id uuid not null,
  base_version integer not null,
  current_version integer not null,
  fields text[] not null,
  patch jsonb not null,
  user_id text not null,
  status text not null default 'open' check (status in ('open', 'applied', 'discarded')),
  created_at timestamptz not null default now(),
  foreign key (workspace_id, entity_id) references entities (workspace_id, id) on delete cascade
);

-- 联合外键保证关系两端都在同一工作区
create table relations (
  workspace_id uuid not null,
  from_id uuid not null,
  type text not null,
  to_id uuid not null,
  created_by text not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, from_id, type, to_id),
  foreign key (workspace_id, from_id) references entities (workspace_id, id) on delete cascade,
  foreign key (workspace_id, to_id) references entities (workspace_id, id) on delete cascade
);

-- 用户从某个应用里主动选中的原文片段
create table sources (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  project_id uuid not null,
  owner_id text not null,
  origin_app text not null,
  external_id text not null,
  level text not null check (level in ('L0', 'L1', 'L2')),
  content text not null,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  unique (workspace_id, origin_app, owner_id, external_id),
  foreign key (workspace_id, project_id) references entities (workspace_id, id) on delete cascade
);

-- 记忆只追加；修正时新建一条并用 supersedes 指向旧的。用户删除则物理删除。
create table memories (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  project_id uuid not null,
  owner_id text not null,
  origin_app text not null,
  level text not null check (level in ('L0', 'L1', 'L2')),
  content text not null,
  source_ids uuid[] not null default '{}',
  supersedes uuid unique references memories(id) on delete set null,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, project_id) references entities (workspace_id, id) on delete cascade
);
create index memories_project_idx on memories (workspace_id, project_id);

-- 常设授权：开一次，之后在范围内不再询问
create table grants (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  project_id uuid not null,
  user_id text not null,
  to_app text not null,
  from_app text not null,
  purposes text[] not null,
  actions text[] not null,
  max_level text not null check (max_level in ('L0', 'L1', 'L2')),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, project_id) references entities (workspace_id, id) on delete cascade
);
create index grants_user_idx on grants (workspace_id, user_id) where revoked_at is null;

-- 只记录谁因什么读写了什么，绝不写正文
create table access_log (
  id bigint generated always as identity primary key,
  workspace_id uuid not null,
  user_id text not null,
  app text not null,
  actor_kind text not null,
  run_id uuid,
  action text not null,
  purpose text not null,
  resource_kind text not null,
  resource_id uuid not null,
  allowed boolean not null,
  reason text not null,
  grant_id uuid,
  created_at timestamptz not null default now()
);
create index access_log_resource_idx on access_log (workspace_id, resource_id, created_at);

create table runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  project_id uuid not null,
  document_id uuid not null,
  user_id text not null,
  app text not null,
  instruction text not null,
  source_ids uuid[] not null,
  base_version integer not null,
  level text not null check (level in ('L0', 'L1', 'L2')),
  idempotency_key text not null,
  request_hash text not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
  error_code text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (workspace_id, user_id, idempotency_key),
  foreign key (workspace_id, project_id) references entities (workspace_id, id) on delete cascade,
  foreign key (workspace_id, document_id) references entities (workspace_id, id) on delete cascade
);

-- 主键保证重试或重复执行时每一步只保留一份结果
create table run_steps (
  run_id uuid not null references runs(id) on delete cascade,
  step text not null,
  output text not null,
  finished_at timestamptz not null default now(),
  primary key (run_id, step)
);

create table suggestions (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null unique references runs(id) on delete cascade,
  workspace_id uuid not null,
  document_id uuid not null,
  base_version integer not null,
  content text not null,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  created_at timestamptz not null default now(),
  foreign key (workspace_id, document_id) references entities (workspace_id, id) on delete cascade
);

-- 与业务写入同一事务；由 worker 通过租约 + fence 领取
create table outbox (
  id bigint generated always as identity primary key,
  topic text not null,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'leased', 'done', 'dead')),
  attempts integer not null default 0,
  max_attempts integer not null default 5,
  available_at timestamptz not null default now(),
  lease_until timestamptz,
  fence integer not null default 0,
  last_error text,
  created_at timestamptz not null default now()
);
create index outbox_ready_idx on outbox (available_at, id) where status in ('pending', 'leased');
