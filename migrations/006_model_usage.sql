-- One aggregate per UTC day and configured route. No user identifiers or model inputs.
create table model_usage_daily (
  day date not null,
  app text not null,
  operation text not null,
  model text not null,
  started bigint not null default 0,
  completed bigint not null default 0,
  failed bigint not null default 0,
  blocked bigint not null default 0,
  tokens bigint not null default 0,
  missing_tokens bigint not null default 0,
  unpriced bigint not null default 0,
  latency_ms bigint not null default 0,
  spent_micros bigint not null default 0,
  held_micros bigint not null default 0 check (held_micros >= 0),
  primary key (day, app, operation, model)
);
