import { icons } from '@mermaid-js/plugin-icons';
// Mermaid's slim build: its engine without diagram types. This card registers only `pid`, which
// keeps the bundle small; other Mermaid diagrams belong in a general Mermaid card.
import { createMermaid } from 'mermaid/slim';
import { pid } from '@nds/diagram-pid';
import { resolveActions, type ActionConfig } from './actions.js';
import './editor.js';
import type { HomeAssistant, MermaidTheme, PidCardConfig } from './types.js';
import { extractReferencedEntities, renderTemplate } from './vendor/template-renderer.js';

export const CARD_TYPE = 'pid-card';
export const CARD_VERSION = '0.10.0';

type Mermaid = ReturnType<typeof createMermaid>;

/**
 * Home Assistant theme variables mapped onto Mermaid v13's `--mermaid-*` CSS variables. Mermaid
 * writes every colour as `var(--mermaid-…, fallback)`, so the diagram follows the dashboard
 * theme, light or dark, without a re-render.
 */
const HA_THEME = `
  --mermaid-fontFamily: var(--mdc-typography-font-family, var(--paper-font-common-base_-_font-family, Roboto, sans-serif));
  --mermaid-background: var(--ha-card-background, var(--card-background-color, #fff));
  --mermaid-mainBkg: var(--ha-card-background, var(--card-background-color, #fff));
  --mermaid-primaryColor: var(--ha-card-background, var(--card-background-color, #fff));
  --mermaid-secondaryColor: var(--secondary-background-color, #e5e5e5);
  --mermaid-tertiaryColor: var(--secondary-background-color, #e5e5e5);
  --mermaid-primaryTextColor: var(--primary-text-color, #212121);
  --mermaid-secondaryTextColor: var(--secondary-text-color, #727272);
  --mermaid-tertiaryTextColor: var(--primary-text-color, #212121);
  --mermaid-textColor: var(--primary-text-color, #212121);
  --mermaid-titleColor: var(--primary-text-color, #212121);
  --mermaid-lineColor: var(--primary-text-color, #212121);
  --mermaid-primaryBorderColor: var(--primary-text-color, #212121);
  --mermaid-nodeBorder: var(--primary-text-color, #212121);
  --mermaid-clusterBkg: var(--secondary-background-color, #e5e5e5);
  --mermaid-clusterBorder: var(--divider-color, #ccc);
  --mermaid-edgeLabelBackground: var(--secondary-background-color, #e5e5e5);
`;

const STYLE = `
  :host { display: block; }
  ha-card { overflow: hidden; }
  .content { padding: 8px 16px 16px; }
  @media (max-width: 600px) { .content { padding: 4px; } }
  .diagram.auto { ${HA_THEME} }
  .diagram { overflow-x: auto; }
  .diagram svg { display: block; max-width: 100%; height: auto; margin: 0 auto; }
  .diagram.natural svg { max-width: none; width: auto; }
  .diagram.zoomable { overflow: auto; touch-action: pan-x pan-y; }
  .diagram.zoomable.panning { cursor: grabbing; }
  .zoombar {
    display: flex;
    justify-content: flex-end;
    gap: 4px;
    margin: 0 0 4px;
  }
  .zoombar[hidden] { display: none; }
  .zoombar button {
    min-width: 36px;
    height: 32px;
    border: 1px solid var(--divider-color, #ccc);
    border-radius: 8px;
    background: var(--card-background-color, #fff);
    color: var(--primary-text-color, #212121);
    font: inherit;
    cursor: pointer;
  }
  .diagram .label-plate { pointer-events: none; }
  .diagram .clickable { cursor: pointer; -webkit-tap-highlight-color: transparent; }
  @media (hover: hover) and (pointer: fine) {
    .diagram .clickable:hover { filter: drop-shadow(0 0 7px rgba(13, 71, 161, 0.95)); }
    .diagram .clickable:hover .reading-box,
    .diagram .clickable:hover > g > path,
    .diagram .clickable:hover > g > rect,
    .diagram .clickable:hover > g > circle,
    .diagram .clickable:hover > path,
    .diagram .clickable:hover > rect,
    .diagram .clickable:hover > circle {
      stroke: #0d47a1;
      stroke-width: 3.2px;
    }
    .diagram .pid-badge.clickable:hover { filter: drop-shadow(0 0 5px rgba(13, 71, 161, 0.9)); }
    .diagram .pid-badge.clickable:hover .pid-badge-body {
      fill: #bbdefb;
      stroke: #0d47a1;
      stroke-width: 2.6;
    }
  }
  .diagram .clickable:focus,
  .diagram .clickable:focus-visible,
  .diagram .clickable:focus *,
  .diagram .clickable:focus-visible * {
    outline: none !important;
    outline-offset: 0;
  }
  .error {
    margin-top: 8px;
    padding: 8px;
    border-radius: 4px;
    color: var(--error-color, #db4437);
    background: rgba(219, 68, 55, 0.08);
    font-family: var(--code-font-family, monospace);
    font-size: 0.85em;
    white-space: pre-wrap;
  }
  .error[hidden] { display: none; }
`;

let nextId = 0;

/**
 * Icon packs every card knows: Material Design Icons, the set Home Assistant uses, so
 * `icon TT-1 mdi:thermometer` works as `mdi:thermometer` does in HA. Fetched from jsDelivr only
 * when a diagram uses one; `icon_packs: { mdi: /local/mdi.json }` serves it from Home Assistant.
 */
export const DEFAULT_ICON_PACKS: Readonly<Record<string, string>> = {
  mdi: 'https://cdn.jsdelivr.net/npm/@iconify-json/mdi@1/icons.json',
};

/** Fetched packs, shared by every card on the page. */
const packs = new Map<string, Promise<unknown>>();

function fetchPack(url: string): Promise<unknown> {
  let pack = packs.get(url);
  if (!pack) {
    pack = fetch(url).then((r) => {
      if (!r.ok) throw new Error(`icon pack ${url}: HTTP ${r.status}`);
      return r.json();
    });
    // A failed fetch is retried on the next render rather than remembered.
    pack.catch(() => packs.delete(url));
    packs.set(url, pack);
  }
  return pack;
}

/**
 * `custom:pid-card`: renders `pid` P&ID diagrams with Mermaid v13, and re-renders when an entity
 * the diagram's templates read changes. Other Mermaid diagram types are not included.
 */
export class PidCard extends HTMLElement {
  private config?: PidCardConfig;
  private hassObj?: HomeAssistant;
  private watched: string[] = [];
  private lastKey?: string;
  private lastText?: string;
  private lastTheme?: string;
  private seq = 0;
  private readonly uid = `pid-card-${++nextId}`;
  private mermaid?: Promise<Mermaid>;
  private header!: HTMLElement;
  private diagram!: HTMLElement;
  private errorBox!: HTMLElement;
  private zoomBar!: HTMLElement;
  private zoom = 1;
  private resize?: ResizeObserver;
  private pointers = new Map<number, { x: number; y: number }>();
  private pinchStart = 0;
  private pinchZoom = 1;
  private pan?: { x: number; y: number; left: number; top: number };
  private pointerAt?: { x: number; y: number };
  private suppressClick = false;
  /** Companion-app taps often never become a click. Remember the finger so pointerup can open the popup. */
  private tapPointer?: { id: number; x: number; y: number };
  private ignoreClick = false;
  private tapHandled = false;

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${STYLE}</style>
      <ha-card>
        <h1 class="card-header" hidden></h1>
        <div class="content">
          <div class="zoombar" hidden>
            <button type="button" data-zoom="out" aria-label="Zoom out">−</button>
            <button type="button" data-zoom="fit" aria-label="Fit diagram">Fit</button>
            <button type="button" data-zoom="in" aria-label="Zoom in">+</button>
          </div>
          <div class="diagram"></div>
          <div class="error" role="alert" hidden></div>
        </div>
      </ha-card>`;
    this.header = root.querySelector('.card-header')!;
    this.diagram = root.querySelector('.diagram')!;
    this.errorBox = root.querySelector('.error')!;
    this.zoomBar = root.querySelector('.zoombar')!;
    this.zoomBar.addEventListener('click', (e) => this.onZoomClick(e));
    this.diagram.addEventListener('click', (e) => this.act(e));
    this.diagram.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') this.act(e);
    });
    this.diagram.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    this.diagram.addEventListener('pointermove', (e) => this.onPointerMove(e));
    this.diagram.addEventListener('pointerup', (e) => this.onPointerUp(e));
    this.diagram.addEventListener('pointercancel', (e) => this.onPointerUp(e));
    this.diagram.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    this.diagram.addEventListener('touchstart', (e) => this.onTouchStart(e), { passive: false });
    this.diagram.addEventListener('touchmove', (e) => this.onTouchMove(e), { passive: false });
    this.diagram.addEventListener('touchend', (e) => this.onTouchEnd(e));
    this.diagram.addEventListener('touchcancel', (e) => this.onTouchEnd(e));
    this.resize = new ResizeObserver(() => this.applySize());
    this.resize.observe(this.diagram);
  }

  disconnectedCallback(): void {
    this.resize?.disconnect();
  }

  setConfig(config: PidCardConfig): void {
    if (!config || typeof config.content !== 'string' || !config.content.trim())
      throw new Error('pid-card: "content" (the diagram text) is required');
    if (config.fit !== undefined && config.fit !== 'width' && config.fit !== 'natural')
      throw new Error('pid-card: "fit" must be "width" or "natural"');
    if (config.zoom !== undefined && typeof config.zoom !== 'boolean')
      throw new Error('pid-card: "zoom" must be true or false');
    if (config.float_text !== undefined && typeof config.float_text !== 'boolean')
      throw new Error('pid-card: "float_text" must be true or false');
    if (config.font_size !== undefined && !(config.font_size >= 10 && config.font_size <= 22))
      throw new Error('pid-card: "font_size" must be from 10 to 22');
    if (JSON.stringify(config.icon_packs ?? {}) !== JSON.stringify(this.config?.icon_packs ?? {})) this.mermaid = undefined;
    this.config = config;
    this.watched = [...new Set([...extractReferencedEntities(config.content), ...(config.entities ?? [])])];
    this.lastKey = undefined;
    this.lastText = undefined;
    this.header.textContent = config.title ?? '';
    this.header.hidden = !config.title;
    this.zoomBar.hidden = config.zoom !== true;
    this.diagram.classList.toggle('zoomable', config.zoom === true);
    if (config.zoom !== true) this.zoom = 1;
    this.update();
  }

  set hass(hass: HomeAssistant) {
    this.hassObj = hass;
    this.update();
  }

  get hass(): HomeAssistant | undefined {
    return this.hassObj;
  }

  getCardSize(): number {
    return this.config?.card_size ?? 4;
  }

  static getConfigElement(): HTMLElement {
    return document.createElement('pid-card-editor');
  }

  static getStubConfig(): Partial<PidCardConfig> {
    return {
      content: 'pid LR\n  T-101: tank "Tank"\n  P-101: pump "Pump"\n  T-101 -->|1| P-101\n',
    };
  }

  /** The Mermaid theme to initialize with: `auto` takes light or dark from Home Assistant. */
  private mermaidTheme(): Exclude<MermaidTheme, 'auto'> {
    const theme = this.config?.theme ?? 'auto';
    if (theme !== 'auto') return theme;
    return this.hassObj?.themes?.darkMode ? 'dark' : 'default';
  }

  /**
   * Re-renders only when something the diagram reads changed: a watched entity (state or
   * attributes, via `last_updated`), the dark mode, or the config.
   */
  private update(): void {
    const config = this.config;
    const hass = this.hassObj;
    if (!config || !hass) return;
    const theme = this.mermaidTheme();
    const key = `${theme}|` + this.watched.map((id) => `${id}=${hass.states[id]?.last_updated ?? ''}:${hass.states[id]?.state ?? ''}`).join('|');
    if (key === this.lastKey) return;
    this.lastKey = key;
    const text = renderTemplate(config.content, hass, { numericFallback: config.numeric_fallback });
    if (text === this.lastText && theme === this.lastTheme) return;
    this.lastText = text;
    this.lastTheme = theme;
    void this.draw(text, theme);
  }

  private instance(): Promise<Mermaid> {
    this.mermaid ??= (async () => {
      // No first-party diagrams: `pid` (and the icons plugin) are registered as external ones.
      const mermaid = createMermaid();
      await mermaid.registerExternalDiagrams([pid, icons]);
      const urls = { ...DEFAULT_ICON_PACKS, ...(this.config?.icon_packs ?? {}) };
      mermaid.registerIconPacks(
        Object.entries(urls).map(([name, url]) => ({ name, loader: () => fetchPack(url) as Promise<never> })),
      );
      return mermaid;
    })();
    return this.mermaid;
  }

  /** Makes the drawn equipment and badges that have an action clickable and reachable by keyboard. */
  private markActions(): void {
    if (!this.config) return;
    for (const [tag, action] of actionsOf(this.config)) {
      const badge = tag.includes('.');
      const safe = tag.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const el = this.diagram.querySelector(badge ? `[data-id="badge-${safe}"]` : `[data-id="node-${CSS.escape(tag)}"]`);
      if (!el) continue;
      el.classList.add('clickable');
      el.setAttribute('tabindex', '0');
      el.setAttribute('role', 'button');
      el.setAttribute('aria-label', `${tag}: ${action.action}${action.entity ? ` ${action.entity}` : ''}`);
    }
  }

  /**
   * Runs the action of the equipment clicked (or focused and Enter/Space): handed to Home
   * Assistant as a `hass-action` event, which handles every standard action and confirmation.
   */
  private act(e: Event): void {
    if (!this.config) return;
    if (this.ignoreClick) {
      this.ignoreClick = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (this.suppressClick) {
      this.suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const hit = actionElement(e);
    const id = hit?.getAttribute('data-id');
    const tag = id?.startsWith('badge-') ? id.slice('badge-'.length) : id?.startsWith('node-') ? id.slice('node-'.length) : undefined;
    const action = tag ? actionsOf(this.config).get(tag) : undefined;
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    // History is not a standard tap action: open the more-info dialog on its history view.
    if (action.action === 'history' && action.entity) {
      this.dispatchEvent(
        new CustomEvent('hass-more-info', {
          detail: { entityId: action.entity, view: 'history' },
          bubbles: true,
          composed: true,
        }),
      );
      return;
    }
    this.dispatchEvent(
      new CustomEvent('hass-action', {
        detail: { config: { entity: action.entity, tap_action: action }, action: 'tap' },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private async draw(text: string, theme: Exclude<MermaidTheme, 'auto'>): Promise<void> {
    const seq = ++this.seq;
    try {
      const mermaid = await this.instance();
      mermaid.initialize({
        startOnLoad: false,
        theme,
        pid: { imageBase: this.config?.image_base ?? '/local/', fontSize: this.config?.font_size },
      } as never);
      const { svg } = await mermaid.render(`${this.uid}-${seq}`, text);
      if (seq !== this.seq) return; // a newer render started meanwhile
      this.diagram.classList.toggle('auto', (this.config?.theme ?? 'auto') === 'auto');
      this.diagram.classList.toggle('natural', this.config?.zoom !== true && this.config?.fit === 'natural');
      this.diagram.classList.toggle('zoomable', this.config?.zoom === true);
      // Mermaid v13 writes SVG through an element and attribute allowlist.
      this.diagram.innerHTML = svg;
      this.applySize();
      this.markActions();
      this.floatText();
      this.errorBox.hidden = true;
      this.dispatchEvent(new CustomEvent('pid-card-rendered', { bubbles: true, composed: true }));
    } catch (err) {
      if (seq !== this.seq) return;
      // Keep the last good drawing and say what is wrong under it.
      this.errorBox.textContent = describeError(err);
      this.errorBox.hidden = false;
      this.dispatchEvent(new CustomEvent('pid-card-rendered', { bubbles: true, composed: true }));
    }
  }

  /**
   * Put a plate behind each caption that sits under its symbol, so a line leaving the
   * symbol does not run through the words. Safe to call again after the labels move.
   */
  floatText(): void {
    const svg = this.diagram.querySelector('svg');
    if (!svg) return;
    const nodes = [...svg.querySelectorAll<SVGGElement>('g.equipment > g[data-id]')];
    if (this.config?.float_text !== true) {
      svg.querySelectorAll('rect.label-plate').forEach((plate) => plate.remove());
      return;
    }
    for (const node of nodes) this.plateCaption(svg, node);
  }

  private plateCaption(svg: SVGSVGElement, node: SVGGElement): void {
    const body = node.querySelector<SVGGraphicsElement>(':scope > g[transform]');
    const symbol = body ? svgBounds(svg, body) : null;
    const texts = [...node.querySelectorAll<SVGTextElement>(':scope > text')].filter((text) => {
      if (text.getAttribute('display') === 'none') return false;
      if (text.classList.contains('level-value') || text.classList.contains('pid-badge-value')) return false;
      const box = svgBounds(svg, text);
      return !!box && !!symbol && box.top >= symbol.bottom - 2;
    });
    let plate = node.querySelector<SVGRectElement>(':scope > rect.label-plate');
    if (!texts.length || !symbol) {
      plate?.remove();
      return;
    }
    const boxes = texts.map((text) => svgBounds(svg, text)).filter((box): box is Bounds => !!box);
    if (!boxes.length) {
      plate?.remove();
      return;
    }
    const padX = 4;
    const padY = 2;
    const left = Math.min(...boxes.map((box) => box.left)) - padX;
    const right = Math.max(...boxes.map((box) => box.right)) + padX;
    const top = Math.min(...boxes.map((box) => box.top)) - padY;
    const bottom = Math.max(...boxes.map((box) => box.bottom)) + padY;
    if (!plate) {
      plate = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      plate.setAttribute('class', 'label-plate');
      node.insertBefore(plate, texts[0]!);
    }
    const attrs: Record<string, string> = {
      x: String(round1(left)),
      y: String(round1(top)),
      width: String(round1(right - left)),
      height: String(round1(bottom - top)),
      fill: 'var(--mermaid-background, var(--ha-card-background, #fff))',
      stroke: 'none',
    };
    for (const [name, value] of Object.entries(attrs)) {
      if (plate.getAttribute(name) !== value) plate.setAttribute(name, value);
    }
  }

  /** Resting size fits the card. Zoom multiplies that size and redraws the SVG at the new width. */
  private applySize(): void {
    const drawn = this.diagram.querySelector('svg');
    if (!drawn) return;
    const natural = drawn.viewBox.baseVal.width;
    if (!(natural > 0)) return;
    if (this.config?.zoom === true) {
      const available = this.diagram.clientWidth || natural;
      const base = Math.min(natural, available);
      drawn.style.width = `${Math.round(base * this.zoom)}px`;
      drawn.style.maxWidth = 'none';
      drawn.style.height = 'auto';
      return;
    }
    if (this.config?.fit === 'natural') {
      drawn.style.width = `${natural}px`;
      drawn.style.maxWidth = 'none';
      return;
    }
    drawn.style.width = '';
    drawn.style.maxWidth = '';
  }

  private setZoom(next: number, anchor?: { x: number; y: number }): void {
    const zoom = Math.min(3, Math.max(1, Math.round(next * 100) / 100));
    const svg = this.diagram.querySelector('svg');
    if (!svg || !anchor || zoom === this.zoom) {
      this.zoom = zoom;
      this.applySize();
      return;
    }
    const before = svg.getBoundingClientRect();
    const x = anchor.x - before.left;
    const y = anchor.y - before.top;
    this.zoom = zoom;
    this.applySize();
    const after = svg.getBoundingClientRect();
    const scaleX = before.width ? after.width / before.width : 1;
    const scaleY = before.height ? after.height / before.height : scaleX;
    this.diagram.scrollLeft += after.left + x * scaleX - anchor.x;
    // The card grows with the diagram, so the page is the vertical scroller.
    verticalScroller(this.diagram).scrollTop += after.top + y * scaleY - anchor.y;
  }

  private zoomAnchor(): { x: number; y: number } {
    const rect = this.diagram.getBoundingClientRect();
    const point = this.pointerAt;
    if (point && point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom) return point;
    const left = Math.max(rect.left, 0);
    const right = Math.min(rect.right, window.innerWidth);
    const top = Math.max(rect.top, 0);
    const bottom = Math.min(rect.bottom, window.innerHeight);
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  }

  private onZoomClick(e: Event): void {
    const button = (e.target as Element | null)?.closest?.('button');
    const kind = button?.getAttribute('data-zoom');
    if (!kind) return;
    e.preventDefault();
    e.stopPropagation();
    if (kind === 'in') this.setZoom(this.zoom + 0.25, this.zoomAnchor());
    else if (kind === 'out') this.setZoom(this.zoom - 0.25, this.zoomAnchor());
    else {
      this.setZoom(1);
      this.diagram.scrollLeft = 0;
      this.diagram.scrollTop = 0;
    }
  }

  /** Trackpad pinch arrives as a wheel event with ctrlKey. Zoom around the cursor. */
  private onWheel(e: WheelEvent): void {
    if (this.config?.zoom !== true || (!e.ctrlKey && !e.metaKey)) return;
    e.preventDefault();
    this.pointerAt = { x: e.clientX, y: e.clientY };
    const factor = e.deltaY < 0 ? 1.08 : 1 / 1.08;
    this.setZoom(this.zoom * factor, this.pointerAt);
  }

  private onPointerDown(e: PointerEvent): void {
    this.ignoreClick = false;
    this.tapHandled = false;
    this.tapPointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
    if (this.config?.zoom !== true) return;
    this.pointerAt = { x: e.clientX, y: e.clientY };
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.pinchStart = Math.hypot(a.x - b.x, a.y - b.y);
      this.pinchZoom = this.zoom;
      this.pan = undefined;
      return;
    }
    if (this.zoom > 1) {
      this.pan = { x: e.clientX, y: e.clientY, left: this.diagram.scrollLeft, top: this.diagram.scrollTop };
    }
  }

  private onPointerMove(e: PointerEvent): void {
    this.pointerAt = { x: e.clientX, y: e.clientY };
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size === 2 && this.pinchStart > 0) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      this.setZoom(this.pinchZoom * (dist / this.pinchStart), { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      this.suppressClick = true;
      return;
    }
    if (!this.pan) return;
    const dx = e.clientX - this.pan.x;
    const dy = e.clientY - this.pan.y;
    if (Math.hypot(dx, dy) < 6) return;
    this.diagram.classList.add('panning');
    this.diagram.scrollLeft = this.pan.left - dx;
    this.diagram.scrollTop = this.pan.top - dy;
    this.suppressClick = true;
  }

  private onPointerUp(e: PointerEvent): void {
    const start = this.tapPointer;
    this.tapPointer = undefined;
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinchStart = 0;
    this.pan = undefined;
    this.diagram.classList.remove('panning');
    // Companion app taps often never become a click, and iOS may label the pointer as mouse.
    if (!start || start.id !== e.pointerId || this.suppressClick) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 12) return;
    this.act(e);
    this.ignoreClick = true;
    this.tapHandled = true;
    const focused = actionElement(e) as HTMLElement | SVGElement | null;
    focused?.blur?.();
  }

  /** Two-finger pinch on a phone. One finger still scrolls the page. */
  private onTouchStart(e: TouchEvent): void {
    if (this.config?.zoom !== true || e.touches.length !== 2) return;
    e.preventDefault();
    this.pinchStart = touchDistance(e.touches);
    this.pinchZoom = this.zoom;
    this.pan = undefined;
  }

  private onTouchMove(e: TouchEvent): void {
    if (this.config?.zoom !== true || e.touches.length !== 2 || this.pinchStart <= 0) return;
    e.preventDefault();
    if (this.pointers.size === 2) {
      this.suppressClick = true;
      return;
    }
    this.setZoom(this.pinchZoom * (touchDistance(e.touches) / this.pinchStart), touchMidpoint(e.touches));
    this.suppressClick = true;
  }

  private onTouchEnd(e: TouchEvent): void {
    if (e.touches.length < 2) this.pinchStart = 0;
    if (this.tapHandled || this.suppressClick || e.touches.length > 0) return;
    const touch = e.changedTouches[0];
    if (!touch) return;
    const hit = this.shadowRoot?.elementFromPoint(touch.clientX, touch.clientY) ?? null;
    if (!hit) return;
    this.act({
      target: hit,
      composedPath: () => [hit],
      preventDefault() {},
      stopPropagation() {},
    } as unknown as Event);
    this.ignoreClick = true;
    this.tapHandled = true;
  }
}

/** Finds the pump, badge, or other tagged symbol under a tap, including iOS SVG targets. */
function actionElement(e: Event): Element | null {
  const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
  for (const item of path) {
    if (!(item instanceof Element)) continue;
    const id = item.getAttribute('data-id') ?? '';
    if (id.startsWith('badge-') || id.startsWith('node-')) return item;
    const nested = item.closest?.('[data-id^="badge-"], [data-id^="node-"]');
    if (nested) return nested;
  }
  const target = e.target as Element | null;
  return target?.closest?.('[data-id^="badge-"], [data-id^="node-"]') ?? null;
}

function verticalScroller(start: HTMLElement): HTMLElement {
  let node: Node | null = start;
  while (node) {
    if (node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1) {
      const overflow = getComputedStyle(node).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') return node;
    }
    node = node.parentNode ?? (node instanceof ShadowRoot ? node.host : null);
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

function touchDistance(touches: TouchList): number {
  const a = touches[0]!;
  const b = touches[1]!;
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

function touchMidpoint(touches: TouchList): { x: number; y: number } {
  const a = touches[0]!;
  const b = touches[1]!;
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

/** Tag → action for the current config. */
const actionsOf = (config: PidCardConfig): Map<string, ActionConfig> =>
  resolveActions(config.content, config.actions, config.auto_more_info !== false);

/** Shown for any diagram text that is not a `pid` diagram. */
export const ONLY_PID =
  'This card draws P&ID diagrams only: the text must start with "pid" (e.g. "pid LR"). ' +
  'Flowcharts, sequence diagrams and other Mermaid diagram types are not included in this card; ' +
  'use a general Mermaid card, such as ha-mermaid, for those.';

/** A Mermaid error as one readable line, with its position when Mermaid gives one. */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as Error & { line?: number; column?: number; code?: string };
  if (e.code === 'UNSUPPORTED_DIAGRAM') return ONLY_PID;
  const at = typeof e.line === 'number' && e.line > 0 ? ` (line ${e.line}${e.column ? `, column ${e.column}` : ''})` : '';
  return `${e.message}${at}`;
}

declare global {
  interface Window {
    customCards?: { type: string; name: string; description: string; preview?: boolean; documentationURL?: string }[];
  }
}

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Element bounds in the SVG's own coordinates. */
function svgBounds(svg: SVGSVGElement, el: SVGGraphicsElement): Bounds | null {
  let box: DOMRect;
  try {
    box = el.getBBox();
  } catch {
    return null;
  }
  if (!(box.width > 0 || box.height > 0)) return null;
  const screen = typeof el.getScreenCTM === 'function' ? el.getScreenCTM() : null;
  const root = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
  const point = typeof svg.createSVGPoint === 'function' ? svg.createSVGPoint() : null;
  const corners = [
    [box.x, box.y],
    [box.x + box.width, box.y],
    [box.x, box.y + box.height],
    [box.x + box.width, box.y + box.height],
  ].map(([x, y]) => {
    if (screen && root && point) {
      point.x = x!;
      point.y = y!;
      return point.matrixTransform(screen).matrixTransform(root.inverse());
    }
    return localToSvg(el, x!, y!);
  });
  return {
    left: Math.min(...corners.map((corner) => corner.x)),
    top: Math.min(...corners.map((corner) => corner.y)),
    right: Math.max(...corners.map((corner) => corner.x)),
    bottom: Math.max(...corners.map((corner) => corner.y)),
  };
}

/** Map a point from an element's coordinates into the SVG, using transform attributes. */
function localToSvg(el: SVGGraphicsElement, x: number, y: number): { x: number; y: number } {
  let node: Element | null = el;
  let px = x;
  let py = y;
  while (node && node.tagName.toLowerCase() !== 'svg') {
    const transform = node.getAttribute('transform') || '';
    const translate = /translate\(\s*([-\d.]+)(?:[ ,]+([-\d.]+))?\s*\)/.exec(transform);
    const scale = /scale\(\s*([-\d.]+)(?:[ ,]+([-\d.]+))?\s*\)/.exec(transform);
    if (scale) {
      px *= Number(scale[1]);
      py *= Number(scale[2] ?? scale[1]);
    }
    if (translate) {
      px += Number(translate[1]);
      py += Number(translate[2] ?? 0);
    }
    node = node.parentElement;
  }
  return { x: px, y: py };
}

if (!customElements.get(CARD_TYPE)) {
  customElements.define(CARD_TYPE, PidCard);
  window.customCards ??= [];
  window.customCards.push({
    type: CARD_TYPE,
    name: 'P&ID card (Mermaid v13)',
    description: 'P&ID diagrams (pid) with live entity values. P&IDs only: other Mermaid diagram types are not included.',
    preview: true,
    documentationURL: 'https://github.com/NdS-Research-Facilities/pid',
  });
  console.info(`%c PID-CARD %c ${CARD_VERSION} `, 'background:#28253d;color:#fff', '');
}
