import type { Dir } from '@mermaid-js/core/layout';

/** The equipment kinds a P&ID knows how to draw. Anything else falls back to `block`. */
export const EQUIPMENT_TYPES = [
  'block', 'tank', 'vessel', 'drum', 'column', 'reactor', 'pump', 'compressor',
  'exchanger', 'valve', 'valve3', 'feed', 'product', 'instrument', 'tee',
  // Solar and electrical
  'collector', 'pv', 'inverter', 'battery', 'breaker', 'meter', 'grid', 'consumer',
] as const;
export type EquipmentType = (typeof EQUIPMENT_TYPES)[number];

/**
 * Where an instrument's function is, after ISA-5.1: `field` (a bare circle), `panel` (main control
 * panel, a line through the circle), `dcs` (shared display / control, circle in a square), `plc`
 * (programmable logic, diamond in a square), `computer` (hexagon).
 */
export const INSTRUMENT_LOCATIONS = ['field', 'panel', 'dcs', 'plc', 'computer'] as const;
export type InstrumentLocation = (typeof INSTRUMENT_LOCATIONS)[number];

/**
 * Valve kinds: `gate` (the plain bowtie, default), `globe`, `ball`, `plug`, `butterfly`,
 * `check` (non-return) and `relief` (an angle valve with a spring, discharging sideways).
 */
export const VALVE_KINDS = ['gate', 'globe', 'ball', 'plug', 'butterfly', 'check', 'relief'] as const;
export type ValveKind = (typeof VALVE_KINDS)[number];

export const ACTUATORS = ['diaphragm', 'motor'] as const;
export type ActuatorKind = (typeof ACTUATORS)[number];

export const BORES = ['L', 'T'] as const;
export type Bore = (typeof BORES)[number];

/**
 * Ports of a 3-way valve: `A` the inlet side, `B` the straight-through outlet, `C` the branch
 * (the stem of the T).
 */
export type Port = 'A' | 'B' | 'C';
export const PORTS: readonly Port[] = ['A', 'B', 'C'];

/**
 * Live equipment state, e.g. from Home Assistant: `V-101 = 45%`, `V-101 = closed`,
 * `V-102 = AC` (3-way valve with A and C connected).
 */
export interface EquipmentState {
  /** The value as written, trimmed. */
  raw: string;
  kind: 'position' | 'ports' | 'opening' | 'closing' | 'on' | 'off' | 'unknown' | 'text';
  /** 0 (closed) … 100 (fully open), for `position`. */
  position?: number;
  /** The connected ports, for `ports`; empty when closed. */
  open?: ReadonlySet<Port>;
}

export interface Equipment {
  /** The equipment tag, e.g. `P-101`. */
  id: string;
  type: EquipmentType;
  /** Descriptive name, e.g. `Feed pump`. */
  name?: string;
  state?: EquipmentState;
  /** Instruments only. */
  location?: InstrumentLocation;
  /** Valves only; `gate` when absent. */
  valveKind?: ValveKind;
  /**
   * 3-way valves only: the ball's bore. An `L` port joins the branch C to A or to B; a `T` port
   * also joins A to B, or all three. Absent: any combination is accepted and no bore is drawn.
   */
  bore?: Bore;
  /** A valve with an actuator: driven by a signal line, or given one with `actuator`. */
  actuated?: boolean;
  /** `actuator TAG motor|diaphragm`: the actuator's kind; a diaphragm when absent. */
  actuator?: ActuatorKind;
  /** `class TAG name`: classDef names applied in order, then `style` declarations on top. */
  classes?: string[];
  /** `style TAG fill:#fdd,stroke:#c00`: declarations as written. */
  style?: string[];
  /** `image TAG url [WxH]`: a picture drawn in place of the symbol. */
  image?: { url: string; width: number; height: number };
  /** `icon TAG pack:name [size]`: an Iconify icon (e.g. `mdi:thermometer`) in place of the symbol. */
  icon?: { name: string; size: number };
  /**
   * `shape TAG square|round`: draw the icon or image in a box, with the reading under it.
   * Lines meet a round box on its circle.
   */
  shape?: 'square' | 'round';
  /** `badge TAG id pack:name [= reading]`: a corner badge with its own click, as `TAG.id`. */
  badges?: Badge[];
  /** `gradient TAG 62 °C, 48 °C, 31 °C`: the contents coloured from top to bottom. */
  gradient?: GradientStop[];
  /** `gradient-range TAG 20 70`: this vessel's colour scale, over the diagram's. */
  gradientRange?: [number, number];
  /** `level TAG 73 %`: the liquid level, filled from the bottom. */
  level?: Level;
  /** `coil TAG bottom "Solar coil"`: heat exchanger coils inside the vessel, `TAG.coil1` … */
  coils?: Coil[];
  /** `size TAG 1.5`: the symbol drawn this many times its usual size. */
  size?: number;
  /** `nozzle CV n1 right "CH flow"`: named connection points, reached as `CV.n1`. */
  nozzles?: Nozzle[];
  ast: string;
}

export interface StreamProperty {
  key: string;
  value: string;
}

/**
 * What a line carries: `process` piping (`-->`), an instrument's `connection` to the process
 * (`---`, a thin solid line), an electrical `signal` (`-.->`, `-.-`, dashed), or `electric`
 * power wiring (`==>`, `===`).
 */
export type LineKind = 'process' | 'connection' | 'signal' | 'electric';

/** One point of a vessel's colour gradient: a reading on the colour scale, or a colour. */
export interface GradientStop {
  /** As written, for its mark: `62 °C`. */
  raw: string;
  /** The reading, when the stop starts with a number. */
  value?: number;
  /** A colour given instead of a reading (`#c62828`), checked when drawn. */
  color?: string;
  /** Height from the bottom, 0 … 1: `@25%`, else spread evenly from top to bottom. */
  height: number;
}

/** The side of a symbol a nozzle is on, as drawn (not relative to the flow). */
export type NozzleSide = 'left' | 'right' | 'top' | 'bottom';

/**
 * A named connection point on a piece of equipment. Nozzles on one side are spread evenly along
 * it, in the order they are written; each is drawn as a short stub, with its description.
 */
export interface Nozzle {
  id: string;
  side: NozzleSide;
  label?: string;
  /** A reading shown at the nozzle, as an instrument's: `CV.n1 = 70 °C`. */
  reading?: EquipmentState;
}

/**
 * A heat exchanger coil inside a vessel. Lines reach it as `TAG.coil1`, `TAG.coil2`, … (out of its
 * outlet, into its inlet), or at a chosen end as `TAG.coil1.in`, `TAG.coil1.out`.
 */
export interface Coil {
  /** Height of its middle from the bottom, 0 … 1: top 0.8, middle 0.5, bottom 0.2, or `@NN%`. */
  height: number;
  /** The inlet nozzle's wall (both nozzles', without `sideOut`); when absent, where its line comes from. */
  side?: 'left' | 'right';
  /** The outlet nozzle's wall, when it differs: `coil T-1 bottom left right`. */
  sideOut?: 'left' | 'right';
  /** Shown as a tooltip. */
  name?: string;
  /** Descriptions of its inlet and outlet, drawn beside them like a nozzle's: `in "Solar flow"`. */
  labelIn?: string;
  labelOut?: string;
  /** Readings shown at its inlet and outlet, as an instrument's: `T-1.coil1.in = 66 °C`. */
  readingIn?: EquipmentState;
  readingOut?: EquipmentState;
}

/** A coil's two ends: `TAG.coil1.in`, `TAG.coil1.out`. */
export type CoilEnd = 'in' | 'out';

/** A corner badge on a piece of equipment. The card addresses it as `TAG.id`. */
export interface Badge {
  id: string;
  /** Iconify icon, e.g. `mdi:water`. */
  icon?: string;
  /** The reading or short text shown on the badge. */
  reading?: EquipmentState;
}

/** The coil end line `s` meets at its source or target: as written, else out of its outlet and into its inlet. */
export function coilEnd(s: Stream, atSource: boolean): CoilEnd {
  return (atSource ? s.sourceCoilEnd : s.targetCoilEnd) ?? (atSource ? 'out' : 'in');
}

export interface Level {
  raw: string;
  /** 0 … 100; absent when the level is unknown (`unavailable`). */
  percent?: number;
  /** The liquid's colour without a gradient. */
  color?: string;
}

/** One line between two pieces of equipment or instruments, optionally at a port (`V-1.C`). */
export interface Stream {
  id: string;
  kind: LineKind;
  /** Drawn with an arrowhead at the target. */
  arrow: boolean;
  source: string;
  target: string;
  sourcePort?: Port;
  targetPort?: Port;
  /** A coil inside the source or target vessel (0 = `coil1`): out of its outlet, into its inlet. */
  sourceCoil?: number;
  targetCoil?: number;
  /** The coil end, when written (`T-1.coil1.in`); see `coilEnd`. */
  sourceCoilEnd?: CoilEnd;
  targetCoilEnd?: CoilEnd;
  /** A named nozzle on the source or target (`CV.n1`). */
  sourceNozzle?: string;
  targetNozzle?: string;
  /** The stream tag shown on the line, e.g. `1`. */
  label?: string;
  /** `pipe 1 2"-CW-101-A1`: the line number written along the pipe. */
  lineNumber?: string;
  /**
   * `follow r5 V-1.C`: also shown blocked when this valve port is shut, this valve or breaker
   * is closed or open, or this line (by stream id) is blocked.
   */
  follows?: { eq?: string; port?: Port; line?: string }[];
  /** `linkStyle 3 stroke:#c00` / `style f1 …`: style declarations as written. */
  style?: string[];
  /** `CV f1@--> T-1`: the line's own name, for `class`, `style`, `linkStyle` and `pipe`. */
  name?: string;
  /** `class f1,f2 flow`: classDef names applied in order, before the line's own style. */
  classes?: string[];
  ast: string;
}

/** Where equipment labels sit. `auto` keeps them under a horizontal flow and beside a vertical one. */
export type LabelPlace = 'auto' | 'below' | 'above' | 'beside';

export interface PidModel {
  direction: Dir;
  title?: string;
  /** `labels below`: label position. `below` keeps a vertical diagram narrow enough for a phone. */
  labels: LabelPlace;
  /** `font 16`: label size in px. Absent: the theme size, at most 13. */
  fontSize?: number;
  /** `spacing 40 16`: rank gap, then the gap between columns. Absent: 70 and 50. */
  rankSpacing?: number;
  nodeSpacing?: number;
  /** Declaration order; equipment referenced only by a stream is added as a `block`. */
  equipment: Equipment[];
  streams: Stream[];
  /** Stream tag → its property table (`stream 1 { T: 25 °C, F: 1200 kg/h }`). */
  properties: Map<string, StreamProperty[]>;
  /** `classDef name decl,decl`: style declarations by class name. */
  classDefs: Map<string, string[]>;
  /** `linkStyle default decl,decl`: applied to every line before its own `linkStyle`. */
  linkStyleDefault?: string[];
  /** `gradient-range 20 70`: readings at or below the first are coldest, at or above the second hottest. */
  gradientRange: [number, number];
  /** `gradient-marks off` hides the readings drawn inside vessels. */
  gradientMarks: boolean;
}
