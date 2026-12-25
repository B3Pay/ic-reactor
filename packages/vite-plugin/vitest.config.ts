/// <reference types="vitest" />
import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    // Many tests here start servers and run the real generator in a child
    // process: 2 to 3 seconds each on an idle machine, and more than Vitest's
    // default of 5 when several runs share one, as under `verify:faults`.
    testTimeout: 30_000,
  },
})
