/**
 * DOM controls + legend. Plain DOM, no framework. Emits settings changes via
 * a callback; owns no simulation state.
 */

import { rampCssGradient } from '../color-ramp';

export interface Settings {
  particleCount: number;
  /** User speed: simulated years per real second. */
  yearsPerSecond: number;
  /** Trail persistence in [0, 1): higher = longer trails. */
  trailLength: number;
  paused: boolean;
  /** Field resolution (output raster width/height). */
  fieldResolution: number;
}

export const DEFAULT_SETTINGS: Settings = {
  particleCount: 25000,
  yearsPerSecond: 20,
  trailLength: 0.9,
  paused: false,
  fieldResolution: 512,
};

export const PARTICLE_COUNTS = [10_000, 25_000, 50_000, 100_000] as const;
export const FIELD_RESOLUTIONS = [256, 512, 1024] as const;

export interface StatusInfo {
  loading?: boolean;
  error?: string | null;
  fieldResolution?: { width: number; height: number; level?: number };
  message?: string;
}

export interface ControlsCallbacks {
  onSettingsChange: (settings: Settings) => void;
}

export interface ControlsHandle {
  element: HTMLElement;
  setStatus: (status: StatusInfo) => void;
  getSettings: () => Settings;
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
): ControlsHandle {
  const settings: Settings = { ...initial };

  const emit = () => cb.onSettingsChange({ ...settings });

  // Header
  const header = el('div', { class: 'panel-header' }, [
    el('h1', {}, ['IceFlow']),
    el('div', { class: 'dataset-id', title: 'ITS_LIVE dataset id' }, [datasetId]),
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

  // Status
  const status = el('div', { class: 'status', role: 'status', 'aria-live': 'polite' }, ['Loading...']);

  // Legend
  const legendBar = el('div', { class: 'legend-bar', style: `background: ${rampCssGradient()}` });
  const legend = el('div', { class: 'legend' }, [
    el('div', { class: 'legend-title' }, ['Speed (m/yr, log scale)']),
    legendBar,
    el('div', { class: 'legend-ticks' }, ['1', '10', '100', '1k', '3k']),
  ]);

  const controls = el('div', { class: 'controls' }, [
    el('div', { class: 'row' }, [el('label', { for: 'particle-count' }, ['Particles']), countSelect]),
    el('div', { class: 'row' }, [el('label', { for: 'field-resolution' }, ['Field res']), resSelect]),
    el('div', { class: 'row' }, [el('label', { for: 'speed' }, ['Speed']), speedValue, speedSlider]),
    el('div', { class: 'row' }, [el('label', { for: 'trail' }, ['Trails']), trailSlider]),
    el('div', { class: 'row' }, [pauseBtn]),
  ]);

  const element = el('div', { class: 'panel' }, [header, controls, status, legend]);

  return {
    element,
    getSettings: () => ({ ...settings }),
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
    },
  };
}
