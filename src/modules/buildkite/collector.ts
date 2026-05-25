import { readEnvFile } from '../../env.js';
import { log } from '../../log.js';
import { getMonitorDb } from './schema.js';
import { categorize } from './categorizer.js';

const BUILDKITE_API = 'https://api.buildkite.com/v2';
// Incremental runs: catch anything missed during downtime.
const INCREMENTAL_LOOKBACK_HOURS = 48;
// First-time collection for a pipeline: backfill 30 days of history.
const INITIAL_LOOKBACK_DAYS = 30;

function getToken(): string {
  const env = readEnvFile(['BUILDKITE_API_TOKEN']);
  const token = process.env.BUILDKITE_API_TOKEN ?? env.BUILDKITE_API_TOKEN;
  if (!token) throw new Error('BUILDKITE_API_TOKEN not set in .env');
  return token;
}

function getOrg(): string {
  const env = readEnvFile(['BUILDKITE_ORG']);
  return process.env.BUILDKITE_ORG ?? env.BUILDKITE_ORG ?? 'ddev';
}

async function bkFetch(path: string, token: string): Promise<unknown> {
  const res = await fetch(`${BUILDKITE_API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Buildkite API ${res.status}: ${path}`);
  return res.json();
}

interface BkPipeline {
  slug: string;
  name: string;
}

interface BkJob {
  id: string;
  name: string | null;
  state: string;
  exit_status: number | null;
  command: string | null;
  started_at: string | null;
  finished_at: string | null;
}

interface BkBuild {
  id: string;
  number: number;
  state: string;
  branch: string;
  message: string;
  started_at: string | null;
  finished_at: string | null;
  jobs: BkJob[];
}

// Strip ANSI escape codes and Buildkite's own timing sequences, returning
// clean plain text. Buildkite embeds `\x1b_bk;t=...\x07` (APC sequences)
// before each line for timing metadata.
function stripAnsi(raw: string): string {
  return raw
    .replace(/\x1b_bk;[^\x07]*\x07/g, '') // Buildkite APC timing sequences
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '') // CSI sequences (colors, cursor moves)
    .replace(/\x1b[()][AB012]/g, '') // charset designations
    .replace(/\r/g, '') // carriage returns
    .replace(/\x1b\[\d+[ABCD]/g, '') // cursor movement
    .replace(/\x1b\[2K/g, ''); // erase line
}

// Lines that indicate the cleanup() EXIT trap has fired in test.sh.
const CLEANUP_SENTINELS = [
  /stopping orbstack/i,
  /stopping colima/i,
  /stopping docker desktop/i,
  /stopping lima/i,
  /stopping rancher desktop/i,
  /nohup orb stop/i,
  /colima stop.*-f/i,
  /limactl stop.*-f/i,
];

// Lines that mark a high-value failure signal.
const SIGNAL_PATTERNS = [
  /--- FAIL:/i,
  /^\+\+\+ FAIL/m,
  /^FAIL\s+github\.com/m,
  /panic:/i,
  /fatal error:/i,
  /waiting for docker provider/i,
  /^waiting:\s/im,
  /timed?\s*out/i,
  /exit status \d+/i,
  /make:\s+\*\*\*/i,
  /assertion failed/i,
  /CLEANUP REQUIRED/i,
  /did not find command installed/i,
  /disk usage is \d+%.*not usable/i,
  /no space left on device/i,
];

// Git clone/fetch progress lines are very long and carry zero failure signal.
// Stripping them lets meaningful lines fit into the snippet window.
const GIT_PROGRESS_RE =
  /(?:Receiving objects|Resolving deltas|Counting objects|Compressing objects|Unpacking objects):\s+\d+%/;

// Find the last line index matching a cleanup sentinel. The EXIT trap cleanup
// is always near the end of the log; searching backwards avoids hitting the
// initial cleanup() call that test.sh makes before starting the docker provider.
function findLastCleanupLine(lines: string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (CLEANUP_SENTINELS.some((p) => p.test(lines[i]))) return i;
  }
  return null;
}

// Choose the most informative 80-line window from a (already-filtered) log.
// Strategy: use the last high-signal line as anchor; for exit:124 with no
// other signals, use the pre-cleanup window to expose the timeout area.
function selectSnippetLines(lines: string[], exitStatus: number | null): string[] {
  const WINDOW = 80;

  // Find the last signal line — most builds will have at least one.
  let anchor = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (SIGNAL_PATTERNS.some((p) => p.test(lines[i]))) {
      anchor = i;
      break;
    }
  }

  if (anchor !== -1) {
    const start = Math.max(0, anchor - 60);
    const end = Math.min(lines.length, anchor + 20);
    return lines.slice(start, end);
  }

  // No signal line found. For exit:124 (timeout), the useful info is just
  // before the EXIT trap cleanup fires. Scan backwards to find the last
  // cleanup sentinel and return a window ending there.
  if (exitStatus === 124) {
    const lastCleanup = findLastCleanupLine(lines);
    if (lastCleanup !== null && lastCleanup > WINDOW / 2) {
      return lines.slice(Math.max(0, lastCleanup - WINDOW), lastCleanup + 8);
    }
  }

  return lines.slice(-WINDOW);
}

export async function fetchLogSnippetPublic(
  org: string,
  token: string,
  pipelineSlug: string,
  buildNumber: number,
  jobId: string,
  exitStatus?: number | null,
): Promise<string | null> {
  return fetchLogSnippet(org, token, pipelineSlug, buildNumber, jobId, exitStatus ?? null);
}

async function fetchLogSnippet(
  org: string,
  token: string,
  pipelineSlug: string,
  buildNumber: number,
  jobId: string,
  exitStatus: number | null = null,
): Promise<string | null> {
  try {
    const res = await fetch(
      `${BUILDKITE_API}/organizations/${org}/pipelines/${pipelineSlug}/builds/${buildNumber}/jobs/${jobId}/log`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { content?: string };
    if (!data.content) return null;
    const clean = stripAnsi(data.content);
    const lines = clean.split('\n').filter((l) => l.trim() !== '' && !GIT_PROGRESS_RE.test(l));
    const selected = selectSnippetLines(lines, exitStatus).join('\n');
    return selected.length > 8000 ? selected.slice(-8000) : selected;
  } catch {
    return null;
  }
}

function durationSecs(started: string | null, finished: string | null): number | null {
  if (!started || !finished) return null;
  return Math.round((new Date(finished).getTime() - new Date(started).getTime()) / 1000);
}

async function collectPipeline(
  org: string,
  token: string,
  pipeline: BkPipeline,
): Promise<{ builds: number; skipped: boolean }> {
  const db = getMonitorDb();
  const now = new Date().toISOString();

  // Upsert pipeline record.
  db.prepare(
    `
    INSERT INTO pipelines(slug, name, first_seen)
    VALUES(?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET name = excluded.name
  `,
  ).run(pipeline.slug, pipeline.name, now);

  const isFirstRun =
    (db.prepare('SELECT 1 FROM collection_state WHERE pipeline_slug = ?').get(pipeline.slug) as undefined) ===
    undefined;
  const lookbackMs = isFirstRun ? INITIAL_LOOKBACK_DAYS * 86400 * 1000 : INCREMENTAL_LOOKBACK_HOURS * 3600 * 1000;
  const cutoff = new Date(Date.now() - lookbackMs).toISOString();

  const insertBuild = db.prepare(`
    INSERT OR IGNORE INTO builds
      (id, pipeline_slug, number, state, branch, commit_message,
       started_at, finished_at, duration_secs, collected_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertJob = db.prepare(`
    INSERT OR IGNORE INTO jobs
      (id, build_id, name, state, exit_status, command, started_at, finished_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateJobSnippet = db.prepare(`UPDATE jobs SET log_snippet = ? WHERE id = ? AND log_snippet IS NULL`);
  const upsertState = db.prepare(`
    INSERT INTO collection_state(pipeline_slug, last_collected_at, last_build_number)
    VALUES(?, ?, ?)
    ON CONFLICT(pipeline_slug) DO UPDATE SET
      last_collected_at = excluded.last_collected_at,
      last_build_number = excluded.last_build_number
  `);

  let page = 1;
  let totalInserted = 0;
  // Accumulate failed jobs needing log snippets.
  const pendingLogs: { jobId: string; buildNumber: number; exitStatus: number | null }[] = [];

  while (true) {
    const builds = (await bkFetch(
      `/organizations/${org}/pipelines/${pipeline.slug}/builds?per_page=25&page=${page}&include_retried_jobs=false`,
      token,
    )) as BkBuild[];

    if (!builds.length) break;

    const tx = db.transaction(() => {
      for (const build of builds) {
        // Stop paging once builds are older than our lookback window.
        const buildTime = build.finished_at ?? build.started_at;
        if (buildTime && buildTime < cutoff) return 'done';

        const inserted = insertBuild.run(
          build.id,
          pipeline.slug,
          build.number,
          build.state,
          build.branch,
          build.message,
          build.started_at,
          build.finished_at,
          durationSecs(build.started_at, build.finished_at),
          now,
        );

        if (inserted.changes > 0) {
          totalInserted++;
          for (const job of build.jobs ?? []) {
            const jobInserted = insertJob.run(
              job.id,
              build.id,
              job.name,
              job.state,
              job.exit_status,
              job.command,
              job.started_at,
              job.finished_at,
            );
            if (jobInserted.changes > 0 && job.state === 'failed') {
              pendingLogs.push({ jobId: job.id, buildNumber: build.number, exitStatus: job.exit_status });
            }
          }
        }
      }
      return 'continue';
    });

    const result = tx();
    if (result === 'done') break;
    page++;
    // Safety cap: 250 builds per pipeline per incremental run, 1500 for initial backfill.
    if (page > (isFirstRun ? 60 : 10)) break;
  }

  // Fetch log snippets for newly-collected failed jobs. Cap at 20 per run to
  // avoid hammering the API; remainder will be backfilled on the next pass.
  const updateCategory = db.prepare(`UPDATE jobs SET failure_category = ?, failure_detail = ? WHERE id = ?`);

  const logsToFetch = pendingLogs.slice(0, 20);
  for (const { jobId, buildNumber, exitStatus } of logsToFetch) {
    const snippet = await fetchLogSnippet(org, token, pipeline.slug, buildNumber, jobId, exitStatus);
    if (snippet) {
      updateJobSnippet.run(snippet, jobId);
      const { category, detail } = categorize(snippet, exitStatus);
      updateCategory.run(category, detail, jobId);
    }
  }

  // Backfill categories for jobs that have snippets but no category yet.
  const uncategorized = db
    .prepare(
      `SELECT j.id, j.exit_status, j.log_snippet FROM jobs j
       JOIN builds b ON b.id = j.build_id
       WHERE b.pipeline_slug = ? AND j.state = 'failed'
         AND j.log_snippet IS NOT NULL AND j.failure_category IS NULL
       LIMIT 50`,
    )
    .all(pipeline.slug) as { id: string; exit_status: number | null; log_snippet: string }[];
  for (const row of uncategorized) {
    const { category, detail } = categorize(row.log_snippet, row.exit_status);
    updateCategory.run(category, detail, row.id);
  }

  upsertState.run(pipeline.slug, now, null);
  return { builds: totalInserted, skipped: false };
}

export async function runCollection(): Promise<void> {
  const token = getToken();
  const org = getOrg();

  log.info('[buildkite] Collection run starting', { org });

  const pipelines = (await bkFetch(`/organizations/${org}/pipelines?per_page=100`, token)) as BkPipeline[];

  let total = 0;
  for (const pipeline of pipelines) {
    try {
      const { builds } = await collectPipeline(org, token, pipeline);
      total += builds;
    } catch (err) {
      log.warn('[buildkite] Failed to collect pipeline', { slug: pipeline.slug, err });
    }
  }

  log.info('[buildkite] Collection run complete', { pipelines: pipelines.length, newBuilds: total });
}
