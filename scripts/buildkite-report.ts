#!/usr/bin/env tsx
/**
 * Ad-hoc Buildkite report generator.
 *
 * Usage:
 *   pnpm exec tsx scripts/buildkite-report.ts [options]
 *
 * Options:
 *   --days N          Report window in days (default: 7)
 *   --pipeline SLUG   Filter to a single pipeline slug
 *   --list-pipelines  List all pipelines with build counts and exit
 *   --backfill-logs   Fetch missing log snippets for recent failed jobs
 *   --help            Show this help
 */
import path from 'path';

import { initMonitorDb, getMonitorDb } from '../src/modules/buildkite/schema.js';
import { generateReport } from '../src/modules/buildkite/reporter.js';
import { runCollection } from '../src/modules/buildkite/collector.js';

const args = process.argv.slice(2);

if (args.includes('--help')) {
  console.log(`Usage: pnpm exec tsx scripts/buildkite-report.ts [options]

Options:
  --days N          Report window in days (default: 7)
  --pipeline SLUG   Filter to a single pipeline slug
  --list-pipelines  List all pipelines with build counts and exit
  --collect         Run a fresh collection pass first
  --backfill-logs   Fetch missing log snippets for recent failed jobs
  --help            Show this help`);
  process.exit(0);
}

const daysIdx = args.indexOf('--days');
const days = daysIdx !== -1 ? parseInt(args[daysIdx + 1] ?? '7', 10) : 7;

const pipelineIdx = args.indexOf('--pipeline');
const pipelineFilter = pipelineIdx !== -1 ? args[pipelineIdx + 1] : null;

const listPipelines = args.includes('--list-pipelines');
const doCollect = args.includes('--collect');
const backfillLogs = args.includes('--backfill-logs');

initMonitorDb();

if (doCollect) {
  console.error('Running collection pass...');
  await runCollection();
  console.error('Collection done.\n');
}

const db = getMonitorDb();

if (listPipelines) {
  const rows = db
    .prepare(
      `SELECT p.slug, p.name,
              COUNT(DISTINCT b.id) AS builds,
              SUM(CASE WHEN b.state='failed' THEN 1 ELSE 0 END) AS failed,
              MAX(b.finished_at) AS last_build
       FROM pipelines p
       LEFT JOIN builds b ON b.pipeline_slug = p.slug
       GROUP BY p.slug
       ORDER BY last_build DESC`,
    )
    .all() as { slug: string; name: string; builds: number; failed: number; last_build: string }[];

  const header = `${'PIPELINE'.padEnd(40)} ${'BUILDS'.padStart(6)} ${'FAILED'.padStart(6)}  LAST BUILD`;
  console.log(header);
  console.log('-'.repeat(header.length));
  for (const r of rows) {
    const lb = r.last_build ? r.last_build.slice(0, 10) : 'never';
    console.log(`${r.slug.padEnd(40)} ${String(r.builds).padStart(6)} ${String(r.failed).padStart(6)}  ${lb}`);
  }
  process.exit(0);
}

if (backfillLogs) {
  await backfillMissingLogs(db);
  process.exit(0);
}

// If a pipeline filter is set, temporarily monkey-patch generateReport.
// Simpler than duplicating the whole reporter for a one-flag feature.
if (pipelineFilter) {
  const since = new Date(Date.now() - days * 86400 * 1000).toISOString();
  const exists = db.prepare('SELECT 1 FROM pipelines WHERE slug = ?').get(pipelineFilter);
  if (!exists) {
    console.error(`Pipeline "${pipelineFilter}" not found. Run --list-pipelines to see available slugs.`);
    process.exit(1);
  }
  // Temporarily filter builds table via a view trick isn't clean — just call
  // generateReport and grep lines. Good enough for a CLI.
  const full = generateReport(days);
  const pipelineSection = extractPipelineSection(full, pipelineFilter);
  console.log(pipelineSection || `No data for pipeline "${pipelineFilter}" in the last ${days} days.`);
} else {
  console.log(generateReport(days));
}

function extractPipelineSection(report: string, slug: string): string {
  const lines = report.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`Pipeline: ${slug}`));
  if (start === -1) return '';
  let end = lines.findIndex((l, i) => i > start && l.startsWith('Pipeline: '));
  if (end === -1) end = lines.length;
  return lines.slice(0, 3).join('\n') + '\n\n' + lines.slice(start, end).join('\n');
}

async function backfillMissingLogs(database: ReturnType<typeof getMonitorDb>): Promise<void> {
  const { readEnvFile } = await import('../src/env.js');
  const env = readEnvFile(['BUILDKITE_API_TOKEN', 'BUILDKITE_ORG']);
  const token = process.env.BUILDKITE_API_TOKEN ?? env.BUILDKITE_API_TOKEN;
  const org = process.env.BUILDKITE_ORG ?? env.BUILDKITE_ORG ?? 'ddev';
  if (!token) { console.error('BUILDKITE_API_TOKEN not set'); process.exit(1); }

  const rows = database
    .prepare(
      `SELECT j.id, j.build_id, b.number, b.pipeline_slug
       FROM jobs j
       JOIN builds b ON b.id = j.build_id
       WHERE j.state = 'failed' AND j.log_snippet IS NULL
         AND b.finished_at >= datetime('now', '-7 days')
       ORDER BY b.finished_at DESC
       LIMIT 50`,
    )
    .all() as { id: string; build_id: string; number: number; pipeline_slug: string }[];

  if (rows.length === 0) { console.log('No missing log snippets in the last 7 days.'); return; }

  console.error(`Fetching logs for ${rows.length} failed jobs...`);
  const { fetchLogSnippetPublic } = await import('../src/modules/buildkite/collector.js');
  const update = database.prepare('UPDATE jobs SET log_snippet = ? WHERE id = ?');
  let fetched = 0;
  for (const r of rows) {
    const snippet = await fetchLogSnippetPublic(org, token, r.pipeline_slug, r.number, r.id);
    if (snippet) { update.run(snippet, r.id); fetched++; }
  }
  console.log(`Updated ${fetched}/${rows.length} jobs with log snippets.`);
}
