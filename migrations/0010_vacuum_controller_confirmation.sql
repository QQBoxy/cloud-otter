ALTER TABLE vacuum_button_presses ADD COLUMN controller_pressed INTEGER NOT NULL DEFAULT 0 CHECK (controller_pressed IN (0, 1));
ALTER TABLE vacuum_button_presses ADD COLUMN lock_until INTEGER;
CREATE UNIQUE INDEX vacuum_button_presses_one_in_flight ON vacuum_button_presses (device_id) WHERE lock_until IS NOT NULL;
