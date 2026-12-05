-- A date on which the weekly working hours don't apply: the business is either
-- closed all day (e.g. a bayram) or open with different hours (e.g. half day on arife).
CREATE TABLE special_days (
  business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  date        DATE NOT NULL,
  -- Both NULL means closed all day
  opens_at    TIME,
  closes_at   TIME,
  note        TEXT,
  PRIMARY KEY (business_id, date),
  CHECK ((opens_at IS NULL) = (closes_at IS NULL)),
  CHECK (opens_at < closes_at)
);
