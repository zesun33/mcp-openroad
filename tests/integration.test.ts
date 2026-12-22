import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolRunner } from '../src/runner.js';
import { handleOpenroadToolchainInfo } from '../src/tools/toolchain.js';
import { handleOpenroadFloorplan } from '../src/tools/floorplan.js';
import { handleOpenroadPnr } from '../src/tools/pnr.js';
import { handleOpenroadPlace } from '../src/tools/place.js';
import { handleOpenroadRoute } from '../src/tools/route.js';
import { handleOpenroadCts } from '../src/tools/cts.js';
import { handleOpenroadDetailRoute } from '../src/tools/detail_route.js';
import { handleOpenroadSta } from '../src/tools/sta.js';
import { handleOpenroadStaCorners } from '../src/tools/sta_corners.js';
import { handleOpenroadPower } from '../src/tools/power.js';
import { handleOpenroadEval } from '../src/tools/eval.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

test('Integration: openroad_toolchain_info probes OpenROAD and OpenSTA versions', async () => {
  const runner = new ToolRunner();
  const res = await handleOpenroadToolchainInfo(runner, { cwd: projectRoot });

  assert.ok(res.content[0].text);
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.runtime, 'podman');
  assert.ok(data.openroadVersion.includes('2.0') || data.openroadVersion.length > 3);
  assert.ok(data.platforms.includes('nangate45'));
});

test('Integration: openroad_floorplan initializes die and core boundaries', async () => {
  const runner = new ToolRunner();
  const res = await handleOpenroadFloorplan(runner, {
    netlist_file: 'fixtures/counter_netlist.v',
    top_module: 'counter',
    die_width: 50,
    die_height: 50,
    core_margin: 5,
    cwd: projectRoot,
  });

  assert.ok(res.content[0].text);
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.success, true);
  assert.equal(data.pinsPlaced, 6);
  assert.ok(data.dieArea);
  assert.equal(data.dieArea.width, 50);
});

test('Integration: openroad_pnr executes full placement, routing, and timing closure', async () => {
  const runner = new ToolRunner();
  const res = await handleOpenroadPnr(runner, {
    netlist_file: 'fixtures/counter_netlist.v',
    top_module: 'counter',
    sdc_file: 'fixtures/counter.sdc',
    core_utilization: 0.4,
    cwd: projectRoot,
    timeout_ms: 60000,
  });

  assert.ok(res.content[0].text);
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.success, true);
  assert.equal(data.topModule, 'counter');
  assert.equal(data.cellCount, 13);
  assert.ok(data.hpwl && data.hpwl > 0);
  assert.equal(data.timing.timingMet, true);
  assert.ok(data.defFile);
});

test('Integration: deep flow place -> CTS -> route -> detail_route -> power', async () => {
  const runner = new ToolRunner();

  const fp = await handleOpenroadFloorplan(runner, {
    netlist_file: 'fixtures/counter_netlist.v',
    top_module: 'counter',
    die_width: 50,
    die_height: 50,
    core_margin: 5,
    output_def: 'deep_fp_tmp.def',
    cwd: projectRoot,
  });
  assert.equal(JSON.parse(fp.content[0].text).success, true);

  const place = await handleOpenroadPlace(runner, {
    floorplan_def: 'deep_fp_tmp.def',
    top_module: 'counter',
    density: 0.4,
    output_def: 'deep_place_tmp.def',
    cwd: projectRoot,
  });
  assert.equal(JSON.parse(place.content[0].text).success, true);

  const cts = await handleOpenroadCts(runner, {
    placed_def: 'deep_place_tmp.def',
    top_module: 'counter',
    sdc_file: 'fixtures/counter.sdc',
    output_def: 'deep_cts_tmp.def',
    cwd: projectRoot,
    timeout_ms: 120000,
  });
  const ctsData = JSON.parse(cts.content[0].text);
  assert.equal(ctsData.success, true);
  assert.ok((ctsData.clockBuffers ?? 0) > 0, `Expected clock buffers, got ${JSON.stringify(ctsData)}`);
  assert.ok(ctsData.defFile);

  const route = await handleOpenroadRoute(runner, {
    placed_def: 'deep_cts_tmp.def',
    top_module: 'counter',
    output_def: 'deep_route_tmp.def',
    cwd: projectRoot,
    timeout_ms: 120000,
  });
  assert.equal(JSON.parse(route.content[0].text).success, true);

  const droute = await handleOpenroadDetailRoute(runner, {
    routed_def: 'deep_route_tmp.def',
    top_module: 'counter',
    output_def: 'deep_droute_tmp.def',
    cwd: projectRoot,
    timeout_ms: 300000,
  });
  const drouteData = JSON.parse(droute.content[0].text);
  // DRT-0073 pin-access failures used to pass with no wires.
  if (!drouteData.success) {
    assert.equal(drouteData.defFile, undefined);
    assert.ok(drouteData.drcIssues > 0 || drouteData.routedWires === 0, JSON.stringify(drouteData));
    assert.ok(drouteData.errors.length);
  } else {
    assert.ok(drouteData.routedWires > 0);
  }
  assert.equal(typeof drouteData.drcIssues, 'number');
  assert.ok(Array.isArray(drouteData.drcSamples));

  // Non-CTS path routes real geometry: guards the zero-wire blind spot.
  const route2 = await handleOpenroadRoute(runner, {
    placed_def: 'deep_place_tmp.def',
    top_module: 'counter',
    output_def: 'deep_route_noccts_tmp.def',
    cwd: projectRoot,
    timeout_ms: 120000,
  });
  assert.equal(JSON.parse(route2.content[0].text).success, true);
  const droute2 = await handleOpenroadDetailRoute(runner, {
    routed_def: 'deep_route_noccts_tmp.def',
    top_module: 'counter',
    output_def: 'deep_droute_noccts_tmp.def',
    cwd: projectRoot,
    timeout_ms: 300000,
  });
  const droute2Data = JSON.parse(droute2.content[0].text);
  assert.equal(droute2Data.success, true);
  assert.ok(droute2Data.routedWires > 0, `Expected routed wires, got ${droute2Data.routedWires}`);

  const power = await handleOpenroadPower(runner, {
    def_file: 'deep_place_tmp.def',
    top_module: 'counter',
    sdc_file: 'fixtures/counter.sdc',
    cwd: projectRoot,
    timeout_ms: 120000,
  });
  const powerData = JSON.parse(power.content[0].text);
  assert.equal(powerData.success, true);
  assert.ok(typeof powerData.totalW === 'number' && powerData.totalW > 0, `Expected totalW > 0, got ${powerData.totalW}`);
});

test('Integration: openroad_sta_corners reports per-corner timing', async () => {
  const runner = new ToolRunner();
  const res = await handleOpenroadStaCorners(runner, {
    def_file: 'deep_place_tmp.def',
    top_module: 'counter',
    liberty_files: ['platforms/nangate45/NangateOpenCellLibrary_typical.lib'],
    corner_names: ['typical'],
    sdc_file: 'fixtures/counter.sdc',
    cwd: projectRoot,
    timeout_ms: 120000,
  });
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.success, true);
  assert.equal(data.corners.length, 1);
  assert.equal(data.corners[0].corner, 'typical');
  assert.equal(typeof data.corners[0].wns, 'number');
  assert.equal(data.worstCorner, 'typical');

  const conflict = await handleOpenroadSta(runner, {
    def_file: 'deep_place_tmp.def', top_module: 'counter', sdc_file: 'fixtures/counter.sdc',
    clock_period_ns: 2, cwd: projectRoot, timeout_ms: 60000,
  });
  const failed = JSON.parse(conflict.content[0].text);
  assert.equal(failed.clockPeriod, 1);
  assert.equal(failed.success, false);
  assert.equal(failed.valid, false);
  assert.equal(failed.timingMet, false);
});

test('Integration: openroad_eval runs ad-hoc Tcl', async () => {
  const runner = new ToolRunner();
  const res = await handleOpenroadEval(runner, {
    tcl: 'puts "EVAL_HELLO"',
    cwd: projectRoot,
  });
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.success, true);
  assert.ok(data.stdout.includes('EVAL_HELLO'));
  assert.equal(data.truncated, false);
});

test('Integration: openroad_sta_corners rejects mismatched corner names', async () => {
  const runner = new ToolRunner();
  const res = await handleOpenroadStaCorners(runner, {
    def_file: 'deep_place_tmp.def',
    top_module: 'counter',
    liberty_files: ['platforms/nangate45/NangateOpenCellLibrary_typical.lib'],
    corner_names: ['a', 'b'],
    cwd: projectRoot,
  });
  assert.equal(JSON.parse(res.content[0].text).success, false);
});

test('Integration: openroad_pnr rejects sky130 without a visible PDK', async () => {
  const savedOpenroad = process.env.MCP_OPENROAD_PDK_ROOT;
  const savedShared = process.env.PDK_ROOT;
  delete process.env.MCP_OPENROAD_PDK_ROOT;
  delete process.env.PDK_ROOT;
  try {
    const runner = new ToolRunner();
    await assert.rejects(
      handleOpenroadPnr(runner, {
        netlist_file: 'fixtures/counter_sky130.v',
        top_module: 'counter',
        platform: 'sky130',
        cwd: projectRoot,
        timeout_ms: 60000,
      }),
      /Sky130 PDK/
    );
  } finally {
    if (savedOpenroad !== undefined) process.env.MCP_OPENROAD_PDK_ROOT = savedOpenroad;
    if (savedShared !== undefined) process.env.PDK_ROOT = savedShared;
  }
});

const PDK_ROOT = process.env.MCP_OPENROAD_PDK_ROOT || process.env.PDK_ROOT || '';

test('Integration (PDK): openroad_pnr routes counter on sky130', { skip: !PDK_ROOT }, async () => {
  const runner = new ToolRunner();
  const res = await handleOpenroadPnr(runner, {
    netlist_file: 'fixtures/counter_sky130.v',
    top_module: 'counter',
    sdc_file: 'fixtures/counter_sky130.sdc',
    platform: 'sky130',
    core_utilization: 0.5,
    output_def: 'counter_sky130_tmp.def',
    cwd: projectRoot,
    timeout_ms: 300000,
  });

  assert.ok(res.content[0].text);
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.success, true, `sky130 P&R failed: ${JSON.stringify(data.errors)}`);
  assert.equal(data.platform, 'sky130');
  assert.equal(data.topModule, 'counter');
  assert.ok(data.cellCount > 0);
  assert.ok(data.defFile);
});

test('Integration (PDK): openroad_pnr detail_route writes real wires on sky130', { skip: !PDK_ROOT }, async () => {
  const runner = new ToolRunner();
  const res = await handleOpenroadPnr(runner, {
    netlist_file: 'fixtures/counter_sky130.v',
    top_module: 'counter',
    sdc_file: 'fixtures/counter_sky130.sdc',
    platform: 'sky130',
    // Endcaps and taps consume large fractions of these short rows.
    core_utilization: 0.35,
    detail_route: true,
    tapcells: true,
    fillers: true,
    output_def: 'counter_sky130_dr_tmp.def',
    cwd: projectRoot,
    timeout_ms: 300000,
  });

  const data = JSON.parse(res.content[0].text);
  assert.equal(data.success, true, `sky130 detail P&R failed: ${JSON.stringify(data.errors)}`);
  // Real wires (not guides) are what extraction/LVS need.
  const def = await fs.readFile(path.join(projectRoot, 'counter_sky130_dr_tmp.def'), 'utf-8');
  assert.ok(/\+ ROUTED \S/.test(def), 'expected ROUTED wire geometry in DEF');
  // 11 logic cells plus inserted taps and fillers (instance lines carry
  // placement suffixes, so anchor on the cell name, not end-of-line).
  const comps = def.match(/^\s*-\s+\S+\s+sky130_fd_sc_hd__\S+/gm) || [];
  assert.ok(comps.length > 11, `expected tap/fill insertion beyond 11 cells, got ${comps.length}`);
  assert.ok(def.includes('sky130_fd_sc_hd__tapvpwrvgnd_1'), 'expected tap cells in DEF');
});

test('Integration: openroad_pnr tapcells on nangate45 fails honestly', async () => {
  // Tool throws honestly (no tapcell masters on nangate45); the server
  // layer converts this to isError. Handler rejects without spawning OR.
  await assert.rejects(
    handleOpenroadPnr(new ToolRunner(), {
      netlist_file: 'fixtures/counter_netlist.v',
      top_module: 'counter',
      tapcells: true,
      output_def: 'counter_tap_tmp.def',
      cwd: projectRoot,
      timeout_ms: 60000,
    }),
    /no tapcell masters/
  );
});

test('Integration: missing constraints cannot reuse an old DEF or pass timing', async () => {
  const output = 'missing_sdc_tmp.def';
  const old = 'DESIGN counter ;\nEND DESIGN\n';
  await fs.writeFile(path.join(projectRoot, output), old);
  const res = await handleOpenroadPnr(new ToolRunner(), {
    netlist_file: 'fixtures/counter_netlist.v', top_module: 'counter',
    sdc_file: 'fixtures/nonexistent.sdc', core_utilization: 0.4,
    output_def: output, cwd: projectRoot, timeout_ms: 60000,
  });
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.success, false);
  assert.equal(data.timing.valid, false);
  assert.equal(data.timing.timingMet, false);
  assert.equal(data.defFile, undefined);
  assert.ok(data.errors.length);
  assert.equal(await fs.readFile(path.join(projectRoot, output), 'utf8'), old);
});

test('Integration (PDK): repair SKY130 hold and export the post-CTS powered reference', { skip: !PDK_ROOT }, async () => {
  const res = await handleOpenroadPnr(new ToolRunner(), {
    netlist_file: 'fixtures/counter_sky130.v', top_module: 'counter',
    sdc_file: 'fixtures/counter_sky130.sdc', clock_period_ns: 2,
    platform: 'sky130', core_utilization: 0.35, detail_route: true,
    tapcells: true, pdn: true, cts: true, fillers: true,
    output_def: 'counter_sky130_full_tmp.def', cwd: projectRoot, timeout_ms: 300000,
  });
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.success, true, JSON.stringify(data));
  assert.ok(data.preRepairTiming.valid && data.preRepairTiming.holdSlack < 0);
  assert.ok(data.holdBuffers >= 1);
  assert.equal(data.timing.clockPeriod, 2);
  assert.equal(data.timing.parasitics, 'extracted');
  assert.ok(data.timing.valid && data.timing.timingMet);
  assert.ok(data.timing.setupSlack >= 0 && data.timing.holdSlack >= 0);
  assert.ok(data.routedWires > 0);
  assert.equal(data.routeViolations, 0);
  assert.match(await fs.readFile(path.join(projectRoot, data.spefFile), 'utf8'), /^\*D_NET\s/m);
  const ref = await fs.readFile(path.join(projectRoot, data.poweredSpiceFile), 'utf8');
  assert.match(ref.replace(/\n\+\s*/g, ' '), /^\.subckt counter\b.*\bVSS VDD\b/im);
  assert.match(ref, /^Xclkbuf/m);
  assert.match(ref, /sky130_fd_sc_hd__dlygate/);
});

test('Integration: PNR infers one clock from clk when the SDC is omitted', async () => {
  const res = await handleOpenroadPnr(new ToolRunner(), {
    netlist_file: 'fixtures/counter_netlist.v', top_module: 'counter',
    core_utilization: 0.35, clock_period_ns: 2,
    output_def: 'inferred_sdc_tmp.def', cwd: projectRoot, timeout_ms: 60000,
  });
  const data = JSON.parse(res.content[0].text);
  assert.equal(data.success, true, JSON.stringify(data));
  assert.ok(data.timing.valid);
  assert.equal(data.timing.clockPeriod, 2);
  assert.equal(data.timing.clockCount, 1);
});
