-- Website content saved from the admin Site Editor (GET/PUT /api/site-settings).
-- routes/site-settings.js also creates this table on first use if it is missing.
CREATE TABLE IF NOT EXISTS site_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),  -- only ever one row
  settings JSONB NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
