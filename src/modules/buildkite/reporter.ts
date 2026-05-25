import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../config.js';
import { log } from '../../log.js';
import { getMonitorDb } from './schema.js';
import { CATEGORY_LABELS, type FailureCategory } from './categorizer.js';

const REPORTS_DIR = path.join(DATA_DIR, 'buildkite-reports');

interface FailureSample {
  buildNumber: number;
  branch: string;
  exitStatus: number | null;
  snippet: string;
}

interface PipelineSummary {
  slug: string;
  total: number;
  passed: number;
  failed: number;
  canceled: number;
  avgDurationSecs: number | null;
  failureCategories: Record<string, number>;
  branchFailures: Record<string, number>;
  failureSamples: FailureSample[];
}

function fmtDuration(secs: number): string {
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
}

function pct(n: number, total: number): string {
  if (total === 0) return '0%';
  return `${((n / total) * 100).toFixed(1)}%`;
}

export function generateReport(days = 7): string {
  const db = getMonitorDb();
  const since = new Date(Date.now() - days * 86400 * 1000).toISOString();

  const pipelines = db
    .prepare(
      `SELECT slug FROM pipelines
       WHERE slug IN (SELECT DISTINCT pipeline_slug FROM builds WHERE finished_at >= ?)
       ORDER BY slug`,
    )
    .all(since) as { slug: string }[];

  if (pipelines.length === 0) {
    return `DDEV Buildkite Report — last ${days} days\n\nNo completed builds collected yet.`;
  }

  const summaries: PipelineSummary[] = [];

  for (const { slug } of pipelines) {
    const builds = db
      .prepare(
        `SELECT id, state, duration_secs, branch
         FROM builds
         WHERE pipeline_slug = ? AND finished_at >= ?`,
      )
      .all(slug, since) as { id: string; state: string; duration_secs: number | null; branch: string }[];

    if (builds.length === 0) continue;

    const passed = builds.filter((b) => b.state === 'passed').length;
    const failed = builds.filter((b) => b.state === 'failed').length;
    const canceled = builds.filter((b) => b.state === 'canceled').length;
    const durations = builds.map((b) => b.duration_secs).filter((d): d is number => d !== null);
    const avgDurationSecs =
      durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null;

    // Category breakdown for failed builds.
    const failedIds = builds.filter((b) => b.state === 'failed').map((b) => `'${b.id}'`);
    const failureCategories: Record<string, number> = {};
    if (failedIds.length > 0) {
      const rows = db
        .prepare(
          `SELECT COALESCE(failure_category, 'unknown') as cat, COUNT(*) as cnt
           FROM jobs
           WHERE build_id IN (${failedIds.join(',')}) AND state = 'failed'
           GROUP BY cat
           ORDER BY cnt DESC`,
        )
        .all() as { cat: string; cnt: number }[];
      for (const r of rows) {
        const label = CATEGORY_LABELS[r.cat as FailureCategory] ?? r.cat;
        failureCategories[label] = (failureCategories[label] ?? 0) + r.cnt;
      }
    }

    // Top failing branches.
    const branchFailures: Record<string, number> = {};
    for (const b of builds.filter((b) => b.state === 'failed')) {
      const br = b.branch ?? 'unknown';
      branchFailures[br] = (branchFailures[br] ?? 0) + 1;
    }

    // Up to 3 failure samples with log snippets (most recent failed builds).
    const failureSamples: FailureSample[] = [];
    if (failedIds.length > 0) {
      const sampleRows = db
        .prepare(
          `SELECT b.number, b.branch, j.exit_status, j.log_snippet
           FROM jobs j
           JOIN builds b ON b.id = j.build_id
           WHERE j.build_id IN (${failedIds.join(',')})
             AND j.state = 'failed'
             AND j.log_snippet IS NOT NULL
           ORDER BY b.finished_at DESC
           LIMIT 3`,
        )
        .all() as { number: number; branch: string; exit_status: number | null; log_snippet: string }[];
      for (const r of sampleRows) {
        failureSamples.push({
          buildNumber: r.number,
          branch: r.branch,
          exitStatus: r.exit_status,
          snippet: extractKeyLines(r.log_snippet),
        });
      }
    }

    summaries.push({
      slug,
      total: builds.length,
      passed,
      failed,
      canceled,
      avgDurationSecs,
      failureCategories,
      branchFailures,
      failureSamples,
    });
  }

  const lines: string[] = [];
  const generatedAt = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  lines.push(`DDEV Buildkite Report — last ${days} days (generated ${generatedAt})`);
  lines.push('='.repeat(72));
  lines.push('');

  // Overall totals row.
  const totTotal = summaries.reduce((s, p) => s + p.total, 0);
  const totPassed = summaries.reduce((s, p) => s + p.passed, 0);
  const totFailed = summaries.reduce((s, p) => s + p.failed, 0);
  lines.push(
    `Overall: ${totTotal} builds — ${totPassed} passed (${pct(totPassed, totTotal)}), ${totFailed} failed (${pct(totFailed, totTotal)})`,
  );
  lines.push('');

  // Per-pipeline detail, sorted by failure count desc.
  summaries.sort((a, b) => b.failed - a.failed || b.total - a.total);

  for (const p of summaries) {
    const passRate = pct(p.passed, p.total);
    const avgDur = p.avgDurationSecs !== null ? fmtDuration(p.avgDurationSecs) : 'n/a';
    lines.push(`Pipeline: ${p.slug}`);
    lines.push(
      `  Builds : ${p.total} total  |  ${p.passed} passed (${passRate})  |  ${p.failed} failed  |  ${p.canceled} canceled`,
    );
    lines.push(`  Avg dur: ${avgDur}`);

    if (p.failed > 0) {
      const cats = Object.entries(p.failureCategories)
        .sort(([, a], [, b]) => b - a)
        .map(([label, cnt]) => `${label} ×${cnt}`)
        .join(', ');
      if (cats) lines.push(`  Failure categories: ${cats}`);

      const topBranches = Object.entries(p.branchFailures)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 3)
        .map(([br, cnt]) => `${br} (${cnt})`)
        .join(', ');
      if (topBranches) lines.push(`  Failing branches: ${topBranches}`);

      for (const s of p.failureSamples) {
        lines.push(`  ── build #${s.buildNumber} (${s.branch}, exit:${s.exitStatus ?? '?'}) ──`);
        for (const l of s.snippet.split('\n')) {
          lines.push(`    ${l}`);
        }
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

// Pull the most signal-rich lines from a log snippet: test failures, panics,
// errors, timeouts. Falls back to the last 15 lines if nothing matches.
function extractKeyLines(snippet: string): string {
  const lines = snippet.split('\n');
  const patterns = [
    /--- FAIL:/i,
    /FAIL\s+github\.com/i,
    /panic:/i,
    /fatal error:/i,
    /Error:/i,
    /error:/i,
    /timed?\s*out/i,
    /exit status \d+/i,
    /make:\s+\*\*\*/i,
    /\bFAILED\b/,
    /assertion failed/i,
    /test.*failed/i,
    /waiting for docker provider/i,
    /waiting:\s/i,
    /colima start/i,
    /limactl start/i,
    /CLEANUP REQUIRED/i,
  ];
  const keyLines = lines.filter((l) => patterns.some((p) => p.test(l)));
  if (keyLines.length > 0) {
    // Deduplicate and cap at 12 key lines.
    const seen = new Set<string>();
    const deduped = keyLines.filter((l) => {
      const k = l.trim();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return deduped.slice(0, 12).join('\n');
  }
  return lines.slice(-15).join('\n');
}

export function writeReport(report: string, label: string): string {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const datePart = new Date().toISOString().slice(0, 10);
  const filePath = path.join(REPORTS_DIR, `${datePart}-${label}.txt`);
  const latestPath = path.join(REPORTS_DIR, 'latest.txt');
  fs.writeFileSync(filePath, report, 'utf-8');
  fs.writeFileSync(latestPath, report, 'utf-8');
  log.info('[buildkite] Report written', { path: filePath });
  return filePath;
}
