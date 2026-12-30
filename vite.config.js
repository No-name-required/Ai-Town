import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The village is written against React's API. The published build runs it on
// Preact's small React-compatible runtime so the static site stays compact.
const preactAlias = [
  { find: 'react-dom/client', replacement: 'preact/compat/client' },
  { find: 'react-dom', replacement: 'preact/compat' },
  { find: 'react/jsx-runtime', replacement: 'preact/jsx-runtime' },
  { find: 'react/jsx-dev-runtime', replacement: 'preact/jsx-dev-runtime' },
  { find: 'react', replacement: 'preact/compat' },
];

export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: { alias: preactAlias },
  build: { outDir: 'dist' },
});
