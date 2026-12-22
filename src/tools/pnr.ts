import { z } from 'zod';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ToolRunner } from '../runner.js';
import { assertDefWritten, artifactStamp } from '../def_guard.js';
import { resolvePlatformPaths, generatePnrTcl } from '../flow/generator.js';
import { parseOpenRoadOutput, parseCtsSummary, countSignalRoutedWires } from '../parsers/metric_parser.js';
import { timingSection } from '../parsers/sta_parser.js';
import { PnrResult } from '../parsers/types.js';

export const openroadPnrSchema = z.object({
  netlist_file: z.string().describe('Gate-level Verilog netlist file path'),
  top_module: z.string().describe('Name of the top-level module to place and route'),
  sdc_file: z.string().optional().describe('Optional SDC timing constraints file'),
  clock_period_ns: z.number().positive().optional().describe('Target clock period in ns if no SDC provided (default: 1.0)'),
  core_utilization: z.number().positive().max(1).optional().default(0.7).describe('Target core cell placement density (0.0 - 1.0, default: 0.7)'),
  output_def: z.string().optional().describe('Optional output routed DEF file path'),
  platform: z.enum(['nangate45', 'sky130']).optional().default('nangate45').describe("Process platform (default: 'nangate45'). 'sky130' needs MCP_OPENROAD_PDK_ROOT."),
  detail_route: z.boolean().optional().default(false).describe('Run detailed_route after global routing so the DEF contains real wires (needed for extraction/LVS; default: false)'),
  tapcells: z.boolean().optional().default(false).describe('Insert well-tap/endcap cells after placement (needs a platform with tapcell config, e.g. sky130; default: false)'),
  fillers: z.boolean().optional().default(false).describe('Fill placement gaps with filler/decap cells after routing (needs a platform with filler config; default: false)'),
  pdn: z.boolean().optional().default(false).describe('Insert stdcell PDN (followpins rails + upper straps) after floorplan/tap and before place (Sky130 only; default: false)'),
  cts: z.boolean().optional().default(false).describe('Run clock_tree_synthesis after place/before route (needed at flop-scale; default: false)'),
  cwd: z.string().optional().describe('Optional working directory'),
  timeout_ms: z.number().optional().default(60000).describe('Timeout in milliseconds'),
});

export async function handleOpenroadPnr(
  runner: ToolRunner,
  args: z.infer<typeof openroadPnrSchema>
) {
  const defaultPlatform = resolvePlatformPaths(runner, args.platform);
  if (args.tapcells && !defaultPlatform.tapcellMaster) {
    throw new Error(`tapcells requested but platform '${args.platform || 'nangate45'}' defines no tapcell masters.`);
  }
  if (args.fillers && !defaultPlatform.fillerMasters) {
    throw new Error(`fillers requested but platform '${args.platform || 'nangate45'}' defines no filler masters.`);
  }
  if (args.pdn && !defaultPlatform.pdn) {
    throw new Error(`pdn requested but platform '${args.platform || 'nangate45'}' defines no PDN config.`);
  }
  const outDef = args.output_def || `${args.top_module}_routed.def`;

  const tcl = generatePnrTcl(
    {
      netlistFile: args.netlist_file,
      topModule: args.top_module,
      sdcFile: args.sdc_file,
      clockPeriodNs: args.clock_period_ns,
      coreUtilization: args.core_utilization,
      outputDef: outDef,
      detailRoute: args.detail_route,
      tapcells: args.tapcells,
      fillers: args.fillers,
      pdn: args.pdn,
      cts: args.cts,
    },
    defaultPlatform
  );

  const base = path.resolve(args.cwd || process.cwd());
  const cdl = outDef + '.powered.cdl';
  const spef = outDef + '.spef';
  const beforeCdl = artifactStamp(args.cwd, cdl);
  const beforeSpef = artifactStamp(args.cwd, spef);
  const before = artifactStamp(args.cwd, outDef);
  const res = await runner.runTcl(tcl, {
    cwd: args.cwd,
    timeoutMs: args.timeout_ms,
  });

  const metrics = parseOpenRoadOutput(res.stdout, res.stderr);
  const sta = timingSection(res.stdout, args.clock_period_ns);
  const preRepairTiming = args.cts && defaultPlatform.rcxModel
    ? timingSection(res.stdout, args.clock_period_ns, 'initial').timing : undefined;
  const timingReportFile = outDef + '.timing.log';
  fs.writeFileSync(path.resolve(base, timingReportFile), res.stdout + "\n" + res.stderr);

  const markersOk = res.exitCode === 0 && !res.timedOut && !/^Error:|\[ERROR /m.test(res.stdout + "\n" + res.stderr) && res.stdout.includes('PNR_COMPLETE');
  const missingDef = markersOk ? assertDefWritten(args.cwd, outDef, before, args.top_module) : null;
  let success = markersOk && missingDef === null && !res.timedOut;
  const errors: string[] = [];

  let routedWires: number | undefined;
  if (args.detail_route && markersOk && missingDef === null) {
    try {
      const base = path.resolve(args.cwd || process.cwd());
      const abs = path.isAbsolute(outDef) ? outDef : path.join(base, outDef);
      routedWires = countSignalRoutedWires(fs.readFileSync(abs, 'utf-8'));
    } catch {
      routedWires = undefined;
    }
    if (!routedWires) {
      success = false;
      errors.push(
        'detailed_route wrote 0 signal wires (DRT-0073 pin-access or GRT produced no guides)'
      );
    }
  }

  const timeoutErr = res.timedOut
    ? `OpenROAD timed out after ${args.timeout_ms} ms (PNR_COMPLETE not reached)`
    : null;
  if (timeoutErr) errors.push(timeoutErr);
  else if (missingDef) errors.push(missingDef);
  else if (!markersOk) {
    const cause = res.stdout.match(/^(?:\[ERROR |Error:).+$/m)?.[0];
    errors.push(cause || res.stderr.trim() || res.stdout.trim().split('\n').at(-1) || 'OpenROAD execution failed');
  }

  const routeViolations = Array.from(res.stdout.matchAll(/\[INFO DRT-0199\]\s+Number of violations = (\d+)/g),
    m => Number(m[1])).at(-1);
  const holdBuffers = Number(/Inserted (\d+) hold buffers?/.exec(res.stdout)?.[1] ?? 0);
  let poweredSpiceFile: string | undefined;
  let spefFile: string | undefined;
  if (success) {
    if (!sta.timing.valid) errors.push("Missing or inconsistent clock, setup or hold timing evidence");
    if (args.cts && (!sta.timing.clockSinks || !parseCtsSummary(res.stdout).buffers)) {
      errors.push("CTS requested but no real clock sinks or clock buffers reported");
    }
    if (args.detail_route && routeViolations !== 0) errors.push("No clean final detailed routing result");
    if (preRepairTiming && !preRepairTiming.valid) errors.push("Missing initial timing before hold repair");
    if (args.pdn && args.cts && defaultPlatform.spiceModels) {
      const cdlStamp = artifactStamp(args.cwd, cdl);
      if (!cdlStamp || cdlStamp === beforeCdl) {
        errors.push("Post-CTS powered CDL missing or stale");
      } else {
        const raw = fs.readFileSync(path.resolve(base, cdl), 'utf8');
        const header = raw.replace(/\r?\n\+\s*/g,' ').match(/^\.subckt\s+(.+)$/im)?.[1].split(/\s+/);
        if (header?.[0] !== args.top_module || !header.includes('VDD') || !header.includes('VSS') ||
            !/^Xclkbuf/m.test(raw) || !/^\.ends\b/im.test(raw) || /\b(?:unconnected|_NC_|_UNCONNECTED_)/i.test(raw)) {
          errors.push("Invalid powered CDL top, supply ports or clock tree");
        } else {
          poweredSpiceFile = outDef + '.powered.spice';
          fs.writeFileSync(path.resolve(base, poweredSpiceFile),
            '* Implementation reference after CTS, repair, PDN and filler insertion\n.include "' +
            defaultPlatform.spiceModels + '"\n' + raw);
        }
      }
    }
    if (args.detail_route && defaultPlatform.rcxModel) {
      const spefStamp = artifactStamp(args.cwd, spef);
      if (sta.timing.parasitics !== 'extracted' || !spefStamp || spefStamp === beforeSpef ||
          !/^\*D_NET\s+/m.test(fs.readFileSync(path.resolve(base, spef),'utf8'))) {
        errors.push("Missing fresh routed SPEF parasitics");
      } else {
        spefFile = spef;
      }
    }
  } else if (!errors.length) {
    errors.push(res.stderr.trim() || "OpenROAD did not complete the requested implementation");
  }
  success = success && !errors.length;
  if (!success) sta.timing.valid = sta.timing.timingMet = false;
  const result: PnrResult = {
    success,
    topModule: args.top_module,
    platform: args.platform || 'nangate45',
    dieArea: metrics.dieArea,
    coreArea: metrics.coreArea,
    cellCount: metrics.cellCount,
    utilization: metrics.utilization,
    hpwl: metrics.hpwl,
    timing: sta.timing,
    preRepairTiming, holdBuffers, routedWires, routeViolations, poweredSpiceFile,
    spefFile, timingReportFile, liberty: defaultPlatform.liberty,
    defFile: success ? outDef : undefined,
    timedOut: res.timedOut,
    warnings: metrics.warnings.slice(0, 10),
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
