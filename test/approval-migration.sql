-- Run with psql -X -f against an empty disposable database.
\set ON_ERROR_STOP on
BEGIN;
\ir ../src/db/migrations/001_init.sql
INSERT INTO users(user_id,email,telegram_chat) VALUES ('u','u@example.test','1'),('v','v@example.test','1');
INSERT INTO accounts(account_id,user_id,address,label,provider,auth_type,credentials)
  VALUES ('a','u','a@example.test','A','gmail','oauth2','synthetic');
\ir ../src/db/migrations/002_approvals.sql
\ir ../src/db/migrations/003_telegram_prompt_claims.sql
\ir ../src/db/migrations/004_telegram_recovery.sql

CREATE FUNCTION pg_temp.must_fail(stmt text, expected text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = expected THEN RETURN; END IF;
    RAISE;
  END;
  RAISE EXCEPTION 'Unexpected success: %', stmt;
END $$;

DO $$
BEGIN
  IF (SELECT granted_capabilities FROM accounts WHERE account_id='a') <> '{}' OR
     EXISTS (SELECT FROM users WHERE telegram_user_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Upgrade granted access';
  END IF;
END $$;
UPDATE users SET telegram_user_id='1' WHERE user_id='u';
SELECT pg_temp.must_fail($$UPDATE users SET telegram_user_id='1' WHERE user_id='v'$$,'23505');
SELECT pg_temp.must_fail($$UPDATE users SET telegram_user_id='2' WHERE user_id='v'$$,'23514');
SELECT pg_temp.must_fail($$INSERT INTO write_rate_limits VALUES ('v','a','send',now(),1)$$,'23503');
INSERT INTO write_rate_limits VALUES ('u',NULL,'send',now(),1), ('u','a','send',now(),1);
SELECT pg_temp.must_fail($$INSERT INTO write_rate_limits VALUES ('u',NULL,'send',now(),1)$$,'23505');

PREPARE intent AS INSERT INTO send_intents(approval_id,user_id,account_id,draft_id,content_hash,idempotency_key,pending_slot)
  VALUES ($1,$2,'a',$3,repeat('a',64),$4,$5);
SELECT pg_temp.must_fail($$EXECUTE intent('x','v','d',repeat('b',64),1)$$,'23503');
SELECT pg_temp.must_fail($$EXECUTE intent('i','u','d',repeat('b',63),1)$$,'23514');
SELECT pg_temp.must_fail($$EXECUTE intent('i','u','d',repeat('B',64),1)$$,'23514');
SELECT pg_temp.must_fail($$EXECUTE intent('i','u','d',repeat('g',64),1)$$,'23514');
EXECUTE intent('i','u','d',repeat('b',64),1);
SELECT pg_temp.must_fail($$EXECUTE intent('j','u','e',repeat('c',64),1)$$,'23505');
SELECT pg_temp.must_fail($$EXECUTE intent('j','u','e',repeat('c',64),6)$$,'23514');
SELECT pg_temp.must_fail($$EXECUTE intent('j','u','e',repeat('b',64),2)$$,'23505');
SELECT pg_temp.must_fail($$INSERT INTO telegram_deliveries VALUES ('i','u','2','2','42')$$,'23503');
INSERT INTO telegram_deliveries VALUES ('i','u','1','1','42');
SELECT pg_temp.must_fail($$UPDATE send_intents SET status='sending'$$,'P0001');
SELECT pg_temp.must_fail($$UPDATE send_intents SET status='approved',draft_id='e'$$,'P0001');
UPDATE send_intents SET status='approved';
UPDATE send_intents SET status='sending';
SELECT pg_temp.must_fail($$DELETE FROM accounts WHERE account_id='a'$$,'P0001');
SAVEPOINT resolved;
UPDATE send_intents SET status='sent';
DELETE FROM accounts WHERE account_id='a';
DO $$
BEGIN
  IF EXISTS (SELECT FROM send_intents) THEN
    RAISE EXCEPTION 'Resolved intent did not cascade';
  END IF;
END $$;
ROLLBACK TO resolved;
UPDATE send_intents SET status='unknown';
SELECT pg_temp.must_fail($$DELETE FROM accounts WHERE account_id='a'$$,'P0001');
SELECT pg_temp.must_fail($$UPDATE send_intents SET status='sending'$$,'P0001');
SELECT pg_temp.must_fail($$EXECUTE intent('j','u','d',repeat('c',64),1)$$,'23505');
SELECT pg_temp.must_fail($$INSERT INTO send_intents(user_id,account_id,draft_id,content_hash,idempotency_key,pending_slot,created_at,expires_at)
  VALUES ('u','a','e',repeat('a',64),repeat('c',64),1,now()-interval '10 minutes',now())$$,'P0001');
ROLLBACK;
