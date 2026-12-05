import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base './': de app draait onder https://ecofinity-creator.github.io/ecofinity-cockpit/app/
export default defineConfig({
  base: './',
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: false },
});
