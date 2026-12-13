import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Base relative : fonctionne en local et sous https://<user>.github.io/Vmi3/
export default defineConfig({
  base: './',
  define: { __APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? 'dev') },
  plugins: [react()],
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
});
