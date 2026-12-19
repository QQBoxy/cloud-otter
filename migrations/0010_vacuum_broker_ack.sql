ALTER TABLE vacuum_button_presses ADD COLUMN broker_accepted INTEGER NOT NULL DEFAULT 0 CHECK (broker_accepted IN (0, 1));
