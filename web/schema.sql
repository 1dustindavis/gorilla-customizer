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
  email TEXT,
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
-- Preserve quotas across deletions, including repeated builds of a saved brand.
CREATE TABLE IF NOT EXISTS quota (
  owner TEXT PRIMARY KEY,
  day INTEGER NOT NULL,
  builds INTEGER NOT NULL,
  started INTEGER NOT NULL
);
