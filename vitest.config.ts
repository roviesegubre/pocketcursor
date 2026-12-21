import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["apps/worker/test/**/*.test.ts", "apps/pwa/test/**/*.test.ts"],
  },
});
