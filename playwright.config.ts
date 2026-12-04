import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env["E2E_BASE_URL"] ?? "http://127.0.0.1:5000";
const chromiumExecutable = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"];

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env["CI"]),
  retries: process.env["CI"] ? 1 : 0,
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    launchOptions: chromiumExecutable ? { executablePath: chromiumExecutable } : {},
    trace: "retain-on-failure",
  },
  webServer: {
    command: "bun run dev",
    url: `${baseURL}/api/health`,
    reuseExistingServer: !process.env["CI"],
    timeout: 120_000,
  },
});
