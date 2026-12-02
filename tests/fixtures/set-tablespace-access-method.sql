SET lock_timeout = '2s';
SET statement_timeout = '5min';
ALTER TABLE users SET TABLESPACE fast_ssd;
ALTER TABLE events SET ACCESS METHOD heap;
