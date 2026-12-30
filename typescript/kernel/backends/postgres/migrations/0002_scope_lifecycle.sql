CREATE TABLE scope_lifecycle (
  scope TEXT COLLATE "C" NOT NULL,
  state TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (scope),
  CHECK (state IN ('closing', 'retired'))
);
