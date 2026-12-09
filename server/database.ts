import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const jobColumns = {
  base_version_id: "TEXT REFERENCES game_versions (id)",
  feedback: "TEXT CHECK ((base_version_id IS NULL AND feedback IS NULL) OR (base_version_id IS NOT NULL AND feedback IS NOT NULL AND length(trim(feedback)) BETWEEN 1 AND 4000))",
  plan_json: "TEXT CHECK (plan_json IS NULL OR (json_valid(plan_json) AND json_type(plan_json) = 'object'))",
  specialists_json: "TEXT CHECK (specialists_json IS NULL OR (json_valid(specialists_json) AND json_type(specialists_json) = 'object'))",
  coding_calls: 'INTEGER NOT NULL DEFAULT 0 CHECK (coding_calls >= 0)',
  automatic_retries: 'INTEGER NOT NULL DEFAULT 0 CHECK (automatic_retries IN (0, 1))',
  manually_resumed: 'INTEGER NOT NULL DEFAULT 0 CHECK (manually_resumed IN (0, 1))',
  manually_resumed_at: 'TEXT',
  retryable: 'INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1))',
};

const schema = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id),
    expires_at TEXT NOT NULL,
    revoked_at TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);

  CREATE TABLE IF NOT EXISTS oauth_accounts (
    user_id TEXT NOT NULL REFERENCES users (id),
    provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    verified_email TEXT NOT NULL,
    PRIMARY KEY (provider, provider_user_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS games (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users (id),
    published_version_id TEXT,
    published_at TEXT,
    unpublished_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (id, owner_id),
    FOREIGN KEY (published_version_id, id) REFERENCES game_versions (id, game_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS games_by_owner ON games (owner_id, created_at);
  CREATE INDEX IF NOT EXISTS games_by_publication ON games (published_at DESC)
    WHERE published_version_id IS NOT NULL AND unpublished_at IS NULL;

  CREATE TABLE IF NOT EXISTS game_versions (
    id TEXT PRIMARY KEY,
    game_id TEXT NOT NULL REFERENCES games (id),
    job_id TEXT UNIQUE,
    object_prefix TEXT NOT NULL UNIQUE,
    manifest_key TEXT NOT NULL,
    manifest_sha256 TEXT NOT NULL,
    protocol_version INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    cover_key TEXT NOT NULL,
    tags_json TEXT NOT NULL CHECK (json_valid(tags_json) AND json_type(tags_json) = 'array'),
    instructions TEXT NOT NULL,
    validated_at TEXT NOT NULL,
    remix_allowed INTEGER NOT NULL DEFAULT 0 CHECK (remix_allowed IN (0, 1)),
    storage_bytes INTEGER CHECK (storage_bytes >= 0),
    UNIQUE (id, game_id),
    FOREIGN KEY (job_id, game_id) REFERENCES generation_jobs (id, game_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS game_versions_by_game ON game_versions (game_id, validated_at DESC);

  CREATE TABLE IF NOT EXISTS publication_reviews (
    id INTEGER PRIMARY KEY,
    version_id TEXT NOT NULL UNIQUE,
    game_id TEXT NOT NULL,
    manifest_sha256 TEXT NOT NULL,
    files_json TEXT NOT NULL CHECK (json_valid(files_json) AND json_type(files_json) = 'array'),
    status TEXT NOT NULL CHECK (status IN ('pending_review', 'approved', 'rejected')),
    reason TEXT NOT NULL,
    allow_remix INTEGER NOT NULL CHECK (allow_remix IN (0, 1)),
    auto_deadline INTEGER,
    reviewer_id TEXT REFERENCES users (id),
    submitted_at TEXT NOT NULL,
    reviewed_at TEXT,
    FOREIGN KEY (version_id, game_id) REFERENCES game_versions (id, game_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS publication_reviews_by_game ON publication_reviews (game_id, status, id);
  CREATE INDEX IF NOT EXISTS publication_reviews_queue ON publication_reviews (status, id);

  CREATE TABLE IF NOT EXISTS game_remixes (
    game_id TEXT PRIMARY KEY REFERENCES games (id) ON DELETE CASCADE,
    initial_version_id TEXT NOT NULL,
    source_game_id TEXT NOT NULL,
    source_version_id TEXT NOT NULL,
    source_title TEXT NOT NULL,
    source_author TEXT NOT NULL,
    FOREIGN KEY (initial_version_id, game_id) REFERENCES game_versions (id, game_id),
    FOREIGN KEY (source_version_id, source_game_id) REFERENCES game_versions (id, game_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS game_likes (
    game_id TEXT NOT NULL REFERENCES games (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    PRIMARY KEY (game_id, user_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS game_favorites (
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    game_id TEXT NOT NULL REFERENCES games (id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, game_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS game_play_attempts (
    attempt_id TEXT PRIMARY KEY,
    game_id TEXT NOT NULL REFERENCES games (id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS game_play_attempts_by_game ON game_play_attempts (game_id);

  CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users (id),
    name TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    mime TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS assets_by_owner ON assets (owner_id);

  CREATE TABLE IF NOT EXISTS videos (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users (id),
    name TEXT NOT NULL,
    mime TEXT NOT NULL CHECK (mime IN ('video/mp4', 'video/webm', 'video/quicktime')),
    duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 1 AND 30000),
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    frames_json TEXT NOT NULL CHECK (json_valid(frames_json) AND json_type(frames_json) = 'array'
      AND json_array_length(frames_json) BETWEEN 1 AND 6),
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS videos_by_owner ON videos (owner_id);

  CREATE TABLE IF NOT EXISTS reference_files (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users (id),
    name TEXT NOT NULL,
    format TEXT NOT NULL CHECK (format IN ('txt', 'md', 'json', 'csv')),
    size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 16384),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reference_files_by_owner ON reference_files (owner_id);

  CREATE TABLE IF NOT EXISTS generation_jobs (
    id TEXT PRIMARY KEY,
    game_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users (id),
    prompt TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('live', 'offline')),
    protocol_version INTEGER NOT NULL DEFAULT 1 CHECK (protocol_version IN (1, 2)),
    video_id TEXT REFERENCES videos (id),
    file_id TEXT REFERENCES reference_files (id),
    base_version_id TEXT REFERENCES game_versions (id),
    feedback TEXT CHECK ((base_version_id IS NULL AND feedback IS NULL) OR (base_version_id IS NOT NULL AND feedback IS NOT NULL AND length(trim(feedback)) BETWEEN 1 AND 4000)),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
    step TEXT NOT NULL DEFAULT 'queued',
    attempt INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER,
    request_id TEXT,
    error TEXT,
    version_id TEXT,
    plan_json TEXT CHECK (plan_json IS NULL OR (json_valid(plan_json) AND json_type(plan_json) = 'object')),
    specialists_json TEXT CHECK (specialists_json IS NULL OR (json_valid(specialists_json) AND json_type(specialists_json) = 'object')),
    coding_calls INTEGER NOT NULL DEFAULT 0 CHECK (coding_calls >= 0),
    automatic_retries INTEGER NOT NULL DEFAULT 0 CHECK (automatic_retries IN (0, 1)),
    manually_resumed INTEGER NOT NULL DEFAULT 0 CHECK (manually_resumed IN (0, 1)),
    manually_resumed_at TEXT,
    retryable INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (id, game_id),
    UNIQUE (owner_id, request_id),
    FOREIGN KEY (game_id, owner_id) REFERENCES games (id, owner_id),
    FOREIGN KEY (version_id, game_id) REFERENCES game_versions (id, game_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS jobs_by_state ON generation_jobs (status, lease_until, created_at);
  CREATE INDEX IF NOT EXISTS jobs_by_owner_state ON generation_jobs (owner_id, status);
  CREATE INDEX IF NOT EXISTS jobs_by_game ON generation_jobs (game_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS job_assets (
    job_id TEXT NOT NULL REFERENCES generation_jobs (id),
    asset_id TEXT NOT NULL REFERENCES assets (id),
    position INTEGER NOT NULL DEFAULT 0,
    purpose TEXT,
    PRIMARY KEY (job_id, asset_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS agent_steps (
    job_id TEXT NOT NULL REFERENCES generation_jobs (id),
    attempt INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    role TEXT NOT NULL,
    step TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    duration_ms INTEGER,
    created_at TEXT NOT NULL,
    PRIMARY KEY (job_id, attempt, sequence)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS model_attempts (
    id INTEGER PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES generation_jobs (id),
    job_attempt INTEGER NOT NULL CHECK (job_attempt > 0),
    role TEXT NOT NULL,
    step TEXT NOT NULL,
    requested_model TEXT NOT NULL,
    model TEXT NOT NULL,
    wire_api TEXT NOT NULL CHECK (wire_api IN ('responses', 'chat_completions')),
    input_tokens INTEGER CHECK (input_tokens >= 0),
    output_tokens INTEGER CHECK (output_tokens >= 0),
    cached_input_tokens INTEGER CHECK (cached_input_tokens BETWEEN 0 AND input_tokens),
    estimated_cost_usd REAL CHECK (estimated_cost_usd >= 0),
    created_at TEXT NOT NULL,
    CHECK ((input_tokens IS NULL AND output_tokens IS NULL AND cached_input_tokens IS NULL AND estimated_cost_usd IS NULL)
      OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cached_input_tokens IS NOT NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS model_attempts_by_job ON model_attempts (job_id);

`;

export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'app.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    withTransaction(db, () => {
      db.exec(schema);
      const versionColumns = db.prepare('PRAGMA table_info(game_versions)').all();
      if (!versionColumns.some(column => column.name === 'remix_allowed')) {
        db.exec('ALTER TABLE game_versions ADD COLUMN remix_allowed INTEGER NOT NULL DEFAULT 0 CHECK (remix_allowed IN (0, 1))');
      }
      if (!versionColumns.some(column => column.name === 'storage_bytes')) {
        db.exec('ALTER TABLE game_versions ADD COLUMN storage_bytes INTEGER CHECK (storage_bytes >= 0)');
      }
      const columns = db.prepare("PRAGMA table_info(generation_jobs)").all();
      if (!columns.some(column => column.name === "protocol_version")) {
        db.exec("ALTER TABLE generation_jobs ADD COLUMN protocol_version INTEGER NOT NULL DEFAULT 1 CHECK (protocol_version IN (1, 2))");
      }
      if (!columns.some(column => column.name === "video_id")) {
        db.exec("ALTER TABLE generation_jobs ADD COLUMN video_id TEXT REFERENCES videos (id)");
      }
      if (!columns.some(column => column.name === "file_id")) {
        db.exec("ALTER TABLE generation_jobs ADD COLUMN file_id TEXT REFERENCES reference_files (id)");
      }
      for (const [name, definition] of Object.entries(jobColumns)) {
        if (!columns.some(column => column.name === name)) {
          db.exec(`ALTER TABLE generation_jobs ADD COLUMN ${name} ${definition}`);
        }
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function withTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
