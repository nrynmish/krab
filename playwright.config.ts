import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "e2e",
  use: { baseURL: "http://127.0.0.1:3840" },
  webServer: {
    command: "node --import tsx apps/api/src/main.ts",
    env: { KRAB_DEMO: "1", KRAB_DATA: ".krab/test-" + Date.now() },
    url: "http://127.0.0.1:3840",
  },
});
