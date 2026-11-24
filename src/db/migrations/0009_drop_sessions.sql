-- Sign-in is a per-request SIGN-IN-WITH-X header verified statelessly
-- (src/api/siwx.ts): no session token and no login nonce is stored. IF EXISTS,
-- so a re-run, or a database that never had them, ends the same way.
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS nonces;
