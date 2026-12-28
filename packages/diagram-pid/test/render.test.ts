import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { icons } from '@mermaid-js/plugin-icons';
import { createMermaid } from 'mermaid';
import { describe, expect, it } from 'vitest';
import { boreProblem, declarations, imageUrl, junctions, layoutPid, parsePid, parseState, pid } from '../src/index.js';
import { bumps, clutter, dotsOnJunctions, nearLines, overlappingLines, slantedLines, staleTeeEnds } from '../src/score.js';
import { cost } from '../src/search.js';

const examplesDir = new URL('../../../examples/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, examplesDir), 'utf8');
const example = read('distillation.mmd');

describe('parsePid', () => {
  it('reads equipment, streams and stream properties', () => {
    const { model, diagnostics } = parsePid(example);
    expect(diagnostics).toEqual([]);
    expect(model.direction).toBe('LR');
    expect(model.title).toBe('Simple distillation');
    expect(model.equipment.map((e) => `${e.id}:${e.type}`)).toEqual([
      'F-1:feed', 'T-101:tank', 'P-101:pump', 'E-101:exchanger', 'C-101:column', 'D-1:product', 'B-1:product',
    ]);
    expect(model.streams.map((s) => `${s.source}>${s.target}|${s.label ?? ''}`)).toEqual([
      'F-1>T-101|', 'T-101>P-101|1', 'P-101>E-101|2', 'E-101>C-101|3', 'C-101>D-1|4', 'C-101>B-1|5',
    ]);
    expect(model.properties.get('1')).toEqual([
      { key: 'T', value: '25 °C' },
      { key: 'F', value: '1200 kg/h' },
    ]);
  });

  it('reports unknown equipment types and bad lines', () => {
    const { diagnostics } = parsePid('pid\n  X-1: spaceship\n  ???\n');
    expect(diagnostics.map((d) => d.message)).toEqual([
      expect.stringContaining('Unknown equipment type "spaceship"'),
      expect.stringContaining('Cannot read "???"'),
    ]);
  });
});

describe('equipment state', () => {
  it('reads Home Assistant valve states', () => {
    expect(parseState('closed')).toMatchObject({ kind: 'position', position: 0 });
    expect(parseState('open')).toMatchObject({ kind: 'position', position: 100 });
    expect(parseState('65')).toMatchObject({ kind: 'position', position: 65 });
    expect(parseState('42.5 %')).toMatchObject({ kind: 'position', position: 42.5 });
    expect(parseState('140')).toMatchObject({ kind: 'position', position: 100 });
    expect(parseState('opening')).toMatchObject({ kind: 'opening' });
    expect(parseState('unavailable')).toMatchObject({ kind: 'unknown' });
    expect(parseState('on')).toMatchObject({ kind: 'on' });
    expect(parseState('fault 3')).toMatchObject({ kind: 'text', raw: 'fault 3' });
  });

  it('reads 3-way valve port states', () => {
    for (const [v, ports] of [['AB', 'AB'], ['ca', 'AC'], ['B-C', 'BC'], ['ABC', 'ABC']] as const)
      expect([...parseState(v).open!].sort().join('')).toBe(ports);
    expect(parseState('AA').kind).toBe('text');
  });

  it('attaches streams to 3-way valve ports and states to equipment', () => {
    const { model, diagnostics } = parsePid(read('valves.mmd'));
    expect(diagnostics).toEqual([]);
    const v = model.equipment.find((e) => e.id === 'V-102')!;
    expect(v.type).toBe('valve3');
    expect([...v.state!.open!].sort().join('')).toBe('AB');
    expect(model.streams.map((s) => `${s.source}${s.sourcePort ? '.' + s.sourcePort : ''}>${s.target}${s.targetPort ? '.' + s.targetPort : ''}`)).toEqual([
      'T-101>V-101', 'V-101>P-101', 'P-101>V-102.A', 'V-102.B>E-101', 'E-101>T-102', 'V-102.C>T-102', 'T-102>V-103', 'V-103>D-1',
    ]);
    expect(model.equipment.some((e) => e.id.includes('.'))).toBe(false);
  });
});

describe('instruments', () => {
  it('reads instruments, their locations, values and line kinds', () => {
    const { model, diagnostics } = parsePid(read('instruments.mmd'));
    expect(diagnostics).toEqual([]);
    const tic = model.equipment.find((e) => e.id === 'TIC-101')!;
    expect(tic).toMatchObject({ type: 'instrument', location: 'dcs', name: 'Temp control' });
    expect(tic.state?.raw).toBe('SP 45 °C');
    expect(model.equipment.find((e) => e.id === 'TT-101')?.location).toBeUndefined();
    const kinds = model.streams.map((s) => `${s.source}${s.kind === 'process' ? '>' : s.kind === 'connection' ? '-' : '~'}${s.target}${s.arrow ? '' : '|'}`);
    expect(kinds).toContain('T-101-TT-101|');
    expect(kinds).toContain('TT-101~TIC-101');
    expect(kinds).toContain('TIC-101~TV-101');
    expect(kinds).toContain('S-1>TV-101');
  });

  it('rejects variants on other equipment and unknown locations or kinds', () => {
    const { diagnostics } = parsePid('pid\n  P-1: pump dcs\n  TT-1: instrument somewhere\n  V-1: valve tap\n  A -.- B');
    expect(diagnostics.map((d) => d.message)).toEqual([
      expect.stringContaining('Only instruments (location), valves (kind) and 3-way valves (L or T) take a variant'),
      expect.stringContaining('Unknown instrument location "somewhere"'),
      expect.stringContaining('Unknown valve kind "tap"'),
    ]);
  });
});

describe('valve kinds', () => {
  it('reads kinds, makes signalled valves control valves, but never a relief valve', () => {
    const { model, diagnostics } = parsePid(read('valve-types.mmd') + '\n  FIC-7 -.-> PSV-1\n');
    expect(diagnostics).toEqual([]);
    const kinds = Object.fromEntries(model.equipment.filter((e) => e.type === 'valve').map((e) => [e.id, e.valveKind]));
    expect(kinds).toEqual({ 'V-1': 'gate', 'V-2': 'globe', 'V-3': 'ball', 'V-4': 'plug', 'V-5': 'butterfly', 'V-6': 'check', 'PSV-1': 'relief', 'FV-7': 'globe', 'MV-8': 'ball' });
    expect(model.equipment.find((e) => e.id === 'FV-7')?.actuated).toBe(true);
    expect(model.equipment.find((e) => e.id === 'PSV-1')?.actuated).toBeUndefined();
    expect(model.equipment.find((e) => e.id === 'V-2')?.actuated).toBeUndefined();
  });
});

describe('3-way valve bores', () => {
  const valve = (bore: string, state: string) => {
    const { model, diagnostics } = parsePid(`pid\n  V: valve3 ${bore} = ${state}\n`);
    expect(diagnostics).toEqual([]);
    return model.equipment[0]!;
  };

  it('allows an L port to join C to A or B, or to shut', () => {
    for (const s of ['AC', 'BC', 'closed', 'ca']) expect(boreProblem(valve('L', s)), s).toBeUndefined();
    for (const s of ['AB', 'ABC', 'open']) expect(boreProblem(valve('L', s)), s).toMatch(/L-port/);
  });

  it('allows a T port any two ports or all three, but not to shut', () => {
    for (const s of ['AB', 'AC', 'BC', 'ABC', 'open']) expect(boreProblem(valve('T', s)), s).toBeUndefined();
    expect(boreProblem(valve('t', 'closed'))).toMatch(/T-port/);
  });

  it('accepts anything without a bore, and an unknown state with one', () => {
    expect(boreProblem(valve('', 'ABC'))).toBeUndefined();
    expect(boreProblem(valve('L', 'unavailable'))).toBeUndefined();
  });

  it('rejects other port letters', () => {
    expect(parsePid('pid\n  V: valve3 X\n').diagnostics[0]?.message).toMatch(/Unknown 3-way valve port "X"/);
  });
});

describe('tees', () => {
  it('reads tees as junctions on the pipe', () => {
    const { model, diagnostics } = parsePid(read('junctions.mmd'));
    expect(diagnostics).toEqual([]);
    expect(model.equipment.filter((e) => e.type === 'tee').map((e) => e.id)).toEqual(['J-1', 'J-2', 'J-3']);
    const from = (id: string) => model.streams.filter((s) => s.source === id).map((s) => s.target);
    expect(from('J-1')).toEqual(['FV-102', 'V-101', 'PT-101']);
  });
});

describe('custom styling', () => {
  it('reads classDef, class, style, image and icon', () => {
    const { model, diagnostics } = parsePid(read('custom-styling.mmd') + '\n  style TT-101 stroke-width:2px\n');
    expect(diagnostics).toEqual([]);
    expect(model.classDefs.get('alarm')).toEqual(['fill:#ffcdd2', 'stroke:#d50000', 'stroke-width:3px', 'color:#d50000', 'font-weight:bold']);
    const eq = (id: string) => model.equipment.find((e) => e.id === id)!;
    expect(eq('TT-102').classes).toEqual(['cold']);
    expect(eq('TT-104').classes).toEqual(['cold']);
    expect(eq('TT-101').style).toEqual(['stroke-width:2px']);
    expect(eq('HP-1').image).toEqual({ url: 'assets/heat-pump.png', width: 64, height: 64 });
    expect(eq('PT-103').icon).toEqual({ name: 'mdi:gauge-low', size: 40 });
    expect(pid.icons!(model)).toEqual(['mdi:gauge-low', 'mdi:snowflake-thermometer']);
  });

  it('reads labels, font and spacing', () => {
    const { model, diagnostics } = parsePid('pid TB\n  labels below\n  font 16\n  spacing 40\n  A --> B\n');
    expect(diagnostics).toEqual([]);
    expect(model.labels).toBe('below');
    expect(model.fontSize).toBe(16);
    expect(model.rankSpacing).toBe(40);
    const packed = parsePid('pid TB\n  spacing 36 16\n  A --> B\n');
    expect(packed.diagnostics).toEqual([]);
    expect(packed.model.nodeSpacing).toBe(16);
  });

  it('reads shape and badge, and a badge reading set on its own line', () => {
    const { model, diagnostics } = parsePid(`pid TB
      PT-1: block "Pressure" = 3.66 bar
      icon PT-1 mdi:gauge 36
      shape PT-1 round
      badge PT-1 today mdi:counter
      PT-1.today = 1.2 m³
    `);
    expect(diagnostics).toEqual([]);
    const pt = model.equipment.find((e) => e.id === 'PT-1')!;
    expect(pt.shape).toBe('round');
    expect(pt.badges).toEqual([{ id: 'today', icon: 'mdi:counter', reading: { raw: '1.2 m³', kind: 'text' } }]);
    expect(pid.icons!(model)).toEqual(['mdi:gauge', 'mdi:counter']);
  });

  it('joins relative image paths to pid.imageBase only', () => {
    const ctx = (imageBase?: string) => ({ config: { pid: { imageBase } } }) as never;
    expect(imageUrl('assets/heat-pump.png', ctx('/local/'))).toBe('/local/assets/heat-pump.png');
    expect(imageUrl('./pump.png', ctx('/local'))).toBe('/local/pump.png');
    expect(imageUrl('/local/pump.png', ctx('/local/'))).toBe('/local/pump.png');
    expect(imageUrl('https://example.org/p.png', ctx('/local/'))).toBe('https://example.org/p.png');
    expect(imageUrl('data:image/png;base64,AAAA', ctx('/local/'))).toBe('data:image/png;base64,AAAA');
    expect(imageUrl('assets/heat-pump.png', ctx())).toBe('assets/heat-pump.png');
  });

  it('splits declarations at commas outside parentheses', () => {
    expect(declarations('fill:rgb(1, 2, 3),stroke:#000;')).toEqual(['fill:rgb(1, 2, 3)', 'stroke:#000']);
  });
});

describe('line styles and numbers', () => {
  it('styles lines by index or default, and numbers them by tag or ends', () => {
    const { model, diagnostics } = parsePid(read('junctions.mmd') + '\n  linkStyle default stroke-dasharray:2 2\n');
    expect(diagnostics).toEqual([]);
    expect(model.streams[5]!.style).toEqual(['stroke:#1565c0', 'stroke-width:2.5px']);
    expect(model.streams[6]!.style).toEqual(['stroke:#1565c0', 'stroke-width:2.5px']);
    expect(model.linkStyleDefault).toEqual(['stroke-dasharray:2 2']);
    const numbered = Object.fromEntries(model.streams.filter((s) => s.lineNumber).map((s) => [`${s.source}>${s.target}`, s.lineNumber]));
    expect(numbered).toEqual({
      'T-101>P-101': '4"-P-101-A1',
      'P-101>J-1': '3"-P-102-A1',
      'J-1>V-101': '2"-P-104-A1',
      'E-101>D-1': '3"-P-103-A1',
    });
  });

  it('reports lines that do not exist', () => {
    const { diagnostics } = parsePid('pid\n  A --> B\n  linkStyle 3 stroke:#f00\n  pipe 9 1"-X\n');
    expect(diagnostics.map((d) => d.message)).toEqual([
      expect.stringContaining('linkStyle 3: there are 1 lines'),
      expect.stringContaining('pipe 9: no line'),
    ]);
  });
});

describe('all-capabilities example', () => {
  it('parses cleanly and uses every equipment type, valve kind, bore and instrument location', async () => {
    const { EQUIPMENT_TYPES, INSTRUMENT_LOCATIONS, VALVE_KINDS } = await import('../src/model.js');
    const { model, diagnostics } = parsePid(read('all-capabilities.mmd'));
    expect(diagnostics).toEqual([]);
    const eq = model.equipment;
    expect(new Set(eq.map((e) => e.type))).toEqual(new Set(EQUIPMENT_TYPES));
    expect(new Set(eq.flatMap((e) => (e.type === 'valve' ? [e.valveKind ?? 'gate'] : [])))).toEqual(new Set(VALVE_KINDS));
    expect(new Set(eq.flatMap((e) => (e.type === 'instrument' ? [e.location ?? 'field'] : [])))).toEqual(new Set(INSTRUMENT_LOCATIONS));
    expect(new Set(eq.flatMap((e) => (e.type === 'valve3' ? [e.bore ?? 'none'] : [])))).toEqual(new Set(['L', 'T', 'none']));
    expect(new Set(model.streams.map((s) => `${s.kind}${s.arrow ? '>' : ''}`))).toEqual(
      new Set(['process>', 'connection', 'signal>', 'signal', 'electric>', 'electric']),
    );
    expect(eq.some((e) => e.image) && eq.some((e) => e.icon) && eq.some((e) => e.classes) && eq.some((e) => e.style)).toBe(true);
    expect(model.streams.some((s) => s.lineNumber) && model.streams.some((s) => s.style) && model.linkStyleDefault).toBeTruthy();
    expect(model.streams[13]).toMatchObject({ source: 'HP-1', target: 'E-101', name: 'heat', classes: ['heating'] });
    expect(eq.find((e) => e.id === 'AT-106')?.name).toBe('pH (outlet)');
    expect(eq.some((e) => e.gradient) && eq.some((e) => e.level)).toBe(true);
    expect(eq.some((e) => e.coils) && model.streams.some((s) => s.targetCoil !== undefined) && eq.some((e) => e.size)).toBe(true);
    // The newer statements and their variants, so the example keeps showing all of them.
    const coils = eq.flatMap((e) => e.coils ?? []);
    expect(coils.some((c) => c.side) && coils.some((c) => ![0.2, 0.5, 0.8].includes(c.height))).toBe(true);
    expect(new Set(eq.flatMap((e) => (e.actuator ? [`${e.type}:${e.actuator}`] : [])))).toEqual(
      new Set(['valve:motor', 'valve:diaphragm', 'valve3:motor']),
    );
    expect(eq.some((e) => e.type === 'valve3' && e.actuated && !e.actuator)).toBe(true); // driven by a signal
    expect(new Set(eq.flatMap((e) => (e.state ? [e.state.kind] : [])))).toEqual(
      new Set(['position', 'ports', 'opening', 'closing', 'on', 'off', 'unknown', 'text']),
    );
    expect(eq.find((e) => e.type === 'breaker' && e.state?.raw === 'open')).toBeDefined();
    expect(eq.some((e) => e.gradient?.some((st) => st.color)) && eq.some((e) => e.gradientRange) && eq.some((e) => e.level?.color)).toBe(true);
    expect(eq.some((e) => e.nozzles?.some((z) => z.label)) && model.streams.some((s) => s.sourceNozzle) && model.streams.some((s) => s.targetNozzle)).toBe(true);
    expect(coils.some((c) => c.sideOut)).toBe(true);
  });
});

describe('solar and electrical', () => {
  it('reads power cables and keeps == apart from states', () => {
    const { model, diagnostics } = parsePid(read('solar.mmd'));
    expect(diagnostics).toEqual([]);
    const cables = model.streams.filter((s) => s.kind === 'electric').map((s) => `${s.source}${s.arrow ? '>' : '-'}${s.target}`);
    expect(cables).toEqual(['PV-1>Q-1', 'Q-1>INV-1', 'INV-1-BAT-1', 'INV-1>Q-2', 'Q-2>M-1', 'M-1>G-1', 'Q-2>H-1', 'Q-2>Q-3', 'Q-3>EV-1']);
    expect(model.equipment.find((e) => e.id === 'PV-1')?.state?.raw).toBe('3.4 kW');
    expect(model.equipment.find((e) => e.id === 'Q-2')?.state?.raw).toBe('closed');
  });

  it('reads breakers in the electrical sense: closed conducts', async () => {
    const { breakerClosed } = await import('../src/state.js');
    const b = (state: string) => parsePid(`pid\n  Q: breaker = ${state}\n`).model.equipment[0]!;
    expect(['closed', 'on', 'ON', 'connected'].map((v) => breakerClosed(b(v)))).toEqual([true, true, true, true]);
    expect(['open', 'off', 'tripped'].map((v) => breakerClosed(b(v)))).toEqual([false, false, false]);
    expect(breakerClosed(b('unavailable'))).toBeUndefined();
  });

  it('shows a number on other equipment as written, not as a valve position', () => {
    const { model } = parsePid('pid\n  PV-1: pv = 3.4\n');
    expect(model.equipment[0]!.state?.kind).toBe('position');
  });
});

describe('coil walls', () => {
  it('names the inlet and outlet walls separately, or both with one word', () => {
    const { model, diagnostics } = parsePid('pid\n  T: tank\n  coil T bottom left right "A"\n  coil T top right\n  coil T middle\n');
    expect(diagnostics).toEqual([]);
    expect(model.equipment[0]!.coils).toEqual([
      { height: 0.2, side: 'left', sideOut: 'right', name: 'A' },
      { height: 0.8, side: 'right' },
      { height: 0.5 },
    ]);
  });

  it('puts the inlet on the lower nozzle when asked, on one wall only', async () => {
    const { coilShape } = await import('../src/symbols.js');
    const coil = { height: 0.5 };
    const up = coilShape('tank', coil, 'right', 'right')!;
    const low = coilShape('tank', coil, 'right', 'right', true)!;
    expect(up.inlet.y).toBeLessThan(up.outlet.y);
    expect(low.inlet).toEqual(up.outlet);
    expect(low.outlet).toEqual(up.inlet);
    // Through the tank: the flag does not apply, both nozzles at mid-height.
    const through = coilShape('tank', coil, 'left', 'right', true)!;
    expect(through.inlet.y).toBe(through.outlet.y);
  });
});

describe('coil ends', () => {
  const end = (s: { source: string; sourceCoil?: number; sourceCoilEnd?: string; target: string; targetCoil?: number; targetCoilEnd?: string }) =>
    `${s.source}${s.sourceCoil !== undefined ? `.coil${s.sourceCoil + 1}` : ''}${s.sourceCoilEnd ? `.${s.sourceCoilEnd}` : ''}>` +
    `${s.target}${s.targetCoil !== undefined ? `.coil${s.targetCoil + 1}` : ''}${s.targetCoilEnd ? `.${s.targetCoilEnd}` : ''}`;

  it('reads end descriptions, and lines to a named end either way round', () => {
    const { model, diagnostics } = parsePid(read('coil-ends.mmd'));
    expect(diagnostics).toEqual([]);
    expect(model.equipment.find((e) => e.id === 'T-1')!.coils).toEqual([
      { height: 0.2, name: 'Solar coil', labelIn: 'Solar flow', labelOut: 'Solar return' },
      {
        height: 0.8, name: 'Hot water coil', labelIn: 'DHW in', labelOut: 'DHW out',
        readingIn: expect.objectContaining({ raw: '12 °C' }), readingOut: expect.objectContaining({ raw: '55 °C' }),
      },
    ]);
    expect(model.streams.map(end)).toEqual([
      'SC-1>P-1', 'P-1>T-1.coil1', 'T-1.coil1>R-1', 'TT-1>T-1.coil1.in', 'T-1.coil1.out>TT-2', 'F-1>T-1.coil2', 'T-1.coil2>D-1',
    ]);
    expect(model.equipment.some((e) => e.id.includes('.coil'))).toBe(false);
  });

  it('works out the end of a line without one: out of the outlet, into the inlet', async () => {
    const { coilEnd } = await import('../src/model.js');
    const { model } = parsePid('pid\n  T: tank\n  coil T bottom\n  A --> T.coil1\n  T.coil1 --> B\n  T.coil1.in --- C\n  D --- T.coil1.out\n');
    expect(model.streams.map((s) => [coilEnd(s, true), coilEnd(s, false)])).toEqual([
      ['out', 'in'], ['out', 'in'], ['in', 'in'], ['out', 'out'],
    ]);
  });

  it('reports an end that is not in or out', () => {
    const msgs = parsePid('pid\n  T: tank\n  coil T bottom\n  T.coil1.mid --- X\n').diagnostics.map((d) => d.message);
    expect(msgs).toEqual([expect.stringContaining('T.coil1 has two ends, in and out: there is no "mid"')]);
  });

  it('puts what hangs on the inlet before the vessel and on the outlet after it, tapping the pipe at a dot', async () => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('ce', read('coil-ends.mmd'));
    const x = (id: string) => Number(new RegExp(`data-id="node-${id}"><g transform="translate\\((-?[\\d.]+)`).exec(svg)?.[1]);
    expect(x('TT-1')).toBeLessThan(x('T-1'));
    expect(x('TT-2')).toBeGreaterThan(x('T-1'));
    expect(svg.match(/class="nozzle-label coil-label coil1-(in|out)"/g)).toHaveLength(2);
    expect(svg).toContain('Solar flow');
    // Each thermometer line stops on its pipe, at a dot, rather than running along it.
    expect(svg.match(/class="tee-dot"/g)).toHaveLength(2);
    expect(overlappingLines(svg)).toEqual([]);
    const { off } = dotsOnJunctions(svg);
    expect(off).toEqual([]);
  });

  it('reads readings at coil ends and nozzles, declared before or after them; an empty one shows nothing', () => {
    const { model, diagnostics } = parsePid(
      'pid\n  CV.n1 = 70 °C\n  CV: block\n  nozzle CV n1 right\n  nozzle CV n2 right\n  CV.n2 =\n  T: tank\n  coil T bottom\n  T.coil1.out = unavailable\n  A.B = on\n',
    );
    expect(diagnostics).toEqual([]);
    const cv = model.equipment.find((e) => e.id === 'CV')!;
    expect(cv.nozzles![0]!.reading).toMatchObject({ raw: '70 °C' });
    expect(cv.nozzles![1]!.reading).toBeUndefined();
    expect(model.equipment.find((e) => e.id === 'T')!.coils![0]!.readingOut).toMatchObject({ kind: 'unknown' });
    // A dotted tag that is no nozzle or coil end is still equipment, as before.
    expect(model.equipment.find((e) => e.id === 'A.B')?.state).toMatchObject({ raw: 'on' });
  });

  it('reports readings on a coil without its end, or on a nozzle that is not there', () => {
    const msgs = parsePid('pid\n  T: tank\n  coil T bottom\n  T.coil1 = 5 °C\n  T.coil3.in = 5 °C\n  CV: block\n  nozzle CV n1 left\n  CV.n9 = 1\n').diagnostics.map((d) => d.message);
    expect(msgs).toEqual([
      expect.stringContaining('T.coil1 has two ends: a reading goes on T.coil1.in or .out'),
      expect.stringContaining('T has 1 coil: there is no coil3'),
      expect.stringContaining('CV has no nozzle "n9"'),
    ]);
  });

  it('draws readings in bold next to the line, the description beyond, and ? when unknown', async () => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render(
      'rd',
      'pid LR\n  CV: block\n  nozzle CV n1 right "CH flow"\n  CV.n1 = 70 °C\n  CV.n1 --> D\n  T: tank\n  coil T bottom "S" in "Flow"\n  T.coil1.in = unavailable\n  A --> T.coil1\n',
    );
    // Bold text carries its position on a tspan.
    const y = (text: string) => Number(new RegExp(`y="(-?[\\d.]+)"[^>]*>${text}<`).exec(svg)?.[1]);
    expect(svg).toMatch(/class="reading" [^>]*font-weight="bold"[^>]*>(?:<tspan[^>]*>)?70 °C</);
    expect(svg).toMatch(/class="reading reading-unknown coil-label coil1-in"[^>]*>(?:<tspan[^>]*>)?\?</);
    // The reading sits between the line and the description.
    expect(y('70 °C')).toBeGreaterThan(y('CH flow'));
    expect(y('\\?')).toBeGreaterThan(y('Flow'));
  });

  it('taps a second line at a named nozzle off the first in the same way', async () => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('nt', 'pid LR\n  CV: block\n  nozzle CV n1 right "Flow"\n  TT-1: instrument\n  CV.n1 --> D\n  CV.n1 --- TT-1\n');
    expect(svg.match(/class="tee-dot"/g)).toHaveLength(1);
    expect(overlappingLines(svg)).toEqual([]);
  });
});

describe('follow', () => {
  const src = (state: string, extra = '') => `pid LR
  V-1: valve3 T "Bypass" = ${state}
  T-1: vessel "Buffer"
  coil T-1 bottom "CV coil"
  C-2: tee
  C-3: tee
  A --> C-2
  C-2 r6@--> V-1.A
  V-1.C r3@--> T-1.coil1
  T-1.coil1 r5@--> C-3
  C-3 r7@--> V-1.B
  C-3 r4@--> B
  follow r5 V-1.C
${extra}`;
  const blocked = async (text: string) => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('fw', text);
    const { model } = parsePid(text);
    const idOf = (name: string) => model.streams.find((s) => s.name === name)!.id;
    return (name: string) => new RegExp(`class="stream process stream-blocked[^"]*" data-id="edge-${idOf(name)}"`).test(svg);
  };

  it('shows a line blocked when the valve port it follows is shut, and not when open', async () => {
    const shut = await blocked(src('AB'));
    expect(shut('r3')).toBe(true); // on port C itself
    expect(shut('r5')).toBe(true); // following it
    expect(shut('r4')).toBe(false);
    const open = await blocked(src('AC'));
    expect(open('r3')).toBe(false);
    expect(open('r5')).toBe(false);
  });

  it('follows a line, a valve or a breaker too, and several lines at once; loops end', async () => {
    const extra = '  V-2: valve = closed\n  X --> V-2\n  V-2 x1@--> Y\n  P k1@--> Q\n  P k2@--> R\n  follow k1,k2 V-2\n  follow r4 r5\n  follow r5 r4\n';
    const is = await blocked(src('AB', extra));
    expect([is('k1'), is('k2'), is('r4')]).toEqual([true, true, true]);
    const open = await blocked(src('AC', extra.replace('= closed', '= open')));
    expect([open('k1'), open('r4'), open('r5')]).toEqual([false, false, false]);
  });

  it('reports what it cannot follow', () => {
    const msgs = parsePid(`${src('AB')}  P: pump\n  follow r5 P\n  follow r5 nothing\n  follow zz V-1.C\n  follow r5 r5\n`).diagnostics.map((d) => d.message);
    expect(msgs).toEqual([
      expect.stringContaining('follow P: a pump is never shut'),
      expect.stringContaining('follow nothing: no line, valve port, valve or breaker is called "nothing"'),
      expect.stringContaining('follow: no line is named "zz"'),
      expect.stringContaining('follow: line "r5" cannot follow itself'),
    ]);
  });
});

describe('line order on a side', () => {
  // The home heating installation as of v0.7.1 (templates filled in): cold water came in above
  // the hot water outlet on the buffer's left wall, hopping over it.
  const src = `pid LR\n  CV: block "Central heating" = postrun_ch\n  icon CV mdi:heat-pump-outline 50\n  nozzle CV n1 right "CH flow"\n  nozzle CV n2 right "CH return"\n  nozzle CV n4 left "DHW out"\n  nozzle CV n3 left "DHW in"\n  T-1: vessel "Solar buffer" \n  coil T-1 bottom "CV coil"\n  coil T-1 top right   "Solar coil"\n  gradient T-1 85 °C, 70 °C, 60 °C\n  V-1: valve3 T "Bypass" = AC\n  SC-1: collector "Solar collector"\n  gradient SC-1 0 °C, 0 °C\n  D-1: product "Hot water"    \n  i.T-1: instrument "Buffer temp" = 42.5 °C\n  F-1: feed "Cold water"\n  P-1: pump "VV pump keuken" = on\n  VV-Keuken: block "Vloerverwarming"\n  icon VV-Keuken mdi:heating-coil 48\n  P-2: pump "VV pump studio" = on\n  VV-Studio: block "Vloerverwarming"\n  icon VV-Studio mdi:heating-coil 48\n  P-3: pump "Solar pump"\n  CV-Radiators: block "Radiators"\n  icon CV-Radiators mdi:radiator 48\n  C-1: tee\n  C-2: tee\n  C-3: tee\n  C-4: tee "aaaaaaa"\n  i.T-1 i1@-.- T-1\n  T-1.coil1.in = 12 °C\n  T-1.coil1.out = 24 °C\n  T-1.coil2.in = 12 °C\n  T-1.coil2.out = 24 °C\n  CV.n1 m1@--> C-1\n  C-1 m2@-->|1| P-1\n  stream 1 { 88.0 C }\n  C-1 m3@--> P-2\n  P-1 k1@--> VV-Keuken\n  P-2 s1@--> VV-Studio\n  C-1 m4@--> CV-Radiators\n  T-1 hw1@--> CV.n3\n  VV-Keuken r1@--> C-2\n  VV-Studio r2@--> C-2\n  CV-Radiators r8@--> C-2\n  C-3 r7@--> V-1.B \n  T-1.coil1 r5@--> C-3\n  C-2 r6@--> V-1.A\n  V-1.C r3@--> T-1.coil1\n  C-3 r4@--> CV.n2\n  CV.n4 hw2@--> D-1\n  F-1 cw1@--> T-1\n  SC-1 sh1@--> T-1.coil2.in\n  P-3 sh3@--> SC-1\n  T-1.coil2.out sh2@--> P-3`;

  it('keeps cold water in below the hot water out, and takes the order with the fewest hops', async () => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('order', src);
    // Kept as a benchmark diagram for the clutter score (scripts/score.mjs).
    mkdirSync(new URL('../../../out/', import.meta.url), { recursive: true });
    writeFileSync(new URL('../../../out/home-installation.svg', import.meta.url), svg);
    expect(clutter(svg)).toMatchSnapshot();
    const path = (name: string) => {
      const id = parsePid(src).model.streams.find((s) => s.name === name)!.id;
      const d = new RegExp(`data-id="edge-${id}"[^>]*>\\s*<path d="([^"]+)"`).exec(svg)![1]!;
      return [...d.matchAll(/[ML]\s*(-?[\d.]+)[ ,](-?[\d.]+)/g)].map((m) => ({ x: +m[1]!, y: +m[2]! }));
    };
    const segs = (pts: { x: number; y: number }[]) => pts.slice(1).map((p, k) => [pts[k]!, p] as const);
    const cross = (a: { x: number; y: number }[], b: { x: number; y: number }[]) =>
      segs(a).some(([a0, a1]) =>
        segs(b).some(([b0, b1]) => {
          const [h0, h1, v0, v1] = Math.abs(a0.y - a1.y) < 0.5 ? [a0, a1, b0, b1] : [b0, b1, a0, a1];
          if (Math.abs(h0.y - h1.y) >= 0.5 || Math.abs(v0.x - v1.x) >= 0.5) return false;
          const inside = (p: number, q: number, r: number) => p > Math.min(q, r) + 0.5 && p < Math.max(q, r) - 0.5;
          return inside(v0.x, h0.x, h1.x) && inside(h0.y, v0.y, v1.y);
        }),
      );
    expect(cross(path('cw1'), path('hw1'))).toBe(false);
    const hops = [...svg.matchAll(/<g class="stream [^"]*" data-id="edge-s\d+"[^>]*>\s*<path d="([^"]+)"/g)].reduce((n, m) => n + (m[1]!.match(/A/g) ?? []).length, 0);
    expect(hops).toBeLessThanOrEqual(3);
  });
});

describe('nozzles', () => {
  const src = `pid LR
  CV: block "Central heating"
  icon CV mdi:heat-pump 50
  nozzle CV n1 right "CH flow"
  nozzle CV n2 right "CH return"
  nozzle CV n3 left "DHW in"
  T: tank "Buffer"
  nozzle T top top "Vent"
  nozzle T a right
  nozzle T b right
  nozzle T c right
  nozzle T d right
  nozzle T e right
  CV.n1 --> R
  R --> CV.n2
  F --> CV.n3
  T.a --> X
  T.top --> V
`;

  it('reads nozzles and lines to them', () => {
    const { model, diagnostics } = parsePid(src);
    expect(diagnostics).toEqual([]);
    const cv = model.equipment.find((e) => e.id === 'CV')!;
    expect(cv.nozzles).toEqual([
      { id: 'n1', side: 'right', label: 'CH flow' },
      { id: 'n2', side: 'right', label: 'CH return' },
      { id: 'n3', side: 'left', label: 'DHW in' },
    ]);
    expect(model.streams.map((s) => `${s.source}${s.sourceNozzle ? '.' + s.sourceNozzle : ''}>${s.target}${s.targetNozzle ? '.' + s.targetNozzle : ''}`)).toEqual([
      'CV.n1>R', 'R>CV.n2', 'F>CV.n3', 'T.a>X', 'T.top>V',
    ]);
    expect(model.equipment.some((e) => e.id.includes('.'))).toBe(false);
  });

  it('reports duplicate and unknown nozzles, and nozzles on tees and valves', () => {
    const msgs = parsePid('pid\n  P: pump\n  nozzle P a left\n  nozzle P a right\n  P.zz --> Q\n  J: tee\n  nozzle J x left\n  V: valve\n  nozzle V y left\n').diagnostics.map((d) => d.message);
    expect(msgs).toEqual([
      expect.stringContaining('P already has a nozzle "a"'),
      expect.stringContaining('P has no nozzle "zz"'),
      expect.stringContaining('J is a tee: it has its own connection points'),
      expect.stringContaining('V is a valve: it has its own connection points'),
    ]);
  });

  it('draws stubs with descriptions, ends lines on them, and makes room', async () => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('nz', src);
    expect(svg.match(/class="nozzle nozzle-/g)).toHaveLength(9);
    expect(svg).toContain('<title>CH flow</title>');
    expect(svg.match(/class="nozzle-label"/g)).toHaveLength(4);
    // An icon with nozzles gets an outline to carry them.
    expect(svg).toContain('class="nozzle-frame"');
    // Each line to a nozzle ends on its stub's outer end.
    const stubs = [...svg.matchAll(/class="nozzle nozzle-(\w+)"[\s\S]*?<path d="M[^L]*L(-?[\d.]+),(-?[\d.]+)"/g)].map((m) => ({ id: m[1]!, x: +m[2]!, y: +m[3]! }));
    const ends = [...svg.matchAll(/<g class="stream [^"]*" data-id="edge-(s\d+)"[^>]*>\s*<path d="([^"]+)"/g)].map((m) => {
      const p = [...m[2]!.matchAll(/[ML]\s*(-?[\d.]+)[ ,](-?[\d.]+)/g)].map((q) => ({ x: +q[1]!, y: +q[2]! }));
      return [p[0]!, p[p.length - 1]!];
    });
    const on = (id: string) => {
      const st = stubs.find((z) => z.id === id)!;
      return ends.some((e) => e.some((p) => Math.abs(p.x - st.x) < 1 && Math.abs(p.y - st.y) < 1));
    };
    for (const id of ['n1', 'n2', 'n3', 'a', 'top']) expect(on(id), id).toBe(true);
  });

  it('grows a symbol whose side has more nozzles than room', async () => {
    const { layoutPid } = await import('../src/layout.js');
    void layoutPid;
    const { model } = parsePid(src);
    const t = model.equipment.find((e) => e.id === 'T')!;
    // Five nozzles on the right need (5 + 1) × 18 px; a plain tank is 80 px tall.
    expect(t.nozzles!.filter((z) => z.side === 'right')).toHaveLength(5);
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('nz2', src);
    const scale = /data-id="node-T"[^>]*>\s*<g transform="[^"]*scale\(([\d.]+)/.exec(svg);
    expect(Number(scale?.[1])).toBeCloseTo((6 * 18) / 80, 2);
  });
});

describe('line classes', () => {
  const src = `pid LR
  classDef flow stroke:#ef6c00,stroke-width:2.5px
  classDef back stroke:#5b8fd0
  class f1,f2 flow
  CV f1@--> T-1 f2@--> P-1 --> VV
  VV r1@--> CV
  V: valve = closed
  CV b1@--> V
  class r1 back
  class b1 flow
  style f2 stroke-dasharray:4 2
  linkStyle r1 stroke-width:3px
  pipe f1 22mm-CV-01
  class P-1 flow
`;

  it('names lines with ID@ and applies class, style, linkStyle and pipe by name', () => {
    const { model, diagnostics } = parsePid(src);
    expect(diagnostics).toEqual([]);
    const line = (name: string) => model.streams.find((s) => s.name === name)!;
    expect(model.streams.map((s) => s.name ?? '-')).toEqual(['f1', 'f2', '-', 'r1', 'b1']);
    expect(line('f1')).toMatchObject({ source: 'CV', target: 'T-1', classes: ['flow'], lineNumber: '22mm-CV-01' });
    expect(line('f2')).toMatchObject({ classes: ['flow'], style: ['stroke-dasharray:4 2'] });
    expect(line('r1')).toMatchObject({ classes: ['back'], style: ['stroke-width:3px'] });
    // A class naming something that is not a line still goes to equipment.
    expect(model.equipment.find((e) => e.id === 'P-1')?.classes).toEqual(['flow']);
    expect(model.equipment.some((e) => ['f1', 'f2', 'r1', 'b1'].includes(e.id))).toBe(false);
  });

  it('ignores a class line with no class, as a template choosing nothing leaves it', () => {
    const { model, diagnostics } = parsePid('pid\n  classDef warm stroke:#ef6c00\n  A k1@--> B\n  class k1 warm\n  class k1\n  class k1   \n');
    expect(diagnostics).toEqual([]);
    expect(model.streams[0]!.classes).toEqual(['warm']);
  });

  it('ignores a class that is an unfilled template, keeping the classes before it', () => {
    const { model, diagnostics } = parsePid(
      "pid\n  classDef warm stroke:#ef6c00\n  A k1@--> B\n  class k1 warm\n  class k1 ${if(is_state('switch.p', 'on'), 'hot', 'off')}\n",
    );
    expect(diagnostics).toEqual([]);
    expect(model.streams[0]!.classes).toEqual(['warm']);
  });

  it('reports duplicate names, names shared with equipment, and unknown names', () => {
    const msgs = parsePid('pid\n  A x@--> B\n  B x@--> C\n  C A@--> D\n  linkStyle nope stroke:#f00\n').diagnostics.map((d) => d.message);
    expect(msgs).toEqual([
      expect.stringContaining('Two lines are named "x"'),
      expect.stringContaining('"A" names both a line and a piece of equipment'),
      expect.stringContaining('linkStyle nope: no line is named "nope"'),
    ]);
  });

  it('draws a line in its class, its own style over the class, and blocking over both', async () => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('lc', src);
    const path = (id: string) => new RegExp(`data-id="edge-${id}"[^>]*>\\s*<path ([^>]*)>`).exec(svg)![1]!;
    expect(svg).toMatch(/class="stream process class-flow" data-id="edge-s0"/);
    expect(path('s0')).toContain('stroke="#ef6c00"');
    expect(path('s0')).toContain('stroke-width="2.5px"');
    expect(path('s1')).toContain('stroke-dasharray="4 2"'); // own style on top of the class
    expect(path('s3')).toContain('stroke="#5b8fd0"');
    expect(path('s3')).toContain('stroke-width="3px"'); // own linkStyle over the class
    expect(path('s4')).toContain('stroke-opacity="0.55"'); // into a closed valve: still blocked
    expect(path('s4')).toContain('stroke-dasharray="4 3"');
  });
});

describe('tee dots', () => {
  it('finds junctions: three or more arms, a straight run counting as two', () => {
    // A trunk from the left that splits 40 px further on: up and right.
    const trunk = [{ x: 0, y: 50 }, { x: 40, y: 50 }, { x: 40, y: 0 }];
    const branch = [{ x: 0, y: 50 }, { x: 100, y: 50 }];
    expect(junctions([trunk, branch])).toEqual([{ x: 40, y: 50 }]);
    // A pipe that just continues through a point is not a junction.
    expect(junctions([[{ x: 0, y: 0 }, { x: 50, y: 0 }], [{ x: 50, y: 0 }, { x: 100, y: 0 }]])).toEqual([]);
    // Three lines meeting at one point from three sides is.
    expect(junctions([[{ x: 0, y: 0 }, { x: 50, y: 0 }], [{ x: 50, y: 0 }, { x: 100, y: 0 }], [{ x: 50, y: 0 }, { x: 50, y: 40 }]])).toEqual([{ x: 50, y: 0 }]);
  });
});

describe('actuators', () => {
  it('puts motors and diaphragms on 2- and 3-way valves, and signals on 3-way valves', () => {
    const { model, diagnostics } = parsePid(read('valve-types.mmd'));
    expect(diagnostics).toEqual([]);
    const eq = (id: string) => model.equipment.find((e) => e.id === id)!;
    expect(eq('MV-8')).toMatchObject({ actuated: true, actuator: 'motor' });
    expect(eq('V3-9')).toMatchObject({ actuated: true, actuator: 'motor' });
    expect(eq('V3-10')).toMatchObject({ actuated: true });
    expect(eq('V3-10').actuator).toBeUndefined(); // signal-driven: a diaphragm
    expect(eq('V-1').actuated).toBeUndefined();
  });

  it('refuses actuators on other equipment and relief valves', () => {
    const msgs = parsePid('pid\n  P: pump\n  R: valve relief\n  actuator P motor\n  actuator R motor\n').diagnostics.map((d) => d.message);
    expect(msgs).toEqual([
      expect.stringContaining('P is a pump: actuators go on valves and 3-way valves'),
      expect.stringContaining('R is a relief valve: actuators go on valves and 3-way valves'),
    ]);
  });

  it('lands a signal on a 3-way valve on its actuator, opposite port C', async () => {
    const { endSides } = await import('../src/layout.js');
    const { model } = parsePid(read('valve-types.mmd'));
    const byId = new Map(model.equipment.map((e) => [e.id, e]));
    const signal = model.streams.find((s) => s.source === 'XIC-10')!;
    expect(endSides('LR', signal, byId).target).toBe('top');
    expect(endSides('LR', signal, byId, new Set(['V3-10'])).target).toBe('bottom');
    expect(endSides('TB', signal, byId).target).toBe('right');
  });
});

describe('coils and size', () => {
  it('reads coils, their heights, walls and names, and lines to them', () => {
    const { model, diagnostics } = parsePid(read('coils.mmd'));
    expect(diagnostics).toEqual([]);
    const t = model.equipment.find((e) => e.id === 'T-1')!;
    expect(t.coils).toEqual([
      { height: 0.2, name: 'Solar coil' },
      { height: 0.5, name: 'Heat pump coil' },
      { height: 0.8, side: 'right', name: 'Hot water coil' },
    ]);
    const at = (s: { source: string; sourceCoil?: number; target: string; targetCoil?: number }) =>
      `${s.source}${s.sourceCoil !== undefined ? `.coil${s.sourceCoil + 1}` : ''}>${s.target}${s.targetCoil !== undefined ? `.coil${s.targetCoil + 1}` : ''}`;
    expect(model.streams.map(at)).toEqual(['SC-1>P-1', 'P-1>T-1.coil1', 'T-1.coil1>R-1', 'HP-1>T-1.coil2', 'T-1.coil2>R-2', 'F-1>T-1.coil3', 'T-1.coil3>D-1']);
    expect(model.equipment.some((e) => e.id.includes('.coil'))).toBe(false);
    expect(parsePid('pid\n  T: tank\n  coil T @35%\n').model.equipment[0]!.coils).toEqual([{ height: 0.35 }]);
  });

  it('reports coils that do not exist or cannot be', () => {
    const msgs = parsePid('pid\n  T: tank\n  P: pump\n  coil T bottom\n  coil P top\n  X --> T.coil2\n  size T 9\n').diagnostics.map((d) => d.message);
    expect(msgs).toEqual([
      expect.stringContaining('size T 9: use a factor from 0.5 to 3'),
      expect.stringContaining('T has 1 coil: there is no coil2'),
      expect.stringContaining('P is a pump: coils go in tank, vessel, drum, column, reactor'),
    ]);
  });

  it('grows vessels with coils, and takes size', async () => {
    const { scaleOf } = await import('../src/symbols.js');
    const eq = (src: string) => parsePid(`pid\n  T: tank\n${src}`).model.equipment[0]!;
    expect(scaleOf(eq(''))).toBe(1);
    expect(scaleOf(eq('  coil T top\n'))).toBe(1.25);
    expect(scaleOf(eq('  coil T top\n  coil T bottom\n'))).toBe(1.5);
    expect(scaleOf(eq('  coil T top\n  coil T middle\n  coil T bottom\n'))).toBe(1.8);
    expect(scaleOf(eq('  coil T top\n  size T 2.2\n'))).toBe(2.2);
  });
});

describe('gradients and levels', () => {
  it('reads stops top to bottom, heights, colours and unknown readings', async () => {
    const { parseStops, parseLevel } = await import('../src/parser.js');
    expect(parseStops('64 °C, 52 °C, 38 °C')).toEqual([
      { raw: '64 °C', value: 64, height: 1 },
      { raw: '52 °C', value: 52, height: 0.5 },
      { raw: '38 °C', value: 38, height: 0 },
    ]);
    expect(parseStops('61 °C @90%, #1565c0, unavailable @10%')).toEqual([
      { raw: '61 °C', value: 61, height: 0.9 },
      { raw: '#1565c0', color: '#1565c0', height: 0.5 },
      { raw: 'unavailable', height: 0.1 },
    ]);
    expect(parseStops('47 °C')).toEqual([{ raw: '47 °C', value: 47, height: 0.5 }]);
    // Stops are separated by commas, so readings use a decimal point (as Home Assistant states do).
    expect(parseStops('rgb(1, 2, 3), 48.5 °C')).toMatchObject([{ color: 'rgb(1, 2, 3)' }, { value: 48.5 }]);
    expect(parseLevel('73 %')).toEqual({ raw: '73 %', percent: 73 });
    expect(parseLevel('140 #ffb74d')).toEqual({ raw: '140', percent: 100, color: '#ffb74d' });
    expect(parseLevel('unavailable')).toEqual({ raw: 'unavailable' });
  });

  it('reads ranges and marks, and refuses fills on equipment without an inside', () => {
    const { model, diagnostics } = parsePid(read('gradients.mmd'));
    expect(diagnostics).toEqual([]);
    expect(model.gradientRange).toEqual([20, 70]);
    expect(model.equipment.find((e) => e.id === 'T-8')?.gradientRange).toEqual([35, 60]);
    expect(parsePid(read('gradients-no-marks.mmd')).model).toMatchObject({ gradientMarks: false, gradientRange: [15, 65] });
    const bad = parsePid('pid\n  P-1: pump\n  level P-1 50 %\n  gradient-range 5 5\n').diagnostics.map((d) => d.message);
    expect(bad).toEqual([
      expect.stringContaining('gradient-range needs two different numbers'),
      expect.stringContaining('P-1 is a pump: gradient and level work on tank, vessel, drum, column, reactor'),
    ]);
  });

  it('maps readings onto the colour scale, either way round', async () => {
    const { scaleColour } = await import('../src/render.js');
    expect(scaleColour(20, [20, 70])).toEqual([0x15, 0x65, 0xc0]);
    expect(scaleColour(70, [20, 70])).toEqual([0xc6, 0x28, 0x28]);
    expect(scaleColour(99, [20, 70])).toEqual([0xc6, 0x28, 0x28]);
    expect(scaleColour(20, [70, 20])).toEqual([0xc6, 0x28, 0x28]);
  });
});

describe('Mermaid v13 integration', () => {
  it('detects and renders a pid to SVG', async () => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    expect(mermaid.detectType(example)).toBe('pid');
    const { svg } = await mermaid.render('pid1', example);
    expect(svg).toContain('mermaid-pid');
    for (const tag of ['T-101', 'P-101', 'C-101', '1200 kg/h']) expect(svg).toContain(tag);
  });

  it('renders every example, marking shut ports and blocked streams', async () => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid, icons]);
    mermaid.registerIconPacks([{ name: 'mdi', loader: () => import('@iconify-json/mdi/icons.json').then((m) => m.default) }]);
    const out = new URL('../../../out/', import.meta.url);
    mkdirSync(out, { recursive: true });
    const scores: Record<string, ReturnType<typeof clutter>> = {};
    for (const file of readdirSync(examplesDir).filter((f) => f.endsWith('.mmd') && !f.startsWith('.'))) {
      const { svg } = await mermaid.render(file.replace(/\W/g, '-'), read(file));
      writeFileSync(new URL(file.replace(/\.mmd$/, '.svg'), out), svg);
      if (file === 'instruments.mmd') {
        expect(svg).toContain('instrument-letters');
        for (const t of ['TIC', 'FQI', '42.5 °C', 'SP 45 °C', '1284 m³']) expect(svg).toContain(t);
        expect(svg).toMatch(/class="equipment instrument state-unknown"/); // PT-103 unavailable
        expect(svg.match(/class="stream signal"/g)).toHaveLength(2);
        expect(svg.match(/class="stream connection"/g)).toHaveLength(4);
      }
      // No two different lines drawn on top of each other or just beside, and no small steps in any line.
      expect(overlappingLines(svg), file).toEqual([]);
      expect(nearLines(svg), file).toEqual([]);
      expect(bumps(svg), file).toEqual([]);
      expect(slantedLines(svg), file).toEqual([]);
      scores[file] = clutter(svg);
      if (read(file).includes(': tee')) {
        // Tee dots mark where the lines actually join, never a straight run.
        const { dots, off } = dotsOnJunctions(svg);
        expect(dots, file).toBeGreaterThan(0);
        expect(off, file).toEqual([]);
        // …and the tee's lines start or end at the dot, so a line's colour changes there.
        expect(staleTeeEnds(svg), file).toEqual([]);
      }
      if (file === 'valve-types.mmd') {
        // PSV-1 is closed, as relief valves are in service: its lines stay solid.
        const psvLines = svg.match(/<g class="stream process[^"]*" data-id="edge-s1[56]"/g) ?? [];
        expect(psvLines).toHaveLength(2);
        expect(psvLines.join('')).not.toContain('stream-blocked');
        expect(svg).toMatch(/class="equipment valve state-closed"/);
      }
      if (file === 'valve-types.mmd') {
        // Three motors: MV-8, V3-9, and the M glyph is drawn as a path inside each circle.
        expect(svg.match(/data-id="node-(MV-8|V3-9)"/g)).toHaveLength(2);
      }
      if (file === 'home-heating.mmd') {
        // The real installation: 20 named pipes, CV's four described nozzles, three tees. Outside
        // Home Assistant the live classes are not filled in, so only the fixed ones apply.
        expect(svg).not.toContain('stream electric');
        expect(svg.match(/class="stream process/g)).toHaveLength(20);
        expect(svg.match(/class="stream process class-warm"/g)).toHaveLength(7);
        expect(svg.match(/class="stream process( stream-blocked)? class-return"/g)).toHaveLength(8);
        expect(svg.match(/class="nozzle nozzle-n\d"/g)).toHaveLength(4);
        for (const label of ['CH flow', 'CH return', 'DHW in', 'DHW out']) expect(svg).toContain(`<title>${label}</title>`);
        expect(svg.match(/class="tee-dot"/g)!.length).toBeGreaterThanOrEqual(3);
      }
      if (file === 'coils.mmd') {
        expect(svg.match(/class="coil coil\d"/g)).toHaveLength(3);
        expect(svg).toContain('<title>Solar coil</title>');
        expect(svg).toContain('scale(1.8,1.8)');
      }
      if (file === 'solar.mmd') {
        expect(svg.match(/class="stream electric/g)).toHaveLength(9);
        expect(svg.match(/class="stream electric stream-blocked"/g)).toHaveLength(2); // around the open Q-3
        expect(svg.match(/class="blade blade-closed"/g)).toHaveLength(2);
        expect(svg.match(/class="blade blade-open"/g)).toHaveLength(1);
        expect(svg).toContain('stroke="#ef6c00"');
        expect(svg).toContain('3.4 kW');
      }
      if (file === 'gradients.mmd') {
        expect(svg.match(/class="equipment [a-z]+ has-gradient/g)!.length).toBe(9);
        expect(svg.match(/class="level"/g)).toHaveLength(6); // T-6, T-7, T-8, V-1, D-1, R-1; T-9's is unknown
        expect(svg).toContain('62 %');
        expect(svg.match(/<g class="fill"/g)).toHaveLength(13); // every vessel with a gradient or level (T-9 empty)
        expect(svg.split('<g class="fill">').slice(1).join('').match(/<rect /g)!.length).toBeGreaterThan(300);
      }
      if (file === 'gradients-no-marks.mmd') {
        expect(svg).not.toContain('gradient-value');
        expect(svg).not.toContain('level-value');
        expect(svg).toContain('class="level"');
      }
      if (file === 'custom-styling.mmd') {
        expect(svg).toContain('class-alarm');
        expect(svg).toContain('#d50000');
        expect(svg).toContain('stroke-width="3px"');
        expect(svg).toMatch(/<image class="custom-image" href="assets\/heat-pump.png"/);
        expect(svg.match(/class="custom-icon"/g)).toHaveLength(2);
      }
      if (file === 'junctions.mmd') {
        expect(svg.match(/class="line-number"/g)).toHaveLength(4);
        expect(svg).toContain('4&quot;-P-101-A1');
        expect(svg).toContain('stroke="#1565c0"');
        expect(svg.match(/class="equipment tee"/g)).toHaveLength(3);
        // Tees carry no labels, and lines into a tee have no arrowhead: 13 lines, 8 arrowheads
        // (3 into tees, 2 instrument connections without one).
        expect(svg).not.toContain('>J-1<');
        expect(svg.match(/class="stream /g)).toHaveLength(13);
      }
      if (file === 'three-way-valves.mmd') {
        expect(svg.match(/class="bore bore-L"/g)).toHaveLength(2);
        expect(svg.match(/class="bore bore-T"/g)).toHaveLength(2);
        expect(svg).toContain('state-invalid');
        expect(svg).toContain('not possible on an L-port valve');
      }
      if (file === 'valves.mmd') {
        expect(svg).toContain('port-C port-shut');
        expect(svg).toContain('state-closed');
        expect(svg.match(/stream process stream-blocked/g)).toHaveLength(3); // V-102.C→, →V-103, V-103→
      }
    }
    // Step 2 of PLAN.md shows its effect as a diff of this snapshot.
    expect(scores).toMatchSnapshot();
  });
});

describe('layout search', () => {
  // The same plugin without the search: today's one-at-a-time choices.
  const guessOnly = { ...pid, layout: layoutPid };
  const renderAll = async (plugin: typeof pid) => {
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([plugin, icons]);
    mermaid.registerIconPacks([{ name: 'mdi', loader: () => import('@iconify-json/mdi/icons.json').then((m) => m.default) }]);
    const out: Record<string, string> = {};
    for (const file of readdirSync(examplesDir).filter((f) => f.endsWith('.mmd') && !f.startsWith('.')))
      out[file] = (await mermaid.render(file.replace(/\W/g, '-'), read(file))).svg;
    return out;
  };

  it('never draws an example worse than the first guess, and some better', async () => {
    const guessed = await renderAll(guessOnly);
    const searched = await renderAll(pid);
    const better = Object.keys(guessed).filter((f) => {
      expect(cost(searched[f]!), f).toBeLessThanOrEqual(cost(guessed[f]!));
      return cost(searched[f]!) < cost(guessed[f]!);
    });
    expect(better.length).toBeGreaterThanOrEqual(3);
    // The coils example loses hops.
    expect(clutter(searched['coils.mmd']!).hops).toBeLessThan(clutter(guessed['coils.mmd']!).hops);
  });

  it('draws the same text the same way every time', async () => {
    expect(await renderAll(pid)).toEqual(await renderAll(pid));
  });
});

describe('vessel ends', () => {
  it('meets a vertical vessel on the drawn top and bottom', async () => {
    const src = 'pid TB\n  F: feed\n  T: vessel\n  P: pump\n  F --> T\n  T --> P\n';
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('ves', src);
    const body = /data-id="node-T"[\s\S]*?<g transform="translate\(([-\d.]+),([-\d.]+)\)(?: scale\(([-\d.]+))?/.exec(svg);
    expect(body).toBeTruthy();
    const scale = body![3] ? +body![3] : 1;
    const cx = +body![1]! + 25 * scale;
    // The capsule head is inset from the symbol box: top at 10, bottom at 80, in a 90 px vessel.
    const top = +body![2]! + 10 * scale;
    const bottom = +body![2]! + 80 * scale;
    const ends = [...svg.matchAll(/<g class="stream [^"]*" data-id="edge-(s\d+)"[^>]*>\s*<path d="([^"]+)"/g)].flatMap((m) => {
      const p = [...m[2]!.matchAll(/[ML]\s*(-?[\d.]+)[ ,](-?[\d.]+)/g)].map((q) => ({ x: +q[1]!, y: +q[2]! }));
      return [p[0]!, p[p.length - 1]!];
    });
    expect(ends.some((p) => Math.abs(p.x - cx) < 1 && Math.abs(p.y - top) < 1.5)).toBe(true);
    expect(ends.some((p) => Math.abs(p.x - cx) < 1 && Math.abs(p.y - bottom) < 1.5)).toBe(true);
  });

  it('starts vessel nozzle stubs on the drawn top and bottom', async () => {
    const src = 'pid TB\n  F: feed\n  T: vessel\n  size T 2.5\n  nozzle T in top\n  nozzle T out bottom\n  P: pump\n  F --> T.in\n  T.out --> P\n';
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('vesn', src);
    const body = /data-id="node-T"[\s\S]*?<g transform="translate\(([-\d.]+),([-\d.]+)\) scale\(([-\d.]+)/.exec(svg);
    expect(body).toBeTruthy();
    const scale = +body![3]!;
    const top = +body![2]! + 10 * scale;
    const bottom = +body![2]! + 80 * scale;
    const stubs = [...svg.matchAll(/class="nozzle nozzle-(?:in|out)"><path d="M[-\d.]+,([-\d.]+)L/g)].map((m) => +m[1]!);
    expect(stubs.some((y) => Math.abs(y - top) < 1.5)).toBe(true);
    expect(stubs.some((y) => Math.abs(y - bottom) < 1.5)).toBe(true);
  });

  it('keeps a straight drop on the centre when another line shares that side', async () => {
    const src = [
      'pid TB',
      'labels below',
      'P: pump',
      'T: vessel',
      'R: feed',
      'A: pump',
      'B: pump',
      'P --> T',
      'R --> T',
      'T --> A',
      'T --> B',
    ].join('\n');
    const mermaid = createMermaid();
    await mermaid.registerExternalDiagrams([pid]);
    const { svg } = await mermaid.render('straight-share', src);
    const body = /data-id="node-T"[\s\S]*?<g transform="translate\(([-\d.]+),([-\d.]+)\)/.exec(svg);
    expect(body).toBeTruthy();
    const cx = +body![1]! + 25;
    const path = (id: string) => new RegExp(`data-id="edge-${id}"[^>]*>\\s*<path d="([^"]+)"`).exec(svg)![1]!;
    const xs = (d: string) => [...d.matchAll(/[ML]\s*(-?[\d.]+)[ ,](-?[\d.]+)/g)].map((m) => +m[1]!);
    // The pump drops straight into the vessel. The side feed meets the vessel off centre.
    expect(xs(path('s0')).every((x) => Math.abs(x - cx) < 1.5)).toBe(true);
    const topEnd = [...path('s1').matchAll(/[ML]\s*(-?[\d.]+)[ ,](-?[\d.]+)/g)].at(-1)!;
    expect(Math.abs(+topEnd[1]! - cx)).toBeGreaterThan(2);
  });
});
