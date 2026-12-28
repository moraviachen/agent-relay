import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transaction, type Db } from './database.js';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const defaultDir = fileURLToPath(new URL('../../migrations/', import.meta.url));

/** Reads `NNN_name.sql` files, in order. */
export function loadMigrations(dir = defaultDir): Migration[] {
  const migrations = readdirSync(dir)
    .filter((file) => /^\d{3}_[\w-]+\.sql$/.test(file))
    .sort()
    .map((file) => ({
      version: Number(file.slice(0, 3)),
      name: file.slice(4, -4),
      sql: readFileSync(join(dir, file), 'utf8'),
    }));
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(`Migrations must be numbered 001, 002, … without gaps; found ${migration.version} at position ${index + 1}`);
    }
  });
  return migrations;
}

/**
 * Applies every migration not yet recorded in `schema_migrations`, each in its
 * own transaction. Refuses to run against a database newer than this code.
 * Returns the versions applied.
 */
export function migrate(db: Db, migrations: Migration[] = loadMigrations(), now = Date.now): number[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version     INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    applied_at  INTEGER NOT NULL
  )`);
  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((row) => row.version),
  );
  const newest = Math.max(0, ...applied);
  if (newest > migrations.length) {
    throw new Error(`Database is at schema version ${newest} but this code only knows ${migrations.length}. Update the relay.`);
  }
  const done: number[] = [];
  // Foreign keys are off while migrating (SQLite's recipe for rebuilding a
  // table: otherwise dropping the old table would cascade into its children),
  // then checked once at the end.
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      transaction(db, () => {
        db.exec(migration.sql);
        db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
          migration.version,
          migration.name,
          now(),
        );
      });
      done.push(migration.version);
    }
    const broken = db.prepare('PRAGMA foreign_key_check').all();
    if (broken.length) throw new Error(`Migration left ${broken.length} broken foreign key reference(s)`);
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  return done;
}
