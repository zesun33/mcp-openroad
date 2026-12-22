import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ToolRunner } from '../runner.js';
import { resolvePlatformPaths, generateStaTcl } from '../flow/generator.js';
import { timingSection } from '../parsers/sta_parser.js';
import { StaResult } from '../parsers/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '../..');

export const openroadStaSchema = z.object({
  def_file: z.string().describe('DEF file path (placed or routed)'),
  top_module: z.string().describe('Name of the top-level module'),
  sdc_file: z.string().optional().describe('Optional SDC timing constraints file'),
  clock_period_ns: z.number().positive().optional().describe('Target clock period in ns (default: 1.0)'),
  platform: z.enum(['nangate45', 'sky130']).optional().default('nangate45').describe("Process platform (default: 'nangate45'). 'sky130' needs MCP_OPENROAD_PDK_ROOT."),
  cwd: z.string().optional().describe('Optional working directory'),
  timeout_ms: z.number().optional().default(30000).describe('Timeout in milliseconds'),
});

export async function handleOpenroadSta(
  runner: ToolRunner,
  args: z.infer<typeof openroadStaSchema>
) {
  const defaultPlatform = resolvePlatformPaths(runner, args.platform);

  const tcl = generateStaTcl(
    {
      defFile: args.def_file,
      topModule: args.top_module,
      sdcFile: args.sdc_file,
      clockPeriodNs: args.clock_period_ns,
    },
    defaultPlatform
  );

  const res = await runner.runTcl(tcl, {
    cwd: args.cwd,
    timeoutMs: args.timeout_ms,
  });

  const parsed = timingSection(res.stdout, args.clock_period_ns);

  const success = res.exitCode === 0 && !res.timedOut && parsed.timing.valid;
  const result: StaResult = {
    ...parsed.timing,
    success,
    valid: success,
    timingMet: success && parsed.timing.timingMet,
    criticalPaths: parsed.criticalPaths,
    warnings: [],
    errors: success ? [] : [res.stderr.trim() || 'STA missing valid setup, hold or clock constraints'],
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
