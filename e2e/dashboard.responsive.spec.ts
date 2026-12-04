import { expect, test, type Page } from "@playwright/test";

const viewports = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "mobile", width: 390, height: 844 },
] as const;

const demoRoles = [
  { role: "admin", loginButton: "Admin demo", canReview: true },
  { role: "guardian", loginButton: "Guardian demo", canReview: false },
] as const;

async function mockDashboardApi(page: Page) {
  let fixtureCaseStatus: "active" | "found" = "active";
  await page.route("**/api/dashboard/metrics", (route) =>
    route.fulfill({
      json: {
        metrics: {
          active_cases: fixtureCaseStatus === "active" ? 1 : 0,
          online_visionbox_nodes: 0,
          total_visionbox_nodes: 1,
          confirmed_detections: 0,
          average_match_confidence: 0.87,
          active_regions: fixtureCaseStatus === "active" ? 2 : 1,
          updated_at: new Date().toISOString(),
        },
      },
    }),
  );

  await page.route("**/api/cases/*/status", async (route) => {
    fixtureCaseStatus = "found";
    return route.fulfill({
      json: {
        case: {
          id: 900000,
          case_code: "VT-E2E-SEED",
          name: "Existing Test Record",
          age: 29,
          last_seen_location: "Cairo",
          last_seen_lat: 30.0444,
          last_seen_lng: 31.2357,
          description: "Browser regression fixture",
          photo_url: null,
          status: fixtureCaseStatus,
          created_at: new Date().toISOString(),
        },
      },
    });
  });

  await page.route("**/api/cases/*/reopen", async (route) => {
    fixtureCaseStatus = "active";
    return route.fulfill({
      json: {
        case: {
          id: 900000,
          case_code: "VT-E2E-SEED",
          name: "Existing Test Record",
          age: 29,
          last_seen_location: "Cairo",
          last_seen_lat: 30.0444,
          last_seen_lng: 31.2357,
          description: "Browser regression fixture",
          photo_url: null,
          status: fixtureCaseStatus,
          created_at: new Date().toISOString(),
        },
      },
    });
  });

  await page.route("**/api/cases", async (route) => {
    if (route.request().method() !== "GET") {
      return route.fulfill({
        status: 201,
        json: {
          case: {
            id: 900001,
            case_code: "VT-E2E-001",
            name: "Responsive Test Record",
            age: 32,
            last_seen_location: "Test location",
            last_seen_lat: 30.0444,
            last_seen_lng: 31.2357,
            description: "",
            photo_url: null,
            status: "active",
            created_at: new Date().toISOString(),
          },
        },
      });
    }

    return route.fulfill({
      json: {
        cases: [
          {
            id: 900000,
            case_code: "VT-E2E-SEED",
            name: "Existing Test Record",
            age: 29,
            last_seen_location: "Cairo",
            last_seen_lat: 30.0444,
            last_seen_lng: 31.2357,
            description: "Browser regression fixture",
            photo_url: null,
            status: fixtureCaseStatus,
            created_at: new Date().toISOString(),
          },
        ],
      },
    });
  });

  await page.route("**/api/hardware/nodes", (route) =>
    route.fulfill({
      json: {
        nodes: [
          {
            node_id: "VisionBox-01",
            node_type: "fixed_box",
            location_name: "Cairo test node",
            lat: 30.0444,
            lng: 31.2357,
            online: false,
            lastSeen: null,
          },
        ],
      },
    }),
  );

  await page.route("**/api/hardware/detections", (route) =>
    route.fulfill({
      json: {
        detections: [
          {
            id: 900001,
            node_id: "VisionBox-01",
            missing_person_id: 900000,
            confidence_score: 0.87,
            lat: 30.045,
            lng: 31.236,
            snapshot_url: null,
            verification_status: "pending_review",
            detected_at: "2026-01-01T12:00:00.000Z",
            case_code: "VT-E2E-SEED",
            person_name: "Existing Test Record",
            person_age: 29,
            person_photo_url: null,
            person_description: "Browser regression fixture",
            person_last_seen_location: "Cairo",
            person_last_seen_lat: 30.0444,
            person_last_seen_lng: 31.2357,
            location_name: "Cairo test node",
          },
        ],
      },
    }),
  );

  await page.route("**/api/detections/*/review", (route) =>
    route.fulfill({
      json: { detection: { id: 900001, verification_status: "confirmed" } },
    }),
  );
}

for (const viewport of viewports) {
  for (const demo of demoRoles) {
    test(`${demo.role} dashboard controls work at ${viewport.name} width`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await mockDashboardApi(page);

      await page.goto("/login");
      await page.getByRole("button", { name: demo.loginButton }).click();
      await expect(page).toHaveURL(/\/dashboard\/?$/);
      await expect(page.getByRole("heading", { name: "Live cases & hardware" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Smart Mobility" })).toHaveCount(0);

      const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(pageWidth).toBeLessThanOrEqual(viewport.width);

      const map = page.getByRole("img", { name: "Search map over Cairo" }).first();
      await expect(map).toBeVisible();
      const mapBounds = await map.boundingBox();
      expect(mapBounds?.width).toBeGreaterThan(0);
      expect(mapBounds?.height).toBeGreaterThan(0);

      await page.getByRole("button", { name: "Local camera" }).click();
      const streamInput = page.getByLabel("Connect VisionBox-01 Live Stream");
      await streamInput.fill("192.168.1.15");
      await expect
        .poll(() => page.evaluate(() => localStorage.getItem("vt-visionbox-ip")))
        .toBe("192.168.1.15");

      const report = page
        .getByRole("heading", { name: "Report a missing person" })
        .locator("xpath=../..");
      await report.getByLabel("Name").fill("Responsive Test Record");
      await report.getByLabel("Age").fill("32");
      await report.getByLabel("Last seen location").fill("Test location");
      await report
        .getByRole("img", { name: "Search map over Cairo" })
        .click({ position: { x: 80, y: 55 } });
      await report.getByRole("button", { name: "Save case" }).click();
      await expect(page.getByRole("status")).toContainText("saved to PostgreSQL");

      if (demo.canReview) {
        await page.getByRole("button", { name: "Confirm sighting" }).click();
        await expect(page.getByRole("status")).toContainText("Alert confirmed by a reviewer.");
      } else {
        await expect(page.getByRole("button", { name: "Confirm sighting" })).toHaveCount(0);
        await expect(page.getByText("Only operators and admins can review alerts.")).toBeVisible();

        const activeRegions = page.getByText("Active regions").locator("..");
        await expect(activeRegions.getByText("2", { exact: true })).toBeVisible();
        page.once("dialog", (dialog) => dialog.accept());
        await page.getByRole("button", { name: "Report found" }).click();
        await expect(page.getByRole("status")).toContainText("Case marked as found.");
        await expect(page.getByRole("button", { name: "Reopen search" })).toBeVisible();
        await expect(activeRegions.getByText("1", { exact: true })).toBeVisible();

        page.once("dialog", (dialog) => dialog.accept());
        await page.getByRole("button", { name: "Reopen search" }).click();
        await expect(page.getByRole("status")).toContainText("Case reopened; the search is active again.");
        await expect(page.getByRole("button", { name: "Report found" })).toBeVisible();
        await expect(activeRegions.getByText("2", { exact: true })).toBeVisible();
      }

      const finalPageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(finalPageWidth).toBeLessThanOrEqual(viewport.width);
    });
  }
}

test("private staff see YuNet and SFace enrollment controls", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      json: {
        user: {
          id: 900099,
          name: "Private Staff Test",
          email: "private-staff@example.test",
          role: "admin",
        },
      },
    }),
  );
  await mockDashboardApi(page);
  await page.route("**/api/case-notifications", (route) =>
    route.fulfill({
      json: {
        notifications: [{
          id: 900077,
          missing_person_id: 900000,
          case_code: "VT-E2E-FOUND",
          person_name: "Guardian Found Report",
          created_at: "2026-12-03T12:30:00.000Z",
        }],
      },
    }),
  );
  await page.route("**/api/hardware/face-bindings", (route) =>
    route.fulfill({ json: { bindings: [] } }),
  );
  await page.route("**/api/face-recognition/status", (route) =>
    route.fulfill({
      json: {
        ready: true,
        loading: false,
        error: null,
        similarityThreshold: 0.4,
        enrolledCases: [{ missing_person_id: 900000, reference_count: 0 }],
        models: [
          { name: "YuNet face detector", license: "MIT" },
          { name: "SFace 128-D recognizer", license: "Apache-2.0" },
        ],
      },
    }),
  );
  await page.route("**/api/hardware/zones/*", (route) =>
    route.fulfill({ json: { zones: [] } }),
  );

  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { name: "Live cases & hardware" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Guardian found reports" })).toBeVisible();
  await expect(page.getByRole("link", { name: "VT-E2E-FOUND · Guardian Found Report" })).toBeVisible();
  await expect(page.getByText("Private face matching")).toBeVisible();
  await expect(page.getByText("YuNet (MIT) + SFace (Apache 2.0). Similarity scores are not accuracy; every candidate requires human review.")).toBeVisible();
  await expect(page.getByText("Face references · YuNet + SFace")).toBeVisible();
  await expect(page.getByLabel("Select one to five consented face photos")).toBeVisible();
  await expect(page.getByRole("checkbox")).toBeVisible();
  await expect(page.getByText("Models ready")).toBeVisible();
});
