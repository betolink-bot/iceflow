/**
 * DOM controls + legend. Plain DOM, no framework. Emits settings changes via
 * a callback; owns no simulation state.
 */

import {
  DEFAULT_SPEED_CAP,
  DEFAULT_SPEED_FLOOR,
  SPEED_FLOORS,
  formatSpeed,
  rampCssGradient,
  rampTicks,
  speedToT,
} from '../color-ramp';
import { LAYER_DEFINITIONS } from '../map/glaciers';
import { readStoredLayers, storeLayerVisibility } from '../map/layers';
import type { LayerVisibility } from '../map/layers';

export interface Settings {
  particleCount: number;
  /** User speed: simulated years per real second. */
  yearsPerSecond: number;
  /** Trail persistence in [0, 1): higher = longer trails. */
  trailLength: number;
  paused: boolean;
  /** Field resolution (output raster width/height). */
  fieldResolution: number;
  /** Speed floor (m/yr): slower ice is treated as NoData. */
  speedFloor: number;
  /** Upper end of the log color scale (m/yr). */
  speedCap: number;
}

export const DEFAULT_SETTINGS: Settings = {
  // 10k, not 25k: measured, 25k particles in a phone-sized canvas land ~7 per
  // texel, which saturates the additive trail buffer to white regardless of
  // per-particle brightness. 10k keeps overlapping texels mid-ramp.
  particleCount: 10000,
  yearsPerSecond: 20,
  // Per-second trail retention, frame-rate independent: the app applies
  // pow(trailLength, dt) each frame. 0.97 (half-life ~23 s) makes particles
  // read as connected streamlines instead of dots; the "over" RGB blend keeps
  // the hue from bleaching to white at this length.
  trailLength: 0.97,
  paused: false,
  fieldResolution: 512,
  speedFloor: DEFAULT_SPEED_FLOOR,
  speedCap: DEFAULT_SPEED_CAP,
};

export const PARTICLE_COUNTS = [10_000, 25_000, 50_000, 100_000] as const;
export const FIELD_RESOLUTIONS = [256, 512, 1024] as const;

export interface StatusInfo {
  loading?: boolean;
  error?: string | null;
  fieldResolution?: { width: number; height: number; level?: number };
  message?: string;
  /**
   * A sticky note shown below the status line until replaced or cleared with
   * null (e.g. "float-linear filtering unavailable: using NEAREST"). Unlike
   * `message` it survives later status updates, so a degraded-mode warning is
   * not wiped by the next field load.
   */
  note?: string | null;
}

export interface ControlsCallbacks {
  onSettingsChange: (settings: Settings) => void;
  /** A Layers checkbox changed; the map applies it and shows/hides markers. */
  onLayerToggle: (id: string, visible: boolean) => void;
}

export interface ControlsHandle {
  element: HTMLElement;
  setStatus: (status: StatusInfo) => void;
  getSettings: () => Settings;
  /** Current layer visibility (as last toggled). */
  getLayers: () => LayerVisibility;
}

/** Where the collapsed/expanded state is remembered across reloads. */
export const COLLAPSED_STORAGE_KEY = 'iceflow.panelCollapsed';
/** Below this viewport width the panel starts collapsed. */
export const COLLAPSE_BREAKPOINT_PX = 640;

/** Read the persisted collapse state; `null` when nothing (or garbage) is stored. */
function readStoredCollapsed(storage: Storage | null): boolean | null {
  try {
    const raw = storage?.getItem(COLLAPSED_STORAGE_KEY);
    return raw === 'true' ? true : raw === 'false' ? false : null;
  } catch {
    return null; // localStorage can throw (private mode, disabled storage)
  }
}

function writeStoredCollapsed(storage: Storage | null, collapsed: boolean): void {
  try {
    storage?.setItem(COLLAPSED_STORAGE_KEY, String(collapsed));
  } catch {
    // Persistence is best-effort; the toggle still works for this session.
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c);
  return node;
}

export function createControls(
  datasetId: string,
  initial: Settings,
  cb: ControlsCallbacks,
  /** Optional shared visibility object (see app.ts): mutated on toggle. */
  sharedLayers?: LayerVisibility,
): ControlsHandle {
  const settings: Settings = { ...initial };

  const emit = () => cb.onSettingsChange({ ...settings });

  // The panel element exists first: the collapse toggle below mutates it.
  const element = el('div', { class: 'panel' });

  // Collapsible panel ------------------------------------------------------
  // Header toggle (chevron), persisted in localStorage; starts collapsed on
  // narrow screens so the panel does not cover the map on phones.
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    storage = null;
  }
  const stored = readStoredCollapsed(storage);
  let collapsed =
    stored ?? (typeof window !== 'undefined' ? window.innerWidth < COLLAPSE_BREAKPOINT_PX : false);

  const collapseBtn = el('button', {
    class: 'collapse-toggle',
    type: 'button',
    'aria-expanded': String(!collapsed),
    'aria-label': 'Toggle controls',
    title: 'Collapse / expand controls',
  });
  const applyCollapsed = (next: boolean, persist: boolean) => {
    collapsed = next;
    element.classList.toggle('collapsed', collapsed);
    collapseBtn.textContent = collapsed ? '▸' : '▾';
    collapseBtn.setAttribute('aria-expanded', String(!collapsed));
    if (persist) writeStoredCollapsed(storage, collapsed);
  };
  collapseBtn.addEventListener('click', () => applyCollapsed(!collapsed, true));

  // Header
  // Vite replaces this at build time; vitest does not run the define, hence
  // the typeof guard (a bare reference would throw ReferenceError there).
  const commitHash = typeof __COMMIT_HASH__ === 'undefined' ? 'dev' : __COMMIT_HASH__;
  const header = el('div', { class: 'panel-header' }, [
    el('div', { class: 'panel-title' }, [
      el('h1', {}, ['IceFlow']),
      el('div', { class: 'dataset-id', title: 'ITS_LIVE dataset id' }, [datasetId]),
      el('div', { class: 'build-id', title: 'Deployed commit' }, [commitHash]),
    ]),
    collapseBtn,
  ]);

  // Particle count
  const countSelect = el('select', { id: 'particle-count', 'aria-label': 'Particle count' },
    PARTICLE_COUNTS.map((n) =>
      el('option', { value: String(n), ...(n === settings.particleCount ? { selected: '' } : {}) }, [
        `${n / 1000}k particles`,
      ]),
    ),
  );
  countSelect.addEventListener('change', () => {
    settings.particleCount = Number(countSelect.value);
    emit();
  });

  // Field resolution
  const resSelect = el('select', { id: 'field-resolution', 'aria-label': 'Field resolution' },
    FIELD_RESOLUTIONS.map((n) =>
      el('option', { value: String(n), ...(n === settings.fieldResolution ? { selected: '' } : {}) }, [
        `${n} x ${n}`,
      ]),
    ),
  );
  resSelect.addEventListener('change', () => {
    settings.fieldResolution = Number(resSelect.value);
    emit();
  });

  // Speed floor: below this, velocity is treated as NoData (no particles).
  const floorSelect = el('select', { id: 'speed-floor', 'aria-label': 'Speed floor (m/yr)' },
    SPEED_FLOORS.map((n) =>
      el('option', { value: String(n), ...(n === settings.speedFloor ? { selected: '' } : {}) }, [
        `${formatSpeed(n)} m/yr`,
      ]),
    ),
  );
  // Legend depends on the floor (the ramp spans [floor, cap]).
  const legendTitle = el('div', { class: 'legend-title' });
  const legendTicks = el('div', { class: 'legend-ticks' });
  const updateLegend = () => {
    const { speedFloor: min, speedCap: max } = settings;
    legendTitle.textContent = `Speed (m/yr, log scale): ${formatSpeed(min)} - ${formatSpeed(max)}`;
    legendTicks.replaceChildren(
      ...rampTicks(min, max).map((v) => {
        const tick = el('span', { title: `${v} m/yr` }, [formatSpeed(v)]);
        tick.style.left = `${(speedToT(v, min, max) * 100).toFixed(2)}%`;
        return tick;
      }),
    );
  };
  floorSelect.addEventListener('change', () => {
    settings.speedFloor = Number(floorSelect.value);
    updateLegend();
    emit();
  });
  const legendBar = el('div', { class: 'legend-bar', style: `background: ${rampCssGradient()}` });
  updateLegend();

  // Speed: log slider 1..1000 years/second
  const speedSlider = el('input', {
    id: 'speed',
    type: 'range',
    min: '0',
    max: '3',
    step: '0.01',
    value: String(Math.log10(settings.yearsPerSecond)),
    'aria-label': 'Speed (years per second)',
  });
  const speedValue = el('span', { class: 'value' }, [`${settings.yearsPerSecond.toFixed(1)} yr/s`]);
  speedSlider.addEventListener('input', () => {
    settings.yearsPerSecond = Math.pow(10, Number(speedSlider.value));
    speedValue.textContent = `${settings.yearsPerSecond.toFixed(1)} yr/s`;
    emit();
  });

  // Trail length slider 0..0.98
  const trailSlider = el('input', {
    id: 'trail',
    type: 'range',
    min: '0',
    max: '0.98',
    step: '0.01',
    value: String(settings.trailLength),
    'aria-label': 'Trail length',
  });
  trailSlider.addEventListener('input', () => {
    settings.trailLength = Number(trailSlider.value);
    emit();
  });

  // Pause/resume
  const pauseBtn = el('button', { id: 'pause', type: 'button' }, ['Pause']);
  pauseBtn.addEventListener('click', () => {
    settings.paused = !settings.paused;
    pauseBtn.textContent = settings.paused ? 'Resume' : 'Pause';
    emit();
  });

  // Layers: persisted checkboxes for the bundled context layers. The initial
  // state comes from localStorage (defaults on a first visit), so the map can
  // be created with it before any checkbox exists. When the app passes its
  // shared object, toggles mutate that same object so the map loader sees them.
  const layerVisibility = sharedLayers ?? readStoredLayers(storage);
  const layerCheckboxes: HTMLInputElement[] = [];
  const layersSection = el('div', { class: 'layers' }, [
    el('div', { class: 'layers-title' }, ['Layers']),
    ...LAYER_DEFINITIONS.map((layer) => {
      const input = el('input', {
        id: `layer-${layer.id}`,
        type: 'checkbox',
        ...(layerVisibility[layer.id] ? { checked: '' } : {}),
      });
      input.addEventListener('change', () => {
        const visible = input.checked;
        layerVisibility[layer.id] = visible;
        storeLayerVisibility(layer.id, visible, storage);
        cb.onLayerToggle(layer.id, visible);
      });
      layerCheckboxes.push(input);
      return el('div', { class: 'row layer-row' }, [
        input,
        el('label', { for: `layer-${layer.id}` }, [layer.label]),
      ]);
    }),
  ]);

  // Status
  const status = el('div', { class: 'status', role: 'status', 'aria-live': 'polite' }, ['Loading...']);
  // Sticky note under the status line (degraded-mode warnings); hidden when empty.
  const statusNote = el('div', { class: 'status-note', hidden: '' });

  // Legend: the ramp spans [floor, cap], ticks are placed at their true
  // (log-scale) positions instead of six evenly spaced labels.
  const legend = el('div', { class: 'legend' }, [legendTitle, legendBar, legendTicks]);

  const controls = el('div', { class: 'controls' }, [
    el('div', { class: 'row' }, [el('label', { for: 'particle-count' }, ['Particles']), countSelect]),
    el('div', { class: 'row' }, [el('label', { for: 'field-resolution' }, ['Field res']), resSelect]),
    el('div', { class: 'row' }, [el('label', { for: 'speed-floor' }, ['Min speed']), floorSelect]),
    el('div', { class: 'row' }, [el('label', { for: 'speed' }, ['Speed']), speedValue, speedSlider]),
    el('div', { class: 'row' }, [el('label', { for: 'trail' }, ['Trails']), trailSlider]),
    el('div', { class: 'row' }, [pauseBtn]),
    layersSection,
  ]);

  element.append(header, controls, status, statusNote, legend);
  applyCollapsed(collapsed, false);

  return {
    element,
    getSettings: () => ({ ...settings }),
    getLayers: () => ({ ...layerVisibility }),
    setStatus: (info: StatusInfo) => {
      const parts: string[] = [];
      if (info.loading) parts.push('Loading field...');
      if (info.error) parts.push(`Error: ${info.error}`);
      if (info.fieldResolution) {
        const { width, height, level } = info.fieldResolution;
        parts.push(`Field ${width}x${height}${level !== undefined ? ` (L${level})` : ''}`);
      }
      if (info.message) parts.push(info.message);
      status.textContent = parts.length ? parts.join(' | ') : 'Ready';
      status.classList.toggle('error', Boolean(info.error));
      status.classList.toggle('loading', Boolean(info.loading));
      if (info.note !== undefined) {
        statusNote.textContent = info.note ?? '';
        statusNote.hidden = !info.note;
      }
    },
  };
}
