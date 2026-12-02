SET lock_timeout = '2s';
SET statement_timeout = '5min';
SET application_name = 'migrate:002';
SET idle_in_transaction_session_timeout = '30s';

-- new_users was created by an earlier file, so it is not new here: this index is reported
CREATE INDEX idx_new_users_email ON new_users(email);
