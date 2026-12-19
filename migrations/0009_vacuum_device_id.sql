ALTER TABLE vacuum_button_presses ADD COLUMN device_id TEXT NOT NULL DEFAULT 'virtual-vacuum';
CREATE INDEX vacuum_button_presses_device ON vacuum_button_presses (device_id, id);
