import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as Y from 'yjs';
import { trackPageComponents } from './components.ts';
import { extractText } from './text.ts';
import type { FileType } from '../shared/types.ts';

export type DB = DatabaseSync;

// Each entry upgrades the schema by one version (tracked with PRAGMA user_version).
export const MIGRATIONS: (string | ((db: DB) => void))[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    color TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE files (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('doc', 'code', 'workspace', 'page', 'component')),
    title TEXT NOT NULL,
    icon TEXT,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT REFERENCES files(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES files(id) ON DELETE CASCADE,
    position REAL NOT NULL DEFAULT 0,
    language TEXT,
    component_type TEXT,
    link_access TEXT NOT NULL DEFAULT 'none' CHECK (link_access IN ('none', 'view', 'comment', 'edit')),
    text_content TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    trashed_at INTEGER
  );
  CREATE INDEX files_owner ON files(owner_id);
  CREATE INDEX files_workspace ON files(workspace_id);
  CREATE INDEX files_parent ON files(parent_id);

  CREATE TABLE file_members (
    file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (file_id, user_id)
  );
  CREATE INDEX file_members_user ON file_members(user_id);

  -- Files a user has opened (drives "Recent" and "Shared with me" for link-shared files).
  CREATE TABLE file_visits (
    file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    visited_at INTEGER NOT NULL,
    PRIMARY KEY (file_id, user_id)
  );
  CREATE INDEX file_visits_user ON file_visits(user_id, visited_at);

  CREATE TABLE stars (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, file_id)
  );

  -- Persisted Yjs state, keyed by collaboration document name.
  CREATE TABLE ydocs (
    name TEXT PRIMARY KEY,
    file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    state BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX ydocs_file ON ydocs(file_id);

  CREATE TABLE versions (
    id TEXT PRIMARY KEY,
    file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    name TEXT,
    auto INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    state BLOB NOT NULL
  );
  CREATE INDEX versions_file ON versions(file_id, created_at);

  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE users ADD COLUMN email TEXT COLLATE NOCASE;
  ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN disabled_at INTEGER;
  CREATE INDEX users_email ON users(email);

  -- Single-use links for choosing a new password. Only a hash of each link's token is kept.
  CREATE TABLE password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX password_resets_user ON password_resets(user_id);
  `,
  (db) => {
    db.exec(`
      -- Which Loop components each page shows, as of the last time the page was saved.
      CREATE TABLE page_components (
        page_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        component_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        PRIMARY KEY (page_id, component_id)
      );
      CREATE INDEX page_components_component ON page_components(component_id);

      -- The content of a page's components when a version of the page was saved.
      CREATE TABLE version_components (
        version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
        component_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        state BLOB NOT NULL,
        PRIMARY KEY (version_id, component_id)
      );
      CREATE INDEX version_components_component ON version_components(component_id);
    `);
    const rows = db
      .prepare(`SELECT f.id, f.type FROM files f JOIN ydocs y ON y.name = f.id WHERE f.type IN ('page', 'component')`)
      .all() as { id: string; type: FileType }[];
    const readState = db.prepare('SELECT state FROM ydocs WHERE name = ?');
    for (const row of rows) {
      const found = readState.get(row.id) as { state: Uint8Array } | undefined;
      if (!found) continue;
      const doc = new Y.Doc();
      try {
        try {
          Y.applyUpdate(doc, found.state);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`Skipping corrupt Yjs state for ${row.type} ${row.id}: ${message}`);
          continue;
        }
        if (row.type === 'page') trackPageComponents(db, row.id, doc);
        else db.prepare('UPDATE files SET text_content = ? WHERE id = ?').run(extractText(doc, row.type), row.id);
      } finally {
        doc.destroy();
      }
    }
  },
];

export function openDatabase(dataDir: string): DB {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'titodocs.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);
  migrate(db);
  return db;
}

function migrate(db: DB): void {
  const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let version = current; version < MIGRATIONS.length; version++) {
    transaction(db, () => {
      const migration = MIGRATIONS[version];
      if (typeof migration === 'string') db.exec(migration);
      else migration(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
  }
}

/** Runs `fn` inside a transaction (nested calls join the outer transaction). */
export function transaction<T>(db: DB, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
