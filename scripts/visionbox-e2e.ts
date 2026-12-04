import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import bcrypt from "bcryptjs";
import { WebSocket } from "ws";

if (!process.env["DATABASE_URL"]) {
  throw new Error("Connect the development PostgreSQL database before running this self-test.");
}
if (process.env["NODE_ENV"] === "production") {
  throw new Error("This self-test inserts temporary rows and must never run against production.");
}

const runId = `${process.pid}-${Date.now()}`;
const nodeId = `VisionBox-E2E-${runId}`;
const email = `visionbox-e2e-${runId}@example.test`;
const password = `VisionBox-E2E-${runId}-Only!`;
const hardwareKey = `visionbox-e2e-key-${runId}`;
const lat = 30.0626;
const lng = 31.2461;

// This fake hardware key and session secret are confined to this test process and never logged.
process.env["NODE_ENV"] = "test";
process.env["HARDWARE_API_KEY"] = hardwareKey;
process.env["SESSION_SECRET"] = `visionbox-e2e-session-secret-${runId}-not-for-use`;

const [{ app, attachHardwareWebSocket }, { pool, closePool }, { initializeYoloModel, getYoloTelemetry }] = await Promise.all([
  import("../server/index"),
  import("../server/db"),
  import("../server/yolo"),
]);

let server: Server | undefined;
let streamHub: { close(): Promise<void> } | undefined;
let streamSocket: WebSocket | undefined;
let demoStreamSocket: WebSocket | undefined;
let deviceSocket: WebSocket | undefined;
let userId: number | undefined;
let caseId: number | undefined;

function waitForSocketJson(
  socket: WebSocket,
  predicate: (message: Record<string, unknown>) => boolean,
  timeoutMs = 10_000,
): Promise<{ message: Record<string, unknown>; elapsedMs: number }> {
  const startedAt = performance.now();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", listener);
      reject(new Error("Timed out waiting for a VisionBox WebSocket message."));
    }, timeoutMs);
    const listener = (data: Buffer, isBinary: boolean) => {
      if (isBinary) return;
      let message: Record<string, unknown>;
      try {
        const parsed = JSON.parse(data.toString());
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
        message = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      if (!predicate(message)) return;
      clearTimeout(timer);
      socket.off("message", listener);
      resolve({ message, elapsedMs: performance.now() - startedAt });
    };
    socket.on("message", listener);
  });
}

function waitForSocketFrame(socket: WebSocket, timeoutMs = 10_000): Promise<{
  metadata: Record<string, unknown>;
  jpeg: Buffer;
  elapsedMs: number;
}> {
  const startedAt = performance.now();
  let metadata: Record<string, unknown> | null = null;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", listener);
      reject(new Error("Timed out waiting for a VisionBox WebSocket JPEG."));
    }, timeoutMs);
    const listener = (data: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        try {
          const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
          if (parsed["type"] === "frame") metadata = parsed;
        } catch {
          return;
        }
        return;
      }
      if (!metadata) return;
      clearTimeout(timer);
      socket.off("message", listener);
      resolve({ metadata, jpeg: Buffer.from(data), elapsedMs: performance.now() - startedAt });
    };
    socket.on("message", listener);
  });
}

function requestRejectedWebSocketStatus(port: number, nodeId: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path: `/ws/device?nodeId=${encodeURIComponent(nodeId)}`,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        "x-api-key": "invalid-benchmark-key",
      },
    }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.setTimeout(5_000, () => request.destroy(new Error("Timed out waiting for invalid-key handshake response.")));
    request.on("upgrade", () => reject(new Error("An invalid hardware API key unexpectedly opened a device WebSocket.")));
    request.on("error", reject);
    request.end();
  });
}

function closeTestSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.terminate();
      resolve();
    }, 1_500);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.close(1000, "VisionBox self-test cleanup");
  });
}

try {
  const user = await pool.query<{ id: number }>(
    `INSERT INTO users (name, email, password_hash, role)
     VALUES ('VisionBox E2E Test', $1, $2, 'admin')
     RETURNING id`,
    [email, await bcrypt.hash(password, 10)],
  );
  userId = user.rows[0]!.id;

  const person = await pool.query<{ id: number }>(
    `INSERT INTO missing_persons
       (case_code, name, age, last_seen_location, last_seen_lat, last_seen_lng,
        initial_last_seen_location, initial_last_seen_lat, initial_last_seen_lng,
        description, status, priority)
     VALUES ($1, 'Fictional VisionBox E2E Case', 31, 'E2E test coordinate', $2, $3, $4, $2, $3,
             'Temporary fictional self-test record; removed automatically.', 'active', 10)
     RETURNING id`,
    [`E2E-${runId}`, lat, lng, "E2E test coordinate"],
  );
  caseId = person.rows[0]!.id;

  await pool.query(
    `INSERT INTO hardware_nodes (node_id, node_type, location_name, lat, lng, status, last_seen)
     VALUES ($1, 'fixed_box', 'Temporary E2E node', $2, $3, 'offline', NULL)`,
    [nodeId, lat, lng],
  );

  await initializeYoloModel();
  server = createServer(app);
  streamHub = attachHardwareWebSocket(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string", "Self-test HTTP server did not bind a port.");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200, "Temporary staff login should succeed.");
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert(cookie, "Login did not return a session cookie.");
  const staffHeaders = { cookie };
  const faceId = `Face #${runId}`;

  const demoLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@visiontrackai.site", password: "Admin@123" }),
  });
  assert.equal(demoLogin.status, 200, "The seeded public demo account should sign in.");
  const demoCookie = demoLogin.headers.get("set-cookie")?.split(";")[0];
  assert(demoCookie, "Demo login did not return a session cookie.");
  const demoHeaders = { cookie: demoCookie };
  const [staffFaceStatus, demoFaceStatus, noConsentEnrollment] = await Promise.all([
    fetch(`${baseUrl}/api/face-recognition/status`, { headers: staffHeaders, cache: "no-store" }),
    fetch(`${baseUrl}/api/face-recognition/status`, { headers: demoHeaders, cache: "no-store" }),
    fetch(`${baseUrl}/api/cases/${caseId}/face-enrollment`, {
      method: "POST",
      headers: { ...staffHeaders, "content-type": "application/octet-stream" },
      body: JSON.stringify({ images: [] }),
    }),
  ]);
  assert.equal(staffFaceStatus.status, 200, "Private staff should receive face model readiness and enrollment counts.");
  assert.equal(demoFaceStatus.status, 403, "Public demo staff must not inspect face model status or enrollment counts.");
  assert.equal(noConsentEnrollment.status, 400, "Face enrollment must reject requests without explicit consent attestation.");
  const [demoNodesResponse, demoGenericNodesResponse, demoOverlayResponse, demoZonesResponse, demoZoneWriteResponse] = await Promise.all([
    fetch(`${baseUrl}/api/hardware/nodes`, { headers: demoHeaders, cache: "no-store" }),
    fetch(`${baseUrl}/api/nodes`, { headers: demoHeaders, cache: "no-store" }),
    fetch(`${baseUrl}/api/hardware/overlay/${encodeURIComponent(nodeId)}`, { headers: demoHeaders }),
    fetch(`${baseUrl}/api/hardware/zones/${encodeURIComponent(nodeId)}`, { headers: demoHeaders }),
    fetch(`${baseUrl}/api/hardware/zones/${encodeURIComponent(nodeId)}`, {
      method: "POST",
      headers: { ...demoHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "Must Be Rejected", zone_type: "restricted", polygon: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1 }, { x: 0.5, y: 0.9 }] }),
    }),
  ]);
  assert.equal(demoNodesResponse.status, 200);
  assert.equal(demoGenericNodesResponse.status, 200);
  assert.equal(demoOverlayResponse.status, 403, "Public demo accounts must not access detailed live overlays.");
  assert.equal(demoZonesResponse.status, 403, "Public demo accounts must not inspect live zone layouts.");
  assert.equal(demoZoneWriteResponse.status, 403, "Public demo accounts must not configure live camera zones.");
  const demoNodes = (await demoNodesResponse.json() as { nodes: Array<Record<string, unknown>> }).nodes;
  const sanitizedTestNode = demoNodes.find((item) => item["node_id"] === nodeId);
  assert(sanitizedTestNode, "The demo node inventory should retain basic node presence.");
  assert.equal(sanitizedTestNode["lat"], null);
  assert.equal(sanitizedTestNode["lng"], null);
  const sanitizedTelemetry = sanitizedTestNode["telemetry"] as Record<string, unknown>;
  assert.deepEqual(sanitizedTelemetry["detections"], []);
  assert.deepEqual(sanitizedTelemetry["tracks"], []);
  assert.deepEqual(sanitizedTelemetry["activeZones"], []);
  const demoGenericNodes = (await demoGenericNodesResponse.json() as { nodes: Array<Record<string, unknown>> }).nodes;
  const sanitizedGenericNode = demoGenericNodes.find((item) => item["node_id"] === nodeId);
  assert(sanitizedGenericNode);
  assert.equal(sanitizedGenericNode["lat"], null);
  assert.equal(sanitizedGenericNode["lng"], null);

  const bindingResponse = await fetch(`${baseUrl}/api/hardware/face-bindings`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      node_id: nodeId,
      face_id: faceId,
      missing_person_id: caseId,
    }),
  });
  assert.equal(bindingResponse.status, 201, "Private staff should be able to bind a device face ID to the active case.");
  const bindingList = await fetch(`${baseUrl}/api/hardware/face-bindings?node_id=${encodeURIComponent(nodeId)}`, {
    headers: staffHeaders,
    cache: "no-store",
  });
  assert.equal(bindingList.status, 200);
  const bindingPayload = await bindingList.json() as { bindings: Array<Record<string, unknown>> };
  assert(bindingPayload.bindings.some((item) => item["face_id"] === faceId && Number(item["missing_person_id"]) === caseId));

  const jpeg = await readFile(new URL("../src/assets/crowd-cv.jpg", import.meta.url));
  assert(jpeg.length < 200 * 1024, "The repository JPEG must fit the raw relay size limit.");
  const httpFrameId = `http-${runId}`;
  const capturedAt = new Date().toISOString();
  streamSocket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/stream`, { headers: staffHeaders });
  await once(streamSocket, "open");
  const subscribedPromise = waitForSocketJson(streamSocket, (message) => message["type"] === "subscribed");
  const liveFramePromise = waitForSocketFrame(streamSocket);
  const processedOverlayPromise = waitForSocketJson(streamSocket, (message) => {
    if (message["type"] !== "overlay") return false;
    const telemetry = message["telemetry"] as Record<string, unknown> | undefined;
    return Number(telemetry?.["framesProcessed"]) > 0;
  });
  streamSocket.send(JSON.stringify({
    type: "subscribe",
    nodeId,
    overlay: { confidence: 0.4, iou: 0.45, classFilter: "all" },
  }));
  const subscribed = await subscribedPromise;
  assert.equal(subscribed.message["nodeId"], nodeId);
  assert.equal(subscribed.message["overlayAvailable"], true);

  const ingestStartedAt = performance.now();
  const frame = await fetch(`${baseUrl}/api/hardware/frame?nodeId=${encodeURIComponent(nodeId)}`, {
    method: "POST",
    headers: {
      "content-type": "image/jpeg",
      "x-api-key": hardwareKey,
      "x-frame-id": httpFrameId,
      "x-captured-at": capturedAt,
    },
    body: jpeg,
  });
  const ingestElapsedMs = performance.now() - ingestStartedAt;
  assert.equal(frame.status, 202, "The frame route should accept work asynchronously.");
  const acceptedHttpFrame = await frame.json() as { frame_id: string; captured_at: string | null };
  assert.equal(acceptedHttpFrame.frame_id, httpFrameId);
  assert.equal(acceptedHttpFrame.captured_at, capturedAt);
  const relayedFrame = await liveFramePromise;
  assert.equal(relayedFrame.metadata["nodeId"], nodeId);
  assert.equal(relayedFrame.metadata["frameId"], httpFrameId);
  assert.equal(relayedFrame.metadata["capturedAt"], capturedAt);
  assert.equal(relayedFrame.metadata["contentType"], "image/jpeg");
  assert.equal(relayedFrame.jpeg.length, jpeg.length);
  assert(relayedFrame.jpeg.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])));
  assert(ingestElapsedMs < relayedFrame.elapsedMs, "The JPEG endpoint should return before the background inference overlay.");
  const processedOverlay = await processedOverlayPromise;
  const wsTelemetry = processedOverlay.message["telemetry"] as Record<string, unknown>;
  assert(Number(wsTelemetry["inferenceMs"]) > 0, "The WebSocket should publish completed inference telemetry.");
  assert.equal(wsTelemetry["overlayFrameId"], httpFrameId, "Inference telemetry must identify the source frame.");
  assert.equal(wsTelemetry["overlayFrameCapturedAt"], capturedAt);
  const inferenceMs = Number(wsTelemetry["inferenceMs"]);
  const burstTelemetryBefore = getYoloTelemetry(nodeId);
  const burstStartedAt = performance.now();
  const burstResponses = await Promise.all(Array.from({ length: 10 }, () =>
    fetch(`${baseUrl}/api/hardware/frame?nodeId=${encodeURIComponent(nodeId)}`, {
      method: "POST",
      headers: { "content-type": "image/jpeg", "x-api-key": hardwareKey },
      body: jpeg,
    }),
  ));
  assert(burstResponses.every((response) => response.status === 202), "Every burst frame should relay without waiting on inference.");
  const burstElapsedMs = performance.now() - burstStartedAt;
  const burstDeadline = Date.now() + 2_500;
  let burstTelemetryAfter = getYoloTelemetry(nodeId);
  while (
    Date.now() < burstDeadline
    && Number(burstTelemetryAfter["framesProcessed"]) < Number(burstTelemetryBefore["framesProcessed"]) + 2
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    burstTelemetryAfter = getYoloTelemetry(nodeId);
  }
  const processedDuringBurst = Number(burstTelemetryAfter["framesProcessed"]) - Number(burstTelemetryBefore["framesProcessed"]);
  assert(Number(burstTelemetryAfter["framesSkipped"]) > Number(burstTelemetryBefore["framesSkipped"]));
  assert(processedDuringBurst <= Math.floor((burstElapsedMs + 2500) / 200) + 1, "A node must not begin inference faster than 5 FPS.");

  deviceSocket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/device?nodeId=${encodeURIComponent(nodeId)}`, {
    headers: { "x-api-key": hardwareKey },
  });
  const deviceConnectedPromise = waitForSocketJson(deviceSocket, (message) => message["type"] === "connected");
  await once(deviceSocket, "open");
  const deviceMetadataReadyPromise = waitForSocketJson(deviceSocket, (message) => message["type"] === "metadata-ready");
  const deviceAcceptedPromise = waitForSocketJson(deviceSocket, (message) => message["type"] === "accepted");
  const deviceViewerFramePromise = waitForSocketFrame(streamSocket);
  const deviceFrameId = `device-${runId}`;
  const deviceCapturedAt = new Date().toISOString();
  const deviceOverlayPromise = waitForSocketJson(streamSocket, (message) => {
    if (message["type"] !== "overlay") return false;
    const telemetry = message["telemetry"] as Record<string, unknown> | undefined;
    return telemetry?.["overlayFrameId"] === deviceFrameId;
  }, 15_000);
  const rejectedStatus = await requestRejectedWebSocketStatus(address.port, nodeId);
  assert.equal(rejectedStatus, 401, "The device WebSocket handshake must reject invalid hardware keys.");
  const deviceConnected = await deviceConnectedPromise;
  assert.equal(deviceConnected.message["nodeId"], nodeId);
  const invalidJpegResponse = waitForSocketJson(deviceSocket, (message) => message["type"] === "error");
  deviceSocket.send(Buffer.from("not-a-jpeg"));
  const invalidWsJpeg = await invalidJpegResponse;
  assert.equal(invalidWsJpeg.message["type"], "error", "Non-JPEG device messages must be rejected without closing the stream.");
  deviceSocket.send(JSON.stringify({ type: "frame", frameId: deviceFrameId, capturedAt: deviceCapturedAt }));
  await deviceMetadataReadyPromise;
  deviceSocket.send(jpeg);
  const deviceAccepted = await deviceAcceptedPromise;
  assert.equal(deviceAccepted.message["frameId"], deviceFrameId);
  assert.equal(deviceAccepted.message["nodeId"], nodeId);
  assert.equal(deviceAccepted.message["deviceToServerLatencyMs"] === null, false);
  const deviceViewerFrame = await deviceViewerFramePromise;
  assert.equal(deviceViewerFrame.metadata["frameId"], deviceFrameId);
  assert.equal(deviceViewerFrame.jpeg.length, jpeg.length);
  const deviceOverlay = await deviceOverlayPromise;
  const deviceTelemetry = deviceOverlay.message["telemetry"] as Record<string, unknown>;
  assert.equal(deviceTelemetry["overlayFrameId"], deviceFrameId);
  assert.equal(deviceTelemetry["overlayFrameCapturedAt"], deviceCapturedAt);

  await closeTestSocket(deviceSocket);
  deviceSocket = undefined;
  await closeTestSocket(streamSocket);
  streamSocket = undefined;

  demoStreamSocket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/stream`, { headers: demoHeaders });
  await once(demoStreamSocket, "open");
  const demoSubscribedPromise = waitForSocketJson(demoStreamSocket, (message) => message["type"] === "subscribed");
  const demoFramePromise = waitForSocketFrame(demoStreamSocket);
  demoStreamSocket.send(JSON.stringify({ type: "subscribe", nodeId }));
  const demoSubscribed = await demoSubscribedPromise;
  assert.equal(demoSubscribed.message["overlayAvailable"], false, "Public demo sessions must not receive private AI overlays.");
  const demoStreamFrame = await demoFramePromise;
  assert.equal(demoStreamFrame.metadata["nodeId"], nodeId, "Public demo viewers should still receive the intentionally public JPEG feed.");
  await closeTestSocket(demoStreamSocket);
  demoStreamSocket = undefined;

  const unsupportedFrame = await fetch(`${baseUrl}/api/hardware/frame`, {
    method: "POST",
    headers: { "content-type": "text/plain", "x-api-key": hardwareKey },
    body: "not a JPEG",
  });
  assert.equal(unsupportedFrame.status, 415, "Non-JPEG frame uploads should receive an explicit 4xx response.");
  const invalidJpeg = await fetch(`${baseUrl}/api/hardware/frame`, {
    method: "POST",
    headers: { "content-type": "image/jpeg", "x-api-key": hardwareKey },
    body: Buffer.from("not a JPEG"),
  });
  assert.equal(invalidJpeg.status, 400, "Malformed JPEG frame uploads should receive an explicit 4xx response.");
  const oversizedJpeg = Buffer.alloc(200 * 1024 + 1);
  oversizedJpeg.set([0xff, 0xd8, 0xff]);
  const oversizedFrame = await fetch(`${baseUrl}/api/hardware/frame`, {
    method: "POST",
    headers: { "content-type": "image/jpeg", "x-api-key": hardwareKey },
    body: oversizedJpeg,
  });
  assert.equal(oversizedFrame.status, 413, "Raw frames larger than 200 KB should be rejected before processing.");

  const latestFrame = await fetch(`${baseUrl}/api/hardware/latest-frame?nodeId=${encodeURIComponent(nodeId)}`);
  assert.equal(latestFrame.status, 200, "The latest-frame endpoint should return the accepted JPEG.");
  assert.match(latestFrame.headers.get("content-type") ?? "", /image\/jpeg/i);
  assert.equal(Number(latestFrame.headers.get("content-length")), jpeg.length);

  const deadline = Date.now() + 30_000;
  let queuedAlert: Record<string, unknown> | undefined;
  let overlay: Record<string, unknown> | undefined;
  let nodeTelemetry: Record<string, unknown> | undefined;
  let storedDetection: Record<string, unknown> | undefined;
  let zoneAlert: Record<string, unknown> | undefined;
  let persistedTrackState: Record<string, unknown> | undefined;
  let persistedHealth: Record<string, unknown> | undefined;
  let liveNodeRecord: Record<string, unknown> | undefined;

  while (Date.now() < deadline) {
    const [overlayResponse, queueResponse, nodesResponse] = await Promise.all([
      fetch(`${baseUrl}/api/hardware/overlay/${encodeURIComponent(nodeId)}`, {
        headers: staffHeaders,
        cache: "no-store",
      }),
      fetch(`${baseUrl}/api/hardware/detections`, {
        headers: staffHeaders,
        cache: "no-store",
      }),
      fetch(`${baseUrl}/api/hardware/nodes`, {
        headers: staffHeaders,
        cache: "no-store",
      }),
    ]);
    assert.equal(overlayResponse.status, 200, "Authenticated overlay telemetry should be available.");
    assert.equal(queueResponse.status, 200, "The staff Human Review queue should be available.");
    assert.equal(nodesResponse.status, 200, "Authenticated node telemetry should be available.");
    const overlayPayload = await overlayResponse.json() as { telemetry: Record<string, unknown> };
    overlay = overlayPayload.telemetry;
    const queuePayload = await queueResponse.json() as { detections: Array<Record<string, unknown>> };
    queuedAlert = queuePayload.detections.find((item) => item["node_id"] === nodeId);
    const nodesPayload = await nodesResponse.json() as { nodes: Array<Record<string, unknown>> };
    const testNode = nodesPayload.nodes.find((item) => item["node_id"] === nodeId);
    liveNodeRecord = testNode;
    nodeTelemetry = testNode?.["telemetry"] as Record<string, unknown> | undefined;
    if (queuedAlert) {
      const result = await pool.query<Record<string, unknown>>(
        `SELECT id, detection_source, track_id, missing_person_id, snapshot_url, verification_status
         FROM detections WHERE id = $1 AND node_id = $2`,
        [queuedAlert["id"], nodeId],
      );
      storedDetection = result.rows[0];
    }
    const [tracks, health] = await Promise.all([
      pool.query<Record<string, unknown>>(
        "SELECT node_id, next_track_number, tracks FROM vision_track_states WHERE node_id = $1",
        [nodeId],
      ),
      pool.query<Record<string, unknown>>(
        "SELECT frames_received, frames_processed, average_inference_ms FROM hardware_node_health WHERE node_id = $1",
        [nodeId],
      ),
    ]);
    persistedTrackState = tracks.rows[0];
    persistedHealth = health.rows[0];

    const detections = overlay["detections"] as Array<Record<string, unknown>> | undefined;
    const hasValidTrack = detections?.some((item) => /^#TRK-\d{2,8}$/.test(String(item["trackId"])));
    if (
      queuedAlert
      && storedDetection
      && persistedTrackState
      && persistedHealth
      && Number(persistedHealth["frames_processed"]) >= 1
      && hasValidTrack
    ) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  assert(overlay, "No overlay telemetry was returned.");
  assert(queuedAlert, "No high-confidence person candidate reached Human Review.");
  assert(storedDetection, "The candidate was not persisted in PostgreSQL.");
  assert.equal(storedDetection["detection_source"], "yolo_person");
  assert.equal(storedDetection["verification_status"], "pending_review");
  assert.equal(storedDetection["missing_person_id"], null, "YOLO person detections must not be linked to a case automatically.");
  assert.match(String(storedDetection["track_id"]), /^#TRK-\d{2,8}$/);
  assert.match(String(storedDetection["snapshot_url"]), /^data:image\/jpeg;base64,/);
  const unlinkedReview = await fetch(`${baseUrl}/api/detections/${storedDetection["id"]}/review`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ decision: "confirmed" }),
  });
  assert.equal(unlinkedReview.status, 400, "An unlinked YOLO candidate must not be confirmed without a case selection.");
  const linkedReview = await fetch(`${baseUrl}/api/detections/${storedDetection["id"]}/review`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ decision: "confirmed", missing_person_id: caseId }),
  });
  assert.equal(linkedReview.status, 200, "A reviewer should be able to link an active case after reviewing the candidate.");
  const linkedReviewPayload = await linkedReview.json() as { detection: Record<string, unknown> };
  assert.equal(linkedReviewPayload.detection["missing_person_id"], caseId);
  assert(persistedTrackState, "The per-node tracker snapshot was not persisted.");
  assert(persistedHealth, "The node health row was not persisted.");
  assert(Number(persistedHealth["frames_received"]) >= 1);
  assert(Number(persistedHealth["frames_processed"]) >= 1);
  assert(Number(persistedHealth["average_inference_ms"]) > 0);
  assert(Array.isArray(overlay["detections"]) && overlay["detections"].length > 0);
  assert(Array.isArray(overlay["tracks"]) && overlay["tracks"].length > 0);
  assert(typeof overlay["inferenceMs"] === "number");
  assert(typeof overlay["streamFps"] === "number");
  assert(typeof overlay["objectCounts"] === "object");
  assert(nodeTelemetry, "The node inventory did not include the test node telemetry.");
  assert.equal(liveNodeRecord?.["online"], true, "A recent frame should mark its hardware node online.");
  assert(liveNodeRecord?.["lastSeen"], "Online node telemetry should include its last-seen timestamp.");
  assert(typeof nodeTelemetry["inferenceMs"] === "number");
  assert(typeof nodeTelemetry["streamFps"] === "number");
  assert(typeof nodeTelemetry["sceneBrightness"] === "number");
  assert(typeof nodeTelemetry["objectCounts"] === "object");
  assert(Array.isArray(nodeTelemetry["activeZones"]));

  const personDetection = (overlay["detections"] as Array<Record<string, unknown>>).find((item) => {
    if (item["classId"] !== 0 || Number(item["confidence"]) < 0.7) return false;
    const box = item["bbox"] as number[] | undefined;
    return Boolean(box && box.length === 4);
  });
  assert(personDetection, "The sample frame did not produce a high-confidence person track for the zone test.");
  const [boxX, boxY, boxWidth, boxHeight] = personDetection["bbox"] as [number, number, number, number];
  const centerX = boxX + boxWidth / 2;
  const centerY = boxY + boxHeight / 2;
  const zoneName = "Temporary E2E tripwire";
  const zone = await fetch(`${baseUrl}/api/hardware/zones/${encodeURIComponent(nodeId)}`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      name: zoneName,
      zone_type: "tripwire",
      polygon: [
        { x: Math.max(0, centerX - 0.04), y: Math.max(0, centerY - 0.04) },
        { x: Math.min(1, centerX + 0.04), y: Math.max(0, centerY - 0.04) },
        { x: Math.min(1, centerX + 0.04), y: Math.min(1, centerY + 0.04) },
        { x: Math.max(0, centerX - 0.04), y: Math.min(1, centerY + 0.04) },
      ],
      enabled: true,
    }),
  });
  assert.equal(zone.status, 201, "The temporary tripwire zone should be saved.");
  const zoneFrame = await fetch(`${baseUrl}/api/hardware/frame`, {
    method: "POST",
    headers: {
      "content-type": "image/jpeg",
      "x-api-key": hardwareKey,
      "x-node-id": nodeId,
    },
    body: jpeg,
  });
  assert.equal(zoneFrame.status, 202, "The frame crossing the test tripwire should be accepted.");
  const zoneDeadline = Date.now() + 30_000;
  while (Date.now() < zoneDeadline) {
    const response = await fetch(`${baseUrl}/api/hardware/detections`, {
      headers: staffHeaders,
      cache: "no-store",
    });
    const payload = await response.json() as { detections: Array<Record<string, unknown>> };
    zoneAlert = payload.detections.find((item) =>
      item["node_id"] === nodeId
      && item["detection_source"] === "zone_alert"
      && item["zone_name"] === zoneName
      && item["alert_reason"] === "zone_entry",
    );
    if (zoneAlert) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert(zoneAlert, "The restricted-zone entry did not appear in Human Review.");

  const priorProcessedAt = overlay["processedAt"];
  const sharp = (await import("sharp")).default;
  const lowLightJpeg = await sharp(jpeg).modulate({ brightness: 0.12 }).jpeg({ quality: 80 }).toBuffer();
  const lowLightFrame = await fetch(`${baseUrl}/api/hardware/frame`, {
    method: "POST",
    headers: {
      "content-type": "image/jpeg",
      "x-api-key": hardwareKey,
      "x-node-id": nodeId,
    },
    body: lowLightJpeg,
  });
  assert.equal(lowLightFrame.status, 202, "A low-light frame should be accepted asynchronously.");
  let lowLightTelemetry = false;
  const lowLightDeadline = Date.now() + 30_000;
  while (Date.now() < lowLightDeadline) {
    const response = await fetch(`${baseUrl}/api/hardware/overlay/${encodeURIComponent(nodeId)}`, {
      headers: staffHeaders,
      cache: "no-store",
    });
    const payload = await response.json() as { telemetry: Record<string, unknown> };
    const telemetry = payload.telemetry;
    if (telemetry["processedAt"] !== priorProcessedAt && telemetry["lowLightEnhanced"] === true) {
      lowLightTelemetry = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(lowLightTelemetry, "A dark frame did not report contrast/brightness preprocessing.");

  const metricsBeforeReview = await fetch(`${baseUrl}/api/dashboard/metrics`, {
    headers: staffHeaders,
    cache: "no-store",
  });
  assert.equal(metricsBeforeReview.status, 200);
  const beforeMetrics = (await metricsBeforeReview.json() as { metrics: Record<string, unknown> }).metrics;
  const faceDetectionResponse = await fetch(`${baseUrl}/api/hardware/detections`, {
    method: "POST",
    headers: {
      ...staffHeaders,
      "content-type": "application/json",
      "x-api-key": hardwareKey,
    },
    body: JSON.stringify({
      node_id: nodeId,
      face_id: faceId,
      confidence: 0.91,
      lat,
      lng,
      bounding_box: [0.12, 0.1, 0.35, 0.7],
    }),
  });
  assert.equal(
    faceDetectionResponse.status,
    201,
    `A bound hardware face ID should create a potential review alert: ${await faceDetectionResponse.clone().text()}`,
  );
  const faceDetection = (await faceDetectionResponse.json() as { detection: Record<string, unknown> }).detection;
  assert.equal(faceDetection["missing_person_id"], caseId);
  assert.equal(faceDetection["source_face_id"], faceId);
  assert.deepEqual(faceDetection["bounding_box"], [0.12, 0.1, 0.35, 0.7]);
  assert.match(String(faceDetection["snapshot_url"]), /^data:image\/jpeg;base64,/);
  assert.equal(faceDetection["verification_status"], "pending_review");

  const reviewResponse = await fetch(`${baseUrl}/api/detections/${faceDetection["id"]}/review`, {
    method: "POST",
    headers: { ...staffHeaders, "content-type": "application/json" },
    body: JSON.stringify({ decision: "confirmed" }),
  });
  assert.equal(reviewResponse.status, 200, "An operator should be able to confirm the face-ID candidate.");
  const reviewPayload = await reviewResponse.json() as {
    detection: Record<string, unknown>;
    case: Record<string, unknown> | null;
  };
  assert.equal(reviewPayload.detection["verification_status"], "confirmed");
  assert.equal(reviewPayload.case?.["status"], "active", "A sighting must not incorrectly mark the person found.");
  assert.equal(reviewPayload.case?.["sighting_status"], "sighted");
  assert.equal(reviewPayload.case?.["last_seen_location"], "Temporary E2E node");
  assert(reviewPayload.case?.["last_seen_at"]);
  assert.equal(reviewPayload.case?.["initial_last_seen_location"], "E2E test coordinate");

  const [caseResponse, refreshedQueue, metricsAfterReview, auditResponse] = await Promise.all([
    fetch(`${baseUrl}/api/cases`, { headers: staffHeaders, cache: "no-store" }),
    fetch(`${baseUrl}/api/hardware/detections`, { headers: staffHeaders, cache: "no-store" }),
    fetch(`${baseUrl}/api/dashboard/metrics`, { headers: staffHeaders, cache: "no-store" }),
    fetch(`${baseUrl}/api/audit-logs`, { headers: staffHeaders, cache: "no-store" }),
  ]);
  assert.equal(caseResponse.status, 200);
  assert.equal(refreshedQueue.status, 200);
  assert.equal(metricsAfterReview.status, 200);
  assert.equal(auditResponse.status, 200);
  const casePayload = await caseResponse.json() as { cases: Array<Record<string, unknown>> };
  const refreshedCase = casePayload.cases.find((item) => Number(item["id"]) === caseId);
  assert.equal(refreshedCase?.["sighting_status"], "sighted");
  assert.equal(refreshedCase?.["initial_last_seen_location"], "E2E test coordinate");
  const queuePayload = await refreshedQueue.json() as { detections: Array<Record<string, unknown>> };
  const reviewedDetection = queuePayload.detections.find((item) => Number(item["id"]) === Number(faceDetection["id"]));
  assert.equal(reviewedDetection?.["review_action"], "detection.confirmed");
  assert.equal(reviewedDetection?.["reviewed_by"], "VisionBox E2E Test");
  const afterMetrics = (await metricsAfterReview.json() as { metrics: Record<string, unknown> }).metrics;
  assert.equal(afterMetrics["confirmed_detections"], Number(beforeMetrics["confirmed_detections"]) + 1);
  const databaseKpis = await pool.query<{ pending_reviews: number; confirmed_sightings: number }>(
    `SELECT COUNT(*) FILTER (WHERE verification_status = 'pending_review')::int AS pending_reviews,
            COUNT(*) FILTER (WHERE verification_status = 'confirmed')::int AS confirmed_sightings
     FROM detections`,
  );
  assert.equal(afterMetrics["pending_reviews"], databaseKpis.rows[0]!.pending_reviews);
  assert.equal(afterMetrics["confirmed_detections"], databaseKpis.rows[0]!.confirmed_sightings);
  const auditPayload = await auditResponse.json() as { logs: Array<Record<string, unknown>> };
  assert(auditPayload.logs.some((item) => item["entity_id"] === String(faceDetection["id"]) && item["action"] === "detection.confirmed"));
  const caseSightings = await pool.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM detections
     WHERE missing_person_id = $1 AND verification_status = 'confirmed' AND node_id = $2`,
    [caseId, nodeId],
  );
  assert(caseSightings.rows[0]!.count >= 1, "The confirmed camera waypoint should remain persisted for the cross-camera timeline.");

  // Detection/zone callbacks and throttled tracker checkpoints intentionally run outside the
  // inference lock. Let their database work settle before closing this self-test's temporary pool.
  await new Promise((resolve) => setTimeout(resolve, 6_000));

  console.log(JSON.stringify({
    result: "passed",
    frameAccepted: frame.status,
    websocketFrame: "passed",
    websocketOverlay: "passed",
    deviceWebsocketIngest: "passed",
    deviceApiKeyRejection: "passed",
    deviceNonJpegRejection: "passed",
    publicWebsocketFeed: "passed",
    postBeforeInference: true,
    inferenceMs,
    burstFramesAccepted: burstResponses.length,
    burstProcessedFrames: processedDuringBurst,
    burstElapsedMs: Math.round(burstElapsedMs),
    latestFrame: latestFrame.status,
    overlay: 200,
    nodes: 200,
    humanReviewQueue: 200,
    demoPrivacyControls: "passed",
    detections: (overlay["detections"] as unknown[]).length,
    trackId: storedDetection["track_id"],
    alertPersisted: true,
    zoneAlertPersisted: true,
    trackStatePersisted: true,
    healthPersisted: true,
    lowLightEnhancement: true,
    faceIdBinding: true,
    humanReviewCaseUpdate: true,
    auditLog: true,
    kpiRefresh: true,
  }));
} finally {
  if (deviceSocket && deviceSocket.readyState !== WebSocket.CLOSED) {
    await closeTestSocket(deviceSocket);
  }
  if (demoStreamSocket && demoStreamSocket.readyState !== WebSocket.CLOSED) {
    await closeTestSocket(demoStreamSocket);
  }
  if (streamSocket && streamSocket.readyState !== WebSocket.CLOSED) {
    await closeTestSocket(streamSocket);
  }
  if (streamHub) await streamHub.close();
  if (server) {
    await new Promise<void>((resolve, reject) => {
      try {
        server!.close((error) => {
          if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
          else resolve();
        });
        server!.closeAllConnections();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") resolve();
        else reject(error);
      }
    });
  }
  if (nodeId && userId) {
    await pool.query("DELETE FROM audit_logs WHERE node_id = $1 OR actor_user_id = $2", [nodeId, userId]);
  }
  if (nodeId) await pool.query("DELETE FROM hardware_nodes WHERE node_id = $1", [nodeId]);
  if (caseId) await pool.query("DELETE FROM missing_persons WHERE id = $1", [caseId]);
  if (userId) await pool.query("DELETE FROM users WHERE id = $1", [userId]);
  await closePool();
}
