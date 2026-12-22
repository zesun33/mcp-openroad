import { CriticalPath, TimingMetrics } from './types.js';

export interface ParsedTimingReport {
  timing: TimingMetrics;
  criticalPaths: CriticalPath[];
}

export function parseOpenStaReport(reportText: string): ParsedTimingReport {
  // Markers delimit the requested analysis. Ignore unrelated preliminary
  // optimization logs but never synthesize zero slack from missing output.
  const clock = reportText.match(/^MCP_CLOCK (\d+) ([\d.eE+-]+) (\d+)$/m);
  const clockCount = Number(clock?.[1] ?? 0);
  const clockPeriod = clock ? Number(clock[2]) : null;
  const clockSinks = Number(clock?.[3] ?? 0);
  const rc = reportText.match(/^MCP_RC (global-routing|placement|extracted)$/m);
  const parasitics = (rc?.[1] ?? 'unknown') as TimingMetrics['parasitics'];
  function single(re: RegExp): number | null {
    const values = Array.from(reportText.matchAll(re), m => Number(m[1]));
    return values.length === 1 && Number.isFinite(values[0]) ? values[0] : null;
  }
  const wns = single(/^wns\s+([-+\d.eE]+)\s*$/gm);
  const tns = single(/^tns\s+([-+\d.eE]+)\s*$/gm);
  const setupSlack = single(/^MCP_SETUP\s*\nworst slack\s+([-+\d.eE]+)\s*$/gm);
  const holdSlack = single(/^MCP_HOLD\s*\nworst slack\s+([-+\d.eE]+)\s*$/gm);

  // Parse path blocks
  const criticalPaths: CriticalPath[] = [];
  const pathBlocks = reportText.split(/Startpoint:\s+/);

  for (let i = 1; i < pathBlocks.length; i++) {
    const block = pathBlocks[i];
    const lines = block.split('\n');
    const startpoint = lines[0]?.trim() || 'unknown';

    let endpoint = 'unknown';
    let pathGroup: string | undefined;
    let pathType: string | undefined;
    let slack: number | undefined;

    for (const l of lines) {
      const trimmed = l.trim();
      if (trimmed.startsWith('Endpoint:')) {
        endpoint = trimmed.replace('Endpoint:', '').trim();
      } else if (trimmed.startsWith('Path Group:')) {
        pathGroup = trimmed.replace('Path Group:', '').trim();
      } else if (trimmed.startsWith('Path Type:')) {
        pathType = trimmed.replace('Path Type:', '').trim();
      } else if (trimmed.includes('slack (')) {
        const slackMatch = trimmed.match(/(-?[\d.]+)\s+slack\s*\((MET|VIOLATED)\)/i);
        if (slackMatch) {
          slack = parseFloat(slackMatch[1]);
        }
      }
    }

    if (slack !== undefined) {
      criticalPaths.push({
        startpoint,
        endpoint,
        slack,
        pathGroup,
        pathType,
      });
    }
  }

  const constrained = criticalPaths.filter(p => p.pathGroup && p.endpoint !== 'unknown' && !/unconstrained/i.test(p.pathGroup));
  const valid = (reportText.match(/^MCP_CLOCK /gm)?.length === 1)
    && (reportText.match(/^MCP_RC /gm)?.length === 1)
    && clockCount === 1 && clockPeriod !== null && Number.isFinite(clockPeriod) && clockPeriod > 0
    && wns !== null && tns !== null && setupSlack !== null && holdSlack !== null && parasitics !== 'unknown'
    && ['max','min'].every(type => constrained.some(p => p.pathType === type))
    && !/no (?:valid )?clock nets|no paths found|^Error:|\[ERROR /im.test(reportText);
  const timingMet = valid && [wns, tns, setupSlack, holdSlack].every(v => v !== null && v >= 0)
    && criticalPaths.every(p => p.slack >= 0) && !/slack\s*\(VIOLATED\)/i.test(reportText);
  return {
    timing: { timingMet, wns, tns, clockCount, clockPeriod, clockSinks, setupSlack, holdSlack,
      constrainedPaths: constrained.length, parasitics, valid },
    criticalPaths,
  };
}

/** Retrieve one complete timing section, preserving initial and final
 * timing independently. Reject conflicting user and SDC requirements. */
export function timingSection(stdout: string, expectedPeriod?: number, stage = 'final'): ParsedTimingReport {
  const sections = [...stdout.matchAll(/^MCP_TIMING_BEGIN (\w+)\r?\n([\s\S]*?)^MCP_TIMING_END\s*$/gm)]
    .filter(m => m[1] === stage);
  const parsed = parseOpenStaReport(sections.length === 1 ? sections[0][2] : '');
  const t = parsed.timing;
  if (expectedPeriod !== undefined && (t.clockPeriod === null || Math.abs(t.clockPeriod - expectedPeriod) > 1e-6)) {
    t.valid = false;
    t.timingMet = false;
  }
  return parsed;
}
