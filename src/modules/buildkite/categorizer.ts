/**
 * Failure categorizer for DDEV Buildkite jobs.
 *
 * Categories (in priority order — first match wins):
 *   testbot_infra   VM/Docker/OrbStack startup, agent machine issues
 *   testbot_config  GOPATH, env, agent misconfiguration
 *   timeout         Job or test exceeded time limit
 *   goroutine_panic Go runtime goroutine panic
 *   test_failure    Actual Go test assertion failure
 *   external_dep    Network, registry, package download, rate limit
 *   flaky           Known-intermittent patterns (healthcheck, mutagen, etc.)
 *   unknown         No pattern matched
 */

export type FailureCategory =
  | 'testbot_infra'
  | 'testbot_config'
  | 'timeout'
  | 'goroutine_panic'
  | 'test_failure'
  | 'external_dep'
  | 'flaky'
  | 'unknown';

export interface Categorization {
  category: FailureCategory;
  detail: string;
}

interface Rule {
  category: FailureCategory;
  // Test against full snippet text (lowercased for case-insensitive checks).
  patterns: RegExp[];
  // Optional exit_status constraint; absent = any.
  exitStatus?: number[];
  detail: (match: RegExpMatchArray | null) => string;
}

const RULES: Rule[] = [
  // ── Testbot infrastructure ──────────────────────────────────────────────
  {
    // OrbStack fails to start synchronously in cleanup(); propagates via set -e.
    // Commonly preceded by stuck VZ driver SIGKILL loops from the previous run.
    category: 'testbot_infra',
    patterns: [/nohup orb start/],
    detail: () =>
      'OrbStack failed to start in cleanup — colima/lima VZ VMs may have been left in bad state by previous run',
  },
  {
    category: 'testbot_infra',
    patterns: [/error waiting for container: unexpected eof/i],
    detail: () => 'Docker daemon lost connection to container (unexpected EOF)',
  },
  {
    // VZ driver stuck and unresponsive to SIGKILL — same root cause as exit:2 orbstack failure
    category: 'testbot_infra',
    patterns: [/sending sigkill to the vz driver process/i],
    detail: () =>
      'colima/lima VZ driver unresponsive to SIGKILL — VM stuck from previous run (possible DDEV container leak)',
  },
  {
    // VZ driver already stopped (soft case — process already gone, just cleanup noise)
    category: 'testbot_infra',
    patterns: [/vz driver process.*already stopped/i, /host agent process.*already stopped/i],
    exitStatus: [124],
    detail: () => 'colima/lima VZ process already stopped — testbot not clean between runs',
  },
  {
    // Docker not ready within 3-minute wait in test.sh (${TIMEOUT} 3m docker ps loop).
    // May indicate VM/Docker startup was slow; could be related to stuck VMs from prior run.
    category: 'testbot_infra',
    patterns: [/waiting for docker provider/i, /^waiting:\s/im],
    exitStatus: [124],
    detail: () =>
      'Docker not ready — 3-minute docker-ready wait timed out; possible VM startup issue or interaction with prior test run',
  },
  {
    // colima start or limactl start hung (no timeout wrapper in test.sh)
    category: 'testbot_infra',
    patterns: [/colima start/i, /limactl start/i],
    exitStatus: [124],
    detail: () => 'colima/lima start hung — VM startup did not complete',
  },
  {
    category: 'testbot_infra',
    patterns: [/no space left on device/i],
    detail: () => 'Testbot disk full',
  },
  {
    category: 'testbot_infra',
    patterns: [/cannot connect to the docker daemon/i, /is the docker daemon running/i],
    detail: () => 'Docker daemon not running on testbot',
  },
  {
    category: 'testbot_infra',
    patterns: [/unable to connect to daemon/i, /compute endpoint path/i],
    detail: () => 'Mutagen daemon not running or bad path on testbot',
  },

  // ── Testbot config ───────────────────────────────────────────────────────
  {
    category: 'testbot_config',
    patterns: [/gopath entry is relative.*must be absolute/i],
    detail: () => 'GOPATH not absolute on Windows agent — agent env misconfigured',
  },
  {
    category: 'testbot_config',
    patterns: [/exec.*no such file or directory/i, /command not found/i],
    detail: (m) => `Required binary missing on testbot: ${m?.[0] ?? 'unknown'}`,
  },

  // ── Timeout ──────────────────────────────────────────────────────────────
  {
    category: 'timeout',
    exitStatus: [124],
    patterns: [],
    detail: () => 'Job exceeded Buildkite time limit (exit:124)',
  },
  {
    category: 'timeout',
    patterns: [/context deadline exceeded/i],
    detail: () => 'Go context deadline exceeded in test',
  },
  {
    category: 'timeout',
    patterns: [/test timed out/i, /panic: test timed out/i],
    detail: () => 'Go test suite exceeded -timeout threshold',
  },

  // ── Goroutine panic ──────────────────────────────────────────────────────
  {
    category: 'goroutine_panic',
    patterns: [/goroutine \d+ \[running\]/i, /panic:/i],
    detail: () => 'Go runtime panic — goroutine crash',
  },

  // ── External dependency ──────────────────────────────────────────────────
  {
    category: 'external_dep',
    patterns: [/rate limit/i, /429 too many requests/i],
    detail: () => 'API rate limit hit (GitHub, registry, etc.)',
  },
  {
    category: 'external_dep',
    patterns: [/connection refused/i, /connection timed out/i, /dial tcp.*i\/o timeout/i],
    detail: () => 'Network connection failure to external service',
  },
  {
    category: 'external_dep',
    patterns: [/certificate.*expired/i, /x509:/i],
    detail: () => 'TLS/certificate error connecting to external service',
  },
  {
    category: 'external_dep',
    patterns: [/could not download/i, /failed to pull/i, /pull access denied/i],
    detail: () => 'Docker image or package download failed',
  },

  // ── Flaky (known intermittent patterns) ──────────────────────────────────
  {
    category: 'flaky',
    patterns: [/container.*failed to become healthy before.*timeout/i, /healthcheck.*not a functional problem/i],
    detail: () => 'Container healthcheck timeout — known intermittent issue',
  },
  {
    category: 'flaky',
    patterns: [/failed to start.*mutagen/i, /mutagen.*failed/i],
    detail: () => 'Mutagen sync failure — known intermittent issue',
  },
  {
    category: 'flaky',
    patterns: [/address already in use/i],
    detail: () => 'Port/address conflict — leftover from previous test run',
  },

  // ── Real test failure ─────────────────────────────────────────────────────
  {
    category: 'test_failure',
    patterns: [/--- fail: /i],
    detail: (m) => {
      const testName = m?.[0]?.replace(/--- fail:\s*/i, '').split(' ')[0] ?? 'unknown test';
      return `Go test assertion failure: ${testName}`;
    },
  },
  {
    category: 'test_failure',
    patterns: [/^FAIL\s+(github\.com\/\S+)/m],
    detail: (m) => `Test package failed: ${m?.[1] ?? 'unknown package'}`,
  },
];

export function categorize(snippet: string, exitStatus: number | null): Categorization {
  for (const rule of RULES) {
    // Exit status gate.
    if (rule.exitStatus && exitStatus !== null && !rule.exitStatus.includes(exitStatus)) continue;

    // Special case: exit-status-only rule (no patterns required).
    if (rule.patterns.length === 0 && rule.exitStatus) {
      return { category: rule.category, detail: rule.detail(null) };
    }

    for (const pattern of rule.patterns) {
      const match = snippet.match(pattern);
      if (match) {
        return { category: rule.category, detail: rule.detail(match) };
      }
    }
  }

  return { category: 'unknown', detail: `exit:${exitStatus ?? '?'} — no pattern matched` };
}

export const CATEGORY_LABELS: Record<FailureCategory, string> = {
  testbot_infra: 'Testbot infrastructure',
  testbot_config: 'Testbot config',
  timeout: 'Timeout',
  goroutine_panic: 'Goroutine panic',
  test_failure: 'Test failure',
  external_dep: 'External dependency',
  flaky: 'Flaky',
  unknown: 'Unknown',
};

// Whether this category is a candidate for auto-retry (not a real code bug).
export function isRetryCandidate(category: FailureCategory): boolean {
  return ['testbot_infra', 'testbot_config', 'timeout', 'external_dep', 'flaky'].includes(category);
}
