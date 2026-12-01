SET lock_timeout = '2s';
SET statement_timeout = '5min';
CREATE TABLE staging_rows (id bigint);
TRUNCATE staging_rows, users;
