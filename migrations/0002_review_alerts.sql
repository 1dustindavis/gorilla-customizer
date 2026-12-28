-- One shared clock for the review queue. No request or recipient data.
CREATE TABLE IF NOT EXISTS review_alerts (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_sent INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO review_alerts (id) VALUES (1);
