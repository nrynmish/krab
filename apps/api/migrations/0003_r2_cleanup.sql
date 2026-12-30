-- Deletions that a person has to approve, and one claim for each batch.

ALTER TABLE r2_object
  -- Which batch is deleting this, and when it last said so. Another coordinator
  -- can take over a batch that is silent.
  ADD COLUMN batch uuid,
  ADD COLUMN batched timestamptz,
  -- A deletion failed. Not again before this time, and after all others.
  ADD COLUMN retry timestamptz;

-- A list of objects for an administrator to decide on. It never changes. If
-- other objects have to be decided on, a new one replaces it.
CREATE TABLE r2_proposal (
  id uuid PRIMARY KEY,
  -- 'large': cleanup wanted to delete suspiciously much. 'found': objects that
  -- this database has no upload of.
  kind text NOT NULL CHECK (kind IN ('large', 'found')),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'approved', 'dismissed', 'replaced')),
  -- All that would have been listed. A list has at most 500.
  total bigint NOT NULL,
  created timestamptz NOT NULL,
  decided timestamptz
);
CREATE UNIQUE INDEX r2_proposal_open ON r2_proposal (kind)
  WHERE status = 'open';

CREATE TABLE r2_proposal_object (
  proposal uuid NOT NULL REFERENCES r2_proposal ON DELETE CASCADE,
  key text NOT NULL,
  bytes bigint NOT NULL,
  person text NOT NULL,
  stored timestamptz NOT NULL,
  -- As in r2_object at that time. A decision is void as soon as they differ,
  -- because the object has been used or uploaded again.
  unreferenced timestamptz NOT NULL,
  touched timestamptz NOT NULL,
  PRIMARY KEY (proposal, key)
);
CREATE INDEX r2_proposal_object_key ON r2_proposal_object (key);
