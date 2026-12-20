/**
 * Entry point: installs the app shell and starts the app.
 * Kept separate from app.ts so the app module is importable in tests.
 */

import './ui/styles.css';

void import('./app').then(({ startApp }) => startApp());
