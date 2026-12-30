CREATE TABLE scope_lifecycle (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  state TEXT NOT NULL CHECK (state IN ('closing', 'retired'))
);
