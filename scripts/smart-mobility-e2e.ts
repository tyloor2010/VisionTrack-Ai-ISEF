import { strict as assert } from "node:assert";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

if (!process.env["DATABASE_URL"]) {
  throw new Error("Connect the development PostgreSQL database before running this self-test.");
}
if (process.env["NODE_ENV"] === "production") {
  throw new Error("This self-test inserts temporary rows and must never run against production.");
}

const runId = `${process.pid}-${Date.now()}`;
const testSessionSecret = `smart-mobility-e2e-session-secret-${runId}-not-for-use`;
const email = `smart-mobility-e2e-${runId}@example.test`;
const password = `Smart-Mobility-E2E-${runId}-Only!`;
const guardianEmail = `smart-mobility-e2e-guardian-${runId}@example.test`;
const guardianPassword = `Smart-Mobility-E2E-Guardian-${runId}-Only!`;
process.env["NODE_ENV"] = "test";
process.env["SESSION_SECRET"] = testSessionSecret;

const [{ app }, { pool, closePool }, { initializeYoloModel }, { summarizeTrafficFrames }] = await Promise.all([
  import("../server/index"),
  import("../server/db"),
  import("../server/yolo"),
  import("../server/smart-mobility"),
]);

let server: Server | undefined;
let userId: number | undefined;
let guardianId: number | undefined;
let reviewerId: number | undefined;
let analysisId: number | undefined;
let reviewAnalysisId: number | undefined;
let secondReviewAnalysisId: number | undefined;
let handoffAnalysisId: number | undefined;
let concurrentAssignmentAnalysisId: number | undefined;
let concurrentReviewAnalysisId: number | undefined;

async function waitForTrafficAnalysisLockWaiters(minimumWaiters: number) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM pg_stat_activity
       WHERE wait_event_type = 'Lock'
         AND state = 'active'
         AND query LIKE '%SELECT metrics FROM traffic_analyses WHERE id = $1 FOR UPDATE%'`,
    );
    if (Number(result.rows[0]?.count ?? 0) >= minimumWaiters) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${minimumWaiters} Smart Mobility request(s) to queue on the report lock.`);
}

try {
  const user = await pool.query<{ id: number }>(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('Temporary Smart Mobility E2E', $1, $2, 'admin')
     RETURNING id`,
    [email, await bcrypt.hash(password, 10)],
  );
  userId = user.rows[0]!.id;
  const guardian = await pool.query<{ id: number }>(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('Temporary Smart Mobility Guardian E2E', $1, $2, 'guardian')
     RETURNING id`,
    [guardianEmail, await bcrypt.hash(guardianPassword, 10)],
  );
  guardianId = guardian.rows[0]!.id;
  const reviewer = await pool.query<{ id: number }>(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('Temporary Smart Mobility Reviewer E2E', $1, $2, 'operator')
     RETURNING id`,
    [`smart-mobility-reviewer-${runId}@example.test`, await bcrypt.hash(`Smart-Mobility-Reviewer-${runId}-Only!`, 10)],
  );
  reviewerId = reviewer.rows[0]!.id;
  await initializeYoloModel();

  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string", "Self-test HTTP server did not bind a port.");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200, "Temporary staff account should be able to sign in.");
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert(cookie, "Login did not return a session cookie.");
  const staffHeaders = { cookie };
  const demoToken = jwt.sign(
    { email: "operator@visiontrackai.site", name: "Public Demo Operator", role: "operator" },
    testSessionSecret,
    { subject: String(userId), expiresIn: "1h" },
  );
  const publicDemoHeaders = { cookie: `vt_session=${demoToken}` };

  const unauthenticatedAnalyze = await fetch(`${baseUrl}/api/smart-mobility/analyze`, {
    method: "POST",
    headers: { "content-type": "video/mp4" },
    body: Buffer.alloc(512),
  });
  assert.equal(unauthenticatedAnalyze.status, 401, "Video processing must require sign-in.");
  const publicDemoHistory = await fetch(`${baseUrl}/api/smart-mobility/analyses`, { headers: publicDemoHeaders });
  assert.equal(publicDemoHistory.status, 403, "Public demo accounts must not access private traffic reports.");
  const publicDemoAnalyze = await fetch(`${baseUrl}/api/smart-mobility/analyze`, {
    method: "POST",
    headers: { ...publicDemoHeaders, "content-type": "video/mp4" },
    body: Buffer.alloc(512),
  });
  assert.equal(publicDemoAnalyze.status, 403, "Public demo accounts must not upload operational video.");

  const unsupportedVideo = await fetch(`${baseUrl}/api/smart-mobility/analyze`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "video/mpeg" },
    body: Buffer.alloc(512),
  });
  assert.equal(unsupportedVideo.status, 415, "Unsupported video types should fail explicitly.");
  const invalidVideo = await fetch(`${baseUrl}/api/smart-mobility/analyze`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "video/mp4", "x-video-name": "invalid-sample.mp4" },
    body: Buffer.alloc(600, 0x61),
  });
  assert.equal(invalidVideo.status, 422, "Unreadable video should fail instead of returning simulated detections.");

  const video = await readFile(new URL("../src/assets/traffic-cv.mp4", import.meta.url));
  assert(video.length <= 50 * 1024 * 1024, "The bundled sample must fit the upload limit.");
  const response = await fetch(`${baseUrl}/api/smart-mobility/analyze`, {
    method: "POST",
    headers: {
      ...staffHeaders,
      "content-type": "video/mp4",
      "x-video-name": encodeURIComponent("traffic-cv.mp4"),
    },
    body: video,
  });
  const responseBody = await response.text();
  assert.equal(response.status, 200, `Analysis request should succeed: ${responseBody}`);
  assert.match(response.headers.get("content-type") ?? "", /application\/x-ndjson/i);
  const events = responseBody
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert(events.some((event) => event["type"] === "progress"), "Processing should emit live progress.");
  assert(!events.some((event) => event["type"] === "error"), "Real YOLO processing should not fall back or report an error.");
  const result = events.find((event) => event["type"] === "result") as { analysis?: Record<string, unknown> } | undefined;
  assert(result?.analysis, "The API should emit a completed real analysis.");
  const analysis = result.analysis;
  analysisId = Number(analysis["id"]);
  assert(Number.isSafeInteger(analysisId) && analysisId > 0, "Completed analysis should have a database ID.");
  assert.equal(analysis["modelName"], "YOLO11n-ONNX");
  assert(Number(analysis["sampledFramesCount"]) > 0);
  assert(Number(analysis["videoDurationSec"]) > 0);
  assert(Number(analysis["processingTimeMs"]) > 0);
  const metrics = analysis["metrics"] as Record<string, unknown>;
  assert(Array.isArray(metrics["potentialSafetySignals"]), "Results should include image-space safety review signals.");
  assert(Number.isInteger(metrics["safetySignalTruncatedCount"]), "The safety signal cap should be reported.");
  const frames = analysis["frames"] as Array<{ detections?: unknown[] }>;
  assert(frames.length > 0, "The video should produce sampled frames.");
  assert(frames.some((frame) => (frame.detections?.length ?? 0) > 0), "The traffic sample should yield genuine YOLO detections.");

  const reviewFrames = [{
    timestampSec: 0.5,
    truncatedDetectionCount: 0,
    detections: [
      { label: "person", classId: 0, confidence: 0.82, bbox: [0.3, 0.4, 0.1, 0.3] as [number, number, number, number], trackId: "#PERSON-REVIEW-01" },
      { label: "car", classId: 2, confidence: 0.91, bbox: [0.32, 0.55, 0.4, 0.3] as [number, number, number, number], trackId: "#CAR-REVIEW-01" },
    ],
  }];
  const reviewMetrics = summarizeTrafficFrames(reviewFrames, 1);
  assert.equal(reviewMetrics.potentialSafetySignals.length, 1, "The synthetic review fixture should contain one image-space signal.");
  const secondBulkSignal = {
    ...reviewMetrics.potentialSafetySignals[0]!,
    frameIndex: 1,
    timestampSec: 1,
    personTrackId: "#PERSON-REVIEW-02",
    vehicleTrackId: "#CAR-REVIEW-02",
  };
  const bulkReviewMetrics = {
    ...reviewMetrics,
    potentialSafetySignals: [...reviewMetrics.potentialSafetySignals, secondBulkSignal],
  };
  const reviewFixture = await pool.query<{ id: number }>(
    `INSERT INTO traffic_analyses
       (created_by, source_name, source_mime_type, video_duration_sec, sampling_fps,
        sampled_frames_count, processing_time_ms, model_name, metrics, frames)
     VALUES ($1, 'review-fixture.mp4', 'video/mp4', 1, 2, 1, 1, 'YOLO11n-ONNX',
             $2::jsonb, $3::jsonb)
     RETURNING id`,
      [userId, JSON.stringify(reviewMetrics), JSON.stringify(reviewFrames)],
  );
  reviewAnalysisId = reviewFixture.rows[0]!.id;
  const secondReviewFixture = await pool.query<{ id: number }>(
    `INSERT INTO traffic_analyses
       (created_by, source_name, source_mime_type, video_duration_sec, sampling_fps,
        sampled_frames_count, processing_time_ms, model_name, metrics, frames)
     VALUES ($1, 'review-fixture-second.mp4', 'video/mp4', 1, 2, 1, 1, 'YOLO11n-ONNX',
             $2::jsonb, $3::jsonb)
     RETURNING id`,
     [userId, JSON.stringify(bulkReviewMetrics), JSON.stringify(reviewFrames)],
  );
  secondReviewAnalysisId = secondReviewFixture.rows[0]!.id;
  const handoffFixture = await pool.query<{ id: number }>(
    `INSERT INTO traffic_analyses
       (created_by, source_name, source_mime_type, video_duration_sec, sampling_fps,
        sampled_frames_count, processing_time_ms, model_name, metrics, frames)
     VALUES ($1, 'handoff-fixture.mp4', 'video/mp4', 1, 2, 1, 1, 'YOLO11n-ONNX',
             $2::jsonb, $3::jsonb)
     RETURNING id`,
    [userId, JSON.stringify(reviewMetrics), JSON.stringify(reviewFrames)],
  );
  handoffAnalysisId = handoffFixture.rows[0]!.id;
  const concurrentAssignmentFixture = await pool.query<{ id: number }>(
    `INSERT INTO traffic_analyses
       (created_by, source_name, source_mime_type, video_duration_sec, sampling_fps,
        sampled_frames_count, processing_time_ms, model_name, metrics, frames)
     VALUES ($1, 'race-assignment-fixture.mp4', 'video/mp4', 1, 2, 1, 1, 'YOLO11n-ONNX',
             $2::jsonb, $3::jsonb)
     RETURNING id`,
    [userId, JSON.stringify(reviewMetrics), JSON.stringify(reviewFrames)],
  );
  concurrentAssignmentAnalysisId = concurrentAssignmentFixture.rows[0]!.id;
  const concurrentReviewFixture = await pool.query<{ id: number }>(
    `INSERT INTO traffic_analyses
       (created_by, source_name, source_mime_type, video_duration_sec, sampling_fps,
        sampled_frames_count, processing_time_ms, model_name, metrics, frames)
     VALUES ($1, 'concurrent-review-fixture.mp4', 'video/mp4', 1, 2, 1, 1, 'YOLO11n-ONNX',
             $2::jsonb, $3::jsonb)
     RETURNING id`,
    [userId, JSON.stringify(reviewMetrics), JSON.stringify(reviewFrames)],
  );
  concurrentReviewAnalysisId = concurrentReviewFixture.rows[0]!.id;
  await pool.query(
    `INSERT INTO traffic_signal_assignments (analysis_id, signal_index, assignee_id, assigned_by)
     VALUES ($1, 0, $2, $3)`,
    [handoffAnalysisId, reviewerId, userId],
  );

  const fixtureDetail = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}`, { headers: staffHeaders });
  assert.equal(fixtureDetail.status, 200);
  const fixtureReport = await fixtureDetail.json() as { analysis: { signalReviews?: unknown[]; metrics?: { potentialSafetySignals?: unknown[] } } };
  assert.equal(fixtureReport.analysis.signalReviews?.length, 0, "A new analysis should begin without review decisions.");
  assert.equal(fixtureReport.analysis.metrics?.potentialSafetySignals?.length, 1);
  const legacyHandoffDetail = await fetch(`${baseUrl}/api/smart-mobility/analyses/${handoffAnalysisId}`, { headers: staffHeaders });
  const legacyHandoff = await legacyHandoffDetail.json() as {
    analysis: {
      signalAssignments?: Array<{ signalIndex: number; assigneeId: number | null }>;
      signalAssignmentHistory?: Array<{ action: string; assigneeId: number | null; assigneeName: string | null; assignedByName: string; assignedAt: string; reason: string | null }>;
    };
  };
  assert.equal(legacyHandoff.analysis.signalAssignments?.[0]?.assigneeId, reviewerId);
  assert.equal(legacyHandoff.analysis.signalAssignmentHistory?.length, 1, "Existing current assignments should be represented as a baseline history event.");
  assert.equal(legacyHandoff.analysis.signalAssignmentHistory?.[0]?.action, "assigned");
  assert.equal(legacyHandoff.analysis.signalAssignmentHistory?.[0]?.assigneeName, "Temporary Smart Mobility Reviewer E2E");
  assert.equal(legacyHandoff.analysis.signalAssignmentHistory?.[0]?.assignedByName, "Temporary Smart Mobility E2E");
  assert.equal(legacyHandoff.analysis.signalAssignmentHistory?.[0]?.reason, null, "Legacy handoff entries should remain valid without a reason.");

  const unchangedHandoff = await fetch(`${baseUrl}/api/smart-mobility/analyses/${handoffAnalysisId}/signals/0/assignment`, {
    method: "PUT",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: reviewerId }),
  });
  const unchangedHandoffPayload = await unchangedHandoff.json() as { signalAssignmentHistory?: unknown[] };
  assert.equal(unchangedHandoff.status, 200);
  assert.equal(unchangedHandoffPayload.signalAssignmentHistory?.length, 1, "Repeating the current assignee should not create a false handoff event.");

  const reassignment = await fetch(`${baseUrl}/api/smart-mobility/analyses/${handoffAnalysisId}/signals/0/assignment`, {
    method: "PUT",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: userId, reason: "Prepare coverage for the evening shift." }),
  });
  assert.equal(reassignment.status, 200);
  const reassignmentPayload = await reassignment.json() as {
    signalAssignmentHistory?: Array<{ action: string; assigneeId: number | null; assigneeName: string | null; assignedByName: string; assignedAt: string; reason: string | null }>;
  };
  assert.equal(reassignmentPayload.signalAssignmentHistory?.length, 2);
  assert.equal(reassignmentPayload.signalAssignmentHistory?.[1]?.assigneeName, "Temporary Smart Mobility E2E");
  assert.equal(reassignmentPayload.signalAssignmentHistory?.[1]?.assignedByName, "Temporary Smart Mobility E2E");
  assert.equal(reassignmentPayload.signalAssignmentHistory?.[1]?.reason, "Prepare coverage for the evening shift.");

  const oversizedReason = await fetch(`${baseUrl}/api/smart-mobility/analyses/${handoffAnalysisId}/signals/0/assignment`, {
    method: "PUT",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: userId, reason: "x".repeat(301) }),
  });
  assert.equal(oversizedReason.status, 400, "Handoff reasons longer than 300 characters must be rejected.");

  const unassignment = await fetch(`${baseUrl}/api/smart-mobility/analyses/${handoffAnalysisId}/signals/0/assignment`, {
    method: "PUT",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: null, reason: "Transfer to the local response lead." }),
  });
  assert.equal(unassignment.status, 200);
  const unassignmentPayload = await unassignment.json() as {
    assignment?: { assigneeId: number | null };
    signalAssignmentHistory?: Array<{ action: string; assigneeId: number | null; assignedByName: string; assignedAt: string; reason: string | null }>;
    incidentStatus?: string;
  };
  assert.equal(unassignmentPayload.assignment?.assigneeId, null);
  assert.deepEqual(unassignmentPayload.signalAssignmentHistory?.map(({ action, assigneeId }) => ({ action, assigneeId })), [
    { action: "assigned", assigneeId: reviewerId },
    { action: "assigned", assigneeId: userId },
    { action: "unassigned", assigneeId: null },
  ]);
  assert(unassignmentPayload.signalAssignmentHistory?.every((event) => event.assignedByName === "Temporary Smart Mobility E2E" && event.assignedAt));
  assert.equal(unassignmentPayload.signalAssignmentHistory?.at(-1)?.reason, "Transfer to the local response lead.");
  assert.equal(unassignmentPayload.incidentStatus, "unchanged");
  const handoffDetail = await fetch(`${baseUrl}/api/smart-mobility/analyses/${handoffAnalysisId}`, { headers: staffHeaders });
  const savedHandoff = await handoffDetail.json() as {
    analysis: {
      signalAssignments?: Array<{ assigneeId: number | null }>;
       signalAssignmentHistory?: Array<{ action: string; assigneeName: string | null; reason: string | null }>;
      signalReviews?: unknown[];
    };
  };
  assert.equal(savedHandoff.analysis.signalAssignments?.[0]?.assigneeId, null, "The report detail should show the current unassigned state.");
  assert.deepEqual(savedHandoff.analysis.signalAssignmentHistory?.map(({ action }) => action), ["assigned", "assigned", "unassigned"]);
  assert.equal(savedHandoff.analysis.signalAssignmentHistory?.[1]?.reason, "Prepare coverage for the evening shift.");
  assert.equal(savedHandoff.analysis.signalAssignmentHistory?.[2]?.reason, "Transfer to the local response lead.");
  assert.equal(savedHandoff.analysis.signalReviews?.length, 0, "Handoff history must remain separate from review decisions.");

  const assignmentLock = await pool.connect();
  let assignmentLockOpen = false;
  try {
    await assignmentLock.query("BEGIN");
    assignmentLockOpen = true;
    await assignmentLock.query("SELECT id FROM traffic_analyses WHERE id = $1 FOR UPDATE", [concurrentAssignmentAnalysisId]);
    const firstHandoffRequest = fetch(`${baseUrl}/api/smart-mobility/analyses/${concurrentAssignmentAnalysisId}/signals/0/assignment`, {
      method: "PUT",
      headers: { ...staffHeaders, "content-type": "application/json" },
      body: JSON.stringify({ assigneeId: reviewerId }),
    });
    await waitForTrafficAnalysisLockWaiters(1);
    const secondHandoffRequest = fetch(`${baseUrl}/api/smart-mobility/analyses/${concurrentAssignmentAnalysisId}/signals/0/assignment`, {
      method: "PUT",
      headers: { ...staffHeaders, "content-type": "application/json" },
      body: JSON.stringify({ assigneeId: userId }),
    });
    await waitForTrafficAnalysisLockWaiters(2);
    await assignmentLock.query("COMMIT");
    assignmentLockOpen = false;
    const [firstHandoffResponse, secondHandoffResponse] = await Promise.all([firstHandoffRequest, secondHandoffRequest]);
    assert.equal(firstHandoffResponse.status, 200, "The first competing handoff should commit.");
    assert.equal(secondHandoffResponse.status, 200, "The next competing handoff should commit after the first.");
  } finally {
    if (assignmentLockOpen) await assignmentLock.query("ROLLBACK").catch(() => {});
    assignmentLock.release();
  }
  const concurrentAssignmentDetail = await fetch(`${baseUrl}/api/smart-mobility/analyses/${concurrentAssignmentAnalysisId}`, { headers: staffHeaders });
  const concurrentAssignmentReport = await concurrentAssignmentDetail.json() as {
    analysis: {
      signalAssignments?: Array<{ signalIndex: number; assigneeId: number | null }>;
      signalAssignmentHistory?: Array<{ id: number; signalIndex: number; assigneeId: number | null }>;
      signalReviews?: unknown[];
    };
  };
  const concurrentHistory = concurrentAssignmentReport.analysis.signalAssignmentHistory?.filter(({ signalIndex }) => signalIndex === 0) ?? [];
  assert.equal(concurrentHistory.length, 2, "Both simultaneous owner changes must have their own durable event.");
  assert.deepEqual(new Set(concurrentHistory.map(({ assigneeId }) => assigneeId)), new Set([reviewerId, userId]));
  assert(concurrentHistory[0]!.id < concurrentHistory[1]!.id, "Concurrent handoff history must retain commit order.");
  assert.equal(
    concurrentAssignmentReport.analysis.signalAssignments?.find(({ signalIndex }) => signalIndex === 0)?.assigneeId,
    concurrentHistory.at(-1)?.assigneeId,
    "The final current owner must match the latest successful handoff event.",
  );
  assert.equal(concurrentAssignmentReport.analysis.signalReviews?.length, 0);

  const reviewRaceLock = await pool.connect();
  let reviewRaceLockOpen = false;
  try {
    await reviewRaceLock.query("BEGIN");
    reviewRaceLockOpen = true;
    await reviewRaceLock.query("SELECT id FROM traffic_analyses WHERE id = $1 FOR UPDATE", [concurrentReviewAnalysisId]);
    const reviewRequest = fetch(`${baseUrl}/api/smart-mobility/analyses/${concurrentReviewAnalysisId}/signals/0/reviews`, {
      method: "POST",
      headers: { ...staffHeaders, "content-type": "application/json" },
      body: JSON.stringify({ decision: "reviewed", note: "Concurrent lock-order regression check." }),
    });
    await waitForTrafficAnalysisLockWaiters(1);
    const lateAssignmentRequest = fetch(`${baseUrl}/api/smart-mobility/analyses/${concurrentReviewAnalysisId}/signals/0/assignment`, {
      method: "PUT",
      headers: { ...staffHeaders, "content-type": "application/json" },
      body: JSON.stringify({ assigneeId: reviewerId }),
    });
    await waitForTrafficAnalysisLockWaiters(2);
    await reviewRaceLock.query("COMMIT");
    reviewRaceLockOpen = false;
    const [reviewResponse, lateAssignmentResponse] = await Promise.all([reviewRequest, lateAssignmentRequest]);
    assert.equal(reviewResponse.status, 201, "The signal review should finish first in the controlled lock queue.");
    assert.equal(lateAssignmentResponse.status, 409, "A handoff queued behind a completed review must be rejected.");
  } finally {
    if (reviewRaceLockOpen) await reviewRaceLock.query("ROLLBACK").catch(() => {});
    reviewRaceLock.release();
  }
  const concurrentReviewDetail = await fetch(`${baseUrl}/api/smart-mobility/analyses/${concurrentReviewAnalysisId}`, { headers: staffHeaders });
  const concurrentReviewReport = await concurrentReviewDetail.json() as {
    analysis: {
      signalAssignments?: Array<{ signalIndex: number; assigneeId: number | null }>;
      signalAssignmentHistory?: Array<{ signalIndex: number }>;
      signalReviews?: Array<{ signalIndex: number; decision: string }>;
    };
  };
  assert.deepEqual(concurrentReviewReport.analysis.signalReviews?.map(({ signalIndex, decision }) => ({ signalIndex, decision })), [
    { signalIndex: 0, decision: "reviewed" },
  ]);
  assert.equal(concurrentReviewReport.analysis.signalAssignments?.length, 0, "A review must prevent the waiting handoff from creating a current owner.");
  assert.equal(concurrentReviewReport.analysis.signalAssignmentHistory?.length, 0, "A rejected handoff must not create an assignment event.");

  const eligibleReviewersResponse = await fetch(`${baseUrl}/api/smart-mobility/reviewers`, { headers: staffHeaders });
  assert.equal(eligibleReviewersResponse.status, 200);
  const eligibleReviewers = await eligibleReviewersResponse.json() as { reviewers: Array<{ id: number; name: string; role: string; email?: string }> };
  assert(eligibleReviewers.reviewers.some((item) => item.id === reviewerId && item.role === "operator"));
  assert(eligibleReviewers.reviewers.every((item) => item.email === undefined), "Reviewer listings must not expose staff email addresses.");
  const publicDemoUserIds = await pool.query<{ id: number }>(
    "SELECT id FROM users WHERE email = ANY($1::text[])",
    [["admin@visiontrackai.site", "operator@visiontrackai.site"]],
  );
  assert(publicDemoUserIds.rows.every(({ id }) => !eligibleReviewers.reviewers.some((item) => item.id === id)), "Public demo accounts must not appear as assignees.");

  const assignmentResponse = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}/signals/0/assignment`, {
    method: "PUT",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: reviewerId, reason: "Assign the remaining pending signal." }),
  });
  assert.equal(assignmentResponse.status, 200, "Private staff should be able to assign a pending signal.");
  const assignmentPayload = await assignmentResponse.json() as {
    assignment?: { assigneeId?: number; assigneeName?: string; assignedByName?: string };
    signalAssignments?: Array<{ signalIndex: number; assigneeId: number | null }>;
    signalAssignmentHistory?: Array<{ signalIndex: number; reason: string | null }>;
    reviewDecision?: string;
    incidentStatus?: string;
  };
  assert.equal(assignmentPayload.assignment?.assigneeId, reviewerId);
  assert.equal(assignmentPayload.assignment?.assigneeName, "Temporary Smart Mobility Reviewer E2E");
  assert.equal(assignmentPayload.assignment?.assignedByName, "Temporary Smart Mobility E2E");
  assert.equal(assignmentPayload.signalAssignmentHistory?.[0]?.reason, "Assign the remaining pending signal.");
  assert.equal(assignmentPayload.reviewDecision, "pending", "Assignment must not change the signal's review decision.");
  assert.equal(assignmentPayload.incidentStatus, "unchanged", "Assignment must not change incident status.");

  const activityFrom = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const activityTo = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const activityQuery = new URLSearchParams({
    from: activityFrom,
    to: activityTo,
    actor: "Temporary Smart Mobility E2E",
  });
  const assignmentActivityStateBefore = await pool.query<{ handoffs: string; reviews: string }>(
    `SELECT
       (SELECT COUNT(*)::text FROM traffic_signal_assignment_history WHERE analysis_id = ANY($1::int[])) AS handoffs,
       (SELECT COUNT(*)::text FROM traffic_signal_reviews WHERE analysis_id = ANY($1::int[])) AS reviews`,
    [[handoffAnalysisId, reviewAnalysisId]],
  );
  const assignmentActivityResponse = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?${activityQuery}`, { headers: staffHeaders });
  assert.equal(assignmentActivityResponse.status, 200, "Private staff can browse handoff events across reports.");
  const assignmentActivity = await assignmentActivityResponse.json() as {
    events: Array<{
      analysisId: number;
      sourceName: string;
      signalIndex: number;
      action: string;
      assigneeName: string | null;
      assignedByName: string;
      reason: string | null;
      frameIndex: number | null;
      timestampSec: number | null;
    }>;
    ownerNames: string[];
    actorNames: string[];
    hasUnassignedOwner: boolean;
    reportSummaries: Array<{
      analysisId: number;
      sourceName: string;
      withReasonCount: number;
      missingReasonCount: number;
      totalCount: number;
    }>;
    reviewDecision?: unknown;
    incidentStatus?: unknown;
  };
  assert(assignmentActivity.events.some((event) => event.analysisId === handoffAnalysisId), "Cross-report activity should include handoffs from the saved handoff report.");
  assert(assignmentActivity.events.some((event) => event.analysisId === reviewAnalysisId), "Cross-report activity should include handoffs from a different saved report.");
  assert(assignmentActivity.events.every((event) => event.assignedByName === "Temporary Smart Mobility E2E"));
  assert(assignmentActivity.events.some((event) => event.reason === "Prepare coverage for the evening shift."));
  assert(assignmentActivity.events.some((event) => event.reason === "Transfer to the local response lead."));
  assert(assignmentActivity.ownerNames.includes("Temporary Smart Mobility Reviewer E2E"));
  assert(assignmentActivity.actorNames.includes("Temporary Smart Mobility E2E"));
  assert.equal(assignmentActivity.hasUnassignedOwner, true);
  assert.deepEqual(
    assignmentActivity.reportSummaries.find(({ analysisId }) => analysisId === handoffAnalysisId),
    {
      analysisId: handoffAnalysisId,
      sourceName: "handoff-fixture.mp4",
      withReasonCount: 2,
      missingReasonCount: 1,
      totalCount: 3,
    },
    "Report summaries should count recorded and missing explanations across matching handoffs.",
  );
  assert.equal("reviewDecision" in assignmentActivity, false, "Assignment activity must remain separate from signal-review decisions.");
  assert.equal("incidentStatus" in assignmentActivity, false, "Assignment activity must not report or change incident status.");

  const reportActivityQuery = new URLSearchParams({
    from: activityFrom,
    to: activityTo,
    owner: "Temporary Smart Mobility E2E",
    actor: "Temporary Smart Mobility E2E",
    report: "handoff-fixture",
    reason: "PREPARE COVERAGE FOR THE EVENING SHIFT",
    reasonStatus: "has_reason",
    action: "assigned",
  });
  const reportActivityResponse = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?${reportActivityQuery}`, { headers: staffHeaders });
  const reportActivity = await reportActivityResponse.json() as {
    events: Array<{ sourceName: string; action: string; assigneeName: string | null; signalIndex: number; reason: string | null }>;
    reportSummaries: Array<{ analysisId: number; withReasonCount: number; missingReasonCount: number; totalCount: number }>;
  };
  assert.equal(reportActivityResponse.status, 200);
  assert.deepEqual(reportActivity.events.map(({ sourceName, action, assigneeName, signalIndex, reason }) => ({
    sourceName,
    action,
    assigneeName,
    signalIndex,
    reason,
  })), [{
    sourceName: "handoff-fixture.mp4",
    action: "assigned",
    assigneeName: "Temporary Smart Mobility E2E",
    signalIndex: 0,
    reason: "Prepare coverage for the evening shift.",
  }], "Saved report and case-insensitive reason searches should compose with owner, actor, action, and date filters.");
  assert.deepEqual(reportActivity.reportSummaries, [{
    analysisId: handoffAnalysisId,
    sourceName: "handoff-fixture.mp4",
    withReasonCount: 1,
    missingReasonCount: 0,
    totalCount: 1,
  }], "Report summary counts should honor the same filters as the activity events.");

  const missingReasonQuery = new URLSearchParams({
    from: activityFrom,
    to: activityTo,
    owner: "Temporary Smart Mobility Reviewer E2E",
    actor: "Temporary Smart Mobility E2E",
    report: "handoff-fixture",
    reasonStatus: "missing_reason",
    action: "assigned",
  });
  const missingReasonResponse = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?${missingReasonQuery}`, { headers: staffHeaders });
  const missingReasonActivity = await missingReasonResponse.json() as {
    events: Array<{ sourceName: string; action: string; assigneeName: string | null; reason: string | null }>;
    reportSummaries: Array<{ analysisId: number; withReasonCount: number; missingReasonCount: number; totalCount: number }>;
  };
  assert.equal(missingReasonResponse.status, 200);
  assert.deepEqual(missingReasonActivity.events.map(({ sourceName, action, assigneeName, reason }) => ({
    sourceName,
    action,
    assigneeName,
    reason,
  })), [{
    sourceName: "handoff-fixture.mp4",
    action: "assigned",
    assigneeName: "Temporary Smart Mobility Reviewer E2E",
    reason: null,
  }], "Missing-reason filtering should preserve legacy handoffs while composing with other filters.");
  assert.deepEqual(missingReasonActivity.reportSummaries, [{
    analysisId: handoffAnalysisId,
    sourceName: "handoff-fixture.mp4",
    withReasonCount: 0,
    missingReasonCount: 1,
    totalCount: 1,
  }], "A missing-reason filter should report only missing explanations in its summary.");

  const unassignedActivityQuery = new URLSearchParams({
    from: activityFrom,
    to: activityTo,
    owner: "__unassigned__",
    actor: "Temporary Smart Mobility E2E",
    reason: "TRANSFER TO THE LOCAL RESPONSE LEAD",
    action: "unassigned",
  });
  const unassignedActivityResponse = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?${unassignedActivityQuery}`, { headers: staffHeaders });
  const unassignedActivity = await unassignedActivityResponse.json() as {
    events: Array<{ analysisId: number; action: string; assigneeName: string | null }>;
    reportSummaries: Array<{ analysisId: number; withReasonCount: number; missingReasonCount: number; totalCount: number }>;
  };
  assert.equal(unassignedActivityResponse.status, 200);
  assert.deepEqual(unassignedActivity.events.map(({ analysisId, action, assigneeName }) => ({ analysisId, action, assigneeName })), [{
    analysisId: handoffAnalysisId!,
    action: "unassigned",
    assigneeName: null,
  }], "Owner, actor, and action filters should identify the unassignment only.");
  assert.deepEqual(unassignedActivity.reportSummaries, [{
    analysisId: handoffAnalysisId,
    sourceName: "handoff-fixture.mp4",
    withReasonCount: 1,
    missingReasonCount: 0,
    totalCount: 1,
  }], "Unassignment summaries should obey owner, actor, reason, action, and date filters.");

  const ownerActivityQuery = new URLSearchParams({
    from: activityFrom,
    to: activityTo,
    owner: "Temporary Smart Mobility E2E",
    action: "assigned",
  });
  const ownerActivityResponse = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?${ownerActivityQuery}`, { headers: staffHeaders });
  const ownerActivity = await ownerActivityResponse.json() as { events: Array<{ action: string; assigneeName: string | null }> };
  assert.equal(ownerActivityResponse.status, 200);
  assert(ownerActivity.events.length >= 2 && ownerActivity.events.every((event) => event.action === "assigned" && event.assigneeName === "Temporary Smart Mobility E2E"));

  const invalidActivityDate = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?from=2026-02-30&to=2026-03-01`, { headers: staffHeaders });
  assert.equal(invalidActivityDate.status, 400, "Invalid calendar dates should be rejected for handoff activity.");
  const reversedActivityRange = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?from=2026-12-04&to=2026-12-03`, { headers: staffHeaders });
  assert.equal(reversedActivityRange.status, 400, "Reversed date ranges should be rejected for handoff activity.");
  const oversizedReasonFilter = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?from=${activityFrom}&to=${activityTo}&reason=${"x".repeat(121)}`, { headers: staffHeaders });
  assert.equal(oversizedReasonFilter.status, 400, "Reason filters longer than 120 characters should be rejected.");
  const invalidReasonStatus = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?from=${activityFrom}&to=${activityTo}&reasonStatus=unknown`, { headers: staffHeaders });
  assert.equal(invalidReasonStatus.status, 400, "Unknown reason status filters should be rejected.");
  const oldActivityRange = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?from=2020-01-01&to=2020-01-02`, { headers: staffHeaders });
  const oldActivity = await oldActivityRange.json() as { events: unknown[] };
  assert.equal(oldActivityRange.status, 200);
  assert.equal(oldActivity.events.length, 0, "The date range should exclude handoffs outside the requested period.");
  const assignmentActivityStateAfter = await pool.query<{ handoffs: string; reviews: string }>(
    `SELECT
       (SELECT COUNT(*)::text FROM traffic_signal_assignment_history WHERE analysis_id = ANY($1::int[])) AS handoffs,
       (SELECT COUNT(*)::text FROM traffic_signal_reviews WHERE analysis_id = ANY($1::int[])) AS reviews`,
    [[handoffAnalysisId, reviewAnalysisId]],
  );
  assert.deepEqual(assignmentActivityStateAfter.rows, assignmentActivityStateBefore.rows, "Summary requests must not modify handoff history or review decisions.");
  const unauthenticatedActivity = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?from=${activityFrom}&to=${activityTo}&reason=transfer&reasonStatus=missing_reason`);
  assert.equal(unauthenticatedActivity.status, 401, "Handoff activity must require sign-in.");
  const publicDemoActivity = await fetch(`${baseUrl}/api/smart-mobility/assignment-history?from=${activityFrom}&to=${activityTo}&reason=transfer&reasonStatus=missing_reason`, { headers: publicDemoHeaders });
  assert.equal(publicDemoActivity.status, 403, "Public demo accounts must not inspect operational handoff history.");

  const publicDemoReviewers = await fetch(`${baseUrl}/api/smart-mobility/reviewers`, { headers: publicDemoHeaders });
  assert.equal(publicDemoReviewers.status, 403, "Public demo accounts must not read private reviewer options.");
  const publicDemoAssignment = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}/signals/0/assignment`, {
    method: "PUT",
    headers: { ...publicDemoHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: reviewerId }),
  });
  assert.equal(publicDemoAssignment.status, 403, "Public demo accounts must not assign operational signals.");
  const publicDemoBulkAssignment = await fetch(`${baseUrl}/api/smart-mobility/analyses/${secondReviewAnalysisId}/assignments`, {
    method: "PUT",
    headers: { ...publicDemoHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: reviewerId }),
  });
  assert.equal(publicDemoBulkAssignment.status, 403, "Public demo accounts must not bulk-assign operational signals.");
  const ineligibleBulkAssignment = await fetch(`${baseUrl}/api/smart-mobility/analyses/${secondReviewAnalysisId}/assignments`, {
    method: "PUT",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: guardianId }),
  });
  assert.equal(ineligibleBulkAssignment.status, 400, "Guardians are not eligible bulk-assignment targets.");
  const ineligibleAssignment = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}/signals/0/assignment`, {
    method: "PUT",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: guardianId }),
  });
  assert.equal(ineligibleAssignment.status, 400, "Guardians are not eligible traffic-review assignees.");

  const assignedDetail = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}`, { headers: staffHeaders });
  const assignedReport = await assignedDetail.json() as {
    analysis: {
      signalReviews?: unknown[];
      signalAssignments?: Array<{ signalIndex: number; assigneeId: number | null; assigneeName: string | null }>;
    };
  };
  assert.equal(assignedReport.analysis.signalReviews?.length, 0, "Assignment must not create a review decision.");
  assert.equal(assignedReport.analysis.signalAssignments?.[0]?.signalIndex, 0);
  assert.equal(assignedReport.analysis.signalAssignments?.[0]?.assigneeId, reviewerId);
  assert.equal(assignedReport.analysis.signalAssignments?.[0]?.assigneeName, "Temporary Smart Mobility Reviewer E2E");

  const reviewedResponse = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}/signals/0/reviews`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ decision: "reviewed", note: "Checked the sampled crossing frame." }),
  });
  assert.equal(reviewedResponse.status, 201, "Private staff should be able to review a saved safety signal.");
  const firstReview = await reviewedResponse.json() as {
    signalReview?: { decision?: string; note?: string; reviewerName?: string };
    incidentStatus?: string;
  };
  assert.equal(firstReview.signalReview?.decision, "reviewed");
  assert.equal(firstReview.signalReview?.note, "Checked the sampled crossing frame.");
  assert.equal(firstReview.signalReview?.reviewerName, "Temporary Smart Mobility E2E");
  assert.equal(firstReview.incidentStatus, "unchanged", "A signal review must not confirm an incident.");
  const assignmentAfterReview = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}/signals/0/assignment`, {
    method: "PUT",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: userId }),
  });
  assert.equal(assignmentAfterReview.status, 409, "A completed signal review must not be reassigned.");

  const publicReview = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}/signals/0/reviews`, {
    method: "POST",
    headers: { ...publicDemoHeaders, "content-type": "application/json" },
    body: JSON.stringify({ decision: "dismissed", note: "Public demo attempt." }),
  });
  assert.equal(publicReview.status, 403, "Public demo accounts cannot write operational signal reviews.");
  const publicReviewRead = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}`, { headers: publicDemoHeaders });
  assert.equal(publicReviewRead.status, 403, "Public demo accounts cannot read operational review notes.");

  const dismissedResponse = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}/signals/0/reviews`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ decision: "dismissed", note: "Reviewed; the boxes overlap only in image space." }),
  });
  assert.equal(dismissedResponse.status, 201, "A later review should append a decision rather than overwrite history.");

  const persistedReview = await fetch(`${baseUrl}/api/smart-mobility/analyses/${reviewAnalysisId}`, { headers: staffHeaders });
  const persistedReviewPayload = await persistedReview.json() as {
    analysis: {
      signalReviews?: Array<{ decision: string; note: string; reviewerName: string | null }>;
      signalAssignments?: Array<{ signalIndex: number; assigneeId: number | null; assigneeName: string | null }>;
      metrics?: { potentialSafetySignals?: unknown[] };
    };
  };
  assert.equal(persistedReviewPayload.analysis.signalReviews?.length, 2);
  assert.deepEqual(persistedReviewPayload.analysis.signalReviews?.map((item) => item.decision), ["reviewed", "dismissed"]);
  assert(persistedReviewPayload.analysis.signalReviews?.every((item) => item.reviewerName === "Temporary Smart Mobility E2E"));
  assert.equal(persistedReviewPayload.analysis.signalAssignments?.[0]?.assigneeId, reviewerId, "Review decisions must not clear or alter signal assignments.");
  assert.equal(persistedReviewPayload.analysis.metrics?.potentialSafetySignals?.length, 1, "Review decisions stay separate from signal and incident data.");

  const secondReportReview = await fetch(`${baseUrl}/api/smart-mobility/analyses/${secondReviewAnalysisId}/signals/0/reviews`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ decision: "reviewed", note: "Second report reviewed." }),
  });
  assert.equal(secondReportReview.status, 201);
  const bulkAssignmentResponse = await fetch(`${baseUrl}/api/smart-mobility/analyses/${secondReviewAnalysisId}/assignments`, {
    method: "PUT",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ assigneeId: reviewerId, reason: "Assign the remaining pending signal in bulk." }),
  });
  assert.equal(bulkAssignmentResponse.status, 200, "Private staff should be able to assign all still-pending signals in one report.");
  const bulkAssignmentPayload = await bulkAssignmentResponse.json() as {
    assignedSignalIndexes: number[];
    skippedSignals: Array<{ signalIndex: number; reason: string }>;
    signalAssignments: Array<{ signalIndex: number; assigneeId: number | null }>;
    signalAssignmentHistory: Array<{ signalIndex: number; action: string; assigneeId: number | null; assigneeName: string | null; assignedByName: string; reason: string | null }>;
    incidentStatus: string;
  };
  assert.deepEqual(bulkAssignmentPayload.assignedSignalIndexes, [1]);
  assert.deepEqual(bulkAssignmentPayload.skippedSignals, [{ signalIndex: 0, reason: "already_reviewed" }]);
  assert.deepEqual(bulkAssignmentPayload.signalAssignments.map(({ signalIndex, assigneeId }) => ({ signalIndex, assigneeId })), [
    { signalIndex: 1, assigneeId: reviewerId },
  ]);
  assert.deepEqual(bulkAssignmentPayload.signalAssignmentHistory.map(({ signalIndex, action, assigneeId, assigneeName }) => ({
    signalIndex,
    action,
    assigneeId,
    assigneeName,
  })), [{
    signalIndex: 1,
    action: "assigned",
    assigneeId: reviewerId,
    assigneeName: "Temporary Smart Mobility Reviewer E2E",
  }], "Bulk assignment should log only actual handoffs.");
  assert(bulkAssignmentPayload.signalAssignmentHistory.every((event) => event.assignedByName === "Temporary Smart Mobility E2E"));
  assert.equal(bulkAssignmentPayload.signalAssignmentHistory.find((event) => event.signalIndex === 1)?.reason, "Assign the remaining pending signal in bulk.");
  assert.equal(bulkAssignmentPayload.incidentStatus, "unchanged", "Bulk assignment must not alter incident status.");
  const bulkDetailResponse = await fetch(`${baseUrl}/api/smart-mobility/analyses/${secondReviewAnalysisId}`, { headers: staffHeaders });
  const bulkDetail = await bulkDetailResponse.json() as {
    analysis: {
      signalReviews?: Array<{ signalIndex: number; decision: string }>;
      signalAssignments?: Array<{ signalIndex: number; assigneeId: number | null }>;
    };
  };
  assert.deepEqual(bulkDetail.analysis.signalReviews?.map(({ signalIndex, decision }) => ({ signalIndex, decision })), [
    { signalIndex: 0, decision: "reviewed" },
  ]);
  assert.deepEqual(bulkDetail.analysis.signalAssignments?.map(({ signalIndex, assigneeId }) => ({ signalIndex, assigneeId })), [
    { signalIndex: 1, assigneeId: reviewerId },
  ]);

  const exportDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const reviewExport = await fetch(
    `${baseUrl}/api/smart-mobility/signal-reviews/export?from=${exportDate}&to=${exportDate}`,
    { headers: staffHeaders },
  );
  const reviewCsv = await reviewExport.text();
  assert.equal(reviewExport.status, 200);
  assert.match(reviewCsv, /"review_id","analysis_id","source_report","source_mime_type"/);
  assert.match(reviewCsv, /review-fixture\.mp4/);
  assert.match(reviewCsv, /review-fixture-second\.mp4/);
  assert.match(reviewCsv, /Checked the sampled crossing frame/);
  assert.match(reviewCsv, /Temporary Smart Mobility E2E/);
  assert.match(reviewCsv, /Staff review decision only; not an incident or accident confirmation/);
  assert.match(reviewExport.headers.get("content-disposition") ?? "", new RegExp(`traffic-signal-reviews-${exportDate}-to-${exportDate}\\.csv`));

  const filteredExport = await fetch(`${baseUrl}/api/smart-mobility/signal-reviews/export?from=2020-01-01&to=2020-01-02`, { headers: staffHeaders });
  const filteredCsv = await filteredExport.text();
  assert.equal(filteredExport.status, 200);
  assert.doesNotMatch(filteredCsv, /review-fixture/);
  const invalidRange = await fetch(`${baseUrl}/api/smart-mobility/signal-reviews/export?from=2026-02-30&to=2026-03-01`, { headers: staffHeaders });
  assert.equal(invalidRange.status, 400, "Invalid calendar dates should be rejected.");
  const reversedRange = await fetch(`${baseUrl}/api/smart-mobility/signal-reviews/export?from=2026-12-04&to=2026-12-03`, { headers: staffHeaders });
  assert.equal(reversedRange.status, 400, "Inverted date ranges should be rejected.");
  const publicExport = await fetch(`${baseUrl}/api/smart-mobility/signal-reviews/export?from=${exportDate}&to=${exportDate}`, { headers: publicDemoHeaders });
  assert.equal(publicExport.status, 403, "Public demo accounts cannot export operational review notes.");

  const detailResponse = await fetch(`${baseUrl}/api/smart-mobility/analyses/${analysisId}`, { headers: staffHeaders });
  assert.equal(detailResponse.status, 200, "The stored analysis should be retrievable.");
  const detail = await detailResponse.json() as { analysis: Record<string, unknown> };
  assert.equal(detail.analysis["id"], analysisId);

  const historyResponse = await fetch(`${baseUrl}/api/smart-mobility/analyses`, { headers: staffHeaders });
  assert.equal(historyResponse.status, 200);
  const history = await historyResponse.json() as {
    analyses: Array<Record<string, unknown> & { signalAssignments?: Array<{ signalIndex: number; assigneeId: number | null }> }>;
  };
  assert(history.analyses.some((item) => item["id"] === analysisId), "History should include the saved analysis.");
  const assignedHistory = history.analyses.find((item) => item["id"] === reviewAnalysisId);
  assert.equal(assignedHistory?.signalAssignments?.[0]?.signalIndex, 0, "Report history should include saved signal assignments.");
  assert.equal(assignedHistory?.signalAssignments?.[0]?.assigneeId, reviewerId);
  const bulkAssignedHistory = history.analyses.find((item) => item["id"] === secondReviewAnalysisId);
  assert.equal(bulkAssignedHistory?.signalAssignments?.[0]?.signalIndex, 1, "History should show only signals assigned by the bulk action.");
  assert.equal(bulkAssignedHistory?.signalAssignments?.[0]?.assigneeId, reviewerId);

  const csvResponse = await fetch(`${baseUrl}/api/smart-mobility/analyses/${analysisId}/export?format=csv`, { headers: staffHeaders });
  assert.equal(csvResponse.status, 200);
  assert.match(csvResponse.headers.get("content-type") ?? "", /text\/csv/i);
  const csv = await csvResponse.text();
  assert.match(csv, /"source_name","source_mime_type","model","timestamp_sec"/);
  assert.match(csv, /"limitation"/);
  assert.match(csv, /proximity_signal_evaluation/);
  assert.match(csv, /traffic-cv\.mp4/);
  assert.match(csv, /summary/);

  const jsonResponse = await fetch(`${baseUrl}/api/smart-mobility/analyses/${analysisId}/export?format=json`, { headers: staffHeaders });
  assert.equal(jsonResponse.status, 200);
  const report = await jsonResponse.json() as { metrics?: Record<string, unknown>; telemetry?: { engine?: string; estimationDisclaimers?: string[]; unavailableOutputs?: Record<string, string>; proximitySignalValidation?: { status?: string; precision?: number | null; falsePositiveRate?: number | null; missedSignalRate?: number | null } } };
  assert.equal(report.telemetry?.engine, "Real Frame-by-Frame YOLO11n ONNX Inference");
  assert((report.telemetry?.estimationDisclaimers?.length ?? 0) >= 3);
  assert.equal(report.telemetry?.proximitySignalValidation?.status, "not_evaluated");
  assert.equal(report.telemetry?.proximitySignalValidation?.precision, null);
  assert.equal(report.telemetry?.proximitySignalValidation?.falsePositiveRate, null);
  assert.equal(report.telemetry?.proximitySignalValidation?.missedSignalRate, null);
  assert.equal(report.telemetry?.unavailableOutputs?.travelTimePrediction, "unavailable");
  assert(Array.isArray(report.metrics?.potentialSafetySignals));

  const unauthenticated = await fetch(`${baseUrl}/api/smart-mobility/analyses`);
  assert.equal(unauthenticated.status, 401, "Analysis history must require sign-in.");
  const guardianLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: guardianEmail, password: guardianPassword }),
  });
  assert.equal(guardianLogin.status, 200);
  const guardianCookie = guardianLogin.headers.get("set-cookie")?.split(";")[0];
  assert(guardianCookie);
  const guardianHistory = await fetch(`${baseUrl}/api/smart-mobility/analyses`, { headers: { cookie: guardianCookie } });
  assert.equal(guardianHistory.status, 403, "Guardian accounts must not access staff analysis reports.");
  console.log(JSON.stringify({
    status: "passed",
    model: analysis["modelName"],
    durationSec: analysis["videoDurationSec"],
    sampledFrames: analysis["sampledFramesCount"],
    processingMs: analysis["processingTimeMs"],
    actualDetections: frames.reduce((sum, frame) => sum + (frame.detections?.length ?? 0), 0),
    csv: "passed",
    json: "passed",
    publicDemoRestricted: "passed",
    privateSignalAssignment: "passed",
    publicDemoAssigneeIsolation: "passed",
    assignmentHandoffHistory: "passed",
    crossReportAssignmentActivity: "passed",
    assignmentActivityFilters: "passed",
    savedReportNameFilter: "passed",
    unassignmentHistory: "passed",
    concurrentHandoffs: "passed",
    concurrentReviewPreventsAssignment: "passed",
    legacyAssignmentBackfill: "passed",
    bulkPendingSignalAssignment: "passed",
    bulkAssignmentPartialSkip: "passed",
    signalReviewPersistence: "passed",
    publicDemoReviewIsolation: "passed",
    dateFilteredMultiReportExport: "passed",
    unsupportedAndInvalidVideoErrors: "passed",
    postgresPersistence: "passed",
  }, null, 2));
} finally {
  if (server) {
    server.close();
    await once(server, "close");
  }
  if (analysisId) await pool.query("DELETE FROM traffic_analyses WHERE id = $1", [analysisId]);
  if (reviewAnalysisId) await pool.query("DELETE FROM traffic_analyses WHERE id = $1", [reviewAnalysisId]);
  if (secondReviewAnalysisId) await pool.query("DELETE FROM traffic_analyses WHERE id = $1", [secondReviewAnalysisId]);
  if (handoffAnalysisId) await pool.query("DELETE FROM traffic_analyses WHERE id = $1", [handoffAnalysisId]);
  if (concurrentAssignmentAnalysisId) await pool.query("DELETE FROM traffic_analyses WHERE id = $1", [concurrentAssignmentAnalysisId]);
  if (concurrentReviewAnalysisId) await pool.query("DELETE FROM traffic_analyses WHERE id = $1", [concurrentReviewAnalysisId]);
  if (reviewerId) await pool.query("DELETE FROM users WHERE id = $1", [reviewerId]);
  if (guardianId) await pool.query("DELETE FROM users WHERE id = $1", [guardianId]);
  if (userId) await pool.query("DELETE FROM users WHERE id = $1", [userId]);
  await closePool();
}
