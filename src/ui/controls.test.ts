// @vitest-environment jsdom
/**
 * Controls tests for the Layers section: the checkboxes exist for every
 * defined layer, start from persisted state, and a click stores the new value
 * and notifies the app.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LAYER_DEFINITIONS } from '../map/glaciers';
import { LAYER_STORAGE_PREFIX } from '../map/layers';
import { DEFAULT_SETTINGS, createControls } from './controls';

function mount() {
  const onSettingsChange = vi.fn();
  const onLayerToggle = vi.fn();
  const handle = createControls('test-dataset', DEFAULT_SETTINGS, { onSettingsChange, onLayerToggle });
  document.body.replaceChildren(handle.element);
  return { handle, onLayerToggle, onSettingsChange };
}

function checkbox(id: string): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(`#layer-${id}`);
  if (!input) throw new Error(`no checkbox for layer ${id}`);
  return input;
}

describe('Header', () => {
  it('shows the dataset id and the deployed commit hash', () => {
    mount();
    const id = document.querySelector('.dataset-id');
    const build = document.querySelector('.build-id');
    expect(id?.textContent).toBe('test-dataset');
    // Vite injects __COMMIT_HASH__ at build time; under vitest it is absent.
    expect(build?.textContent).toBe('dev');
  });
});

describe('Layers controls', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.body.replaceChildren();
  });

  it('renders a checkbox per layer with the default state', () => {
    const { handle } = mount();
    for (const layer of LAYER_DEFINITIONS) {
      const input = checkbox(layer.id);
      expect(input.type).toBe('checkbox');
      expect(input.checked).toBe(layer.defaultVisible);
    }
    expect(handle.getLayers()).toEqual({
      gibs: false,
      land: true,
      graticule: false,
      glaciers: false,
    });
  });

  it('toggles a layer, notifies the app and persists the value', () => {
    const { handle, onLayerToggle } = mount();
    const input = checkbox('glaciers');
    input.checked = true;
    input.dispatchEvent(new Event('change'));
    expect(onLayerToggle).toHaveBeenCalledWith('glaciers', true);
    expect(handle.getLayers().glaciers).toBe(true);
    expect(window.localStorage.getItem(`${LAYER_STORAGE_PREFIX}glaciers`)).toBe('true');
  });

  it('restores persisted state on the next mount', () => {
    const first = mount();
    const input = checkbox('land');
    input.checked = false;
    input.dispatchEvent(new Event('change'));
    first.handle.element.remove();

    const { handle } = mount();
    expect(checkbox('land').checked).toBe(false);
    expect(handle.getLayers().land).toBe(false);
    // Untouched layers keep their defaults.
    expect(checkbox('graticule').checked).toBe(false);
  });

  it('ignores a corrupted persisted value', () => {
    window.localStorage.setItem(`${LAYER_STORAGE_PREFIX}graticule`, 'maybe');
    const { handle } = mount();
    expect(checkbox('graticule').checked).toBe(false);
    expect(handle.getLayers().graticule).toBe(false);
  });
});
