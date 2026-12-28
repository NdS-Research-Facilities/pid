import type { RenderContext } from '@mermaid-js/core';
import type { Point } from '@mermaid-js/core/layout';
import type { PathData, SafeValue, SvgWriter } from '@mermaid-js/core/svg';
import {
  checkColor,
  checkImageUrl,
  checkStyle,
  pathBuilder,
  px,
  rotate,
  scale,
  styleScope,
  styleText,
  themeStyleSheet,
  transforms,
  translate,
  writeFragment,
  type Attrs,
} from '@mermaid-js/core/svg';
import type { MeasuredLabel } from '@mermaid-js/core/text';
import type { LayoutModelNode, Side } from '@mermaid-js/core/layout';
import { hopPaths } from '@mermaid-js/core/layout/hops';
import { ARROW, capsuleEndDepth, coilKey, coilLabelKey, drawsArrow, endSides, LABEL_GAP, LINE_NUMBER_GAP, nozzlePoints, type NodePlacement, type PidLayout } from './layout.js';
import { coilEnd, PORTS, type CoilEnd, type Equipment, type EquipmentState, type EquipmentType, type PidModel, type Port, type Stream } from './model.js';
import { boreProblem, breakerClosed, connectedPorts, portOpen } from './state.js';
import { coilShape, interiorOf, symbolFor, VALVE3_ACTUATOR_DROP, type Interior, type SymbolDef, type SymbolPart } from './symbols.js';

const DASH = '4 3' as SafeValue;
const SIGNAL_DASH = '7 3' as SafeValue;

/** Line weights: process piping heavy, instrument connections and signals light. */
const WEIGHT = { process: 1.6, connection: 1, signal: 1, electric: 1.8 } as const;
/** Power wiring's own colour, so cables stand apart from pipes and signals; `linkStyle` overrides. */
const CABLE = '#ef6c00';

/** Writes the whole `<svg>` document for a laid-out P&ID. */
export function renderPid(model: PidModel, layout: PidLayout, ctx: RenderContext, w: SvgWriter): void {
  const { theme, idPrefix } = ctx;
  const paint = {
    line: theme.color('lineColor'),
    border: theme.color('nodeBorder'),
    bg: theme.color('mainBkg'),
    text: theme.color('primaryTextColor'),
    labelBg: theme.color('edgeLabelBackground'),
  };

  const width = Math.max(1, Math.ceil(layout.width));
  const height = Math.max(1, Math.ceil(layout.height));
  const auto = theme.autoDeclarations();
  w.open('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    class: 'mermaid mermaid-pid',
    viewBox: [0, 0, width, height],
    width: '100%',
    role: 'img',
    'aria-roledescription': 'pid',
    'aria-labelledby': model.title ? `${idPrefix}-title` : undefined,
    'data-mermaid-version': ctx.version,
    'data-p': auto ? styleScope(idPrefix) : undefined,
    style: styleText({ 'max-width': px(width) }, theme.rootStyleText()),
    'font-family': theme.font(),
  });
  if (auto) w.styleSheet(themeStyleSheet(styleScope(idPrefix), auto.light, auto.dark));
  if (model.title) {
    w.open('title', { id: `${idPrefix}-title` });
    w.text(model.title);
    w.close();
  }

  const byId = new Map(model.equipment.map((e) => [e.id, e]));

  const mirrored = new Set([...layout.placements].flatMap(([id, p]) => (p.mirror ? [id] : [])));
  // A pump or tank a little off the vessel it feeds can share that vessel's centre line, so the
  // line between them runs straight. Done before the lines are attached.
  alignStacked(model, layout, byId);
  // Streams first, so equipment sits on top of line ends. Their routes are settled before any is
  // drawn, so lines that cross without joining can hop over each other.
  const slots = planSlots(model, layout, byId, mirrored);
  const routes = model.streams.flatMap((s) => {
    const edge = layout.edges.get(s.id);
    if (!edge || edge.points.length < 2) return [];
    const pts = edge.points.map((p) => ({ x: p.x, y: p.y }));
    const sides = endSides(model.direction, s, byId, mirrored, layout.coilSides);
    const fixedAt = (id: string, nozzle: string | undefined, coil: number | undefined, end: CoilEnd) =>
      nozzleAt(layout, byId.get(id), nozzle) ?? coilNozzle(layout, byId.get(id), coil, end === 'out' ? 'outlet' : 'inlet');
    const srcFixed = fixedAt(s.source, s.sourceNozzle, s.sourceCoil, coilEnd(s, true));
    const tgtFixed = fixedAt(s.target, s.targetNozzle, s.targetCoil, coilEnd(s, false));
    // An end is free when nothing pins where the line meets it: then a straight line can move to
    // suit the other end, rather than step.
    const free = (id: string, fixed: Point | undefined, side: Side | undefined, slot: number | undefined) =>
      !fixed && !side && slot === undefined && byId.get(id)?.type !== 'tee' ? byId.get(id) : undefined;
    const srcSlot = slots.get(`${s.id}:source`);
    const tgtSlot = slots.get(`${s.id}:target`);
    attach(pts, false, layout, byId.get(s.source), sides.source, srcFixed, portDepth(layout, s.source, s.sourcePort), srcSlot, free(s.target, tgtFixed, sides.target, tgtSlot));
    attach(pts, true, layout, byId.get(s.target), sides.target, tgtFixed, portDepth(layout, s.target, s.targetPort), tgtSlot, free(s.source, srcFixed, sides.source, srcSlot));
    const others = [...layout.nodes].filter(([id]) => id !== s.source && id !== s.target).map(([, n]) => n);
    if (byId.get(s.source)?.type === 'tee') bendAtTee(pts, false, others);
    if (byId.get(s.target)?.type === 'tee') bendAtTee(pts, true, others);
    const drawn = dedupe(pts);
    return [{ s, edge, pts, drawn, d: polyline(drawn) }];
  });
  separateOverlaps(routes, byId);
  // Where each tee's lines actually join, as drawn: its dots go there.
  const teeDots = new Map<string, Point[]>();
  for (const eq of model.equipment) {
    if (eq.type !== 'tee') continue;
    const paths = routes.filter((r) => r.s.source === eq.id || r.s.target === eq.id).map((r) => r.drawn);
    const node = layout.nodes.get(eq.id);
    const found = junctions(paths);
    teeDots.set(eq.id, found.length || !node ? found : [{ x: node.x, y: node.y }]);
    // The tee's lines start or end at its dots, not along a stub to its layout position (where a
    // line's colour would change instead).
    if (found.length) joinAtDots(routes.filter((r) => r.s.source === eq.id || r.s.target === eq.id), eq.id, found);
  }
  for (const [id, dots] of tapsAtSharedEnds(routes, byId)) teeDots.set(id, [...(teeDots.get(id) ?? []), ...dots]);
  const hopped = hopPaths(
    routes.map((r) => r.d),
    'arc',
  );

  w.open('g', { class: 'streams' });
  routes.forEach(({ s, edge, pts, d }, i) => {
    const blocked = (s.kind === 'process' || s.kind === 'electric') && isBlocked(s, byId, model.streams);
    // linkStyle: `default` first, then the line's own; Mermaid checks every declaration.
    // `linkStyle default`, then the line's classes, then its own `linkStyle` / `style`.
    const decls = [
      ...(model.linkStyleDefault ?? []),
      ...(s.classes ?? []).flatMap((c) => model.classDefs.get(c) ?? []),
      ...(s.style ?? []),
    ];
    const { fill: _fill, stroke, ...lineStyle } = decls.length ? checkStyle(decls, (wn) => ctx.warn(wn)).shape : ({} as Attrs);
    const ink = (stroke as Paint['line'] | undefined) ?? (s.kind === 'electric' ? checkColor(CABLE)! : paint.line);
    const lineClasses = (s.classes ?? []).map((c) => ` class-${c}`).join('');
    w.open('g', { class: `stream ${s.kind}${blocked ? ' stream-blocked' : ''}${lineClasses}`, 'data-id': s.ast });
    w.leaf('path', {
      d: hopped[i] ?? d,
      fill: 'none',
      stroke: ink,
      'stroke-width': WEIGHT[s.kind],
      'stroke-dasharray': s.kind === 'signal' ? SIGNAL_DASH : undefined,
      ...lineStyle,
      // A blocked line stays dashed and faded whatever its style says: that is live state.
      ...(blocked ? { 'stroke-dasharray': DASH, 'stroke-opacity': 0.55 } : {}),
    });
    if (drawsArrow(s, byId))
      w.leaf('path', { d: arrowHead(pts[pts.length - 2]!, pts[pts.length - 1]!), fill: ink, stroke: 'none' });
    const number = layout.lineNumbers.get(s.id);
    if (number) {
      const at = edge.label ? onRoute(edge.label, pts) : longestMiddle(pts);
      drawLineNumber(w, number, pts, at, layout.edgeLabels.get(s.id), ink, layout.fontSize - 3);
    }
    const lbl = layout.edgeLabels.get(s.id);
    if (lbl && edge.label) {
      const at = onRoute(edge.label, pts);
      w.leaf('rect', {
        class: 'stream-label',
        x: r(at.x - lbl.width / 2),
        y: r(at.y - lbl.height / 2),
        width: lbl.width,
        height: lbl.height,
        rx: 3,
        fill: paint.labelBg,
        stroke: paint.border,
        'stroke-width': 0.8,
      });
      w.label(lbl.box, at.x, at.y, { fill: paint.text, 'font-size': layout.fontSize - 2 });
    }
    w.close();
  });
  w.close();

  w.open('g', { class: 'equipment' });
  for (const eq of model.equipment) {
    const node = layout.nodes.get(eq.id);
    const place = layout.placements.get(eq.id);
    if (!node || !place) continue;
    const sym = symbolFor(eq);
    const left = node.x - place.width / 2;
    const top = node.y - place.height / 2;
    const look = stateLook(eq);
    const styled = styleFor(eq, model, paint, ctx);
    const classes = [
      'equipment',
      eq.type,
      ...look.classes,
      ...(eq.gradient ? ['has-gradient'] : []),
      ...(eq.level ? ['has-level'] : []),
      ...(eq.classes ?? []).map((c) => `class-${c}`),
    ];
    w.open('g', { class: classes.join(' '), 'data-id': eq.ast });
    const turned =
      place.turn === 90
        ? transforms(translate(r(left + place.width), r(top)), rotate(90))
        : place.turn === -90
          ? transforms(translate(r(left), r(top + place.height)), rotate(-90))
          : translate(r(left), r(top));
    // Then the symbol's scale, and mirroring across the flow, both in its own coordinates.
    const scaled = place.scale !== 1 ? transforms(turned, scale(place.scale)) : turned;
    w.open('g', { transform: place.mirror ? transforms(scaled, translate(0, sym.height), scale(1, -1)) : scaled });
    if (eq.image || eq.icon) drawCustom(w, eq, place, look, styled, ctx, layout.fontSize);
    // A tee's dots are drawn where its lines join (below), not at its own position.
    for (const part of eq.type === 'tee' ? [] : sym.parts) {
      // Lettering stays readable: undo the symbol's turn and mirror around the letter's centre.
      const keep = part.upright && (place.turn || place.mirror) ? part.upright : undefined;
      if (keep) {
        const unturn = place.turn ? rotate(-place.turn, keep.x, keep.y) : undefined;
        const unmirror = place.mirror ? transforms(translate(0, 2 * keep.y), scale(1, -1)) : undefined;
        const parts = [unmirror, unturn].filter((t): t is NonNullable<typeof t> => t !== undefined);
        w.open('g', { transform: parts.length === 1 ? parts[0]! : transforms(...parts) });
      }
      drawPart(w, part, eq, look, styled.paint, styled.shape, place.scale);
      if (keep) w.close();
    }
    const inside = (eq.gradient || eq.level) && interiorOf(eq.type);
    const fillMarks = inside ? drawFill(w, eq, inside, sym, model, layout, styled, ctx, { x: left, y: top }, place.scale) : undefined;
    if (eq.coils) drawCoils(w, eq, layout, styled.paint, place.scale);
    if (eq.type === 'valve3') drawBore(w, eq, styled.paint);
    if (eq.type === 'breaker') drawBlade(w, eq, styled.paint);
    w.close();
    fillMarks?.();
    if (eq.nozzles?.length) drawNozzles(w, eq, place, node, styled, layout.fontSize - 3);
    if (eq.coils?.some((c) => c.labelIn || c.labelOut || c.readingIn || c.readingOut)) drawCoilLabels(w, eq, layout, place, styled, layout.fontSize - 3);
    for (const p of teeDots.get(eq.id) ?? []) w.leaf('circle', { class: 'tee-dot', cx: r(p.x), cy: r(p.y), r: 3.5, fill: styled.paint.border, stroke: 'none' });
    if (place.labels.bubble) drawBubble(w, place.labels.bubble, node, styled.text);
    drawLabels(w, layout, node, place, styled.text);
    if (eq.badges?.length) drawBadges(w, eq, place, node, styled, ctx);
    w.close();
  }
  w.close();
  w.close();
}

type Paint = Record<'line' | 'border' | 'bg' | 'text' | 'labelBg', ReturnType<RenderContext['theme']['color']>>;

interface Styled {
  /** The theme paint with the user's `fill` (background) and `stroke` (outline) in it. */
  paint: Paint;
  /** Other checked outline attributes: stroke-width, opacity, stroke-dasharray, … */
  shape: Attrs;
  /** Label attributes: `color` as `fill`, font weight and style. */
  text: Attrs;
  /** The styles set a fill or stroke: a custom image gets a backing card in them. */
  painted: boolean;
}

/**
 * The look `classDef` / `class` / `style` give a piece of equipment: class declarations in the
 * order the classes were applied, then its own `style` on top. Mermaid checks every declaration;
 * unknown properties and unsafe values are dropped with a render warning.
 */
function styleFor(eq: Equipment, model: PidModel, paint: Paint, ctx: RenderContext): Styled {
  const decls = [...(eq.classes ?? []).flatMap((c) => model.classDefs.get(c) ?? []), ...(eq.style ?? [])];
  if (!decls.length) return { paint, shape: {}, text: { fill: paint.text }, painted: false };
  const checked = checkStyle(decls, (w) => ctx.warn(w));
  const { fill, stroke, ...shape } = checked.shape;
  return {
    paint: {
      ...paint,
      bg: (fill as Paint['bg'] | undefined) ?? paint.bg,
      border: (stroke as Paint['border'] | undefined) ?? paint.border,
    },
    shape,
    text: { fill: paint.text, ...checked.text },
    painted: fill !== undefined || stroke !== undefined,
  };
}

/**
 * An image or icon in place of the symbol. A `fill` or `stroke` from the styles draws a backing
 * card behind it; an unknown or travelling state frames it dashed. An image URL Mermaid refuses,
 * or an icon whose pack is not loaded, leaves a dashed placeholder.
 */
function drawCustom(w: SvgWriter, eq: Equipment, place: NodePlacement, look: StateLook, styled: Styled, ctx: RenderContext, fontSize: number): void {
  if (eq.shape && (eq.icon || eq.image)) {
    drawReadingBox(w, eq, place, look, styled, ctx, fontSize);
    return;
  }
  const { width, height } = place;
  const frame = (attrs: Attrs) => w.leaf('rect', { x: -3, y: -3, width: width + 6, height: height + 6, rx: 4, ...attrs });
  if (styled.painted) frame({ fill: styled.paint.bg, stroke: styled.paint.border, 'stroke-width': 1.2, ...styled.shape });
  // With nozzles, the picture sits in the middle of an outline that carries them.
  if (place.framed && !styled.painted)
    w.leaf('rect', { class: 'nozzle-frame', x: 0, y: 0, width, height, rx: 4, fill: 'none', stroke: styled.paint.border, 'stroke-width': 1.2 });
  const content = eq.image ? { width: eq.image.width, height: eq.image.height } : { width: eq.icon?.size ?? width, height: eq.icon?.size ?? height };
  const dx = place.framed ? (width - content.width) / 2 : 0;
  const dy = place.framed ? (height - content.height) / 2 : 0;
  let drawn = false;
  if (eq.image) {
    const href = checkImageUrl(imageUrl(eq.image.url, ctx), { securityLevel: ctx.securityLevel, warn: (w) => ctx.warn(w) });
    if (href) {
      w.leaf('image', { class: 'custom-image', href, x: r(dx), y: r(dy), width: content.width, height: content.height, preserveAspectRatio: 'xMidYMid meet' });
      drawn = true;
    }
  } else if (eq.icon) {
    const glyph = ctx.icon?.(eq.icon.name, eq.icon.size, { paint: styled.paint.border });
    if (glyph) {
      w.open('g', { class: 'custom-icon', transform: translate(r(dx), r(dy)) });
      writeFragment(w, glyph);
      w.close();
      drawn = true;
    } else {
      ctx.warn({ code: 'PID_ICON_MISSING', message: `Icon "${eq.icon.name}" for ${eq.id} is not available: is its icon pack registered?` });
    }
  }
  if (!drawn || look.dashed) frame({ fill: 'none', stroke: styled.paint.border, 'stroke-width': 1.2, 'stroke-dasharray': DASH });
}

/**
 * An icon or image in a square or round box, with the reading under it. The box takes the
 * class fill and stroke, so a live class can colour the whole symbol.
 */
function drawReadingBox(w: SvgWriter, eq: Equipment, place: NodePlacement, look: StateLook, styled: Styled, ctx: RenderContext, fontSize: number): void {
  const { width, height } = place;
  const round = eq.shape === 'round';
  const outline = {
    fill: styled.painted ? styled.paint.bg : styled.paint.bg,
    stroke: styled.paint.border,
    'stroke-width': styled.shape['stroke-width'] ?? 1.6,
    ...styled.shape,
    ...(look.dashed ? { 'stroke-dasharray': DASH } : {}),
  };
  if (round) w.leaf('circle', { class: 'reading-box', cx: r(width / 2), cy: r(height / 2), r: r(width / 2), ...outline });
  else w.leaf('rect', { class: 'reading-box', x: 0, y: 0, width, height, rx: 8, ...outline });

  const icon = eq.image ? { width: eq.image.width, height: eq.image.height } : { width: eq.icon?.size ?? 48, height: eq.icon?.size ?? 48 };
  const gap = 3;
  const stack = icon.height + (place.inside ? gap + place.inside.height : 0);
  const top = (height - stack) / 2;
  const dx = (width - icon.width) / 2;
  let drawn = false;
  if (eq.image) {
    const href = checkImageUrl(imageUrl(eq.image.url, ctx), { securityLevel: ctx.securityLevel, warn: (wn) => ctx.warn(wn) });
    if (href) {
      w.leaf('image', { class: 'custom-image', href, x: r(dx), y: r(top), width: icon.width, height: icon.height, preserveAspectRatio: 'xMidYMid meet' });
      drawn = true;
    }
  } else if (eq.icon) {
    const glyph = ctx.icon?.(eq.icon.name, eq.icon.size, { paint: styled.paint.border });
    if (glyph) {
      w.open('g', { class: 'custom-icon', transform: translate(r(dx), r(top)) });
      writeFragment(w, glyph);
      w.close();
      drawn = true;
    } else {
      ctx.warn({ code: 'PID_ICON_MISSING', message: `Icon "${eq.icon.name}" for ${eq.id} is not available: is its icon pack registered?` });
    }
  }
  if (place.inside)
    w.label(place.inside, width / 2, top + icon.height + gap + place.inside.height / 2, {
      class: 'reading-box-value',
      fill: styled.paint.border,
      'font-size': fontSize,
      'font-weight': 'bold',
    });
  if (!drawn && !round)
    w.leaf('rect', { x: 0, y: 0, width, height, rx: 8, fill: 'none', stroke: styled.paint.border, 'stroke-width': 1.2, 'stroke-dasharray': DASH });
}

/** Corner badges. Each is its own click target, `badge-TAG.id`, separate from the symbol. */
function drawBadges(w: SvgWriter, eq: Equipment, place: NodePlacement, node: Point, styled: Styled, ctx: RenderContext): void {
  const badges = place.badges;
  if (!badges.length) return;
  const radius = place.round ?? Math.min(place.width, place.height) / 2;
  badges.forEach((badge, i) => {
    const cx = place.round
      ? node.x + radius * 0.72 - i * (badge.width * 0.55)
      : node.x + place.width / 2 - badge.width / 2 + 2 - i * (badge.width - 4);
    const cy = place.round ? node.y - radius * 0.72 : node.y - place.height / 2 + 2;
    w.open('g', { class: 'pid-badge', 'data-id': `badge-${eq.id}.${badge.id}` });
    w.leaf('rect', {
      class: 'pid-badge-body',
      x: r(cx - badge.width / 2),
      y: r(cy - badge.height / 2),
      width: badge.width,
      height: badge.height,
      rx: badge.height / 2,
      fill: styled.paint.bg,
      stroke: styled.paint.border,
      'stroke-width': 1.2,
    });
    let x = cx - badge.width / 2 + 4;
    if (badge.icon) {
      const glyph = ctx.icon?.(badge.icon, 14, { paint: styled.paint.border });
      if (glyph) {
        w.open('g', { class: 'pid-badge-icon', transform: translate(r(x), r(cy - 7)) });
        writeFragment(w, glyph);
        w.close();
      } else {
        ctx.warn({ code: 'PID_ICON_MISSING', message: `Icon "${badge.icon}" for badge ${eq.id}.${badge.id} is not available: is its icon pack registered?` });
      }
      x += 16;
    }
    if (badge.label) w.label(badge.label, x + badge.label.width / 2, cy, { class: 'pid-badge-value', fill: styled.paint.text, 'font-size': 9, 'font-weight': 'bold' });
    w.close();
  });
}

/**
 * An image path as the browser should load it: a relative one (no scheme, not starting with `/`)
 * is joined to the `pid.imageBase` config, so `heat-pump.png` in a Home Assistant card loads
 * `/local/heat-pump.png` rather than a path under the dashboard's own URL.
 */
export function imageUrl(url: string, ctx: Pick<RenderContext, 'config'>): string {
  if (/^([a-z][a-z0-9+.-]*:|\/)/i.test(url)) return url;
  const base = String((ctx.config as { pid?: { imageBase?: unknown } }).pid?.imageBase ?? '');
  if (!base) return url;
  return base.replace(/\/*$/, '/') + url.replace(/^\.\//, '');
}

/** The colour scale for readings, cold to hot. */
const SCALE: readonly Rgb[] = ['#1565c0', '#29b6f6', '#fdd835', '#fb8c00', '#c62828'].map((h) => parseRgb(h)!);
/** A level's liquid without a gradient. */
const LIQUID = '#90caf9';
/** A battery's charge without a gradient. */
const CHARGE = '#66bb6a';
/** Band height of a gradient fill, px: thin enough to read as a smooth gradient. */
const BAND = 0.45;

/**
 * The liquid in a vessel, as one path that follows the inner wall from the surface down to the
 * bottom. A solid level drawn this way stays smooth when the vessel is scaled up.
 */
function liquidPath(inside: Interior, surface: number): string | undefined {
  const inset = 0.7;
  const step = 0.3;
  const bottom = inside.bottom;
  if (surface >= bottom - 0.4) return undefined;
  const wall = (y: number): [number, number] | undefined => {
    const yy = Math.min(bottom - 0.05, Math.max(inside.top + 0.05, y));
    const span = inside.span(yy);
    if (!span || span[1] - span[0] <= inset * 2) return undefined;
    return [span[0] + inset, span[1] - inset];
  };
  const start = wall(surface);
  if (!start) return undefined;
  const right: string[] = [];
  const left: string[] = [];
  for (let y = surface; y < bottom; y += step) {
    const span = wall(y);
    if (!span) continue;
    right.push(`${r(span[1])} ${r(y)}`);
    left.push(`${r(span[0])} ${r(y)}`);
  }
  const end = wall(bottom - 0.05);
  if (!end) return undefined;
  right.push(`${r(end[1])} ${r(bottom)}`);
  left.push(`${r(end[0])} ${r(bottom)}`);
  left.reverse();
  return `M${r(start[0])} ${r(surface)} L${r(start[1])} ${r(surface)} L${right.join(' L')} L${left.join(' L')} Z`;
}

type Rgb = [number, number, number];

/** `#rgb`, `#rrggbb` or `rgb(r, g, b)` as numbers; undefined for anything else. */
function parseRgb(text: string): Rgb | undefined {
  const t = text.trim();
  let m = /^#([0-9a-f]{3})$/i.exec(t);
  if (m) return [...m[1]!].map((c) => parseInt(c + c, 16)) as Rgb;
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(t);
  if (m) return [0, 2, 4].map((i) => parseInt(m![1]!.slice(i, i + 2), 16)) as Rgb;
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(t);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])].map((v) => Math.min(255, v)) as Rgb;
  return undefined;
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map((i) => Math.round(a[i]! + (b[i]! - a[i]!) * t)) as Rgb;
const hex = (c: Rgb) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;

/** Where `value` falls on the colour scale over `range` (either way round). */
export function scaleColour(value: number, [lo, hi]: readonly [number, number]): Rgb {
  const t = Math.min(1, Math.max(0, (value - lo) / (hi - lo)));
  const x = t * (SCALE.length - 1);
  const i = Math.min(SCALE.length - 2, Math.floor(x));
  return mix(SCALE[i]!, SCALE[i + 1]!, x - i);
}

/** Black or white, whichever reads better on `bg`. */
const ink = (bg: Rgb): string => (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2] > 140 ? '#000000' : '#ffffff');

/**
 * A vessel's contents: a gradient through its stops (readings on the colour scale, or colours),
 * up to the level when there is one; then the level line with its ▽, the readings on the wall,
 * and the outline again on top. A solid level is one path along the inner wall; a gradient is
 * built from thin horizontal bands that follow that wall.
 */
function drawFill(
  w: SvgWriter,
  eq: Equipment,
  inside: Interior,
  sym: SymbolDef,
  model: PidModel,
  layout: PidLayout,
  styled: Styled,
  ctx: RenderContext,
  /** Where the symbol's (0, 0) is in the diagram, and its scale. */
  origin: Point,
  f: number,
): () => void {
  const { top, bottom } = inside;
  const height = bottom - top;
  const range = eq.gradientRange ?? model.gradientRange;
  const colour = (c: Rgb) => checkColor(hex(c));

  // Gradient stops with a colour, bottom to top; a reading Home Assistant does not have is skipped.
  const stops = (eq.gradient ?? [])
    .flatMap((st) => {
      const c = st.color !== undefined ? parseRgb(st.color) : st.value !== undefined ? scaleColour(st.value, range) : undefined;
      if (st.color !== undefined && !c)
        ctx.warn({ code: 'PID_GRADIENT_COLOUR', message: `${eq.id}: gradient colour "${st.color}" is not #hex or rgb()` });
      return c ? [{ h: st.height, c }] : [];
    })
    .sort((a, b) => a.h - b.h);
  const levelPercent = eq.level?.percent;
  const liquid = eq.type === 'battery' ? CHARGE : LIQUID;
  const plain = parseRgb(eq.level?.color ?? liquid) ?? parseRgb(liquid)!;
  const colourAt = (h: number): Rgb | undefined => {
    if (!stops.length) return eq.level && levelPercent !== undefined ? plain : undefined;
    if (h <= stops[0]!.h) return stops[0]!.c;
    const last = stops[stops.length - 1]!;
    if (h >= last.h) return last.c;
    const k = stops.findIndex((st) => st.h >= h);
    const a = stops[k - 1]!;
    const b = stops[k]!;
    return mix(a.c, b.c, (h - a.h) / (b.h - a.h || 1));
  };

  w.open('g', { class: 'fill' });
  if (!stops.length && levelPercent !== undefined) {
    const surface = Math.max(top, bottom - (levelPercent / 100) * height);
    const d = liquidPath(inside, surface);
    if (d) w.leaf('path', { d: toPath(d), fill: colour(plain), stroke: 'none' });
  } else {
    for (let y = top; y < bottom; y += BAND) {
      const h = (bottom - (y + BAND / 2)) / height;
      if (levelPercent !== undefined && h > levelPercent / 100) continue;
      const span = inside.span(y + BAND / 2);
      const c = colourAt(h);
      if (!span || !c) continue;
      const [x0, x1] = [span[0] + 0.8, span[1] - 0.8];
      if (x1 <= x0) continue;
      w.leaf('rect', { x: r(x0), y: r(y), width: r(x1 - x0), height: BAND + 0.15, fill: colour(c), stroke: 'none' });
    }
  }
  w.close();

  // The outline again, over the fill, at its usual thickness whatever the scale.
  for (const part of sym.parts) {
    const d = part.tag === 'path' ? { d: toPath(String(part.attrs.d)) } : {};
    w.leaf(part.tag, { ...part.attrs, ...d, fill: 'none', stroke: styled.paint.border, 'stroke-width': 1.4 / f, ...styled.shape });
  }

  // Readings, ticks and the level line are drawn after the symbol, in diagram coordinates, so
  // they keep their size when the vessel is scaled.
  const marks = layout.fillMarks.get(eq.id);
  const markSize = layout.markSize;
  const X = (x: number) => origin.x + x * f;
  const topA = origin.y + top * f;
  const bottomA = origin.y + bottom * f;
  const heightA = bottomA - topA;
  const yAt = (h: number) => bottomA - h * heightA;
  const wallAt = (y: number): [number, number] | undefined => {
    const span = inside.span(Math.min(bottom - 1, Math.max(top + 1, (y - origin.y) / f)));
    return span && [X(span[0]), X(span[1])];
  };
  // Text colour for whatever is behind it at height `y`: the fill there, or the empty vessel.
  const textOn = (y: number): Attrs => {
    const h = (bottomA - y) / heightA;
    const filled = levelPercent === undefined || h <= levelPercent / 100;
    const c = filled ? colourAt(h) : undefined;
    return { fill: c ? colour(parseRgb(ink(c))!) : styled.text.fill, 'font-size': markSize };
  };

  return () => {
    // The level: a line across the surface, the P&ID ▽ above it, and its value. A battery's
    // charge is not a liquid: no surface line or ▽, just the fill and the value.
    if (eq.level && levelPercent !== undefined && eq.type !== 'battery') {
      const y = yAt(levelPercent / 100);
      const span = wallAt(y);
      if (span) {
        w.leaf('path', { class: 'level', d: pathBuilder().moveTo(r(span[0]), r(y)).lineTo(r(span[1]), r(y)).done(), fill: 'none', stroke: styled.paint.border, 'stroke-width': 1.2 });
        const x = span[1] - 9;
        w.leaf('path', {
          class: 'level-marker',
          d: pathBuilder().moveTo(r(x - 4), r(y - 8)).lineTo(r(x + 4), r(y - 8)).lineTo(r(x), r(y - 2)).close().done(),
          fill: 'none',
          stroke: styled.paint.border,
          'stroke-width': 1,
        });
      }
    }
    // Readings already placed, so later ones can step clear of them.
    const taken: { y: number; half: number }[] = [];
    const clearOf = (y: number, half: number) => {
      let at = y;
      for (let tries = 0; tries < 8; tries++) {
        const hit = taken.find((t) => Math.abs(t.y - at) < t.half + half);
        if (!hit) break;
        at = hit.y + hit.half + half + 1;
      }
      return at;
    };
    if (marks?.level && eq.level) {
      const h = levelPercent === undefined ? 0.5 : levelPercent / 100;
      const y = Math.max(topA + marks.level.height / 2 + 1, yAt(h) - 3 - marks.level.height / 2);
      taken.push({ y, half: marks.level.height / 2 });
      const span = wallAt(y);
      // Labels are placed by their centre: start the text just inside the left wall.
      if (span) w.label(marks.level, span[0] + 3 + marks.level.width / 2, y, { class: 'level-value', ...textOn(y) });
    }

    // Readings at their heights: a tick on the left wall and the value beside it.
    (eq.gradient ?? []).forEach((st, k) => {
      const label = marks?.stops[k];
      if (!label) return;
      const wanted = Math.min(bottomA - label.height / 2 - 1, Math.max(topA + label.height / 2 + 1, yAt(st.height)));
      const y = clearOf(wanted, label.height / 2);
      if (y > bottomA - label.height / 2) return; // no room left below: leave this reading out
      taken.push({ y, half: label.height / 2 });
      const span = wallAt(y);
      if (!span) return;
      const attrs = textOn(y);
      w.leaf('path', { class: 'gradient-tick', d: pathBuilder().moveTo(r(span[0]), r(y)).lineTo(r(span[0] + 4), r(y)).done(), stroke: attrs.fill as Paint['line'], 'stroke-width': 1 });
      w.label(label, span[0] + 6 + label.width / 2, y, { class: 'gradient-value', ...attrs });
    });
  };
}

function drawPart(w: SvgWriter, part: SymbolPart, eq: Equipment, look: StateLook, paint: Paint, extra: Attrs = {}, f = 1): void {
  const d = part.tag === 'path' ? { d: toPath(String(part.attrs.d)) } : {};
  if (part.ink) {
    w.leaf(part.tag, { ...part.attrs, ...d, fill: paint.border, stroke: 'none' });
    return;
  }
  // A 3-way valve port is solid when shut; otherwise the whole symbol follows the state look.
  const shut = part.port !== undefined && portOpen(eq, part.port) === false;
  const opacity = !part.fill ? 0 : part.port !== undefined ? (shut ? 1 : 0) : look.fillOpacity;
  if (opacity > 0 && opacity < 1) w.leaf(part.tag, { ...part.attrs, ...d, fill: paint.bg, stroke: 'none' });
  w.leaf(part.tag, {
    ...part.attrs,
    ...d,
    class: part.port ? `port port-${part.port}${shut ? ' port-shut' : ''}` : undefined,
    fill: !part.fill ? 'none' : opacity > 0 ? paint.border : paint.bg,
    'fill-opacity': opacity > 0 && opacity < 1 ? r(opacity) : undefined,
    stroke: paint.border,
    'stroke-width': 1.4 / f,
    ...extra,
    ...(look.dashed ? { 'stroke-dasharray': DASH } : {}),
  });
}

/**
 * A breaker's blade: from the left terminal straight to the right one when it conducts, lifted
 * when it is open, half-lifted and dashed when its state is unknown.
 */
function drawBlade(w: SvgWriter, eq: Equipment, paint: Paint): void {
  const closed = breakerClosed(eq);
  const end = closed === true ? { x: 33.5, y: 14 } : closed === false ? { x: 31, y: 0 } : { x: 33, y: 7 };
  w.leaf('path', {
    class: `blade blade-${closed === true ? 'closed' : closed === false ? 'open' : 'unknown'}`,
    d: pathBuilder().moveTo(4, 14).lineTo(end.x, end.y).done(),
    fill: 'none',
    stroke: paint.border,
    'stroke-width': 2,
    'stroke-dasharray': closed === undefined ? DASH : undefined,
  });
}

/** The 3-way valve body's centre and where each port's bore line ends, in symbol coordinates. */
const BORE_CENTRE: Point = { x: 27, y: 33 };
const BORE_ENDS: Record<Port, Point> = { A: { x: 6, y: 33 }, B: { x: 48, y: 33 }, C: { x: 27, y: 58 } };
const BALL_RADIUS = 9;
const BORE_WIDTH = 4;

/**
 * An L- or T-port 3-way valve's ball, with its bore as a heavy line from the centre to each port
 * the state connects, so the bore's shape shows which way the ball is turned. The bore is left
 * out when the state is unknown or impossible for the bore.
 */
function drawBore(w: SvgWriter, eq: Equipment, paint: Paint): void {
  if (!eq.bore) return;
  // An actuated valve's body sits lower, to make room for the actuator above it.
  const dy = eq.actuated ? VALVE3_ACTUATOR_DROP : 0;
  w.leaf('circle', {
    class: 'ball',
    cx: BORE_CENTRE.x,
    cy: BORE_CENTRE.y + dy,
    r: BALL_RADIUS,
    fill: paint.bg,
    stroke: paint.border,
    'stroke-width': 1.4,
  });
  const ports = connectedPorts(eq.state);
  if (!ports || ports.size < 2 || boreProblem(eq)) return;
  const b = pathBuilder();
  for (const port of PORTS) if (ports.has(port)) b.moveTo(BORE_CENTRE.x, BORE_CENTRE.y + dy).lineTo(BORE_ENDS[port].x, BORE_ENDS[port].y + dy);
  w.leaf('path', { class: `bore bore-${eq.bore}`, d: b.done(), fill: 'none', stroke: paint.line, 'stroke-width': BORE_WIDTH });
}

/** ISA-5.1: function letters in the bubble's upper half, the loop number in the lower half. */
function drawBubble(w: SvgWriter, b: NonNullable<NodePlacement['labels']['bubble']>, node: Point, text: Attrs): void {
  const shift = b.size * 0.6;
  w.label(b.letters, node.x, node.y - shift, { class: 'instrument-letters', ...text, 'font-size': b.size, 'font-weight': 'bold' });
  if (b.loop.width > 0) w.label(b.loop, node.x, node.y + shift, { class: 'instrument-loop', ...text, 'font-size': b.size });
}

/** Tag (bold), name and state (italic), centred in a column on the placement's label side. */
function drawLabels(w: SvgWriter, layout: PidLayout, node: Point, place: NodePlacement, text: Attrs): void {
  const { labels, side } = place;
  const fs = layout.fontSize;
  let cx = node.x;
  let y = node.y - labels.height / 2;
  // Past the symbol and the room its nozzles take.
  const { x: mx, y: my } = place.margin;
  if (side === 'below') y = node.y + place.height / 2 + my + LABEL_GAP;
  else if (side === 'above') y = node.y - place.height / 2 - my - LABEL_GAP - labels.height;
  else cx = node.x + (side === 'right' ? 1 : -1) * (place.width / 2 + mx + LABEL_GAP + labels.width / 2);
  const line = (l: MeasuredLabel | undefined, attrs: Parameters<SvgWriter['label']>[3]) => {
    if (!l) return;
    w.label(l, cx, y + l.height / 2, { ...text, ...attrs });
    y += l.height;
  };
  line(labels.tag, { 'font-size': fs, 'font-weight': 'bold' });
  line(labels.value, { class: 'instrument-value', 'font-size': fs, 'font-weight': 'bold' });
  line(labels.name, { 'font-size': fs - 2 });
  line(labels.state, { class: 'equipment-state', 'font-size': fs - 2, 'font-style': 'italic' });
}

/**
 * A 3-way valve's port C ends at the base of its triangle, 33 px from the body's centre; the
 * symbol's box can reach further on that side (room kept for an actuator opposite).
 */
function portDepth(layout: PidLayout, id: string, port: Port | undefined): number | undefined {
  const place = layout.placements.get(id);
  return port === 'C' && place ? 33 * place.scale : undefined;
}

/** Where a line meets nozzle `id` of `eq`: the outer end of its stub. */
function nozzleAt(layout: PidLayout, eq: Equipment | undefined, id: string | undefined): Point | undefined {
  if (!eq || !id) return undefined;
  const node = layout.nodes.get(eq.id);
  const place = layout.placements.get(eq.id);
  return node && place ? nozzlePoints(eq, place, node).get(id)?.outer : undefined;
}

/**
 * A piece of equipment's nozzles: each a short stub out of the symbol, with its description in
 * small text beside it, above the line on the left and right, reading upwards on the top and bottom.
 */
function drawNozzles(w: SvgWriter, eq: Equipment, place: NodePlacement, node: Point, styled: Styled, fontSize: number): void {
  const points = nozzlePoints(eq, place, node);
  w.open('g', { class: 'nozzles' });
  for (const z of eq.nozzles ?? []) {
    const p = points.get(z.id);
    if (!p) continue;
    w.open('g', { class: `nozzle nozzle-${z.id}` });
    if (z.label) {
      w.open('title');
      w.text(z.label);
      w.close();
    }
    w.leaf('path', { d: pathBuilder().moveTo(r(p.edge.x), r(p.edge.y)).lineTo(r(p.outer.x), r(p.outer.y)).done(), fill: 'none', stroke: styled.paint.border, 'stroke-width': 2 });
    // Its reading next to the line, its description beyond.
    let off = place.readings.has(z.id) ? 3 : 1;
    for (const [label, attrs] of noteStack(place, z.id, z.reading, styled, fontSize)) {
      if (z.side === 'left' || z.side === 'right') {
        const sign = z.side === 'right' ? 1 : -1;
        w.label(label, p.outer.x + sign * (3 + label.width / 2), p.outer.y - off - label.height / 2, attrs);
      } else {
        const sign = z.side === 'bottom' ? 1 : -1;
        w.open('g', { transform: transforms(translate(r(p.outer.x - off - 1 - label.height / 2), r(p.outer.y + sign * (3 + label.width / 2))), rotate(-90)) });
        w.label(label, 0, 0, attrs);
        w.close();
      }
      off += label.height;
    }
    w.close();
  }
  w.close();
}

/**
 * What is written beside a nozzle or coil end, from the line outwards: its reading in bold (`?`
 * when unavailable or unknown, as on an instrument), then its description.
 */
function noteStack(place: NodePlacement, key: string, reading: EquipmentState | undefined, styled: Styled, fontSize: number): [MeasuredLabel, Attrs][] {
  const out: [MeasuredLabel, Attrs][] = [];
  const value = place.readings.get(key);
  if (value) {
    const unknown = reading?.kind === 'unknown' ? ' reading-unknown' : '';
    out.push([value, { ...styled.text, class: `reading${unknown}`, 'font-size': fontSize, 'font-weight': 'bold' }]);
  }
  const label = place.nozzleLabels.get(key);
  if (label) out.push([label, { ...styled.text, class: 'nozzle-label', 'font-size': fontSize }]);
  return out;
}

/** Where a line meets coil `i` of `eq`, in diagram coordinates: its inlet or outlet nozzle. */
function coilNozzle(layout: PidLayout, eq: Equipment | undefined, i: number | undefined, end: 'inlet' | 'outlet'): Point | undefined {
  if (!eq || i === undefined || !eq.coils?.[i]) return undefined;
  const node = layout.nodes.get(eq.id);
  const place = layout.placements.get(eq.id);
  const shape = coilShape(eq.type, eq.coils[i], coilSide(layout, eq, i, 'in'), coilSide(layout, eq, i, 'out'), layout.coilInletLow.has(`${eq.id}#${i}`));
  if (!node || !place || !shape) return undefined;
  const p = shape[end];
  return { x: node.x - place.width / 2 + p.x * place.scale, y: node.y - place.height / 2 + p.y * place.scale };
}

/** Heat exchanger coils inside a vessel, over its contents; each named one has a tooltip. */
function drawCoils(w: SvgWriter, eq: Equipment, layout: PidLayout, paint: Paint, f: number): void {
  eq.coils?.forEach((coil, i) => {
    const shape = coilShape(eq.type, coil, coilSide(layout, eq, i, 'in'), coilSide(layout, eq, i, 'out'), layout.coilInletLow.has(`${eq.id}#${i}`));
    if (!shape) return;
    w.open('g', { class: `coil coil${i + 1}` });
    if (coil.name) {
      w.open('title');
      w.text(coil.name);
      w.close();
    }
    w.leaf('path', { d: toPath(shape.path), fill: 'none', stroke: paint.border, 'stroke-width': 1.6 / f });
    w.close();
  });
}

/**
 * The descriptions and readings of a coil's ends, in small text outside the wall, as a nozzle's:
 * above its line, or below it for the lower of two ends on one wall, so the two stay apart.
 */
function drawCoilLabels(w: SvgWriter, eq: Equipment, layout: PidLayout, place: NodePlacement, styled: Styled, fontSize: number): void {
  w.open('g', { class: 'coil-labels' });
  eq.coils?.forEach((_, i) => {
    const inlet = coilNozzle(layout, eq, i, 'inlet');
    const outlet = coilNozzle(layout, eq, i, 'outlet');
    if (!inlet || !outlet) return;
    const oneWall = coilSide(layout, eq, i, 'in') === coilSide(layout, eq, i, 'out');
    const coil = eq.coils![i]!;
    for (const [end, p, other] of [['in', inlet, outlet], ['out', outlet, inlet]] as const) {
      const sign = coilSide(layout, eq, i, end) === 'right' ? 1 : -1;
      const below = oneWall && p.y > other.y;
      let off = place.readings.has(coilLabelKey(i, end)) ? 3 : 1;
      for (const [label, attrs] of noteStack(place, coilLabelKey(i, end), end === 'in' ? coil.readingIn : coil.readingOut, styled, fontSize)) {
        const y = below ? p.y + off + label.height / 2 : p.y - off - label.height / 2;
        const cls = `${attrs.class as string} coil-label coil${i + 1}-${end}`;
        w.label(label, p.x + sign * (3 + label.width / 2), y, { ...attrs, class: cls });
        off += label.height;
      }
    }
  });
  w.close();
}

/** The wall a coil's inlet or outlet nozzle is on. */
function coilSide(layout: PidLayout, eq: Equipment, i: number, end: 'in' | 'out'): 'left' | 'right' {
  return layout.coilSides.get(coilKey(eq.id, i, end)) ?? eq.coils?.[i]?.side ?? 'left';
}

/** Where `p` lies along `path`: the index of the segment it is on, or -1. */
function along(path: readonly Point[], p: Point): number {
  for (let k = 0; k + 1 < path.length; k++) if (toSegment(p, path[k]!, path[k + 1]!) < 1) return k;
  return -1;
}

/** Distance along `path` from its start to `p`, which lies on it. */
function distanceAlong(path: readonly Point[], p: Point): number {
  let total = 0;
  for (let k = 0; k + 1 < path.length; k++) {
    const [a, b] = [path[k]!, path[k + 1]!];
    if (toSegment(p, a, b) < 1) return total + Math.hypot(p.x - a.x, p.y - a.y);
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return Infinity;
}

/**
 * Redraws a tee's lines so each starts or ends at a dot instead of running on to the tee's layout
 * position. Each line is cut where it leaves the shared trunk (the farthest dot on its way out);
 * a line that leaves the tee's position away from every dot gets the stretch from the nearest dot.
 * The trunk between the dots is drawn once, as part of the line on the tee's single side: the one
 * line in (a distributing tee) or the one line out (a collecting tee). Only straight trunks are
 * redrawn; a tee whose dots do not lie on one line keeps its drawing.
 */
function joinAtDots(routes: { s: Stream; drawn: Point[]; d: PathData }[], tee: string, dots: readonly Point[]): void {
  const copy = (p: Point): Point => ({ x: p.x, y: p.y });
  // Each line oriented from the tee outwards; all start at the tee's layout position.
  const outward = routes.map((r) => (r.s.source === tee ? r.drawn.map(copy) : [...r.drawn].reverse().map(copy)));
  const centre = outward[0]?.[0];
  if (!centre) return;
  const onLine = [centre, ...dots];
  const straight = onLine.every((p) => Math.abs(p.x - centre.x) < 1) || onLine.every((p) => Math.abs(p.y - centre.y) < 1);
  if (dots.length > 1 && !straight) return;
  const nearest = [...dots].sort((a, b) => Math.hypot(a.x - centre.x, a.y - centre.y) - Math.hypot(b.x - centre.x, b.y - centre.y))[0]!;
  // The farthest dot each line passes on its way out: where it leaves the trunk.
  const leaves = outward.map((out) => {
    let best: Point | undefined;
    let far = -1;
    for (const d of dots) {
      const at = distanceAlong(out, d);
      if (at !== Infinity && at > far) [best, far] = [d, at];
    }
    return best;
  });
  // The trunk's owner: the one line on the tee's single side; with several on both sides, the
  // first line in (the flow arriving at the tee).
  const ins = routes.filter((r) => r.s.target === tee);
  const outs = routes.filter((r) => r.s.source === tee);
  const single = ins.length === 1 ? ins[0] : outs.length === 1 ? outs[0] : (ins[0] ?? routes[0]);
  // …and it must pass a dot itself, to carry the trunk on from there.
  const owner = single && leaves[routes.indexOf(single)] ? routes.indexOf(single) : leaves.findIndex((l) => l !== undefined);
  routes.forEach((r, i) => {
    const out = outward[i]!;
    const leave = leaves[i];
    let next: Point[];
    if (leave) {
      const k = along(out, leave);
      next = [copy(leave), ...out.slice(k + 1)];
      if (i === owner && dots.length > 1) {
        // Carry the trunk: from the dot farthest from where this line leaves it.
        const end = [...dots].sort((a, b) => Math.hypot(b.x - leave.x, b.y - leave.y) - Math.hypot(a.x - leave.x, a.y - leave.y))[0]!;
        next = [copy(end), ...next];
      }
    } else {
      next = [copy(nearest), ...out];
    }
    const drawn = dedupe(next);
    r.drawn = r.s.source === tee ? drawn : drawn.reverse();
    r.d = polyline(r.drawn);
  });
}

/**
 * Several lines at one coil end or named nozzle (a pipe and the instrument on it, or a pipe that
 * branches) would run on top of each other into it. The first process line (or cable) carries the
 * pipe; every other line there stops where it leaves that pipe, at a junction dot, as at a tee.
 * Returns the dots, by the equipment they are on.
 */
function tapsAtSharedEnds(routes: { s: Stream; drawn: Point[]; d: PathData }[], byId: ReadonlyMap<string, Equipment>): Map<string, Point[]> {
  const groups = new Map<string, { r: (typeof routes)[number]; atSource: boolean }[]>();
  for (const r of routes) {
    for (const atSource of [true, false]) {
      const id = atSource ? r.s.source : r.s.target;
      const nozzle = atSource ? r.s.sourceNozzle : r.s.targetNozzle;
      const coil = atSource ? r.s.sourceCoil : r.s.targetCoil;
      if (!byId.has(id) || (nozzle === undefined && coil === undefined)) continue;
      const key = nozzle !== undefined ? `${id}\n${nozzle}` : `${id}\n#${coil}#${coilEnd(r.s, atSource)}`;
      groups.set(key, [...(groups.get(key) ?? []), { r, atSource }]);
    }
  }
  const dots = new Map<string, Point[]>();
  const onPath = (p: Point, path: readonly Point[]) => path.some((a, k) => k + 1 < path.length && toSegment(p, a, path[k + 1]!) < 0.5);
  for (const [key, lines] of groups) {
    if (lines.length < 2) continue;
    const main = lines.find((l) => l.r.s.kind === 'process' || l.r.s.kind === 'electric') ?? lines[0]!;
    const outward = (l: (typeof lines)[number]) => (l.atSource ? l.r.drawn : [...l.r.drawn].reverse());
    const trunk = outward(main);
    for (const l of lines) {
      if (l === main) continue;
      const out = outward(l);
      // Follow the line out while it is still on the pipe; it leaves at the last pipe point on the
      // segment where it turns away (a pipe bend, or where it started the segment).
      let k = 1;
      while (k < out.length && onPath(out[k]!, trunk) && onPath({ x: (out[k - 1]!.x + out[k]!.x) / 2, y: (out[k - 1]!.y + out[k]!.y) / 2 }, trunk)) k++;
      if (k >= out.length) continue;
      const a = out[k - 1]!;
      const b = out[k]!;
      const leave = [a, ...trunk.filter((t) => toSegment(t, a, b) < 0.5)].sort((p, q) => Math.hypot(q.x - a.x, q.y - a.y) - Math.hypot(p.x - a.x, p.y - a.y))[0]!;
      if (Math.hypot(leave.x - out[0]!.x, leave.y - out[0]!.y) < 1) continue;
      const cut = dedupe([{ x: leave.x, y: leave.y }, ...out.slice(k)]);
      l.r.drawn = l.atSource ? cut : cut.reverse();
      l.r.d = polyline(l.r.drawn);
      const id = key.split('\n')[0]!;
      const list = dots.get(id) ?? [];
      if (!list.some((d) => Math.abs(d.x - leave.x) < 1 && Math.abs(d.y - leave.y) < 1)) list.push({ x: leave.x, y: leave.y });
      dots.set(id, list);
    }
  }
  return dots;
}

/**
 * Two different lines must not run along the same column or row, or so close beside each other
 * (under `NEAR`) that they read as one: where the layout put two runs like that over a stretch,
 * the later run moves aside (or the earlier, when the later ends on a symbol), `LINE_GAP` clear of
 * the other, until it is clear. Lines of one tee
 * share their trunk on purpose, and a run that ends on a symbol stays, so only inner runs move;
 * the runs either side stretch with them and stay straight.
 */
function separateOverlaps(routes: { s: Stream; drawn: Point[]; d: PathData }[], byId: ReadonlyMap<string, Equipment>): void {
  const tees = (s: Stream) => [s.source, s.target].filter((id) => byId.get(id)?.type === 'tee');
  const shareTee = (a: Stream, b: Stream) => tees(a).some((t) => tees(b).includes(t));
  /** Where run b0–b1 lies across run a0–a1's way, when the two run side by side too close over a stretch. */
  const overlap = (a0: Point, a1: Point, b0: Point, b1: Point): number | undefined => {
    const vertical = Math.abs(a0.x - a1.x) < 0.5 && Math.abs(b0.x - b1.x) < 0.5 && Math.abs(a0.x - b0.x) < NEAR;
    const horizontal = Math.abs(a0.y - a1.y) < 0.5 && Math.abs(b0.y - b1.y) < 0.5 && Math.abs(a0.y - b0.y) < NEAR;
    if (!vertical && !horizontal) return undefined;
    const p = vertical ? 'y' : 'x';
    const lo = Math.max(Math.min(a0[p], a1[p]), Math.min(b0[p], b1[p]));
    const hi = Math.min(Math.max(a0[p], a1[p]), Math.max(b0[p], b1[p]));
    return hi - lo > 1 ? (vertical ? b0.x : b0.y) : undefined;
  };
  // A straight stretch is one run: points in the middle of it would let only part of it move,
  // tilting the rest.
  for (const r of routes) r.drawn = straightRuns(r.drawn);
  for (let round = 0; round < 6; round++) {
    let moved = false;
    routes.forEach((r, i) => {
      for (let k = 1; k + 2 < r.drawn.length; k++) {
        const [a0, a1] = [r.drawn[k]!, r.drawn[k + 1]!];
        let other: number | undefined;
        routes.some((o, j) => {
          if (j === i || shareTee(r.s, o.s)) return false;
          for (let m = 0; m + 1 < o.drawn.length; m++) {
            // The later run moves; an earlier one only when the later one ends on a symbol and cannot.
            const fixed = m === 0 || m + 2 === o.drawn.length;
            if (j > i && !fixed) continue;
            if ((other = overlap(a0, a1, o.drawn[m]!, o.drawn[m + 1]!)) !== undefined) return true;
          }
          return false;
        });
        if (other === undefined) continue;
        // On the other's track: step aside as before. Beside it: away from it, to a clear gap.
        const p = Math.abs(a0.x - a1.x) < 0.5 ? 'x' : 'y';
        const d = a0[p] - other;
        const to = Math.abs(d) < 0.5 ? a0[p] + LINE_GAP : other + Math.sign(d) * LINE_GAP;
        a0[p] = to;
        a1[p] = to;
        moved = true;
      }
    });
    if (!moved) break;
  }
  for (const r of routes) r.d = polyline(r.drawn);
}

/** Can `eq` take a line meeting it at `v` (across the line's way in), as `attach` would place it? */
function canTake(layout: PidLayout, eq: Equipment, across: boolean, v: number): boolean {
  const node = layout.nodes.get(eq.id);
  const place = layout.placements.get(eq.id);
  if (!node || !place) return false;
  const symV = (across ? place.height : place.width) / 2;
  const radius = place.round ?? symbolFor(eq).round;
  const round = radius === undefined ? undefined : place.round ?? radius * place.scale;
  const reach =
    round !== undefined
      ? round * 0.6
      : eq.image || eq.icon
        ? symV * 0.6
        : eq.type === 'instrument'
          ? symV / 2
          : CENTRED.has(eq.type)
            ? 0
            : Math.max(0, symV - CORNER);
  return Math.abs(v - (across ? node.y : node.x)) <= reach + 0.5;
}

/** How far from its centre along a side a symbol can take lines, keeping clear of its corners. */
function sideLimit(eq: Equipment, place: NodePlacement, across: boolean): number {
  const radius = place.round ?? symbolFor(eq).round;
  const round = radius === undefined ? undefined : place.round ?? radius * place.scale;
  const symV = (across ? place.height : place.width) / 2;
  const reach =
    round !== undefined
      ? round * 0.6
      : eq.image || eq.icon
        ? symV * 0.6
        : eq.type === 'instrument'
          ? symV / 2
          : CENTRED.has(eq.type)
            ? 0
            : Math.max(0, symV - CORNER);
  const limit = Math.max(reach, symV - Math.min(CORNER / 2, symV / 3));
  // On a round symbol the end must stay on the circle.
  return round !== undefined ? Math.min(limit, round - 2) : limit;
}

/**
 * Where lines meet a symbol when several share one of its sides: spread evenly around the
 * centre, ordered by where each heads once it leaves (the one going up takes the top point, the
 * one going left the left point), so they neither overlap nor cross. Of lines turning the same
 * way, the one turning nearest the symbol takes the outermost point, so the others pass it. Tees join their lines on
 * purpose, and ports, coil nozzles and actuators have their own points: they are left alone.
 * Keys are `streamId:source` / `streamId:target`.
 */
function planSlots(
  model: PidModel,
  layout: PidLayout,
  byId: ReadonlyMap<string, Equipment>,
  mirrored: ReadonlySet<string>,
): Map<string, number> {
  const groups = sideGroups(model, layout, byId, mirrored);
  const out = new Map<string, number>();
  for (const [id, { eq, across, ends }] of groups) {
    if (ends.length < 2) continue;
    const node = layout.nodes.get(eq.id)!;
    const place = layout.placements.get(eq.id)!;
    const limit = sideLimit(eq, place, across);
    const centre = across ? node.y : node.x;
    const gap = Math.min(LINE_GAP, (2 * limit) / (ends.length - 1));
    // Of two lines, the one turning nearer the symbol decides: it goes on the side it turns to,
    // so the other passes it rather than crossing it.
    ends.sort((a, b) => {
      if (Math.abs(a.out - b.out) > 0.5) {
        const near = a.out < b.out ? a : b;
        if (near.turn) return near === a ? near.turn : -near.turn;
      }
      return a.pull - b.pull;
    });
    const at = (n: number) => centre + (n - (ends.length - 1) / 2) * gap;
    // That order is a good guess; with few lines, every order is tried and the one with the
    // fewest crossings (hops) kept, the guess winning ties.
    const best = ends.length <= MAX_TRIED ? fewestCrossings(ends, across, at, layout, model) : [...ends];
    // The layout search may swap neighbours, checked on the drawing rather than estimated.
    for (let n = 0; n + 1 < best.length; n++) if (layout.slotSwaps?.has(`${id}#${n}`)) [best[n], best[n + 1]] = [best[n + 1]!, best[n]!];
    best.forEach((e, n) => out.set(e.key, at(n)));
    // A line that already runs straight into the centre can stay there, with the other lines on
    // that side stepped aside, but only when that does not add a crossing.
    const straight = ends.filter((e) => {
      const stream = model.streams.find((s) => s.id === e.stream);
      if (!stream) return false;
      const other = layout.nodes.get(stream.source === eq.id ? stream.target : stream.source);
      return !!other && Math.abs((across ? other.y : other.x) - centre) < 1;
    });
    if (straight.length !== 1 || Math.abs((out.get(straight[0]!.key) ?? centre) - centre) < 0.5) continue;
    const kept = straight[0]!;
    const trial = new Map<string, number>();
    trial.set(kept.key, centre);
    const placed = new Map<number, number>();
    for (const e of ends.filter((end) => end !== kept).sort((a, b) => a.pull - b.pull)) {
      const dir = Math.sign(e.pull - centre) || 1;
      const rank = (placed.get(dir) ?? 0) + 1;
      placed.set(dir, rank);
      trial.set(e.key, Math.max(centre - limit, Math.min(centre + limit, centre + dir * gap * rank)));
    }
    if (slotCrossings(ends, trial, across, layout, model) <= slotCrossings(ends, out, across, layout, model)) {
      for (const [key, slot] of trial) out.set(key, slot);
    }
  }
  return out;
}

/** Crossings of these line ends, each placed on its slot, against each other and the other lines. */
function slotCrossings(
  ends: readonly SideEnd[],
  slots: ReadonlyMap<string, number>,
  across: boolean,
  layout: PidLayout,
  model: PidModel,
): number {
  const mine = new Set(ends.map((e) => e.stream));
  const others: [Point, Point][] = [];
  for (const s of model.streams) {
    if (mine.has(s.id)) continue;
    const pts = layout.edges.get(s.id)?.points ?? [];
    for (let k = 0; k + 1 < pts.length; k++) others.push([pts[k]!, pts[k + 1]!]);
  }
  const routes = ends.map((e) => {
    const v = slots.get(e.key) ?? 0;
    const [E, P, ...rest] = e.route;
    const on = (p: Point, w = v) => (across ? { x: p.x, y: w } : { x: w, y: p.y });
    const U = (p: Point) => (across ? p.x : p.y);
    const V = (p: Point) => (across ? p.y : p.x);
    const stub = (w: number) => (across ? { x: U(E!) + Math.sign(U(P!) - U(E!)) * STUB, y: w } : { x: w, y: U(E!) + Math.sign(U(P!) - U(E!)) * STUB });
    const pts = rest.length ? [on(E!), on(P!), ...rest] : [on(E!), stub(v), stub(V(P!)), P!];
    const segs: [Point, Point][] = [];
    for (let k = 0; k + 1 < pts.length; k++) segs.push([pts[k]!, pts[k + 1]!]);
    return segs;
  });
  let n = 0;
  routes.forEach((segs, i) => {
    for (const a of segs) {
      for (const b of others) if (crossesAt(a, b)) n++;
      for (let j = i + 1; j < routes.length; j++) for (const b of routes[j]!) if (crossesAt(a, b)) n++;
    }
  });
  return n;
}

/** `turn`: which way the line turns once out (-1, 0 not at all, 1); `out`: how far out it turns. */
type SideEnd = { key: string; stream: string; pull: number; turn: number; out: number; route: Point[] };

/**
 * The sides of symbols that `planSlots` shares out, by `TAG:h|v:±1`, each with its lines' ends
 * there, in the order the streams are written.
 */
function sideGroups(
  model: PidModel,
  layout: PidLayout,
  byId: ReadonlyMap<string, Equipment>,
  mirrored: ReadonlySet<string>,
): Map<string, { eq: Equipment; across: boolean; ends: SideEnd[] }> {
  type End = SideEnd;
  const groups = new Map<string, { eq: Equipment; across: boolean; ends: End[] }>();
  for (const s of model.streams) {
    const pts = layout.edges.get(s.id)?.points;
    if (!pts || pts.length < 2) continue;
    const sides = endSides(model.direction, s, byId, mirrored, layout.coilSides);
    for (const atEnd of [false, true]) {
      const eq = byId.get(atEnd ? s.target : s.source);
      const fixedEnd = atEnd
        ? s.targetCoil !== undefined || s.targetNozzle !== undefined || sides.target
        : s.sourceCoil !== undefined || s.sourceNozzle !== undefined || sides.source;
      if (!eq || eq.type === 'tee' || fixedEnd) continue;
      const node = layout.nodes.get(eq.id);
      if (!node) continue;
      const k = atEnd ? pts.length - 1 : 0;
      const E = pts[k]!;
      const P = pts[atEnd ? k - 1 : 1]!;
      const Q = pts.length >= 3 ? pts[atEnd ? k - 2 : 2]! : P;
      const across = Math.abs(E.y - P.y) < 0.5;
      const U = (p: { x: number; y: number }) => (across ? p.x : p.y);
      const V = (p: { x: number; y: number }) => (across ? p.y : p.x);
      const sign = Math.sign(U(P) - U(node)) || 1;
      const id = `${eq.id}:${across ? 'h' : 'v'}:${sign}`;
      const group = groups.get(id) ?? { eq, across, ends: [] };
      // A straight line turns at its far end, towards where that end is from the symbol's centre.
      const far = pts.length < 3;
      const towards = far ? V(P) - V(node) : V(Q) - V(P);
      const turn = Math.abs(towards) < 0.5 ? 0 : Math.sign(towards);
      // The route from the symbol outwards, to try each order of the side's lines on.
      const route = (atEnd ? [...pts].reverse() : pts).map((p) => ({ x: p.x, y: p.y }));
      group.ends.push({ key: `${s.id}:${atEnd ? 'target' : 'source'}`, stream: s.id, pull: V(Q), turn, out: Math.abs(U(P) - U(E)), route });
      groups.set(id, group);
    }
  }
  return groups;
}

/**
 * The sides where several lines share out a symbol's side (`planSlots`), with how many lines:
 * neighbours there may be swapped by `PidLayout.slotSwaps` (`TAG:h|v:±1#n` swaps the n-th and next).
 */
export function sharedSides(model: PidModel, layout: PidLayout): { id: string; size: number }[] {
  const byId = new Map(model.equipment.map((e) => [e.id, e]));
  const mirrored = new Set([...layout.placements].flatMap(([id, p]) => (p.mirror ? [id] : [])));
  return [...sideGroups(model, layout, byId, mirrored)].flatMap(([id, g]) => (g.ends.length >= 2 ? [{ id, size: g.ends.length }] : []));
}

/** Sides with up to this many lines try every order of them (6! = 720). */
const MAX_TRIED = 6;

/**
 * The order of a side's lines whose routes cross the diagram's other lines, and each other, the
 * fewest times. Each route is moved onto its point on the side for its first run, as `attach`
 * does, then joins the layout's route where that turns.
 */
function fewestCrossings<T extends { stream: string; route: Point[] }>(
  ends: readonly T[],
  across: boolean,
  at: (n: number) => number,
  layout: PidLayout,
  model: PidModel,
): T[] {
  const mine = new Set(ends.map((e) => e.stream));
  const others: [Point, Point][] = [];
  for (const s of model.streams) {
    if (mine.has(s.id)) continue;
    const pts = layout.edges.get(s.id)?.points ?? [];
    for (let k = 0; k + 1 < pts.length; k++) others.push([pts[k]!, pts[k + 1]!]);
  }
  const placed = (e: T, v: number): [Point, Point][] => {
    const [E, P, ...rest] = e.route;
    const on = (p: Point, w = v) => (across ? { x: p.x, y: w } : { x: w, y: p.y });
    // A line that turns slides its first run, turn and all, onto its point; a straight one keeps
    // its far end and steps across just out from the symbol.
    const U = (p: Point) => (across ? p.x : p.y);
    const V = (p: Point) => (across ? p.y : p.x);
    const stub = (w: number) => (across ? { x: U(E!) + Math.sign(U(P!) - U(E!)) * STUB, y: w } : { x: w, y: U(E!) + Math.sign(U(P!) - U(E!)) * STUB });
    const pts = rest.length ? [on(E!), on(P!), ...rest] : [on(E!), stub(v), stub(V(P!)), P!];
    const segs: [Point, Point][] = [];
    for (let k = 0; k + 1 < pts.length; k++) segs.push([pts[k]!, pts[k + 1]!]);
    return segs;
  };
  const count = (order: readonly T[]) => {
    const routes = order.map((e, n) => placed(e, at(n)));
    let n = 0;
    routes.forEach((segs, i) => {
      for (const a of segs) {
        for (const b of others) if (crossesAt(a, b)) n++;
        for (let j = i + 1; j < routes.length; j++) for (const b of routes[j]!) if (crossesAt(a, b)) n++;
      }
    });
    return n;
  };
  let best = [...ends];
  let fewest = count(best);
  const permute = (rest: T[], chosen: T[]) => {
    if (fewest === 0) return;
    if (!rest.length) {
      const n = count(chosen);
      if (n < fewest) [best, fewest] = [[...chosen], n];
      return;
    }
    rest.forEach((e, i) => permute([...rest.slice(0, i), ...rest.slice(i + 1)], [...chosen, e]));
  };
  permute([...ends], []);
  return best;
}

/** Whether two straight runs cross, one along and one across, away from their ends. */
function crossesAt([a0, a1]: [Point, Point], [b0, b1]: [Point, Point]): boolean {
  const aH = Math.abs(a0.y - a1.y) < 0.5;
  const bH = Math.abs(b0.y - b1.y) < 0.5;
  if (aH === bH) return false;
  const [h0, h1, v0, v1] = aH ? [a0, a1, b0, b1] : [b0, b1, a0, a1];
  const x = v0.x;
  const y = h0.y;
  const inside = (p: number, q: number, r: number) => p > Math.min(q, r) + 0.5 && p < Math.max(q, r) - 0.5;
  return inside(x, h0.x, h1.x) && inside(y, v0.y, v1.y);
}

/** How far a stacked neighbour may sit off a vessel and still be moved onto its centre. */
const STACK_ALIGN = 64;

/**
 * Move equipment that sits just above or below a vessel onto the vessel's centre line, and take
 * the vertical run of each connected line with it. A line from straight above can then meet the
 * vessel without a kink. Sideways equipment, further off than `STACK_ALIGN`, stays where it is.
 */
function alignStacked(model: PidModel, layout: PidLayout, byId: ReadonlyMap<string, Equipment>): void {
  if (model.direction !== 'TB' && model.direction !== 'BT') return;
  const vessel = (id: string) => {
    const type = byId.get(id)?.type;
    return type === 'vessel' || type === 'tank';
  };
  const shift = (id: string, dx: number) => {
    const node = layout.nodes.get(id);
    if (!node || Math.abs(dx) < 0.5) return;
    const old = node.x;
    node.x = old + dx;
    for (const s of model.streams) {
      if (s.source !== id && s.target !== id) continue;
      const pts = layout.edges.get(s.id)?.points;
      if (!pts) continue;
      for (const p of pts) if (Math.abs(p.x - old) < 1.5) p.x += dx;
    }
  };
  for (let pass = 0; pass < 6; pass++) {
    let moved = false;
    for (const s of model.streams) {
      const a = layout.nodes.get(s.source);
      const b = layout.nodes.get(s.target);
      if (!a || !b || Math.abs(a.y - b.y) < 24) continue;
      const dx = b.x - a.x;
      if (Math.abs(dx) < 0.5 || Math.abs(dx) > STACK_ALIGN) continue;
      // Only a pump in the same stack moves. A feed or a second pump further aside stays put.
      const pump = (id: string) => byId.get(id)?.type === 'pump';
      if (vessel(s.target) && pump(s.source)) {
        shift(s.source, dx);
        moved = true;
      } else if (vessel(s.source) && pump(s.target)) {
        shift(s.target, -dx);
        moved = true;
      }
    }
    if (!moved) break;
  }
}

/** Compact symbols are met on their centre line; tall or wide ones anywhere near it. */
const CENTRED: ReadonlySet<EquipmentType> = new Set([
  'pump', 'compressor', 'exchanger', 'valve', 'valve3', 'feed', 'product', 'instrument', 'tee',
  'inverter', 'breaker', 'meter', 'grid', 'consumer',
]);
/** Keep stream ends this far from a symbol's corners. */
const CORNER = 20;
/** The least distance between two lines meeting one side of a symbol. */
const LINE_GAP = 8;
/** Runs closer side by side than this read as one line (thick styled lines especially). */
const NEAR = 6;
/** How far outside the box a stream turns to line up with the symbol. */
const STUB = 10;

/**
 * The layout ends a stream anywhere on the node's box, which is larger than the symbol so it can
 * hold the labels. Moves the end (`atEnd`) or the start of `pts` onto the symbol: straight on
 * when it already lines up, else with a jog just outside the box. A port end meets its port.
 */
function attach(
  pts: Point[],
  atEnd: boolean,
  layout: PidLayout,
  eq: Equipment | undefined,
  side: Side | undefined,
  /** An exact end on the symbol (a coil's nozzle), instead of one worked out from its shape. */
  fixed?: Point,
  /** How far from the centre the line ends, where the symbol's box reaches further (port C). */
  depthAt?: number,
  /** Where along the symbol's side this line meets it, when several share that side. */
  slot?: number,
  /** The line's other end, when nothing pins where the line meets it. */
  otherFree?: Equipment,
): void {
  const node = eq && layout.nodes.get(eq.id);
  const place = eq && layout.placements.get(eq.id);
  if (!eq || !node || !place || pts.length < 2) return;
  const i = atEnd ? pts.length - 1 : 0;
  const E = pts[i]!;
  const P = pts[atEnd ? i - 1 : 1]!;
  const across = side ? side === 'left' || side === 'right' : Math.abs(E.y - P.y) < 0.5;
  // u runs along the stream's way in, v across it.
  const U = (p: Point) => (across ? p.x : p.y);
  const V = (p: Point) => (across ? p.y : p.x);
  const at = (u: number, v: number): Point => (across ? { x: u, y: v } : { x: v, y: u });
  const sign = side ? (side === 'right' || side === 'bottom' ? 1 : -1) : Math.sign(U(P) - U(node)) || 1;
  const symU = (across ? place.width : place.height) / 2;
  const symV = (across ? place.height : place.width) / 2;
  const boxU = (across ? (node as LayoutModelNode).width : (node as LayoutModelNode).height) / 2;
  const radius = place.round ?? symbolFor(eq).round;
  const round = side || radius === undefined ? undefined : place.round ?? radius * place.scale;
  const squareInstrument = eq.type === 'instrument' && !round;
  // An image or icon has no corners to keep clear of: lines can meet most of its side.
  const picture = !!(eq.image || eq.icon);
  const reach = round ? round * 0.6 : side ? 0 : picture ? symV * 0.6 : squareInstrument ? symV / 2 : CENTRED.has(eq.type) ? 0 : Math.max(0, symV - CORNER);
  const v = fixed ? V(fixed) : (slot ?? Math.min(V(node) + reach, Math.max(V(node) - reach, V(E))));
  const endSide = side ?? (across ? (sign > 0 ? 'right' : 'left') : sign > 0 ? 'bottom' : 'top');
  const capsule = fixed ? undefined : capsuleEndDepth(eq, place, endSide, v - V(node));
  // Lines run into a tee's centre; a round symbol is met on its circle; a vertical vessel on its drawn head; anything else on its box.
  const depth = depthAt ?? (eq.type === 'tee' ? 0 : round ? Math.sqrt(round * round - (v - V(node)) ** 2) : (capsule ?? symU));
  const end = fixed ?? at(U(node) + sign * depth, v);
  let tail: Point[];
  // The straight run in: from this end over every point in line with it (the layout keeps extra
  // points along a run, at labels), up to the bend after it, if there is one.
  const step = atEnd ? -1 : 1;
  let k = i;
  while (pts[k + step] && Math.abs(V(pts[k + step]!) - V(E)) < 0.5) k += step;
  const bend = pts[k + step];
  const moveRun = (from: number, to: number) => {
    for (let q = from; q !== to + step; q += step) pts[q] = at(U(pts[q]!), v);
  };
  if (Math.abs(V(E) - v) < 0.5) tail = [end];
  else if (k !== i && bend && Math.abs(U(bend) - U(pts[k]!)) < 0.5) {
    // The run turns across further on: move the run to line up with the symbol, so the turn
    // takes up the difference instead of a step at the end.
    moveRun(i + step, k);
    tail = [end];
  } else if (k !== i && !bend && otherFree && canTake(layout, otherFree, across, v)) {
    // A straight line whose other end can meet it anywhere near: move the whole line.
    moveRun(i + step, k);
    tail = [end];
  } else {
    const stub = at(U(node) + sign * (boxU + STUB), v);
    tail = [at(U(stub), V(P)), stub, end];
  }
  pts.splice(i, 1, ...(atEnd ? tail : tail.reverse()));
}

/**
 * The layout leaves a node straight before it turns, which puts a branch's fork somewhere along
 * the pipe rather than at its tee. Moves the first turn after the tee (or the last before it,
 * `atEnd`) back to the tee, so lines split and join at the dot. Only an orthogonal run of at
 * least four points is moved, keeping every segment straight.
 */
function bendAtTee(pts: Point[], atEnd: boolean, others: readonly Box[]): void {
  if (pts.length < 4) return;
  const at = (k: number) => pts[atEnd ? pts.length - 1 - k : k]!;
  const [tee, b, c, d] = [at(0), at(1), at(2), at(3)];
  const near = (p: number, q: number) => Math.abs(p - q) < 0.5;
  // The moved run lies in the tee's own column, where other nodes may sit: only move it there
  // when it passes none of them.
  const clear = (from: Point, to: Point) => !others.some((n) => crosses(from, to, n));
  if (near(tee.y, b.y) && near(b.x, c.x) && near(c.y, d.y)) {
    if (!clear(tee, { x: tee.x, y: c.y }) || !clear({ x: tee.x, y: c.y }, c)) return;
    b.x = tee.x;
    c.x = tee.x;
  } else if (near(tee.x, b.x) && near(b.y, c.y) && near(c.x, d.x)) {
    if (!clear(tee, { x: c.x, y: tee.y }) || !clear({ x: c.x, y: tee.y }, c)) return;
    b.y = tee.y;
    c.y = tee.y;
  }
}

type Box = { x: number; y: number; width: number; height: number };

/** Does the straight segment `a`–`b` pass through node box `n` (centre x/y)? */
function crosses(a: Point, b: Point, n: Box): boolean {
  const [x0, x1] = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
  const [y0, y1] = [Math.min(a.y, b.y), Math.max(a.y, b.y)];
  return x0 < n.x + n.width / 2 && x1 > n.x - n.width / 2 && y0 < n.y + n.height / 2 && y1 > n.y - n.height / 2;
}

/**
 * A line number, P&ID style, where the layout kept room for it: above the stream tag box (or the
 * line) on a horizontal run, beside it on a vertical one.
 */
function drawLineNumber(
  w: SvgWriter,
  label: MeasuredLabel,
  pts: readonly Point[],
  at: Point,
  tag: { width: number; height: number } | undefined,
  ink: Attrs['fill'],
  fontSize: number,
): void {
  let vertical = false;
  for (let k = 0; k + 1 < pts.length; k++)
    if (toSegment(at, pts[k]!, pts[k + 1]!) < 2) {
      vertical = Math.abs(pts[k]!.x - pts[k + 1]!.x) < 0.5;
      break;
    }
  const attrs = { class: 'line-number', fill: ink, 'font-size': fontSize };
  if (vertical) w.label(label, at.x + (tag?.width ?? 0) / 2 + LINE_NUMBER_GAP + label.width / 2, at.y, attrs);
  else w.label(label, at.x, at.y - (tag?.height ?? 0) / 2 - LINE_NUMBER_GAP - label.height / 2, attrs);
}

/** The middle of the longest straight run of `pts`. */
function longestMiddle(pts: readonly Point[]): Point {
  let best = 0;
  let longest = -1;
  for (let k = 0; k + 1 < pts.length; k++) {
    const len = Math.hypot(pts[k + 1]!.x - pts[k]!.x, pts[k + 1]!.y - pts[k]!.y);
    if (len > longest) [best, longest] = [k, len];
  }
  return { x: (pts[best]!.x + pts[best + 1]!.x) / 2, y: (pts[best]!.y + pts[best + 1]!.y) / 2 };
}

/**
 * The points where three or more arms of these lines meet: real junctions. A line running
 * straight through a point counts as two arms (a pipe that just continues), so only a branch
 * leaving it, or lines meeting from three sides, makes a junction. Lines are orthogonal.
 */
export function junctions(paths: readonly (readonly Point[])[]): Point[] {
  const segs: [Point, Point][] = [];
  for (const path of paths) for (let k = 0; k + 1 < path.length; k++) segs.push([path[k]!, path[k + 1]!]);
  const near = (a: Point, b: Point) => Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1;
  const dir = (from: Point, to: Point) =>
    Math.abs(from.x - to.x) > Math.abs(from.y - to.y) ? (to.x > from.x ? 'E' : 'W') : to.y > from.y ? 'S' : 'N';
  const arms = (p: Point) => {
    const found = new Set<string>();
    for (const [a, b] of segs) {
      if (near(p, a)) found.add(dir(a, b));
      else if (near(p, b)) found.add(dir(b, a));
      else if (Math.abs(a.y - b.y) < 0.5 && Math.abs(p.y - a.y) < 1 && p.x > Math.min(a.x, b.x) && p.x < Math.max(a.x, b.x))
        found.add('E').add('W');
      else if (Math.abs(a.x - b.x) < 0.5 && Math.abs(p.x - a.x) < 1 && p.y > Math.min(a.y, b.y) && p.y < Math.max(a.y, b.y))
        found.add('N').add('S');
    }
    return found.size;
  };
  const out: Point[] = [];
  for (const p of segs.flat()) if (!out.some((q) => near(p, q)) && arms(p) >= 3) out.push(p);
  return out;
}

/** Distance from `p` to the segment `a`–`b`. */
function toSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = dx || dy ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * Where a stream label goes: where the layout put it when that is on the drawn route, else the
 * middle of the route's longest straight run. The layout can place a label for a route it then
 * changed (a forced port side), which would leave it floating beside the diagram.
 */
function onRoute(label: Point, pts: readonly Point[]): Point {
  for (let k = 0; k + 1 < pts.length; k++) if (toSegment(label, pts[k]!, pts[k + 1]!) < 2) return label;
  return longestMiddle(pts);
}

/** Drops the points in the middle of a straight stretch (and repeated ones), keeping the ends and every bend. */
function straightRuns(pts: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const p of dedupe(pts)) {
    const [a, b] = [out[out.length - 2], out[out.length - 1]];
    const straight = a && b && ((Math.abs(a.x - b.x) < 0.01 && Math.abs(b.x - p.x) < 0.01) || (Math.abs(a.y - b.y) < 0.01 && Math.abs(b.y - p.y) < 0.01));
    if (straight) out[out.length - 1] = p;
    else out.push(p);
  }
  return out;
}

/** Drops points that repeat the one before them. */
function dedupe(pts: readonly Point[]): Point[] {
  return pts.filter((p, i) => i === 0 || Math.abs(p.x - pts[i - 1]!.x) > 0.01 || Math.abs(p.y - pts[i - 1]!.y) > 0.01);
}

/** A stream is blocked when either end is a valve port that is shut. */
function isBlocked(s: Stream, byId: Map<string, Equipment>, streams: readonly Stream[] = [], seen = new Set<string>()): boolean {
  // `follow`: also blocked when what it follows is (a line it follows only once, so a loop of
  // lines following each other ends).
  seen.add(s.id);
  const followed = (s.follows ?? []).some((f) => {
    if (f.line !== undefined) {
      const other = streams.find((o) => o.id === f.line);
      return !!other && !seen.has(other.id) && isBlocked(other, byId, streams, seen);
    }
    const eq = f.eq ? byId.get(f.eq) : undefined;
    // A relief valve is closed in normal service: as for its own lines, that blocks nothing.
    if (eq?.type === 'valve' && eq.valveKind === 'relief') return false;
    return !!eq && portOpen(eq, f.port) === false;
  });
  if (followed) return true;
  const at = (id: string, port: Stream['sourcePort']) => {
    const eq = byId.get(id);
    // A relief valve is closed in normal service: its lines stay solid. The valve itself still
    // shows closed (solid) or lifted (open).
    if (eq?.type === 'valve' && eq.valveKind === 'relief') return false;
    return !!eq && portOpen(eq, port) === false;
  };
  return at(s.source, s.sourcePort) || at(s.target, s.targetPort);
}

interface StateLook {
  classes: string[];
  /** 0 = drawn hollow, 1 = filled solid, between = shaded. */
  fillOpacity: number;
  dashed: boolean;
}

/**
 * How a state is drawn, after high-performance HMI practice (ISA-101): a closed valve is solid,
 * an open one hollow, a partly open one shaded by how far it is closed. Travelling and unknown
 * states are dashed; `on` shades pumps and compressors. Classes allow restyling via theme CSS.
 */
export function stateLook(eq: Equipment): StateLook {
  const s = eq.state;
  const valve = eq.type === 'valve';
  if (!s) return { classes: [], fillOpacity: 0, dashed: false };
  // An instrument shows a reading, not a position: only a missing reading changes the drawing.
  if (eq.type === 'instrument')
    return s.kind === 'unknown'
      ? { classes: ['state-unknown'], fillOpacity: 0, dashed: true }
      : { classes: ['state-value'], fillOpacity: 0, dashed: false };
  switch (s.kind) {
    case 'position': {
      const pos = s.position!;
      const cls = pos === 0 ? 'state-closed' : pos === 100 ? 'state-open' : 'state-partial';
      return { classes: [cls], fillOpacity: valve ? 1 - pos / 100 : 0, dashed: false };
    }
    case 'ports':
      if (boreProblem(eq)) return { classes: ['state-invalid'], fillOpacity: 0, dashed: true };
      return { classes: [`state-${[...s.open!].sort().join('').toLowerCase() || 'closed'}`], fillOpacity: 0, dashed: false };
    case 'opening':
    case 'closing':
      return { classes: [`state-${s.kind}`], fillOpacity: 0, dashed: true };
    case 'on':
      return { classes: ['state-on'], fillOpacity: eq.type === 'pump' || eq.type === 'compressor' ? 0.35 : 0, dashed: false };
    case 'off':
      return { classes: ['state-off'], fillOpacity: valve ? 1 : 0, dashed: false };
    case 'unknown':
      return { classes: ['state-unknown'], fillOpacity: 0, dashed: true };
    default:
      return { classes: ['state-text'], fillOpacity: 0, dashed: false };
  }
}

const r = (n: number) => Math.round(n * 100) / 100;

function polyline(pts: readonly Point[]): PathData {
  const b = pathBuilder();
  pts.forEach((p, i) => (i ? b.lineTo(r(p.x), r(p.y)) : b.moveTo(r(p.x), r(p.y))));
  return b.done();
}

/** Turns a symbol's absolute path string (M, L, H, V, A, Z only) into checked path data. */
export function toPath(d: string): PathData {
  const b = pathBuilder();
  const tokens = d.match(/[MLHVAZ]|-?\d*\.?\d+/g) ?? [];
  let i = 0;
  let x = 0;
  let y = 0;
  let cmd = '';
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/[MLHVAZ]/.test(tokens[i]!)) cmd = tokens[i++]!;
    switch (cmd) {
      case 'M': x = num(); y = num(); b.moveTo(x, y); cmd = 'L'; break;
      case 'L': x = num(); y = num(); b.lineTo(x, y); break;
      case 'H': x = num(); b.lineTo(x, y); break;
      case 'V': y = num(); b.lineTo(x, y); break;
      case 'A': {
        const rx = num(), ry = num(), rot = num(), large = num() === 1, sweep = num() === 1;
        x = num(); y = num();
        b.arcTo(rx, ry, rot, large, sweep, x, y);
        break;
      }
      case 'Z': b.close(); break;
      default: throw new Error(`Unsupported path command in "${d}"`);
    }
  }
  return b.done();
}

function arrowHead(from: Point, to: Point): PathData {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const bx = to.x - ux * ARROW.length;
  const by = to.y - uy * ARROW.length;
  const hw = ARROW.width / 2;
  return pathBuilder().moveTo(r(to.x), r(to.y)).lineTo(r(bx - uy * hw), r(by + ux * hw)).lineTo(r(bx + uy * hw), r(by - ux * hw)).close().done();
}
