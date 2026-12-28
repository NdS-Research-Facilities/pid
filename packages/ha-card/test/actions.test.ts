import { describe, expect, it } from 'vitest';
import { resolveActions, stateEntities } from '../src/actions.js';
import { PidCardEditor } from '../src/editor.js';
import { PidCard } from '../src/pid-card.js';
import type { HassEntity, HomeAssistant } from '../src/types.js';

const CONTENT = `pid LR
  TT-101: instrument "Flow" = \${states['sensor.flow_temp']} °C
  P-101: pump "Pump"
  T-101: tank "Tank"
  T-101 --> P-101
  T-101 --- TT-101
  P-101 = \${if(is_state('switch.pump', 'on'), 'on', 'off')}
  V-1 = \${calc(states['sensor.a'] + states['sensor.b'])}
`;

describe('actions', () => {
  it('finds the entity each state line reads, if it reads exactly one', () => {
    expect(Object.fromEntries(stateEntities(CONTENT))).toEqual({ 'TT-101': 'sensor.flow_temp', 'P-101': 'switch.pump' });
  });

  it('merges configured actions over automatic more-info, and drops none', () => {
    const actions = resolveActions(CONTENT, {
      'P-101': { action: 'toggle', entity: 'switch.pump' },
      'T-101': 'sensor.tank_level',
      'TT-101': { action: 'none' },
    });
    expect(Object.fromEntries(actions)).toEqual({
      'P-101': { action: 'toggle', entity: 'switch.pump' },
      'T-101': { action: 'more-info', entity: 'sensor.tank_level' },
    });
    expect(resolveActions(CONTENT, {}, false).size).toBe(0);
  });

  it('opens a badge from the one entity its reading or state line reads', () => {
    const content = `pid TB
      PT-1: block = \${states['sensor.pressure']} bar
      badge PT-1 today mdi:counter = \${states['sensor.today']} m³
      PT-1.other = \${states['sensor.other']}
    `;
    expect(Object.fromEntries(stateEntities(content))).toEqual({
      'PT-1': 'sensor.pressure',
      'PT-1.today': 'sensor.today',
      'PT-1.other': 'sensor.other',
    });
  });
});

const entity = (entity_id: string, state: string): HassEntity => ({ entity_id, state, attributes: {}, last_changed: '', last_updated: '' });
const hass: HomeAssistant = {
  states: { 'sensor.flow_temp': entity('sensor.flow_temp', '55'), 'switch.pump': entity('switch.pump', 'on') },
  themes: { darkMode: false, theme: 'default' },
  language: 'en',
  callService: () => {},
};

describe('clickable nodes', () => {
  async function card(config: Record<string, unknown>) {
    const el = document.createElement('pid-card') as PidCard;
    document.body.appendChild(el);
    el.setConfig({ type: 'custom:pid-card', content: CONTENT, ...config } as never);
    const done = new Promise((r) => el.addEventListener('pid-card-rendered', r, { once: true }));
    el.hass = hass;
    await done;
    const events: CustomEvent[] = [];
    el.addEventListener('hass-action', (e) => events.push(e as CustomEvent));
    const node = (tag: string) => el.shadowRoot!.querySelector(`[data-id="node-${tag}"]`)!;
    return { node, events };
  }

  it('marks actionable equipment and sends hass-action on click', async () => {
    const { node, events } = await card({ actions: { 'P-101': { action: 'toggle', entity: 'switch.pump' } } });
    expect(node('TT-101').classList.contains('clickable')).toBe(true);
    expect(node('TT-101').getAttribute('tabindex')).toBe('0');
    expect(node('T-101').classList.contains('clickable')).toBe(false);

    node('TT-101').querySelector('circle')!.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    node('P-101').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    node('T-101').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(events.map((e) => e.detail)).toEqual([
      { config: { entity: 'sensor.flow_temp', tap_action: { action: 'more-info', entity: 'sensor.flow_temp' } }, action: 'tap' },
      { config: { entity: 'switch.pump', tap_action: { action: 'toggle', entity: 'switch.pump' } }, action: 'tap' },
    ]);
    expect(events[0]!.bubbles && events[0]!.composed).toBe(true);
  });

  it('opens the action on a touch pointerup when the companion app sends no click', async () => {
    const { node, events } = await card({ actions: { 'P-101': { action: 'toggle', entity: 'switch.pump' } } });
    const pump = node('P-101');
    pump.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10 }));
    pump.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true, pointerId: 1, pointerType: 'mouse', clientX: 12, clientY: 11 }));
    pump.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toEqual({
      config: { entity: 'switch.pump', tap_action: { action: 'toggle', entity: 'switch.pump' } },
      action: 'tap',
    });
  });

  it('turns automatic more-info off', async () => {
    const { node } = await card({ auto_more_info: false });
    expect(node('TT-101').classList.contains('clickable')).toBe(false);
  });

  it('clicks a badge separately, and history opens the history view', async () => {
    const mdi = (await import('node:fs')).readFileSync(
      (await import('node:module')).createRequire(import.meta.url).resolve('@iconify-json/mdi/icons.json'),
      'utf8',
    );
    const fetchMock = (await import('vitest')).vi.fn(async () => new Response(mdi, { status: 200 }));
    (await import('vitest')).vi.stubGlobal('fetch', fetchMock);
    try {
      const content = `pid TB
        PT-1: block "Pressure" = \${states['sensor.flow_temp']} bar
        icon PT-1 mdi:gauge 36
        shape PT-1 round
        badge PT-1 today mdi:counter = \${states['switch.pump']}
      `;
      const el = document.createElement('pid-card') as PidCard;
      document.body.appendChild(el);
      el.setConfig({
        type: 'custom:pid-card',
        content,
        actions: { 'PT-1': { action: 'history', entity: 'sensor.flow_temp' } },
      } as never);
      const done = new Promise((r) => el.addEventListener('pid-card-rendered', r, { once: true }));
      el.hass = hass;
      await done;
      const actions: CustomEvent[] = [];
      const history: CustomEvent[] = [];
      el.addEventListener('hass-action', (e) => actions.push(e as CustomEvent));
      el.addEventListener('hass-more-info', (e) => history.push(e as CustomEvent));
      const badge = el.shadowRoot!.querySelector('[data-id="badge-PT-1.today"]')!;
      expect(badge.classList.contains('clickable')).toBe(true);
      badge.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      el.shadowRoot!.querySelector('[data-id="node-PT-1"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      expect(actions.map((e) => e.detail.config.tap_action)).toEqual([{ action: 'more-info', entity: 'switch.pump' }]);
      expect(history.map((e) => e.detail)).toEqual([{ entityId: 'sensor.flow_temp', view: 'history' }]);
      expect(el.shadowRoot!.querySelector('.reading-box-value')!.textContent).toContain('55');
      expect(el.shadowRoot!.querySelector('.custom-icon')).not.toBeNull();
      expect(el.shadowRoot!.querySelector('.pid-badge-icon')).not.toBeNull();
    } finally {
      (await import('vitest')).vi.unstubAllGlobals();
    }
  });
});

describe('editor', () => {
  it('is the card config element and reports form changes as config-changed', () => {
    const editor = PidCard.getConfigElement() as PidCardEditor;
    expect(editor).toBeInstanceOf(PidCardEditor);
    editor.setConfig({ type: 'custom:pid-card', content: 'pid LR\n  A --> B\n', actions: { A: 'switch.a' } });
    editor.hass = hass;
    const form = editor.querySelector('ha-form') as HTMLElement & { data: Record<string, unknown>; schema: unknown[] };
    expect(form.data).toMatchObject({ content: 'pid LR\n  A --> B\n', theme: 'auto', auto_more_info: true });
    expect(form.schema.length).toBeGreaterThan(3);
    let changed: Record<string, unknown> | undefined;
    editor.addEventListener('config-changed', (e) => (changed = (e as CustomEvent).detail.config));
    form.dispatchEvent(new CustomEvent('value-changed', { detail: { value: { ...form.data, title: 'Plant' } } }));
    expect(changed).toMatchObject({ type: 'custom:pid-card', title: 'Plant', actions: { A: 'switch.a' } });
  });
});
