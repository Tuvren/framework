/**
 * Copyright 2026 Oscar Yáñez Cisterna (@SkrOYC)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type Database from "better-sqlite3";

import {
  INITIAL_SCHEMA_INDEX_DEFINITIONS,
  INITIAL_SCHEMA_MIGRATION_NAME,
  INITIAL_SCHEMA_REQUIRED_INDEXES,
  INITIAL_SCHEMA_REQUIRED_TABLES,
  INITIAL_SCHEMA_TABLE_DEFINITIONS,
  listMigrationFiles,
  OBSERVE_ANNOTATIONS_INDEX_DEFINITIONS,
  OBSERVE_ANNOTATIONS_MIGRATION_NAME,
  OBSERVE_ANNOTATIONS_REQUIRED_TABLES,
  OBSERVE_ANNOTATIONS_TABLE_DEFINITIONS,
  PENDING_SIGNALS_AND_ANNOTATIONS_MIGRATION_NAME,
  PRE_PENDING_RUN_COLUMN_NAMES,
  PRE_PENDING_SIGNALS_SCHEMA_TABLE_DEFINITIONS,
  PRE_RUN_LIVENESS_SCHEMA_TABLE_DEFINITIONS,
  RUN_LIVENESS_INDEX_DEFINITIONS,
  RUN_LIVENESS_MIGRATION_NAME,
  RUN_LIVENESS_REQUIRED_INDEXES,
  RUN_LIVENESS_RUN_COLUMN_NAMES,
  resolveMigrationDirectory,
  TARGETED_VALIDATION_INDEX_DEFINITIONS,
  TARGETED_VALIDATION_MIGRATION_NAME,
  TARGETED_VALIDATION_REQUIRED_INDEXES,
  TARGETED_VALIDATION_REQUIRED_TABLES,
  TARGETED_VALIDATION_TABLE_DEFINITIONS,
  THREAD_ENUMERATION_MIGRATION_NAME,
  THREAD_ENUMERATION_INDEX_DEFINITIONS,
  SCOPE_LIFECYCLE_MIGRATION_NAME,
} from "./sqlite-schema.js";
import type {
  ExpectedSqliteColumnSchema,
  ExpectedSqliteForeignKeySchema,
  ExpectedSqliteIndexSchema,
  ExpectedSqliteTableSchema,
  SqlitePersistenceErrorFactory,
} from "./sqlite-schema.js";

interface SqliteMigrationRow {
  name: string;
}

interface SqliteForeignKeyPragmaRow {
  from: string;
  id: number;
  match: string;
  on_delete: string;
  on_update: string;
  seq: number;
  table: string;
  to: string;
}

interface SqliteIndexXInfoPragmaRow {
  coll: string;
  key: number;
  name: string;
  seqno: number;
}

interface SqliteIndexListPragmaRow {
  name: string;
  origin: string;
  partial: number;
  seq: number;
  unique: number;
}

interface SqliteTableInfoPragmaRow {
  cid: number;
  dflt_value: unknown;
  name: string;
  notnull: number;
  pk: number;
  type: string;
}

/** Reads the applied-migration ledger (`backend_sqlite_migrations`), name-ordered. */
export const loadAppliedMigrationNames = (db: Database.Database): string[] =>
  db
    .prepare<[], SqliteMigrationRow>(
      "SELECT name FROM backend_sqlite_migrations ORDER BY name"
    )
    .all()
    .map((row) => row.name);

/** Lists `sqlite_master` object names of the given `type`, name-ordered. */
const loadSqliteMasterNames = (
  db: Database.Database,
  type: "index" | "table"
): Set<string> =>
  new Set(
    db
      .prepare<[], { name: string }>(
        `SELECT name FROM sqlite_master WHERE type = '${type}' ORDER BY name`
      )
      .all()
      .map((row) => row.name)
  );

// Per-migration validators below come in two flavors, both called from
// validateMigrationState: `*SchemaPresence` checks only that a migration's
// own tables/columns/indexes exist (cheap, run for every applied
// migration), while `*SchemaShape` additionally checks the full expected
// column/foreign-key/index shape for every table visible at that migration
// generation (run only once, for the latest applied migration, since older
// generations are subsumed by later ones' shape checks).

const validateBaselineSchemaPresence = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  const existingTables = loadSqliteMasterNames(db, "table");
  const missingTables = INITIAL_SCHEMA_REQUIRED_TABLES.filter(
    (tableName) => !existingTables.has(tableName)
  );

  if (missingTables.length > 0) {
    throw persistenceError(
      "sqlite backend found an applied migration without its required schema tables",
      "sqlite_backend_applied_migration_schema_missing",
      {
        migrationName: INITIAL_SCHEMA_MIGRATION_NAME,
        missingTables,
      }
    );
  }

  const existingIndexes = loadSqliteMasterNames(db, "index");
  const missingIndexes = INITIAL_SCHEMA_REQUIRED_INDEXES.filter(
    (indexName) => !existingIndexes.has(indexName)
  );

  if (missingIndexes.length > 0) {
    throw persistenceError(
      "sqlite backend found an applied migration without its required schema indexes",
      "sqlite_backend_applied_migration_index_missing",
      {
        migrationName: INITIAL_SCHEMA_MIGRATION_NAME,
        missingIndexes,
      }
    );
  }
};

const validateTargetedValidationSchemaPresence = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  const existingTables = loadSqliteMasterNames(db, "table");
  const missingTables = TARGETED_VALIDATION_REQUIRED_TABLES.filter(
    (tableName) => !existingTables.has(tableName)
  );

  if (missingTables.length > 0) {
    throw persistenceError(
      "sqlite backend found an applied migration without its targeted validation tables",
      "sqlite_backend_applied_migration_schema_missing",
      {
        migrationName: TARGETED_VALIDATION_MIGRATION_NAME,
        missingTables,
      }
    );
  }

  const existingIndexes = loadSqliteMasterNames(db, "index");
  const missingIndexes = TARGETED_VALIDATION_REQUIRED_INDEXES.filter(
    (indexName) => !existingIndexes.has(indexName)
  );

  if (missingIndexes.length > 0) {
    throw persistenceError(
      "sqlite backend found an applied migration without its targeted validation indexes",
      "sqlite_backend_applied_migration_index_missing",
      {
        migrationName: TARGETED_VALIDATION_MIGRATION_NAME,
        missingIndexes,
      }
    );
  }
};

const validatePendingSignalsAndAnnotationsSchemaPresence = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  const tableInfo = db
    .prepare<[], SqliteTableInfoPragmaRow>("PRAGMA table_info(runs)")
    .all();
  const columns = new Map(tableInfo.map((column) => [column.name, column]));

  for (const columnName of PRE_PENDING_RUN_COLUMN_NAMES) {
    const column = columns.get(columnName);

    if (column === undefined) {
      throw persistenceError(
        "sqlite backend found an applied migration without its pending signal schema columns",
        "sqlite_backend_applied_migration_schema_missing",
        {
          columnName,
          migrationName: PENDING_SIGNALS_AND_ANNOTATIONS_MIGRATION_NAME,
          tableName: "runs",
        }
      );
    }

    if (column.type.toUpperCase() !== "BLOB" || column.notnull !== 0) {
      throw persistenceError(
        "sqlite backend found an applied migration column whose pending signal contract does not match the package schema",
        "sqlite_backend_applied_migration_schema_mismatch",
        {
          actualColumn: {
            name: column.name,
            notNull: column.notnull === 1,
            type: column.type.toUpperCase(),
          },
          expectedColumn: {
            name: columnName,
            notNull: false,
            type: "BLOB",
          },
          migrationName: PENDING_SIGNALS_AND_ANNOTATIONS_MIGRATION_NAME,
          tableName: "runs",
        }
      );
    }
  }
};

/** Groups `PRAGMA foreign_key_list` rows by foreign key id into one entry per key. */
const groupForeignKeyRows = (
  rows: readonly SqliteForeignKeyPragmaRow[]
): ExpectedSqliteForeignKeySchema[] => {
  const groupedRows = new Map<number, SqliteForeignKeyPragmaRow[]>();

  for (const row of rows) {
    const group = groupedRows.get(row.id) ?? [];
    group.push(row);
    groupedRows.set(row.id, group);
  }

  return [...groupedRows.entries()]
    .toSorted((left, right) => left[0] - right[0])
    .map(([, group]) => {
      const sortedGroup = group.toSorted((left, right) => left.seq - right.seq);
      const [firstRow] = sortedGroup;
      if (firstRow === undefined) {
        throw new Error("expected at least one foreign key row");
      }

      return {
        columns: sortedGroup.map((row) => row.from),
        referencedColumns: sortedGroup.map((row) => row.to),
        referencedTable: firstRow.table,
      };
    });
};

/** Order-sensitive equality of two expected-column-schema lists. */
const areExpectedColumnsEqual = (
  left: readonly ExpectedSqliteColumnSchema[],
  right: readonly ExpectedSqliteColumnSchema[]
): boolean => {
  if (left.length !== right.length) {
    return false;
  }

  for (const [index, leftColumn] of left.entries()) {
    const rightColumn = right[index];
    if (
      rightColumn === undefined ||
      leftColumn.name !== rightColumn.name ||
      leftColumn.notNull !== rightColumn.notNull ||
      leftColumn.primaryKeyOrder !== rightColumn.primaryKeyOrder ||
      leftColumn.type !== rightColumn.type
    ) {
      return false;
    }
  }

  return true;
};

/** Deterministic ordering for foreign-key schemas, used to normalize before comparing. */
const compareExpectedForeignKeys = (
  left: ExpectedSqliteForeignKeySchema,
  right: ExpectedSqliteForeignKeySchema
): number =>
  [
    left.referencedTable,
    left.columns.join("\u0000"),
    left.referencedColumns.join("\u0000"),
  ]
    .join("\u0001")
    .localeCompare(
      [
        right.referencedTable,
        right.columns.join("\u0000"),
        right.referencedColumns.join("\u0000"),
      ].join("\u0001")
    );

/** Order-sensitive equality of two string arrays. */
const areStringArraysEqual = (
  left: readonly string[],
  right: readonly string[]
): boolean => {
  if (left.length !== right.length) {
    return false;
  }

  for (const [index, leftValue] of left.entries()) {
    if (right[index] !== leftValue) {
      return false;
    }
  }

  return true;
};

/** Order-insensitive equality of two expected-foreign-key-schema lists. */
const areExpectedForeignKeysEqual = (
  left: readonly ExpectedSqliteForeignKeySchema[],
  right: readonly ExpectedSqliteForeignKeySchema[]
): boolean => {
  if (left.length !== right.length) {
    return false;
  }

  const normalizedLeft = left.toSorted(compareExpectedForeignKeys);
  const normalizedRight = right.toSorted(compareExpectedForeignKeys);

  for (const [index, leftForeignKey] of normalizedLeft.entries()) {
    const rightForeignKey = normalizedRight[index];
    if (
      rightForeignKey === undefined ||
      leftForeignKey.referencedTable !== rightForeignKey.referencedTable ||
      !areStringArraysEqual(leftForeignKey.columns, rightForeignKey.columns) ||
      !areStringArraysEqual(
        leftForeignKey.referencedColumns,
        rightForeignKey.referencedColumns
      )
    ) {
      return false;
    }
  }

  return true;
};

/**
 * Validates one table's live column shape (via `PRAGMA table_info`) and
 * foreign keys (via `PRAGMA foreign_key_list`) against `expectedSchema`.
 *
 * @throws {TuvrenPersistenceError} The injected persistence error with code
 *   `sqlite_backend_applied_migration_schema_mismatch` on the first
 *   mismatch.
 */
const validateSqliteTableSchema = (
  db: Database.Database,
  migrationName: string,
  tableName: string,
  expectedSchema: ExpectedSqliteTableSchema,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  const tableInfo = db
    .prepare<[], SqliteTableInfoPragmaRow>(`PRAGMA table_info(${tableName})`)
    .all();
  const actualColumns = tableInfo.map((column) => ({
    name: column.name,
    notNull: column.notnull === 1,
    primaryKeyOrder: column.pk,
    type: column.type.toUpperCase(),
  }));
  const expectedColumns = expectedSchema.columns.map((column) => ({
    ...column,
    type: column.type.toUpperCase(),
  }));

  if (!areExpectedColumnsEqual(actualColumns, expectedColumns)) {
    throw persistenceError(
      "sqlite backend found an applied migration table whose column contract does not match the package schema",
      "sqlite_backend_applied_migration_schema_mismatch",
      {
        actualColumns,
        expectedColumns,
        migrationName,
        tableName,
      }
    );
  }

  const foreignKeyRows = db
    .prepare<[], SqliteForeignKeyPragmaRow>(
      `PRAGMA foreign_key_list(${tableName})`
    )
    .all();
  const actualForeignKeys = groupForeignKeyRows(foreignKeyRows);
  if (
    !areExpectedForeignKeysEqual(actualForeignKeys, expectedSchema.foreignKeys)
  ) {
    throw persistenceError(
      "sqlite backend found an applied migration table whose foreign-key contract does not match the package schema",
      "sqlite_backend_applied_migration_schema_mismatch",
      {
        actualForeignKeys,
        expectedForeignKeys: expectedSchema.foreignKeys,
        migrationName,
        tableName,
      }
    );
  }
};

interface ResolvedIndex {
  collations: readonly string[];
  columns: readonly string[];
  origin: string;
  partial: boolean;
  tableName: string;
  unique: boolean;
}

/** Field-wise equality of two resolved index definitions. */
const areExpectedIndexDefinitionsEqual = (
  left: ResolvedIndex,
  right: ResolvedIndex
): boolean =>
  areStringArraysEqual(left.collations, right.collations) &&
  left.origin === right.origin &&
  left.partial === right.partial &&
  left.tableName === right.tableName &&
  left.unique === right.unique &&
  areStringArraysEqual(left.columns, right.columns);

/**
 * Validates one index's live definition (via `PRAGMA index_list` and
 * `PRAGMA index_xinfo`) against `expectedSchema`: every checked-in index must
 * be a complete (non-partial), user-created (`origin: "c"`) index over
 * exactly the expected columns in order, with the expected uniqueness.
 *
 * @throws {TuvrenPersistenceError} The injected persistence error with code
 *   `sqlite_backend_applied_migration_index_missing` when the index does
 *   not exist, or `sqlite_backend_applied_migration_index_mismatch` when its
 *   definition differs.
 */
const validateSqliteIndexSchema = (
  db: Database.Database,
  migrationName: string,
  indexName: string,
  expectedSchema: ExpectedSqliteIndexSchema,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  const indexEntry = db
    .prepare<[], SqliteIndexListPragmaRow>(
      `PRAGMA index_list(${expectedSchema.tableName})`
    )
    .all()
    .find((entry) => entry.name === indexName);

  if (indexEntry === undefined) {
    throw persistenceError(
      "sqlite backend found an applied migration without its required schema indexes",
      "sqlite_backend_applied_migration_index_missing",
      {
        indexName,
        migrationName,
      }
    );
  }

  const keys = db
    .prepare<[], SqliteIndexXInfoPragmaRow>(`PRAGMA index_xinfo(${indexName})`)
    .all()
    .filter((column) => column.key === 1)
    .toSorted((left, right) => left.seqno - right.seqno);
  const actualIndex = {
    collations: keys.map((column) => column.coll.toUpperCase()),
    columns: keys.map((column) => column.name),
    origin: indexEntry.origin,
    partial: indexEntry.partial === 1,
    tableName: expectedSchema.tableName,
    unique: indexEntry.unique === 1,
  };
  const expectedIndex = {
    collations: expectedSchema.columns.map(() => "BINARY"),
    columns: [...expectedSchema.columns],
    origin: "c",
    partial: false,
    tableName: expectedSchema.tableName,
    unique: expectedSchema.unique,
  };

  if (!areExpectedIndexDefinitionsEqual(actualIndex, expectedIndex)) {
    throw persistenceError(
      "sqlite backend found an applied migration index whose definition does not match the package schema",
      "sqlite_backend_applied_migration_index_mismatch",
      {
        actualIndex,
        expectedIndex,
        indexName,
        migrationName,
      }
    );
  }
};

/**
 * Validates every table and index in `tableDefinitions`/`indexDefinitions`
 * against the live database schema for one migration generation, via
 * {@link validateSqliteTableSchema} and {@link validateSqliteIndexSchema}.
 * Shared by every per-migration-generation shape validator so each one only
 * needs to supply the table/index definitions for its generation.
 */
const validateSqliteSchemaShape = (
  db: Database.Database,
  migrationName: string,
  tableDefinitions: Readonly<Record<string, ExpectedSqliteTableSchema>>,
  indexDefinitions: Readonly<Record<string, ExpectedSqliteIndexSchema>>,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  for (const [tableName, tableSchema] of Object.entries(tableDefinitions)) {
    validateSqliteTableSchema(
      db,
      migrationName,
      tableName,
      tableSchema,
      persistenceError
    );
  }

  for (const [indexName, indexSchema] of Object.entries(indexDefinitions)) {
    validateSqliteIndexSchema(
      db,
      migrationName,
      indexName,
      indexSchema,
      persistenceError
    );
  }
};

const validatePrePendingSignalsSchemaShape = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  validateSqliteSchemaShape(
    db,
    INITIAL_SCHEMA_MIGRATION_NAME,
    PRE_PENDING_SIGNALS_SCHEMA_TABLE_DEFINITIONS,
    INITIAL_SCHEMA_INDEX_DEFINITIONS,
    persistenceError
  );
};

const validateCurrentPackageSchemaShape = (
  db: Database.Database,
  migrationName: string,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  validateSqliteSchemaShape(
    db,
    migrationName,
    {
      ...INITIAL_SCHEMA_TABLE_DEFINITIONS,
      ...TARGETED_VALIDATION_TABLE_DEFINITIONS,
      ...OBSERVE_ANNOTATIONS_TABLE_DEFINITIONS,
    },
    {
      ...INITIAL_SCHEMA_INDEX_DEFINITIONS,
      ...TARGETED_VALIDATION_INDEX_DEFINITIONS,
      ...OBSERVE_ANNOTATIONS_INDEX_DEFINITIONS,
      ...RUN_LIVENESS_INDEX_DEFINITIONS,
      ...(migrationName === RUN_LIVENESS_MIGRATION_NAME
        ? {}
        : THREAD_ENUMERATION_INDEX_DEFINITIONS),
    },
    persistenceError
  );
};

const validateTargetedValidationSchemaShape = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  validateSqliteSchemaShape(
    db,
    TARGETED_VALIDATION_MIGRATION_NAME,
    TARGETED_VALIDATION_TABLE_DEFINITIONS,
    TARGETED_VALIDATION_INDEX_DEFINITIONS,
    persistenceError
  );
};

const validatePendingSignalsAndAnnotationsSchemaShape = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  validateSqliteSchemaShape(
    db,
    PENDING_SIGNALS_AND_ANNOTATIONS_MIGRATION_NAME,
    PRE_RUN_LIVENESS_SCHEMA_TABLE_DEFINITIONS,
    INITIAL_SCHEMA_INDEX_DEFINITIONS,
    persistenceError
  );
  validateTargetedValidationSchemaShape(db, persistenceError);
};

const validateObserveAnnotationsSchemaPresence = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  const existingTables = loadSqliteMasterNames(db, "table");

  for (const tableName of OBSERVE_ANNOTATIONS_REQUIRED_TABLES) {
    if (existingTables.has(tableName)) {
      continue;
    }

    throw persistenceError(
      "sqlite backend found an applied migration without its observe annotation schema table",
      "sqlite_backend_applied_migration_schema_missing",
      {
        migrationName: OBSERVE_ANNOTATIONS_MIGRATION_NAME,
        tableName,
      }
    );
  }
};

const validatePreRunLivenessSchemaShape = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  validateSqliteSchemaShape(
    db,
    OBSERVE_ANNOTATIONS_MIGRATION_NAME,
    {
      ...PRE_RUN_LIVENESS_SCHEMA_TABLE_DEFINITIONS,
      ...OBSERVE_ANNOTATIONS_TABLE_DEFINITIONS,
    },
    {
      ...INITIAL_SCHEMA_INDEX_DEFINITIONS,
      ...TARGETED_VALIDATION_INDEX_DEFINITIONS,
      ...OBSERVE_ANNOTATIONS_INDEX_DEFINITIONS,
    },
    persistenceError
  );
};

const validateRunLivenessSchemaPresence = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  const tableInfo = db
    .prepare<[], SqliteTableInfoPragmaRow>("PRAGMA table_info(runs)")
    .all();
  const columns = new Map(tableInfo.map((column) => [column.name, column]));

  for (const columnName of RUN_LIVENESS_RUN_COLUMN_NAMES) {
    const column = columns.get(columnName);

    if (column === undefined) {
      throw persistenceError(
        "sqlite backend found an applied migration without its run liveness schema columns",
        "sqlite_backend_applied_migration_schema_missing",
        {
          columnName,
          migrationName: RUN_LIVENESS_MIGRATION_NAME,
          tableName: "runs",
        }
      );
    }
  }

  for (const indexName of RUN_LIVENESS_REQUIRED_INDEXES) {
    if (loadSqliteMasterNames(db, "index").has(indexName)) {
      continue;
    }

    throw persistenceError(
      "sqlite backend found an applied migration without its run liveness schema index",
      "sqlite_backend_applied_migration_schema_missing",
      {
        indexName,
        migrationName: RUN_LIVENESS_MIGRATION_NAME,
      }
    );
  }
};

/**
 * Validates the database's migration posture against the checked-in
 * migration files: rejects applied migrations this package version does not
 * recognize, then — for each recognized applied migration — verifies the
 * tables, columns, foreign keys, and indexes it should have produced,
 * matching the expected shape for that migration generation (older ledgers
 * are checked against the pre-migration table definitions, not the newest).
 *
 * @throws {TuvrenPersistenceError} The injected persistence error with a `sqlite_backend_*` code on
 *   the first posture mismatch (e.g. `sqlite_backend_unknown_applied_migration`).
 */
export const validateMigrationState = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  const knownMigrationFiles = listMigrationFiles(
    resolveMigrationDirectory(persistenceError)
  );
  const appliedMigrationNames = loadAppliedMigrationNames(db);
  const appliedMigrations = new Set(appliedMigrationNames);
  const unknownAppliedMigrations = [...appliedMigrations].filter(
    (migrationName) => !knownMigrationFiles.includes(migrationName)
  );

  if (unknownAppliedMigrations.length > 0) {
    throw persistenceError(
      "sqlite backend found applied migrations that this package version does not recognize",
      "sqlite_backend_unknown_applied_migration",
      {
        knownMigrationFiles,
        unknownAppliedMigrations,
      }
    );
  }

  if (!appliedMigrations.has(INITIAL_SCHEMA_MIGRATION_NAME)) {
    return;
  }

  validateBaselineSchemaPresence(db, persistenceError);

  if (appliedMigrations.has(TARGETED_VALIDATION_MIGRATION_NAME)) {
    validateTargetedValidationSchemaPresence(db, persistenceError);
  }

  if (appliedMigrations.has(PENDING_SIGNALS_AND_ANNOTATIONS_MIGRATION_NAME)) {
    validatePendingSignalsAndAnnotationsSchemaPresence(db, persistenceError);
  }

  if (appliedMigrations.has(OBSERVE_ANNOTATIONS_MIGRATION_NAME)) {
    validateObserveAnnotationsSchemaPresence(db, persistenceError);
  }

  if (appliedMigrations.has(RUN_LIVENESS_MIGRATION_NAME)) {
    validateRunLivenessSchemaPresence(db, persistenceError);
  }

  if (appliedMigrations.has(SCOPE_LIFECYCLE_MIGRATION_NAME)) {
    validateSqliteTableSchema(
      db,
      SCOPE_LIFECYCLE_MIGRATION_NAME,
      "scope_lifecycle",
      {
        columns: [
          {
            name: "singleton",
            type: "INTEGER",
            primaryKeyOrder: 1,
            notNull: false,
          },
          { name: "state", type: "TEXT", primaryKeyOrder: 0, notNull: true },
        ],
        foreignKeys: [],
      },
      persistenceError
    );
  }

  const latestAppliedMigrationName = appliedMigrationNames.at(-1);
  if (latestAppliedMigrationName === INITIAL_SCHEMA_MIGRATION_NAME) {
    validatePrePendingSignalsSchemaShape(db, persistenceError);
    return;
  }

  if (latestAppliedMigrationName === TARGETED_VALIDATION_MIGRATION_NAME) {
    validatePrePendingSignalsSchemaShape(db, persistenceError);
    validateTargetedValidationSchemaShape(db, persistenceError);
    return;
  }

  if (
    latestAppliedMigrationName ===
    PENDING_SIGNALS_AND_ANNOTATIONS_MIGRATION_NAME
  ) {
    validatePendingSignalsAndAnnotationsSchemaShape(db, persistenceError);
    return;
  }

  if (latestAppliedMigrationName === OBSERVE_ANNOTATIONS_MIGRATION_NAME) {
    validatePreRunLivenessSchemaShape(db, persistenceError);
    return;
  }

  if (
    latestAppliedMigrationName === RUN_LIVENESS_MIGRATION_NAME ||
    latestAppliedMigrationName === THREAD_ENUMERATION_MIGRATION_NAME ||
    latestAppliedMigrationName === SCOPE_LIFECYCLE_MIGRATION_NAME
  ) {
    validateCurrentPackageSchemaShape(
      db,
      latestAppliedMigrationName,
      persistenceError
    );
  }
};

// Unused; retained only as documented dead code pending removal (superseded
// by validatePreRunLivenessSchemaShape, which this function just forwards
// to).
const _validateObserveAnnotationsSchemaShape = (
  db: Database.Database,
  persistenceError: SqlitePersistenceErrorFactory
): void => {
  validatePreRunLivenessSchemaShape(db, persistenceError);
};
