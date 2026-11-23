-- 补齐 events 表缺失的 SDK 版本、环境、来源与上下文列（对齐 worker.js collect 入库字段）
ALTER TABLE events ADD COLUMN sdk_version TEXT;
ALTER TABLE events ADD COLUMN environment TEXT;
ALTER TABLE events ADD COLUMN source TEXT;
ALTER TABLE events ADD COLUMN context_json TEXT;
