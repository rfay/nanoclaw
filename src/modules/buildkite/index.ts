/**
 * Buildkite monitoring module — collects DDEV build data and generates
 * periodic reports.
 *
 * Collection: runs every 30 minutes, storing new builds + jobs into
 * data/ddev-monitor.db.
 *
 * Reports: generated daily (7-day and 30-day windows) and written to
 * data/buildkite-reports/. The latest report is always at
 * data/buildkite-reports/latest.txt.
 *
 * Requires BUILDKITE_API_TOKEN in .env.
 */
import { onShutdown } from '../../response-registry.js';
import { log } from '../../log.js';
import { initMonitorDb, closeMonitorDb } from './schema.js';
import { runCollection } from './collector.js';
import { generateReport, writeReport } from './reporter.js';
import { postReportToDiscord } from './discord-poster.js';

const COLLECT_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const REPORT_CHECK_INTERVAL_MS = 60 * 60 * 1000; // check hourly, generate once per day

let collectTimer: ReturnType<typeof setInterval> | null = null;
let reportTimer: ReturnType<typeof setInterval> | null = null;
let lastReportDate = '';

function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

async function maybeGenerateReports(): Promise<void> {
  const today = todayUTC();
  if (lastReportDate === today) return;
  lastReportDate = today;

  try {
    const report7 = generateReport(7);
    writeReport(report7, '7d');
    await postReportToDiscord(report7, '7d');
    const report30 = generateReport(30);
    writeReport(report30, '30d');
    log.info('[buildkite] Daily reports generated', { date: today });
  } catch (err) {
    log.error('[buildkite] Report generation failed', { err });
  }
}

async function collectAndReport(): Promise<void> {
  try {
    await runCollection();
    await maybeGenerateReports();
  } catch (err) {
    log.error('[buildkite] Collection error', { err });
  }
}

// Initialize DB and kick off the first collection immediately, then on interval.
try {
  initMonitorDb();
  log.info('[buildkite] Monitor DB ready');

  // First collection fires after a short delay so the host finishes starting up.
  setTimeout(() => void collectAndReport(), 5000);

  collectTimer = setInterval(() => void collectAndReport(), COLLECT_INTERVAL_MS);
  reportTimer = setInterval(() => void maybeGenerateReports(), REPORT_CHECK_INTERVAL_MS);

  onShutdown(() => {
    if (collectTimer) clearInterval(collectTimer);
    if (reportTimer) clearInterval(reportTimer);
    closeMonitorDb();
    log.info('[buildkite] Module stopped');
  });
} catch (err) {
  log.error('[buildkite] Module failed to initialize', { err });
}
