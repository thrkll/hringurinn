import { defineConfig } from 'vite';

// Relative base so the build can be hosted from any sub-path of a static web server.
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    // The lazily loaded Rapier chunk (~1.7 MB gzipped) embeds its WebAssembly binary; it is
    // fetched in parallel with the terrain and is not part of the initial bundle.
    chunkSizeWarningLimit: 4500,
  },
  worker: { format: 'es' },
});
