/**
 * Entry point: installs the app shell and starts the app.
 * Kept separate from app.ts so the app module is importable in tests.
 */

import './ui/styles.css';

void import('./app')
  .then(({ startApp }) => startApp())
  .catch((err: unknown) => {
    // A failed start must be visible: otherwise the page sits on the status
    // line's initial "Loading..." forever with no clue what broke.
    const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    console.error('IceFlow failed to start', err);
    const status = document.querySelector('.status');
    if (status) {
      status.textContent = `Error: ${detail.split('\n')[0]}`;
      status.classList.add('error');
    }
  });
