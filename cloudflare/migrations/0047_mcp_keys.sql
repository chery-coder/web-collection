-- MCP 只读秘钥（mcpk_）：绑定一组应用，只读、可过期、可吊销。
-- 明文只在创建时返回一次，库里只存 sha256(key_hash)。
-- team_id 在账号体系关闭（ADMIN_API_KEY 创建）时可为空。
create table if not exists mcp_keys (
  id           text primary key,
  key_hash     text not null unique,
  name         text not null,
  team_id      text,
  app_ids_json text not null,
  created_by   text not null,
  created_at   integer not null,
  expires_at   integer not null,
  revoked_at   integer,
  last_used_at integer
);
create index if not exists idx_mcp_keys_team on mcp_keys(team_id, created_at desc);
