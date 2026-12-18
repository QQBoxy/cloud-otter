CREATE TABLE vacuum_button_presses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  button TEXT NOT NULL CHECK (button IN ('start', 'dock'))
);
