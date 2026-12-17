create table if not exists replay_assets (
  app_id text not null,
  hash text not null,
  mime text not null,
  data_base64 text not null,
  bytes integer not null,
  created_at integer not null,
  primary key (app_id, hash)
);
