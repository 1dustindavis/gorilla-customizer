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
-- Both deployments read the same limits. Start paused until the operator verifies Access.
CREATE TABLE IF NOT EXISTS budget (
  id INTEGER PRIMARY KEY CHECK(id=1),
  enabled INTEGER NOT NULL,
  daily INTEGER NOT NULL,
  monthly INTEGER NOT NULL
);
INSERT OR IGNORE INTO budget VALUES(1,0,250,1000);

-- A review decision and its effects commit together, even if the Worker stops.
CREATE TRIGGER IF NOT EXISTS approve_pending AFTER INSERT ON approvals
BEGIN
  UPDATE requests SET state='ready',login=NULL
    WHERE fingerprint=NEW.fingerprint AND owner=NEW.owner
      AND state='pending' AND expires>NEW.approved;
  SELECT RAISE(ABORT,'No pending review') WHERE changes()<>1;
END;
CREATE TRIGGER IF NOT EXISTS revoke_requests AFTER DELETE ON approvals
BEGIN
  DELETE FROM requests WHERE fingerprint=OLD.fingerprint AND owner=OLD.owner;
END;

-- R2 keys are unique and never reused. Track uncommitted uploads until
-- publication, and retired files until R2 confirms deletion.
CREATE TABLE IF NOT EXISTS cleanup (
  object_key TEXT PRIMARY KEY,
  due INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS by_due ON cleanup(due);
CREATE TRIGGER IF NOT EXISTS publish_brand AFTER INSERT ON requests
BEGIN
  DELETE FROM cleanup WHERE object_key='brands/'||NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS replace_brand AFTER UPDATE OF id ON requests
WHEN OLD.id<>NEW.id
BEGIN
  DELETE FROM cleanup WHERE object_key='brands/'||NEW.id;
  INSERT OR IGNORE INTO cleanup VALUES('brands/'||OLD.id,unixepoch());
END;
CREATE TRIGGER IF NOT EXISTS retire_request AFTER DELETE ON requests
BEGIN
  INSERT OR IGNORE INTO cleanup VALUES('brands/'||OLD.id,unixepoch());
  INSERT OR IGNORE INTO cleanup SELECT 'packages/'||OLD.job,unixepoch() WHERE OLD.job IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS retire_download AFTER UPDATE OF download_until ON requests
WHEN OLD.download_until IS NOT NULL AND NEW.download_until IS NULL
BEGIN
  INSERT OR IGNORE INTO cleanup VALUES('packages/'||OLD.job,unixepoch());
END;
CREATE TRIGGER IF NOT EXISTS retire_unsaved AFTER UPDATE OF state ON requests
WHEN NEW.state='done' AND NEW.saved=0
BEGIN
  INSERT OR IGNORE INTO cleanup VALUES('brands/'||NEW.id,unixepoch());
END;
