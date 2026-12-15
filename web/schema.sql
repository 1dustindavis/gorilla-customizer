CREATE TABLE IF NOT EXISTS approvals (
  fingerprint TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  proof TEXT NOT NULL,
  approved INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  login TEXT,
  saved INTEGER NOT NULL,
  state TEXT NOT NULL,
  created INTEGER NOT NULL,
  expires INTEGER,
  job TEXT UNIQUE,
  revision INTEGER,
  version TEXT,
  started INTEGER,
  download_until INTEGER
);
CREATE INDEX IF NOT EXISTS by_owner ON requests(owner,created);
CREATE INDEX IF NOT EXISTS by_status ON requests(state,created);
CREATE TABLE IF NOT EXISTS revisions(version TEXT PRIMARY KEY, last INTEGER NOT NULL);

-- Keep usage after deletion. The trigger and its conditional write are atomic.
CREATE TABLE IF NOT EXISTS usage (
  owner TEXT NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS by_usage ON usage(kind,at,owner);
CREATE TRIGGER IF NOT EXISTS count_review AFTER INSERT ON requests
WHEN NEW.state='pending'
BEGIN
  INSERT INTO usage VALUES(NEW.owner,'review',NEW.created);
END;
CREATE TRIGGER IF NOT EXISTS count_build AFTER UPDATE OF job ON requests
WHEN NEW.state='queued' AND NEW.job IS NOT OLD.job
BEGIN
  INSERT INTO usage VALUES(NEW.owner,'build',NEW.started);
  INSERT INTO revisions VALUES(NEW.version,1)
    ON CONFLICT(version) DO UPDATE SET last=last+1;
  SELECT RAISE(ABORT,'Revision exhausted') FROM revisions WHERE version=NEW.version AND last>65535;
  UPDATE requests SET revision=(SELECT last FROM revisions WHERE version=NEW.version) WHERE id=NEW.id;
END;
-- Both deployments read the same limits. Set enabled to 0 to pause signing.
CREATE TABLE IF NOT EXISTS budget (
  id INTEGER PRIMARY KEY CHECK(id=1),
  enabled INTEGER NOT NULL,
  daily INTEGER NOT NULL,
  monthly INTEGER NOT NULL
);
INSERT OR IGNORE INTO budget VALUES(1,1,250,1000);
