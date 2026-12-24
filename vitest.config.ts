import { defineConfig } from 'vitest/config';
export default defineConfig({test:{include:['tests/**/*.test.ts'],testTimeout:15000,hookTimeout:15000,maxWorkers:2,setupFiles:['./tests/helpers/network-guard.ts']}});
