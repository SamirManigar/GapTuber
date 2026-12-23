-- Additive migration: extension pairing tables.
-- Does not modify or drop any existing tables, columns, or data.

CREATE TABLE IF NOT EXISTS pairing_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS pairing_user_idx ON pairing_codes(user_id);
CREATE INDEX IF NOT EXISTS pairing_expires_idx ON pairing_codes(expires_at);

CREATE TABLE IF NOT EXISTS extension_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ext_cred_user_idx ON extension_credentials(user_id);
CREATE INDEX IF NOT EXISTS ext_cred_expires_idx ON extension_credentials(expires_at);
