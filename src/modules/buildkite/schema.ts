import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../config.js';

const DB_PATH = path.join(DATA_DIR, 'ddev-monitor.db');

let _db: Database.Database | null = null;

export function getMonitorDb(): Database.Database {
  if (!_db) throw new Error('Monitor DB not initialized. Call initMonitorDb() first.');
  return _db;
}

export function initMonitorDb(): Database.Database {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  _db = new Database(DB_PATH);
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  // Add columns to existing DBs that predate these fields.
  try {
    _db.exec(`ALTER TABLE jobs ADD COLUMN log_snippet TEXT`);
  } catch {
    /* already exists */
  }
  try {
    _db.exec(`ALTER TABLE jobs ADD COLUMN failure_category TEXT`);
  } catch {
    /* already exists */
  }
  try {
    _db.exec(`ALTER TABLE jobs ADD COLUMN failure_detail TEXT`);
  } catch {
    /* already exists */
  }

  _db.exec(`
    CREATE TABLE IF NOT EXISTS pipelines (
      slug       TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      first_seen TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS builds (
      id             TEXT PRIMARY KEY,
      pipeline_slug  TEXT NOT NULL REFERENCES pipelines(slug),
      number         INTEGER NOT NULL,
      state          TEXT NOT NULL,
      branch         TEXT,
      commit_message TEXT,
      started_at     TEXT,
      finished_at    TEXT,
      duration_secs  INTEGER,
      collected_at   TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS builds_pipeline_state ON builds(pipeline_slug, state);
    CREATE INDEX IF NOT EXISTS builds_finished ON builds(finished_at);

    CREATE TABLE IF NOT EXISTS jobs (
      id          TEXT PRIMARY KEY,
      build_id    TEXT NOT NULL REFERENCES builds(id),
      name        TEXT,
      state       TEXT NOT NULL,
      exit_status INTEGER,
      command     TEXT,
      started_at  TEXT,
      finished_at TEXT,
      log_snippet TEXT
    );

    CREATE INDEX IF NOT EXISTS jobs_build ON jobs(build_id);

    CREATE TABLE IF NOT EXISTS collection_state (
      pipeline_slug     TEXT PRIMARY KEY,
      last_collected_at TEXT NOT NULL,
      last_build_number INTEGER
    );
  `);
  return _db;
}

export function closeMonitorDb(): void {
  _db?.close();
  _db = null;
}
