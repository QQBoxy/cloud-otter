ALTER TABLE reminders ADD COLUMN audience TEXT NOT NULL DEFAULT 'self'
  CHECK (audience IN ('self', 'family'));
