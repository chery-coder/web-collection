create index if not exists idx_events_app_event on events(app_id, event_id);
create index if not exists idx_events_app_type_ts on events(app_id, type, ts desc);
create index if not exists idx_replays_app_created on replays(app_id, created_at desc);
