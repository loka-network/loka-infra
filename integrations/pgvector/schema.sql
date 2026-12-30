create extension if not exists vector;
create table if not exists memory_vectors (
  memory_id uuid primary key references memories(id) on delete cascade,
  model text not null,
  embedding vector not null
);
