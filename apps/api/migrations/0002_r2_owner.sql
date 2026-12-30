-- What this database knows about its right to delete from the bucket. The other
-- half is a marker in the bucket, see ownership.ts. A copy of the database has
-- this row too, so it proves nothing by itself.
CREATE TABLE r2_owner (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- What the marker must say. Without a nonce nothing has been bound yet.
  deployment uuid,
  workspace text,
  bucket text,
  nonce uuid,
  -- Being written to the marker. A crash leaves it, and then either may be there.
  next uuid,
  -- The database that a first binding was started for.
  binding text,
  -- The note that this deployment left for the owner, and which owner that was.
  registration uuid NOT NULL DEFAULT gen_random_uuid(),
  registered uuid,
  -- Notes of others when last listed: key, site, seen.
  others jsonb NOT NULL DEFAULT '[]',
  -- Only shown to administrators, never used to decide. Of one database, because
  -- it does not hold for a copy.
  standing jsonb,
  checked timestamptz,
  checked_in text
);
INSERT INTO r2_owner DEFAULT VALUES;
