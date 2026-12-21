import { defineConfig } from 'vite';
import { execSync } from 'node:child_process';

/**
 * Short commit hash of the build, shown in the panel so a deployed page can be
 * matched against a commit. `GIT_COMMIT` wins (CI sets it from the pushed sha);
 * otherwise ask git, and fall back to 'dev' when there is no repository.
 */
function commitHash(): string {
  if (process.env.GIT_COMMIT) return process.env.GIT_COMMIT.slice(0, 7);
  try {
    return execSync('git rev-parse --short=7 HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'dev';
  }
}

export default defineConfig({
  define: {
    __COMMIT_HASH__: JSON.stringify(commitHash()),
  },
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
