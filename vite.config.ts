import { defineConfig } from 'vite';

export default defineConfig({
  // GitHub Pages serves the app from https://betolink-bot.github.io/iceflow/
  // so every emitted asset URL must be prefixed with /iceflow/.
  base: '/iceflow/',
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
});
