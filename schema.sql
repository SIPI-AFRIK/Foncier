-- ══════════════════════════════════════════════════════════════
-- BÉNIN FONCIER v45 — Schéma Cloudflare D1 (SQLite)
-- ══════════════════════════════════════════════════════════════
-- Déployer via :
--   wrangler d1 execute benin-foncier-db --file=sql/schema.sql
-- ──────────────────────────────────────────────────────────────

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ── Table principale des documents fonciers ──────────────────
CREATE TABLE IF NOT EXISTS bf_documents (
    id           TEXT    PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    ref          TEXT    NOT NULL,
    type         TEXT    NOT NULL CHECK(type IN ('mandat','compromis','rif','estimation')),
    sous_type    TEXT,
    titre        TEXT    NOT NULL,
    resume       TEXT,                         -- Résumé textuel ≤ 5000 chars
    html_snapshot TEXT,                        -- HTML complet (ou clé R2 si > 50KB)
    html_in_r2   INTEGER DEFAULT 0,           -- 1 = html_snapshot est une clé R2
    user_phone   TEXT,                         -- Clé de liaison utilisateur
    user_type    TEXT    CHECK(user_type IN ('vendeur','acheteur','agent')),
    montant      INTEGER DEFAULT 0,
    is_certified INTEGER DEFAULT 0,            -- 0=false, 1=true (SQLite boolean)
    parties      TEXT    DEFAULT '{}',         -- JSON stringifié
    created_at   TEXT    DEFAULT (datetime('now')),
    updated_at   TEXT    DEFAULT (datetime('now'))
);

-- ── Index de performance ──────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_documents_phone      ON bf_documents(user_phone);
CREATE INDEX IF NOT EXISTS idx_documents_type       ON bf_documents(type);
CREATE INDEX IF NOT EXISTS idx_documents_created    ON bf_documents(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_documents_ref        ON bf_documents(ref);

-- ── Table des affiliés ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS bf_affilies (
    id           TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    code         TEXT NOT NULL UNIQUE,
    name         TEXT NOT NULL,
    phone        TEXT,
    email        TEXT,
    zone         TEXT,
    plan         TEXT DEFAULT 'starter',       -- starter|pro|elite
    commissions  INTEGER DEFAULT 0,            -- total en FCFA
    referrals    INTEGER DEFAULT 0,            -- nb de filleuls
    status       TEXT DEFAULT 'pending' CHECK(status IN ('pending','active','suspended')),
    expires_at   TEXT,
    created_at   TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_affilies_code  ON bf_affilies(code);
CREATE INDEX IF NOT EXISTS idx_affilies_phone ON bf_affilies(phone);

-- ── Table des transactions FedaPay ───────────────────────────
CREATE TABLE IF NOT EXISTS bf_transactions (
    id              TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    fedapay_id      TEXT UNIQUE,
    user_phone      TEXT,
    document_id     TEXT REFERENCES bf_documents(id),
    amount          INTEGER NOT NULL,
    currency        TEXT DEFAULT 'XOF',
    status          TEXT DEFAULT 'pending' CHECK(status IN ('pending','approved','declined','canceled')),
    payment_method  TEXT,
    service_name    TEXT,
    created_at      TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_transactions_phone     ON bf_transactions(user_phone);
CREATE INDEX IF NOT EXISTS idx_transactions_fedapay   ON bf_transactions(fedapay_id);
CREATE INDEX IF NOT EXISTS idx_transactions_document  ON bf_transactions(document_id);

-- ── Trigger updated_at auto ──────────────────────────────────
CREATE TRIGGER IF NOT EXISTS trg_documents_updated
AFTER UPDATE ON bf_documents
BEGIN
    UPDATE bf_documents SET updated_at = datetime('now') WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_transactions_updated
AFTER UPDATE ON bf_transactions
BEGIN
    UPDATE bf_transactions SET updated_at = datetime('now') WHERE id = NEW.id;
END;

-- ── Vue pratique pour les stats ───────────────────────────────
CREATE VIEW IF NOT EXISTS v_document_stats AS
SELECT
    user_phone,
    COUNT(*) AS total,
    SUM(CASE WHEN type = 'mandat'    THEN 1 ELSE 0 END) AS mandats,
    SUM(CASE WHEN type = 'compromis' THEN 1 ELSE 0 END) AS compromis,
    SUM(CASE WHEN type = 'rif'       THEN 1 ELSE 0 END) AS rifs,
    SUM(CASE WHEN is_certified = 1   THEN 1 ELSE 0 END) AS certified,
    MAX(created_at) AS last_activity
FROM bf_documents
GROUP BY user_phone;
