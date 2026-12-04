import { strict as assert } from "node:assert";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { WebSocket } from "ws";

if (!process.env["DATABASE_URL"]) {
  throw new Error("Connect the development PostgreSQL database before running this benchmark.");
}
if (process.env["NODE_ENV"] === "production") {
  throw new Error("This benchmark creates temporary hardware telemetry and must never run against production.");
}

const runId = `${process.pid}-${Date.now()}`;
const nodeId = `VisionBox-Bench-${runId}`;
const hardwareKey = `visionbox-bench-key-${runId}`;
process.env["NODE_ENV"] = "test";
process.env["HARDWARE_API_KEY"] = hardwareKey;
process.env["SESSION_SECRET"] = `visionbox-bench-session-secret-${runId}-not-for-use`;

const [{ app, attachHardwareWebSocket }, { pool, closePool }, { initializeYoloModel, getYoloTelemetry }] = await Promise.all([
  import("../server/index"),
  import("../server/db"),
  import("../server/yolo"),
]);

type JsonMessage = Record<string, unknown>;
type ViewerFrame = { frameId: string; receivedAt: number; capturedAt: string | null };

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(values: number[], percentileValue: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((percentileValue / 100) * sorted.length))]!.toFixed(1));
}

function eventLoopStats(histogram: ReturnType<typeof monitorEventLoopDelay>) {
  const toMs = (nanoseconds: number) => Number((nanoseconds / 1_000_000).toFixed(2));
  return {
    meanMs: toMs(histogram.mean),
    p95Ms: toMs(histogram.percentile(95)),
    maxMs: toMs(histogram.max),
  };
}

function waitForJson(
  socket: WebSocket,
  predicate: (message: JsonMessage) => boolean,
  timeoutMs = 5_000,
): Promise<JsonMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error("Timed out waiting for benchmark WebSocket acknowledgement."));
    }, timeoutMs);
    const onMessage = (data: Buffer, isBinary: boolean) => {
      if (isBinary) return;
      let message: JsonMessage;
      try {
        const parsed: unknown = JSON.parse(data.toString());
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
        message = parsed as JsonMessage;
      } catch {
        return;
      }
      if (!predicate(message)) return;
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(message);
    };
    socket.on("message", onMessage);
  });
}

let server: Server | undefined;
let streamHub: { close(): Promise<void> } | undefined;
let deviceSocket: WebSocket | undefined;
let viewerSocket: WebSocket | undefined;
let jpeg: Buffer | undefined;

try {
  await initializeYoloModel();
  const source = await readFile(new URL("../src/assets/crowd-cv.jpg", import.meta.url));
  const sharp = (await import("sharp")).default;
  jpeg = await sharp(source).resize(640, 480, { fit: "cover" }).jpeg({ quality: 72 }).toBuffer();
  assert(jpeg.length <= 200 * 1024, "Benchmark JPEG must be within the device upload limit.");

  server = createServer(app);
  streamHub = attachHardwareWebSocket(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string", "Benchmark HTTP server did not bind a port.");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const websocketBaseUrl = `ws://127.0.0.1:${address.port}`;

  viewerSocket = new WebSocket(`${websocketBaseUrl}/ws/stream`);
  await once(viewerSocket, "open");
  const viewerFrames: ViewerFrame[] = [];
  let pendingFrameMetadata: JsonMessage | null = null;
  viewerSocket.on("message", (data, isBinary) => {
    if (!isBinary) {
      try {
        const message = JSON.parse(data.toString()) as JsonMessage;
        if (message["type"] === "frame") pendingFrameMetadata = message;
      } catch {
        pendingFrameMetadata = null;
      }
      return;
    }
    if (!pendingFrameMetadata) return;
    const metadata = pendingFrameMetadata;
    pendingFrameMetadata = null;
    viewerFrames.push({
      frameId: String(metadata["frameId"] ?? ""),
      receivedAt: Date.now(),
      capturedAt: typeof metadata["capturedAt"] === "string" ? metadata["capturedAt"] : null,
    });
  });
  const subscription = waitForJson(viewerSocket, (message) => message["type"] === "subscribed");
  viewerSocket.send(JSON.stringify({ type: "subscribe", nodeId }));
  await subscription;

  const idleHistogram = monitorEventLoopDelay({ resolution: 10 });
  idleHistogram.enable();
  await delay(1_000);
  idleHistogram.disable();
  const idleEventLoopLag = eventLoopStats(idleHistogram);

  const busyHistogram = monitorEventLoopDelay({ resolution: 10 });
  busyHistogram.enable();
  const summarizeTransport = (
    sent: number,
    elapsedMs: number,
    viewerStartIndex: number,
    acknowledgementLatencyMs: number[],
    serverReceivedTimes: number[],
    viewerLatencyMs: number[],
    telemetryBefore: Record<string, unknown>,
  ) => {
    const received = viewerFrames.slice(viewerStartIndex);
    const telemetryAfter = getYoloTelemetry(nodeId);
    return {
      sentFrames: sent,
      elapsedMs: Math.round(elapsedMs),
      sourceFps: Number((sent / (elapsedMs / 1000)).toFixed(1)),
      serverReceivedFps: serverReceivedTimes.length > 1
        ? Number(((serverReceivedTimes.length - 1) * 1000 / (serverReceivedTimes.at(-1)! - serverReceivedTimes[0]!)).toFixed(1))
        : null,
      serverToViewerFps: Number((received.length / (elapsedMs / 1000)).toFixed(1)),
      viewerFramesReceived: received.length,
      droppedForViewer: Math.max(0, sent - received.length),
      acceptedLatencyMs: {
        median: percentile(acknowledgementLatencyMs, 50),
        p95: percentile(acknowledgementLatencyMs, 95),
      },
      endToEndLatencyEstimateMs: {
        median: percentile(viewerLatencyMs, 50),
        p95: percentile(viewerLatencyMs, 95),
        note: "Synthetic device/server share a clock; a real ESP32 needs NTP for this estimate.",
      },
      inferenceFramesProcessed: Number(telemetryAfter["framesProcessed"]) - Number(telemetryBefore["framesProcessed"]),
      inferenceFramesSkipped: Number(telemetryAfter["framesSkipped"]) - Number(telemetryBefore["framesSkipped"]),
      inferenceMs: telemetryAfter["inferenceMs"],
      adaptiveInferenceFps: telemetryAfter["inferenceFpsLimit"],
    };
  };

  deviceSocket = new WebSocket(`${websocketBaseUrl}/ws/device?nodeId=${encodeURIComponent(nodeId)}`, {
    headers: { "x-api-key": hardwareKey },
  });
  const deviceConnectedPromise = waitForJson(deviceSocket, (message) => message["type"] === "connected");
  await once(deviceSocket, "open");
  await deviceConnectedPromise;

  const runDeviceWebSocket = async (frameCount: number) => {
    const viewerStartIndex = viewerFrames.length;
    const telemetryBefore = getYoloTelemetry(nodeId);
    const startedAt = performance.now();
    const ackLatencies: number[] = [];
    const serverReceivedTimes: number[] = [];
    const viewerLatencies: number[] = [];
    let sent = 0;
    for (let index = 0; index < frameCount; index += 1) {
      const tick = performance.now();
      const frameId = `ws-${runId}-${index}`;
      const capturedAt = new Date().toISOString();
      const metadataReady = waitForJson(deviceSocket!, (message) => message["type"] === "metadata-ready");
      deviceSocket!.send(JSON.stringify({ type: "frame", frameId, capturedAt }));
      await metadataReady;
      const accepted = waitForJson(deviceSocket!, (message) => message["type"] === "accepted" && message["frameId"] === frameId);
      deviceSocket!.send(jpeg!);
      const acknowledgement = await accepted;
      sent += 1;
      if (typeof acknowledgement["deviceToServerLatencyMs"] === "number") {
        ackLatencies.push(acknowledgement["deviceToServerLatencyMs"]);
      }
      const serverReceivedAt = Date.parse(String(acknowledgement["receivedAt"] ?? ""));
      if (Number.isFinite(serverReceivedAt)) serverReceivedTimes.push(serverReceivedAt);
      const remaining = 100 - (performance.now() - tick);
      if (remaining > 0 && index < frameCount - 1) await delay(remaining);
    }
    const elapsedMs = performance.now() - startedAt;
    await delay(500);
    const received = viewerFrames.slice(viewerStartIndex);
    for (const frame of received) {
      if (!frame.capturedAt) continue;
      const latency = frame.receivedAt - Date.parse(frame.capturedAt);
      if (latency >= 0) viewerLatencies.push(latency);
    }
    return summarizeTransport(sent, elapsedMs, viewerStartIndex, ackLatencies, serverReceivedTimes, viewerLatencies, telemetryBefore);
  };

  const wsResults = await runDeviceWebSocket(30);

  const runHttpPost = async (frameCount: number) => {
    const viewerStartIndex = viewerFrames.length;
    const telemetryBefore = getYoloTelemetry(nodeId);
    const startedAt = performance.now();
    const ackLatencies: number[] = [];
    const serverReceivedTimes: number[] = [];
    const viewerLatencies: number[] = [];
    let sent = 0;
    for (let index = 0; index < frameCount; index += 1) {
      const tick = performance.now();
      const frameId = `http-${runId}-${index}`;
      const capturedAt = new Date().toISOString();
      const response = await fetch(`${baseUrl}/api/hardware/frame?nodeId=${encodeURIComponent(nodeId)}`, {
        method: "POST",
        headers: {
          "content-type": "image/jpeg",
          "x-api-key": hardwareKey,
          "x-frame-id": frameId,
          "x-captured-at": capturedAt,
        },
        body: jpeg,
      });
      if (response.status !== 202) throw new Error(`POST frame benchmark returned HTTP ${response.status}.`);
      const accepted = await response.json() as { received_at: string };
      const serverReceivedAt = Date.parse(accepted.received_at);
      serverReceivedTimes.push(serverReceivedAt);
      const latency = serverReceivedAt - Date.parse(capturedAt);
      if (latency >= 0) ackLatencies.push(latency);
      sent += 1;
      const remaining = 100 - (performance.now() - tick);
      if (remaining > 0 && index < frameCount - 1) await delay(remaining);
    }
    const elapsedMs = performance.now() - startedAt;
    await delay(500);
    const received = viewerFrames.slice(viewerStartIndex);
    for (const frame of received) {
      if (!frame.capturedAt) continue;
      const latency = frame.receivedAt - Date.parse(frame.capturedAt);
      if (latency >= 0) viewerLatencies.push(latency);
    }
    return summarizeTransport(sent, elapsedMs, viewerStartIndex, ackLatencies, serverReceivedTimes, viewerLatencies, telemetryBefore);
  };

  const httpResults = await runHttpPost(30);
  busyHistogram.disable();

  const closeViewer = once(viewerSocket, "close");
  viewerSocket.close(1000, "Benchmark complete");
  await closeViewer;
  const closeDevice = once(deviceSocket, "close");
  deviceSocket.close(1000, "Benchmark complete");
  await closeDevice;
  deviceSocket = undefined;
  viewerSocket = undefined;

  console.log(JSON.stringify({
    result: "passed",
    frame: { width: 640, height: 480, jpegBytes: jpeg.length, targetRateFps: 10 },
    idleEventLoopLagMs: idleEventLoopLag,
    activeEventLoopLagMs: eventLoopStats(busyHistogram),
    transports: { websocketDevice: wsResults, httpPost: httpResults },
  }));
} finally {
  if (deviceSocket && deviceSocket.readyState !== WebSocket.CLOSED) {
    const closeDevice = once(deviceSocket, "close");
    deviceSocket.close(1001, "Benchmark cleanup");
    await closeDevice;
  }
  if (viewerSocket && viewerSocket.readyState !== WebSocket.CLOSED) {
    const closeViewer = once(viewerSocket, "close");
    viewerSocket.close(1001, "Benchmark cleanup");
    await closeViewer;
  }
  if (streamHub) await streamHub.close();
  if (server) {
    server.close(() => {});
    server.closeAllConnections();
  }
  await delay(6_000);
  await pool.query("DELETE FROM hardware_nodes WHERE node_id = $1", [nodeId]).catch(() => {});
  await closePool();
}
