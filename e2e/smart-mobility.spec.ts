import { expect, test, type Page, type Route } from "@playwright/test";
import { readFile } from "node:fs/promises";

const samplePath = "src/assets/traffic-cv.mp4";

const analysisFixture = {
  id: 900123,
  sourceName: "traffic-cv.mp4",
  sourceMimeType: "video/mp4",
  videoDurationSec: 2,
  samplingFps: 2,
  sampledFramesCount: 2,
  processingTimeMs: 220,
  modelName: "YOLO11n-ONNX",
  metrics: {
    totalUniqueVehicles: 1,
    classCounts: { car: 1, truck: 0, bus: 0, motorcycle: 0, bicycle: 0, pedestrian: 1 },
    peakTrafficTimestampSec: 0.5,
    peakVehiclesInFrame: 1,
    averageFrameCoveragePct: 4.2,
    congestionLevel: "low",
    congestionMethod: "Heuristic based on actual model boxes; not calibrated road capacity.",
    averageDetectionConfidencePct: 87,
    sampledFps: 1,
    truncatedDetectionCount: 0,
    truncationDisclaimer: "No per-frame detection cap was reached.",
    flowTimeline: [{ bucketStartSec: 0, newVehicleTracks: 1 }],
    pixelMovementDisclaimer: "No calibrated real-world speed is computed.",
    potentialSafetySignals: [{
      frameIndex: 2,
      timestampSec: 0.5,
      personTrackId: "#PERSON-01",
      vehicleTrackId: "#CAR-01",
      vehicleClass: "car",
      reason: "boxes_overlap_in_image",
    }],
    safetySignalTruncatedCount: 0,
  },
  signalReviews: [],
  signalAssignments: [],
  signalAssignmentHistory: [],
  frames: [
    { timestampSec: 0, detections: [], truncatedDetectionCount: 0 },
    {
      timestampSec: 0.5,
      detections: [{ label: "car", classId: 2, confidence: 0.87, bbox: [0.2, 0.2, 0.3, 0.3], trackId: "#CAR-01" }],
      truncatedDetectionCount: 0,
    },
  ],
  createdAt: "2026-12-03T12:00:00.000Z",
};

async function mockSmartMobilityApi(page: Page, options: {
  email?: string;
  analyze?: (route: Route) => Promise<void>;
  onAnalyze?: () => void;
  history?: Array<Record<string, unknown>>;
  assignmentActivity?: {
    events: Array<Record<string, unknown>>;
    ownerNames: string[];
    actorNames: string[];
    hasUnassignedOwner: boolean;
  };
  bulkAssignmentResult?: {
    assignedSignalIndexes: number[];
    skippedSignals: Array<{ signalIndex: number; reason: "already_reviewed" | "assignment_failed" }>;
  };
} = {}) {
  const email = options.email ?? "private-operator@example.test";
  const signalReviews: Array<{
    id: number;
    signalIndex: number;
    decision: "reviewed" | "dismissed";
    note: string;
    reviewerId: number;
    reviewerName: string;
    reviewedAt: string;
  }> = [];
  let signalAssignments: Array<Record<string, unknown>> = [];
  let signalAssignmentHistory: Array<Record<string, unknown>> = [];
  let savedAnalysis = false;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/smart-mobility/analyze" && request.method() === "POST") {
      options.onAnalyze?.();
      if (options.analyze) return options.analyze(route);
      savedAnalysis = true;
      const body = [
        JSON.stringify({ type: "progress", stage: "inferencing", progressPct: 90, sampledFramesCount: 2, processedFramesCount: 2 }),
        JSON.stringify({ type: "result", analysis: analysisFixture }),
        "",
      ].join("\n");
      return route.fulfill({ status: 200, headers: { "content-type": "application/x-ndjson" }, body });
    }
    if (pathname === "/api/smart-mobility/signal-reviews/export" && request.method() === "GET") {
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/csv" },
        body: "review_id,analysis_id,source_report,decision,note,reviewer,reviewed_at,decision_scope\r\n1,900123,traffic-cv.mp4,reviewed,Test note,Mobility Test Operator,2026-12-03T12:30:00.000Z,Review only",
      });
    }
    if (pathname === "/api/auth/me") {
      return route.fulfill({ json: { user: { id: 9001, name: "Mobility Test Operator", email, role: "operator" } } });
    }
    if (pathname === "/api/smart-mobility/reviewers" && request.method() === "GET") {
      return route.fulfill({ json: { reviewers: [{ id: 9002, name: "Nadia Operator", role: "operator" }] } });
    }
    if (pathname === "/api/smart-mobility/assignment-history" && request.method() === "GET") {
      const activity = options.assignmentActivity ?? { events: [], ownerNames: [], actorNames: [], hasUnassignedOwner: false };
      const query = new URL(request.url()).searchParams;
      const owner = query.get("owner");
      const actor = query.get("actor");
      const report = query.get("report")?.toLowerCase();
      const reason = query.get("reason")?.toLowerCase();
      const reasonStatus = query.get("reasonStatus") ?? "all";
      const action = query.get("action");
      const hasReason = (event: (typeof activity.events)[number]) => Boolean(String(event.reason ?? "").trim());
      const events = activity.events.filter((event) =>
        (!owner || (owner === "__unassigned__" ? event.assigneeName === null : event.assigneeName === owner))
        && (!actor || event.assignedByName === actor)
        && (!report || String(event.sourceName ?? "").toLowerCase().includes(report))
        && (!reason || String(event.reason ?? "").toLowerCase().includes(reason))
        && (reasonStatus === "all" || (reasonStatus === "has_reason" ? hasReason(event) : !hasReason(event)))
        && (!action || event.action === action));
      return route.fulfill({ json: { ...activity, events } });
    }
    if (pathname === "/api/smart-mobility/analyses" && request.method() === "GET") {
      const { frames: _frames, ...summary } = analysisFixture;
      return route.fulfill({ json: { analyses: options.history ?? (savedAnalysis ? [{ ...summary, signalReviews, signalAssignments }] : []) } });
    }
    const assignmentMatch = pathname.match(/^\/api\/smart-mobility\/analyses\/(\d+)\/signals\/(\d+)\/assignment$/);
    if (assignmentMatch && request.method() === "PUT") {
      const body = request.postDataJSON() as { assigneeId: number | null; reason?: string };
      const currentAssignment = {
        id: 1,
        analysisId: Number(assignmentMatch[1]),
        signalIndex: Number(assignmentMatch[2]),
        assigneeId: body.assigneeId,
        assigneeName: body.assigneeId === null ? null : "Nadia Operator",
        assigneeRole: "operator",
        assignedById: 9001,
        assignedByName: "Mobility Test Operator",
        assignedAt: "2026-12-03T12:30:00.000Z",
      };
      signalAssignments = [
        ...signalAssignments.filter((assignment) => Number(assignment.signalIndex) !== Number(assignmentMatch[2])),
        currentAssignment,
      ];
      signalAssignmentHistory.push({
        id: signalAssignmentHistory.length + 1,
        analysisId: Number(assignmentMatch[1]),
        signalIndex: Number(assignmentMatch[2]),
        action: body.assigneeId === null ? "unassigned" : "assigned",
        assigneeId: body.assigneeId,
        assigneeName: body.assigneeId === null ? null : "Nadia Operator",
        assignedById: 9001,
        assignedByName: "Mobility Test Operator",
        reason: body.reason?.trim() || null,
        assignedAt: "2026-12-03T12:30:00.000Z",
      });
      return route.fulfill({ json: { assignment: signalAssignments[0] ?? null, signalAssignments, signalAssignmentHistory, reviewDecision: "pending", incidentStatus: "unchanged" } });
    }
    const bulkAssignmentMatch = pathname.match(/^\/api\/smart-mobility\/analyses\/(\d+)\/assignments$/);
    if (bulkAssignmentMatch && request.method() === "PUT") {
      const body = request.postDataJSON() as { reason?: string };
      const result = options.bulkAssignmentResult ?? { assignedSignalIndexes: [0], skippedSignals: [] };
      const assignedIndexes = new Set(result.assignedSignalIndexes);
      signalAssignments = [
        ...signalAssignments.filter((assignment) => !assignedIndexes.has(Number(assignment.signalIndex))),
        ...result.assignedSignalIndexes.map((signalIndex) => ({
          id: signalIndex + 1,
          analysisId: Number(bulkAssignmentMatch[1]),
          signalIndex,
          assigneeId: 9002,
          assigneeName: "Nadia Operator",
          assigneeRole: "operator",
          assignedById: 9001,
          assignedByName: "Mobility Test Operator",
          assignedAt: "2026-12-03T12:30:00.000Z",
        })),
      ];
      signalAssignmentHistory.push(...result.assignedSignalIndexes.map((signalIndex) => ({
        id: signalAssignmentHistory.length + signalIndex + 1,
        analysisId: Number(bulkAssignmentMatch[1]),
        signalIndex,
        action: "assigned",
        assigneeId: 9002,
        assigneeName: "Nadia Operator",
        assignedById: 9001,
        assignedByName: "Mobility Test Operator",
        reason: body.reason?.trim() || null,
        assignedAt: "2026-12-03T12:30:00.000Z",
      })));
      return route.fulfill({ json: { ...result, signalAssignments, signalAssignmentHistory, incidentStatus: "unchanged" } });
    }
    const reviewMatch = pathname.match(/^\/api\/smart-mobility\/analyses\/(\d+)\/signals\/(\d+)\/reviews$/);
    if (reviewMatch && request.method() === "POST") {
      const body = request.postDataJSON() as { decision: "reviewed" | "dismissed"; note: string };
      const review = {
        id: signalReviews.length + 1,
        signalIndex: Number(reviewMatch[2]),
        decision: body.decision,
        note: body.note,
        reviewerId: 9001,
        reviewerName: "Mobility Test Operator",
        reviewedAt: "2026-12-03T12:30:00.000Z",
      };
      signalReviews.push(review);
      return route.fulfill({ status: 201, json: { signalReview: review, signalReviews, incidentStatus: "unchanged" } });
    }
    const analysisMatch = pathname.match(/^\/api\/smart-mobility\/analyses\/(\d+)$/);
    if (analysisMatch && request.method() === "GET") {
      return route.fulfill({ json: { analysis: { ...analysisFixture, signalReviews, signalAssignments, signalAssignmentHistory } } });
    }
    if (pathname === "/api/dashboard/metrics") {
      return route.fulfill({ json: { metrics: { active_cases: 0, online_visionbox_nodes: 0, total_visionbox_nodes: 2, confirmed_detections: 0, average_match_confidence: 0, active_regions: 0, updated_at: new Date().toISOString() } } });
    }
    if (pathname === "/api/cases") return route.fulfill({ json: { cases: [] } });
    if (pathname === "/api/hardware/nodes") return route.fulfill({ json: { nodes: [] } });
    if (pathname === "/api/hardware/detections") return route.fulfill({ json: { detections: [] } });
    if (pathname === "/api/case-notifications") return route.fulfill({ json: { notifications: [] } });
    return route.fulfill({ json: {} });
  });
}

test("private staff can preview and start real-analysis flow responsively", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let analysisRequests = 0;
  await mockSmartMobilityApi(page, { onAnalyze: () => { analysisRequests += 1; } });

  const sample = await readFile(samplePath);
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    const requestsBeforeSelection = analysisRequests;
    await page.setViewportSize(viewport);
    await page.goto("/dashboard/smart-mobility");
    await expect(page.getByRole("heading", { name: "Smart Mobility" })).toBeVisible();
    await expect(page.getByLabel("Choose video file")).toBeAttached();
    await page.getByLabel("Choose video file").setInputFiles({
      name: "traffic-cv.mp4",
      mimeType: "video/mp4",
      buffer: sample,
    });
    await expect(page.locator("video")).toBeVisible();
    await expect(page.getByRole("button", { name: "Start analysis" })).toBeVisible();
    expect(analysisRequests).toBe(requestsBeforeSelection);
    const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(pageWidth).toBeLessThanOrEqual(viewport.width);

    await page.getByRole("button", { name: "Start analysis" }).click();
    await expect(page.getByText("Frame-density congestion estimate")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Potential safety review signals" })).toBeVisible();
    await expect(page.getByText("Boxes overlap in image")).toBeVisible();
    await expect(page.getByText(/have not been evaluated on a consented, frame-labeled road set/)).toBeVisible();
    await expect(page.getByText("Unavailable — no validated historical model")).toBeVisible();
    await expect(page.getByRole("link", { name: "CSV" }).first()).toBeVisible();
    const resultPageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(resultPageWidth).toBeLessThanOrEqual(viewport.width);
    await page.goto("about:blank");
  }
  expect(analysisRequests).toBe(2);
  expect(errors).toEqual([]);
});

test("operators can record signal reviews and reopen saved review history", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await mockSmartMobilityApi(page);
  await page.goto("/dashboard/smart-mobility");
  await page.getByLabel("Choose video file").setInputFiles({
    name: "traffic-cv.mp4",
    mimeType: "video/mp4",
    buffer: await readFile(samplePath),
  });
  await page.getByRole("button", { name: "Start analysis" }).click();
  await expect(page.getByText("Boxes overlap in image")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Potential signals awaiting review" })).toBeVisible();

  await page.getByText("Review this signal").click();
  await page.getByLabel("Review note for sampled frame 2").fill("Operator checked the crossing view.");
  await page.getByRole("button", { name: "Mark reviewed" }).click();
  await expect(page.getByText(/Reviewed · Mobility Test Operator/)).toBeVisible();
  await expect(page.getByText("Operator checked the crossing view.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Potential signals awaiting review" })).toHaveCount(0);

  await page.getByLabel("Review note for sampled frame 2").fill("No incident confirmed from the source context.");
  await page.getByRole("button", { name: "Dismiss signal" }).click();
  await expect(page.getByText(/Dismissed by reviewer · Mobility Test Operator/)).toBeVisible();
  await expect(page.getByText("No incident confirmed from the source context.")).toBeVisible();

  const csvDownloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download review log CSV" }).click();
  const csvDownload = await csvDownloadPromise;
  expect(csvDownload.suggestedFilename()).toMatch(/^traffic-signal-reviews-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);

  const openSavedReport = page.getByRole("button", { name: "Open report" });
  await expect(openSavedReport).toBeVisible();
  await openSavedReport.click();
  await expect(page.getByText(/original video is not retained after analysis/i)).toBeVisible();
  await expect(page.getByText("No incident confirmed from the source context.")).toBeVisible();
  await expect(page.getByText("Review decision only; this does not confirm an accident or incident.")).toBeVisible();
  expect(errors).toEqual([]);
});

test("staff can assign a pending signal to a private colleague without changing its review state", async ({ page }) => {
  await mockSmartMobilityApi(page);
  await page.goto("/dashboard/smart-mobility");
  await page.getByLabel("Choose video file").setInputFiles({
    name: "traffic-cv.mp4",
    mimeType: "video/mp4",
    buffer: await readFile(samplePath),
  });
  await page.getByRole("button", { name: "Start analysis" }).click();
  await expect(page.getByText("Not reviewed yet")).toBeVisible();

  await page.getByLabel("Handoff reason for sampled frame 2").fill("Prepare coverage for the evening shift.");
  await page.getByLabel("Assign sampled frame 2 to staff member").selectOption("9002");
  await expect(page.getByText("Not reviewed yet")).toBeVisible();
  await expect(page.getByRole("table").getByText("Signal 1: Nadia Operator")).toBeVisible();
  await expect(page.getByText("Assigned by Mobility Test Operator")).toBeVisible();
  await expect(page.getByText("Assignment history (1)")).toBeVisible();
  await page.getByText("Assignment history (1)").click();
  await expect(page.getByText(/Assigned to Nadia Operator/)).toBeVisible();
  await expect(page.getByText("Reason: Prepare coverage for the evening shift.")).toBeVisible();
  await page.getByLabel("Handoff reason for sampled frame 2").fill("Transfer to the local response lead.");
  await page.getByLabel("Assign sampled frame 2 to staff member").selectOption("");
  await expect(page.getByText("Assignment cleared")).toBeVisible();
  await expect(page.getByText("Assignment history (2)")).toBeVisible();
  await expect(page.getByText(/Unassigned.*Mobility Test Operator/)).toBeVisible();
  await expect(page.getByText("Reason: Transfer to the local response lead.")).toBeVisible();
});

test("staff can bulk-assign pending signals and see which reviewed signals were skipped", async ({ page }) => {
  await mockSmartMobilityApi(page, {
    bulkAssignmentResult: {
      assignedSignalIndexes: [0],
      skippedSignals: [{ signalIndex: 1, reason: "already_reviewed" }],
    },
  });
  await page.goto("/dashboard/smart-mobility");
  await page.getByLabel("Choose video file").setInputFiles({
    name: "traffic-cv.mp4",
    mimeType: "video/mp4",
    buffer: await readFile(samplePath),
  });
  await page.getByRole("button", { name: "Start analysis" }).click();
  await expect(page.getByText("Not reviewed yet")).toBeVisible();

  await page.getByLabel("Assign all pending signals to colleague").selectOption("9002");
  await page.getByLabel("Bulk handoff reason").fill("Send remaining signals to the evening reviewer.");
  await page.getByRole("button", { name: "Assign all pending" }).click();

  await expect(page.getByText("Assigned 1 pending signal.")).toBeVisible();
  await expect(page.getByText("Skipped: Signal 2 (already reviewed)")).toBeVisible();
  await expect(page.getByRole("table").getByText("Signal 1: Nadia Operator")).toBeVisible();
  await expect(page.getByText("Not reviewed yet")).toBeVisible();
  await page.getByText("Assignment history (1)").click();
  await expect(page.getByText("Reason: Send remaining signals to the evening reviewer.")).toBeVisible();
});

test("private staff can filter traffic handoffs across saved reports", async ({ page }) => {
  const activity = {
    events: [
      {
        id: 940001,
        analysisId: 9401,
        sourceName: "cross-report-assigned.mp4",
        sourceMimeType: "video/mp4",
        signalIndex: 0,
        action: "assigned",
        assigneeId: 9002,
        assigneeName: "Nadia Operator",
        assignedById: 9001,
        assignedByName: "Mobility Test Operator",
        reason: "Prepare coverage for the evening shift.",
        assignedAt: "2026-12-03T12:30:00.000Z",
        frameIndex: 2,
        timestampSec: 0.5,
        personTrackId: "#PERSON-01",
        vehicleTrackId: "#CAR-01",
        vehicleClass: "car",
      },
      {
        id: 940002,
        analysisId: 9402,
        sourceName: "cross-report-unassigned.mp4",
        sourceMimeType: "video/mp4",
        signalIndex: 1,
        action: "unassigned",
        assigneeId: null,
        assigneeName: null,
        assignedById: 9003,
        assignedByName: "Alternate Staff",
        reason: "The previous owner is unavailable.",
        assignedAt: "2026-12-03T13:30:00.000Z",
        frameIndex: 4,
        timestampSec: 1.5,
        personTrackId: "#PERSON-02",
        vehicleTrackId: "#CAR-02",
        vehicleClass: "bus",
      },
      {
        id: 940003,
        analysisId: 9403,
        sourceName: "legacy-no-reason.mp4",
        sourceMimeType: "video/mp4",
        signalIndex: 2,
        action: "assigned",
        assigneeId: 9002,
        assigneeName: "Nadia Operator",
        assignedById: 9001,
        assignedByName: "Mobility Test Operator",
        reason: null,
        assignedAt: "2026-12-03T14:30:00.000Z",
        frameIndex: 6,
        timestampSec: 2.5,
        personTrackId: "#PERSON-03",
        vehicleTrackId: "#CAR-03",
        vehicleClass: "car",
      },
    ],
    ownerNames: ["Nadia Operator"],
    actorNames: ["Alternate Staff", "Mobility Test Operator"],
    hasUnassignedOwner: true,
  };
  await mockSmartMobilityApi(page, { assignmentActivity: activity });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dashboard/smart-mobility");
  await expect(page.getByText("Traffic handoff activity")).toBeVisible();
  await expect(page.getByRole("cell", { name: "cross-report-assigned.mp4" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "cross-report-unassigned.mp4" })).toBeVisible();

  await page.getByLabel("Traffic handoff report filter").fill("cross-report-assigned");
  await page.getByLabel("Traffic handoff owner filter").selectOption("Nadia Operator");
  await page.getByLabel("Traffic handoff actor filter").selectOption("Mobility Test Operator");
  await page.getByLabel("Traffic handoff action filter").selectOption("assigned");
  await page.getByLabel("Traffic handoff reason filter").fill("EVENING SHIFT");
  await expect(page.getByRole("cell", { name: "cross-report-assigned.mp4" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "cross-report-unassigned.mp4" })).toHaveCount(0);
  const assignedRow = page.getByRole("row").filter({ hasText: "cross-report-assigned.mp4" });
  await expect(assignedRow.getByRole("cell").nth(0)).toContainText("2026");
  await expect(assignedRow.getByRole("cell").nth(2)).toContainText("Signal 1");
  await expect(assignedRow.getByRole("cell").nth(3)).toContainText("Assigned");
  await expect(assignedRow.getByRole("cell").nth(4)).toContainText("Nadia Operator");
  await expect(assignedRow.getByRole("cell").nth(5)).toContainText("Mobility Test Operator");
  await expect(assignedRow.getByRole("cell").nth(6)).toContainText("Prepare coverage for the evening shift.");

  await page.getByLabel("Traffic handoff report filter").fill("cross-report-unassigned");
  await page.getByLabel("Traffic handoff owner filter").selectOption("__unassigned__");
  await page.getByLabel("Traffic handoff actor filter").selectOption("Alternate Staff");
  await page.getByLabel("Traffic handoff action filter").selectOption("unassigned");
  await page.getByLabel("Traffic handoff reason filter").fill("PREVIOUS OWNER");
  await expect(page.getByRole("cell", { name: "cross-report-unassigned.mp4" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "cross-report-assigned.mp4" })).toHaveCount(0);
  const unassignedRow = page.getByRole("row").filter({ hasText: "cross-report-unassigned.mp4" });
  await expect(unassignedRow.getByRole("cell").nth(2)).toContainText("Signal 2");
  await expect(unassignedRow.getByRole("cell").nth(3)).toContainText("Unassigned");
  await expect(unassignedRow.getByRole("cell").nth(4)).toContainText("Unassigned");
  await expect(unassignedRow.getByRole("cell").nth(5)).toContainText("Alternate Staff");
  await expect(unassignedRow.getByRole("cell").nth(6)).toContainText("The previous owner is unavailable.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByLabel("Traffic handoff reason filter")).toHaveValue("");
  await expect(page.getByRole("cell", { name: "cross-report-assigned.mp4" })).toBeVisible();

  await page.getByLabel("Traffic handoff reason status filter").selectOption("missing_reason");
  await page.getByLabel("Traffic handoff report filter").fill("legacy-no-reason");
  await page.getByLabel("Traffic handoff owner filter").selectOption("Nadia Operator");
  await page.getByLabel("Traffic handoff actor filter").selectOption("Mobility Test Operator");
  await page.getByLabel("Traffic handoff action filter").selectOption("assigned");
  await expect(page.getByRole("cell", { name: "legacy-no-reason.mp4" })).toBeVisible();
  const legacyNoReasonRow = page.getByRole("row").filter({ hasText: "legacy-no-reason.mp4" });
  await expect(legacyNoReasonRow.getByRole("cell").nth(6)).toHaveText("—");
  await expect(page.getByLabel("Traffic handoff reason filter")).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("staff can filter saved reports by the latest distinct signal review state", async ({ page }) => {
  const { frames: _frames, ...summary } = analysisFixture;
  const signalOne = analysisFixture.metrics.potentialSafetySignals[0]!;
  const signalTwo = {
    ...signalOne,
    frameIndex: 3,
    timestampSec: 1,
    personTrackId: "#PERSON-02",
    vehicleTrackId: "#BUS-01",
    vehicleClass: "bus",
    reason: "boxes_close_in_image" as const,
  };
  const review = (id: number, signalIndex: number, decision: "reviewed" | "dismissed") => ({
    id,
    signalIndex,
    decision,
    note: `Private note ${id}`,
    reviewerId: 9001,
    reviewerName: "Mobility Test Operator",
    reviewedAt: `2026-12-03T12:${String(id).padStart(2, "0")}:00.000Z`,
  });
  const history = [
    {
      ...summary,
      id: 900124,
      sourceName: "pending.mp4",
      metrics: { ...summary.metrics, potentialSafetySignals: [signalOne, signalTwo] },
      signalReviews: [],
    },
    {
      ...summary,
      id: 900125,
      sourceName: "reviewed.mp4",
      metrics: { ...summary.metrics, potentialSafetySignals: [signalOne, signalTwo] },
      signalReviews: [review(10, 0, "reviewed")],
    },
    {
      ...summary,
      id: 900126,
      sourceName: "dismissed.mp4",
      signalReviews: [review(11, 0, "reviewed"), review(12, 0, "dismissed")],
    },
  ];
  await mockSmartMobilityApi(page, { history });
  await page.goto("/dashboard/smart-mobility");

  await expect(page.getByRole("button", { name: "All signals · 5" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Awaiting review · 3" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reviewed · 1" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Dismissed · 1" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Potential signals awaiting review" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Review report pending.mp4" })).toBeVisible();
  await page.getByRole("button", { name: "Review report pending.mp4" }).click();
  await expect(page.getByText(/original video is not retained after analysis/i)).toBeVisible();

  const reportTable = page.getByRole("table");
  await page.getByRole("button", { name: "Awaiting review · 3" }).click();
  await expect(reportTable.getByRole("cell", { name: "pending.mp4" })).toBeVisible();
  await expect(reportTable.getByRole("cell", { name: "reviewed.mp4" })).toBeVisible();
  await expect(reportTable.getByRole("cell", { name: "dismissed.mp4" })).toHaveCount(0);

  await page.getByRole("button", { name: "Reviewed · 1" }).click();
  await expect(reportTable.getByRole("cell", { name: "reviewed.mp4" })).toBeVisible();
  await expect(reportTable.getByRole("cell", { name: "pending.mp4" })).toHaveCount(0);
  await expect(reportTable.getByRole("cell", { name: "dismissed.mp4" })).toHaveCount(0);

  await page.getByRole("button", { name: "Dismissed · 1" }).click();
  await expect(reportTable.getByRole("cell", { name: "dismissed.mp4" })).toBeVisible();
  await expect(reportTable.getByRole("cell", { name: "reviewed.mp4" })).toHaveCount(0);
  await expect(reportTable.getByRole("cell", { name: "pending.mp4" })).toHaveCount(0);
});

test("private staff can stop an in-flight analysis", async ({ page }) => {
  let requestSeen!: () => void;
  const analyzeRequestSeen = new Promise<void>((resolve) => { requestSeen = resolve; });
  await mockSmartMobilityApi(page, {
    onAnalyze: requestSeen,
    analyze: async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      try {
        await route.fulfill({ status: 200, headers: { "content-type": "application/x-ndjson" }, body: "" });
      } catch {
        // The client intentionally aborts this request in the test.
      }
    },
  });
  await page.goto("/dashboard/smart-mobility");
  await page.getByLabel("Choose video file").setInputFiles({
    name: "traffic-cv.mp4",
    mimeType: "video/mp4",
    buffer: await readFile(samplePath),
  });
  await page.getByRole("button", { name: "Start analysis" }).click();
  await analyzeRequestSeen;
  await page.getByRole("button", { name: "Stop analysis" }).click();
  await expect(page.getByRole("alert")).toContainText("Analysis cancelled");
});

test("public demo operators cannot open Smart Mobility", async ({ page }) => {
  await mockSmartMobilityApi(page, { email: "operator@visiontrackai.site" });
  await page.goto("/dashboard/smart-mobility");
  await expect(page.getByRole("heading", { name: "Private staff access required" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Smart Mobility" })).toHaveCount(0);
});
