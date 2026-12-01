CREATE TABLE reminders (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL,
  revision TEXT NOT NULL,
  message TEXT NOT NULL,
  frequency TEXT NOT NULL CHECK (frequency IN ('once', 'daily', 'weekly')),
  date TEXT,
  time TEXT NOT NULL,
  days TEXT NOT NULL,
  next_at INTEGER,
  last_at INTEGER,
  outcome TEXT
);

CREATE INDEX reminders_due ON reminders (next_at);
CREATE INDEX reminders_owner ON reminders (username);

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL
);

CREATE INDEX push_subscriptions_owner ON push_subscriptions (username);
