import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { ToolRunner } from '../runner.js';
import { assertDefWritten, artifactStamp } from '../def_guard.js';
import { resolvePlatformPaths, generateDetailRouteTcl } from '../flow/generator.js';
import { parseOpenRoadOutput, parseDrcIssues, countSignalRoutedWires } from '../parsers/metric_parser.js';
import { DetailRouteResult } from '../parsers/types.js';

export const openroadDetailRouteSchema = z.object({
  routed_def: z.string().describe('Globally-routed DEF file path (output of openroad_route)'),
  top_module: z.string().describe('Name of the top-level module'),
  output_def: z.string().optional().describe('Output detail-routed DEF file path'),
  platform: z.enum(['nangate45', 'sky130']).optional().default('nangate45').describe("Process platform (default: 'nangate45'). 'sky130' needs MCP_OPENROAD_PDK_ROOT."),
  cwd: z.string().optional().describe('Optional working directory'),
  timeout_ms: z.number().optional().default(120000).describe('Timeout in milliseconds'),
});

export async function handleOpenroadDetailRoute(
  runner: ToolRunner,
  args: z.infer<typeof openroadDetailRouteSchema>
) {
  const defaultPlatform = resolvePlatformPaths(runner, args.platform);
  const outDef = args.output_def || `${args.top_module}_droute.def`;

  const tcl = generateDetailRouteTcl(
    {
      routedDef: args.routed_def,
      topModule: args.top_module,
      outputDef: outDef,
    },
    defaultPlatform
  );

  const before = artifactStamp(args.cwd, outDef);
  const res = await runner.runTcl(tcl, {
    cwd: args.cwd,
    timeoutMs: args.timeout_ms,
  });

  const metrics = parseOpenRoadOutput(res.stdout, res.stderr);
  const drc = parseDrcIssues(res.stdout);

  const markersOk = res.exitCode === 0 && !res.timedOut && !/^Error:|\[ERROR /m.test(res.stdout + "\n" + res.stderr) && res.stdout.includes('DETAIL_ROUTE_COMPLETE');
  const missingDef = markersOk ? assertDefWritten(args.cwd, outDef, before, args.top_module) : null;
  const errors: string[] = [];
  if (!markersOk) {
    errors.push(res.timedOut ? 'Detail route timed out' : drc.samples[0] || res.stderr.trim() || 'Detail route failed');
  } else if (missingDef) errors.push(missingDef);

  let routedWires: number | undefined;
  if (!errors.length) {
    const abs = path.resolve(args.cwd || process.cwd(), outDef);
    routedWires = countSignalRoutedWires(fs.readFileSync(abs, 'utf8'));
    if (!routedWires) errors.push('Detailed route produced no signal wires');
  }
  const success = !errors.length;
  const warnings = metrics.warnings.slice(0, 10);
  const result: DetailRouteResult = {
    success,
    drcIssues: drc.count,
    drcSamples: drc.samples,
    ...(routedWires !== undefined ? { routedWires } : {}),
    defFile: success ? outDef : undefined,
    warnings,
    errors,
  };

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(result, null, 2),
      },
    ],
  };
}
