-- One row per connector. Client secret and tokens are in the OS keychain, never here.
CREATE TABLE connectors (
    id           TEXT PRIMARY KEY NOT NULL,           -- 'gmail'
    project_id   TEXT NOT NULL,                       -- from the imported JSON, shown in the UI
    client_id    TEXT NOT NULL,
    account      TEXT,                                -- name@gmail.com; NULL = client imported, not connected
    scopes       TEXT,                                -- as granted, space-separated
    status       TEXT NOT NULL CHECK (status IN ('client_only', 'connected', 'reconnect')),
    connected_at INTEGER,
    permissions  TEXT NOT NULL DEFAULT '{}'           -- tool -> 'allow' | 'ask' | 'block' (TASK-024)
);
