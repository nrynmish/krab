-- What this deployment uses of Cloudflare R2. The workspace row does not refer
-- to these tables, so older coordinators keep working beside them.

-- One row. Every change of usage locks it first, so limits hold for requests
-- that arrive together, also at different coordinators.
CREATE TABLE r2_state (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- Sum of r2_object.bytes, and of r2_upload.reserved.
  stored_bytes bigint NOT NULL DEFAULT 0 CHECK (stored_bytes >= 0),
  reserved_bytes bigint NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  -- Set by an administrator to stop all use of R2.
  held boolean NOT NULL DEFAULT false,
  -- Last complete listing of the bucket. Uploads wait for the first one.
  inventoried timestamptz,
  -- Last comparison with Cloudflare's own figures.
  compared timestamptz
);
INSERT INTO r2_state DEFAULT VALUES;

-- One row for each UTC calendar month. Never deleted. Nothing is reset: a new
-- month starts with a new row.
CREATE TABLE r2_month (
  month date PRIMARY KEY CHECK (extract(day FROM month) = 1),
  class_a bigint NOT NULL DEFAULT 0 CHECK (class_a >= 0),
  class_b bigint NOT NULL DEFAULT 0 CHECK (class_b >= 0),
  -- Operations that Cloudflare or an administrator reports beyond those counted
  -- here. They count towards the limits.
  extra_a bigint NOT NULL DEFAULT 0 CHECK (extra_a >= 0),
  extra_b bigint NOT NULL DEFAULT 0 CHECK (extra_b >= 0),
  uploaded_bytes bigint NOT NULL DEFAULT 0 CHECK (uploaded_bytes >= 0),
  deleted_bytes bigint NOT NULL DEFAULT 0 CHECK (deleted_bytes >= 0),
  -- Highest stored_bytes seen in the month, and the latest.
  peak_bytes bigint NOT NULL DEFAULT 0 CHECK (peak_bytes >= 0),
  last_bytes bigint NOT NULL DEFAULT 0 CHECK (last_bytes >= 0)
);

-- The same for each person. 'system' stands for maintenance.
CREATE TABLE r2_person_month (
  month date NOT NULL REFERENCES r2_month,
  person text NOT NULL,
  class_a bigint NOT NULL DEFAULT 0 CHECK (class_a >= 0),
  class_b bigint NOT NULL DEFAULT 0 CHECK (class_b >= 0),
  uploaded_bytes bigint NOT NULL DEFAULT 0 CHECK (uploaded_bytes >= 0),
  -- What the person stored when this was last updated in the month.
  last_bytes bigint NOT NULL DEFAULT 0 CHECK (last_bytes >= 0),
  PRIMARY KEY (month, person)
);

-- Everything in the bucket. Equal content is one object and belongs to whoever
-- stored it first.
CREATE TABLE r2_object (
  key text PRIMARY KEY,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  person text NOT NULL,
  -- 'found' objects came from a listing. They are never deleted automatically,
  -- because another deployment may own them.
  source text NOT NULL CHECK (source IN ('upload', 'found')),
  stored timestamptz NOT NULL,
  -- Last upload of this content, including one that has only been reserved.
  touched timestamptz NOT NULL,
  -- When a check first found that no project uses it. Cleared when one does.
  unreferenced timestamptz,
  -- A deletion has started. The key cannot be uploaded until it has finished.
  deleting boolean NOT NULL DEFAULT false
);
CREATE INDEX r2_object_person ON r2_object (person);

-- Uploads whose result is not known yet. A crash leaves the row behind and
-- cleanup asks R2 what happened.
CREATE TABLE r2_upload (
  id uuid PRIMARY KEY,
  key text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  -- Space is reserved once for a key, however many uploads of it are open, and
  -- not at all if the object is stored already.
  reserved bigint NOT NULL CHECK (reserved >= 0),
  person text NOT NULL,
  -- The month whose Class A operation this upload used.
  month date NOT NULL REFERENCES r2_month,
  created timestamptz NOT NULL,
  expires timestamptz NOT NULL
);
CREATE INDEX r2_upload_key ON r2_upload (key);

-- Audit trail. Reads are only counted, because there may be millions.
CREATE TABLE r2_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL,
  kind text NOT NULL,
  person text,
  key text,
  bytes bigint,
  detail jsonb
);
CREATE INDEX r2_event_at ON r2_event (at);

-- One alert for each threshold and month, whatever restarts in between.
CREATE TABLE r2_alert (
  month date NOT NULL,
  resource text NOT NULL CHECK (resource IN ('storage', 'classA', 'classB')),
  level text NOT NULL CHECK (level IN ('warning', 'hard')),
  used bigint NOT NULL,
  threshold bigint NOT NULL,
  created timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  -- Also keeps two coordinators from sending at once.
  next_attempt timestamptz NOT NULL,
  sent timestamptz,
  error text,
  PRIMARY KEY (month, resource, level)
);
