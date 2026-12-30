create table control_policy (
  singleton boolean primary key default true check (singleton),
  revision integer not null default 0,
  paused text[] not null default '{}',
  chat_model text,
  budget bigint check (budget >= 0)
);
insert into control_policy(singleton) values (true);
create table control_history (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  action text not null,
  detail jsonb not null
);
create index control_history_action_idx on control_history(action, id desc);
