create table if not exists ingest_batches (
  request_id text primary key,
  app_id text not null,
  received integer not null,
  accepted integer not null,
  duplicated integer not null,
  rejected integer not null,
  stored integer not null default 0,
  failed integer not null default 0,
  status text not null,
  created_at integer not null,
  updated_at integer not null
);
