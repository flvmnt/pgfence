SET lock_timeout = '2s';
SET statement_timeout = '5min';
ALTER TABLE users ADD COLUMN code text UNIQUE;
ALTER TABLE accounts ADD COLUMN external_id bigint PRIMARY KEY;
