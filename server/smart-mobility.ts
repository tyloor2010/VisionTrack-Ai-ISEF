import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { performance } from "node:perf_hooks";
import { pool } from "./db";
import { inferYoloFrame, initializeYoloModel, type YoloDetection } from "./yolo";

export const TRAFFIC_SAMPLING_FPS = 2;
export const MAX_TRAFFIC_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_TRAFFIC_VIDEO_SECONDS = 60;
const MAX_SAMPLED_FRAMES = TRAFFIC_SAMPLING_FPS * MAX_TRAFFIC_VIDEO_SECONDS;
const MAX_FRAME_DETECTIONS = 150;
const MAX_POTENTIAL_SAFETY_SIGNALS = 300;
const MAX_SAFETY_SIGNALS_PER_FRAME = 5;
const VEHICLE_CLASS_IDS = new Set([1, 2, 3, 5, 7]);
const INCLUDED_CLASS_IDS = new Set([0, 1, 2, 3, 5, 7, 9]);
const MIME_TYPES = new Set(["video/mp4", "video/quicktime", "video/webm", "video/x-msvideo", "video/avi"]);
const CLASS_PREFIX: Record<number, string> = {
  0: "PERSON",
  1: "BICYCLE",
  2: "CAR",
  3: "MOTORCYCLE",
  5: "BUS",
  7: "TRUCK",
  9: "TRAFFIC-LIGHT",
};
const CLASS_LABEL: Record<number, string> = {
  0: "person",
  1: "bicycle",
  2: "car",
  3: "motorcycle",
  5: "bus",
  7: "truck",
  9: "traffic light",
};

export type TrafficDetection = YoloDetection & { trackId: string };
export type TrafficFrame = { timestampSec: number; detections: TrafficDetection[]; truncatedDetectionCount: number };
export type TrafficSafetySignal = {
  frameIndex: number;
  timestampSec: number;
  personTrackId: string;
  vehicleTrackId: string;
  vehicleClass: string;
  reason: "boxes_overlap_in_image" | "boxes_close_in_image";
};
export type TrafficSignalReview = {
  id: number;
  signalIndex: number;
  decision: "reviewed" | "dismissed";
  note: string;
  reviewerId: number | null;
  reviewerName: string | null;
  reviewedAt: string;
};
export type TrafficReviewAssignee = {
  id: number;
  name: string;
  role: "admin" | "operator";
};
export type TrafficSignalAssignment = {
  id: number;
  analysisId: number;
  signalIndex: number;
  assigneeId: number | null;
  assigneeName: string | null;
  assigneeRole: "admin" | "operator" | null;
  assignedById: number | null;
  assignedByName: string | null;
  assignedAt: string;
};
export type TrafficSignalAssignmentEvent = {
  id: number;
  analysisId: number;
  signalIndex: number;
  action: "assigned" | "unassigned";
  assigneeId: number | null;
  assigneeName: string | null;
  assignedById: number | null;
  assignedByName: string;
  reason: string | null;
  assignedAt: string;
};
export type TrafficMetrics = {
  totalUniqueVehicles: number;
  classCounts: Record<string, number>;
  peakTrafficTimestampSec: number;
  peakVehiclesInFrame: number;
  averageFrameCoveragePct: number;
  congestionLevel: "low" | "moderate" | "heavy";
  congestionMethod: string;
  averageDetectionConfidencePct: number;
  sampledFps: number;
  truncatedDetectionCount: number;
  truncationDisclaimer: string;
  flowTimeline: { bucketStartSec: number; newVehicleTracks: number }[];
  pixelMovementDisclaimer: string;
  potentialSafetySignals: TrafficSafetySignal[];
  safetySignalTruncatedCount: number;
};
export type TrafficAnalysis = {
  id: number;
  sourceName: string;
  sourceMimeType: string;
  videoDurationSec: number;
  samplingFps: number;
  sampledFramesCount: number;
  processingTimeMs: number;
  modelName: "YOLO11n-ONNX";
  metrics: TrafficMetrics;
  frames: TrafficFrame[];
  signalReviews: TrafficSignalReview[];
  signalAssignments: TrafficSignalAssignment[];
  signalAssignmentHistory: TrafficSignalAssignmentEvent[];
  createdAt: string;
};
export type TrafficSignalReviewExportRow = {
  reviewId: number;
  analysisId: number;
  sourceName: string;
  sourceMimeType: string;
  signalNumber: number;
  frameIndex: number | null;
  timestampSec: number | null;
  personTrackId: string | null;
  vehicleTrackId: string | null;
  vehicleClass: string | null;
  decision: "reviewed" | "dismissed";
  note: string;
  reviewerName: string | null;
  reviewedAt: string;
};
export type TrafficProgress = {
  type: "progress";
  stage: "receiving" | "extracting" | "inferencing" | "saving";
  progressPct: number;
  sampledFramesCount: number;
  processedFramesCount: number;
  videoDurationSec?: number;
  processingTimeMs?: number;
};
export type TrafficStreamEvent =
  | TrafficProgress
  | { type: "result"; analysis: TrafficAnalysis }
  | { type: "error"; stage: string; message: string };

type Track = {
  classId: number;
  trackId: string;
  bbox: [number, number, number, number];
  lastSeenSec: number;
};

function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Video analysis was cancelled."));
      return;
    }
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error, result?: { stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(result!);
    };
    const abort = () => {
      child.kill("SIGKILL");
      finish(new Error("Video analysis was cancelled."));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      const operation = args.includes("format=duration")
        ? "video metadata probe"
        : args.includes("stream=codec_type")
          ? "video stream probe"
          : args[0] === "-version"
            ? "dependency check"
            : "frame extraction";
      finish(new Error(`${command} ${operation} exceeded its time limit.`));
    }, timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 1_000_000) {
        child.kill("SIGKILL");
        finish(new Error(`${command} returned too much output.`));
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-12_000);
    });
    child.once("error", (error) => finish(new Error(`${command} is unavailable: ${error.message}`)));
    child.once("close", (code) => {
      if (code === 0) finish(undefined, { stdout, stderr });
      else finish(new Error(`${command} failed${stderr.trim() ? `: ${stderr.trim().slice(-800)}` : "."}`));
    });
  });
}

function intersectionOverUnion(a: TrafficDetection | YoloDetection, b: Track) {
  const [ax, ay, aw, ah] = a.bbox;
  const [bx, by, bw, bh] = b.bbox;
  const overlapWidth = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const overlapHeight = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  const overlap = overlapWidth * overlapHeight;
  return overlap / Math.max(Number.EPSILON, aw * ah + bw * bh - overlap);
}

function centerDistance(a: TrafficDetection | YoloDetection, b: Track) {
  const [ax, ay, aw, ah] = a.bbox;
  const [bx, by, bw, bh] = b.bbox;
  return Math.hypot(ax + aw / 2 - bx - bw / 2, ay + ah / 2 - by - bh / 2);
}

export function buildTrafficTracker() {
  const tracks = new Map<string, Track>();
  const nextByClass = new Map<number, number>();
  return (detections: YoloDetection[], timestampSec: number): TrafficDetection[] => {
    const candidates: { detectionIndex: number; track: Track; cost: number }[] = [];
    detections.forEach((detection, detectionIndex) => {
      for (const track of tracks.values()) {
        if (track.classId !== detection.classId || timestampSec - track.lastSeenSec > 2) continue;
        const overlap = intersectionOverUnion(detection, track);
        const distance = centerDistance(detection, track);
        if (overlap < 0.02 && distance > 0.16) continue;
        candidates.push({ detectionIndex, track, cost: (1 - overlap) * 0.65 + Math.min(1, distance / 0.16) * 0.35 });
      }
    });
    candidates.sort((a, b) => a.cost - b.cost);
    const assignment = new Map<number, Track>();
    const usedTracks = new Set<string>();
    for (const candidate of candidates) {
      if (assignment.has(candidate.detectionIndex) || usedTracks.has(candidate.track.trackId)) continue;
      assignment.set(candidate.detectionIndex, candidate.track);
      usedTracks.add(candidate.track.trackId);
    }

    return detections.map((detection, detectionIndex) => {
      let track = assignment.get(detectionIndex);
      if (!track) {
        const sequence = (nextByClass.get(detection.classId) ?? 0) + 1;
        nextByClass.set(detection.classId, sequence);
        track = {
          classId: detection.classId,
          trackId: `#${CLASS_PREFIX[detection.classId] ?? "OBJECT"}-${String(sequence).padStart(2, "0")}`,
          bbox: detection.bbox,
          lastSeenSec: timestampSec,
        };
        tracks.set(track.trackId, track);
      } else {
        track.bbox = detection.bbox;
        track.lastSeenSec = timestampSec;
      }
      return { ...detection, bbox: [...detection.bbox] as [number, number, number, number], trackId: track.trackId };
    });
  };
}

export function summarizeTrafficFrames(frames: TrafficFrame[], durationSec: number): TrafficMetrics {
  const classTracks = new Map<string, Set<string>>();
  const firstSeen = new Map<string, number>();
  const vehicleTracks = new Set<string>();
  let confidenceTotal = 0;
  let detectionTotal = 0;
  let truncatedDetectionCount = 0;
  let coverageTotal = 0;
  let peakFrame = frames[0] ?? { timestampSec: 0, detections: [] };
  let peakVehicles = -1;

  for (const frame of frames) {
    truncatedDetectionCount += frame.truncatedDetectionCount;
    let frameVehicles = 0;
    let frameCoverage = 0;
    for (const detection of frame.detections) {
      confidenceTotal += detection.confidence;
      detectionTotal += 1;
      if (INCLUDED_CLASS_IDS.has(detection.classId)) {
        const label = CLASS_LABEL[detection.classId] ?? detection.label;
        const ids = classTracks.get(label) ?? new Set<string>();
        ids.add(detection.trackId);
        classTracks.set(label, ids);
        if (!firstSeen.has(detection.trackId)) firstSeen.set(detection.trackId, frame.timestampSec);
      }
      if (VEHICLE_CLASS_IDS.has(detection.classId)) {
        vehicleTracks.add(detection.trackId);
        frameVehicles += 1;
        frameCoverage += detection.bbox[2] * detection.bbox[3] * 100;
      }
    }
    coverageTotal += Math.min(100, frameCoverage);
    if (frameVehicles > peakVehicles) {
      peakVehicles = frameVehicles;
      peakFrame = frame;
    }
  }

  const vehicleLabels = ["car", "truck", "bus", "motorcycle", "bicycle"];
  const classCounts: Record<string, number> = Object.fromEntries(
    [...vehicleLabels, "pedestrian"].map((label) => [
      label,
      classTracks.get(label === "pedestrian" ? "person" : label)?.size ?? 0,
    ]),
  );
  const totalUniqueVehicles = vehicleLabels.reduce((sum, label) => sum + (classCounts[label] ?? 0), 0);
  const averageFrameCoveragePct = frames.length ? coverageTotal / frames.length : 0;
  const congestionLevel = averageFrameCoveragePct < 5 ? "low" : averageFrameCoveragePct < 15 ? "moderate" : "heavy";
  const bucketTotals = new Map<number, number>();
  for (const trackId of vehicleTracks) {
    const firstSeenSec = firstSeen.get(trackId);
    if (firstSeenSec === undefined) continue;
    const bucketStartSec = Math.floor(firstSeenSec / 5) * 5;
    bucketTotals.set(bucketStartSec, (bucketTotals.get(bucketStartSec) ?? 0) + 1);
  }
  const bucketCount = Math.max(1, Math.ceil(durationSec / 5));
  const flowTimeline = Array.from({ length: bucketCount }, (_, index) => {
    const bucketStartSec = index * 5;
    return { bucketStartSec, newVehicleTracks: bucketTotals.get(bucketStartSec) ?? 0 };
  });
  const potentialSafetySignals: TrafficSafetySignal[] = [];
  let safetySignalTruncatedCount = 0;
  for (const [frameIndex, frame] of frames.entries()) {
    let frameSignalCount = 0;
    const people = frame.detections.filter((detection) => detection.classId === 0);
    const vehicles = frame.detections.filter((detection) => VEHICLE_CLASS_IDS.has(detection.classId));
    for (const person of people) {
      for (const vehicle of vehicles) {
        const [px, py, pw, ph] = person.bbox;
        const [vx, vy, vw, vh] = vehicle.bbox;
        const intersectionWidth = Math.max(0, Math.min(px + pw, vx + vw) - Math.max(px, vx));
        const intersectionHeight = Math.max(0, Math.min(py + ph, vy + vh) - Math.max(py, vy));
        const overlapFraction = (intersectionWidth * intersectionHeight) / Math.max(Number.EPSILON, Math.min(pw * ph, vw * vh));
        const horizontalGap = Math.max(0, Math.max(px, vx) - Math.min(px + pw, vx + vw));
        const verticalGap = Math.max(0, Math.max(py, vy) - Math.min(py + ph, vy + vh));
        const verticalOverlap = Math.max(0, Math.min(py + ph, vy + vh) - Math.max(py, vy));
        const verticalOverlapFraction = verticalOverlap / Math.max(Number.EPSILON, Math.min(ph, vh));
        const reason = overlapFraction >= 0.15
          ? "boxes_overlap_in_image"
          : horizontalGap <= 0.01 && verticalGap <= 0.01 && verticalOverlapFraction >= 0.5
            ? "boxes_close_in_image"
            : null;
        if (!reason) continue;
        if (potentialSafetySignals.length >= MAX_POTENTIAL_SAFETY_SIGNALS || frameSignalCount >= MAX_SAFETY_SIGNALS_PER_FRAME) {
          safetySignalTruncatedCount += 1;
          continue;
        }
        potentialSafetySignals.push({
          frameIndex: frameIndex + 1,
          timestampSec: frame.timestampSec,
          personTrackId: person.trackId,
          vehicleTrackId: vehicle.trackId,
          vehicleClass: CLASS_LABEL[vehicle.classId] ?? vehicle.label,
          reason,
        });
        frameSignalCount += 1;
      }
    }
  }

  return {
    totalUniqueVehicles,
    classCounts,
    peakTrafficTimestampSec: Number(peakFrame.timestampSec.toFixed(2)),
    peakVehiclesInFrame: Math.max(0, peakVehicles),
    averageFrameCoveragePct: Number(averageFrameCoveragePct.toFixed(2)),
    congestionLevel,
    congestionMethod: "Heuristic: mean visible vehicle bounding-box area per sampled frame; low <5%, moderate 5–15%, heavy ≥15%. This is not calibrated road capacity.",
    averageDetectionConfidencePct: detectionTotal ? Number((confidenceTotal / detectionTotal * 100).toFixed(2)) : 0,
    sampledFps: durationSec > 0 ? Number((frames.length / durationSec).toFixed(2)) : 0,
    truncatedDetectionCount,
    truncationDisclaimer: truncatedDetectionCount
      ? `The safety cap omitted ${truncatedDetectionCount} low-priority detections across crowded frames; counts may be underestimates.`
      : "No per-frame detection cap was reached.",
    flowTimeline,
    pixelMovementDisclaimer: "No calibrated real-world speed is computed. Track movement is limited to normalized image-space coordinates.",
    potentialSafetySignals,
    safetySignalTruncatedCount,
  };
}

export async function analyzeTrafficVideo(input: {
  stream: Readable;
  sourceName: string;
  mimeType: string;
  createdBy: number;
  signal?: AbortSignal;
  onProgress: (event: TrafficProgress) => void;
}): Promise<TrafficAnalysis> {
  if (!MIME_TYPES.has(input.mimeType)) {
    throw new Error("Unsupported video format. Upload MP4, MOV, WebM, or AVI.");
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), "visiontrack-traffic-"));
  const videoPath = path.join(workDir, "source-video");
  const frameDir = path.join(workDir, "frames");
  let uploadedBytes = 0;
  const byteLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      uploadedBytes += chunk.length;
      if (uploadedBytes > MAX_TRAFFIC_VIDEO_BYTES) {
        callback(new Error("Video exceeds the 50 MB upload limit."));
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(input.stream, byteLimit, createWriteStream(videoPath, { flags: "wx" }), { signal: input.signal });
    const processingStartedAt = performance.now();
    if (uploadedBytes < 512) throw new Error("The uploaded video is empty or too small to decode.");

    await runCommand("ffprobe", ["-version"], 15_000, input.signal);
    await runCommand("ffmpeg", ["-version"], 15_000, input.signal);
    await initializeYoloModel();
    const probe = await runCommand("ffprobe", [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "json",
      videoPath,
    ], 30_000, input.signal);
    const duration = Number((JSON.parse(probe.stdout) as { format?: { duration?: string } }).format?.duration);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("The uploaded file does not contain a readable video stream.");
    if (duration > MAX_TRAFFIC_VIDEO_SECONDS) {
      throw new Error(`Video is ${duration.toFixed(1)} seconds long; the maximum supported length is ${MAX_TRAFFIC_VIDEO_SECONDS} seconds.`);
    }
    const videoStream = await runCommand("ffprobe", [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=codec_type",
      "-of", "default=noprint_wrappers=1:nokey=1",
      videoPath,
    ], 30_000, input.signal);
    if (!videoStream.stdout.trim().split(/\s+/).includes("video")) {
      throw new Error("The uploaded file does not contain a supported video stream.");
    }

    input.onProgress({
      type: "progress",
      stage: "extracting",
      progressPct: 3,
      sampledFramesCount: 0,
      processedFramesCount: 0,
      videoDurationSec: Number(duration.toFixed(2)),
    });
    await mkdir(frameDir, { recursive: true });
    await runCommand("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-i", videoPath,
      "-vf", `fps=${TRAFFIC_SAMPLING_FPS},scale=1280:-2:force_original_aspect_ratio=decrease`,
      "-q:v", "3",
      "-frames:v", String(MAX_SAMPLED_FRAMES),
      path.join(frameDir, "frame-%05d.jpg"),
    ], 90_000, input.signal);
    const frameFiles = (await readdir(frameDir))
      .filter((name) => /^frame-\d{5}\.jpg$/.test(name))
      .sort();
    if (frameFiles.length === 0) throw new Error("FFmpeg could not extract any frames from the uploaded video.");

    const frames: TrafficFrame[] = [];
    const trackFrame = buildTrafficTracker();
    input.onProgress({
      type: "progress",
      stage: "inferencing",
      progressPct: 4,
      sampledFramesCount: frameFiles.length,
      processedFramesCount: 0,
      videoDurationSec: Number(duration.toFixed(2)),
    });
    for (let index = 0; index < frameFiles.length; index += 1) {
      if (input.signal?.aborted) throw new Error("Video analysis was cancelled.");
      const frameBuffer = await readFile(path.join(frameDir, frameFiles[index]!));
      const inferred = await inferYoloFrame(frameBuffer);
      const timestampSec = Number((index / TRAFFIC_SAMPLING_FPS).toFixed(2));
      const matchingClasses = inferred.detections.filter((detection) => INCLUDED_CLASS_IDS.has(detection.classId));
      const truncatedDetectionCount = Math.max(0, matchingClasses.length - MAX_FRAME_DETECTIONS);
      const detections = trackFrame(
        matchingClasses.slice(0, MAX_FRAME_DETECTIONS),
        timestampSec,
      );
      frames.push({ timestampSec, detections, truncatedDetectionCount });
      input.onProgress({
        type: "progress",
        stage: "inferencing",
        progressPct: 5 + Math.round(((index + 1) / frameFiles.length) * 90),
        sampledFramesCount: frameFiles.length,
        processedFramesCount: index + 1,
        videoDurationSec: Number(duration.toFixed(2)),
        processingTimeMs: Math.round(performance.now() - processingStartedAt),
      });
    }

    input.onProgress({
      type: "progress",
      stage: "saving",
      progressPct: 97,
      sampledFramesCount: frameFiles.length,
      processedFramesCount: frameFiles.length,
      videoDurationSec: Number(duration.toFixed(2)),
    });
    const processingTimeMs = Math.max(1, Math.round(performance.now() - processingStartedAt));
    const metrics = summarizeTrafficFrames(frames, duration);
    const insert = await pool.query<{
      id: number;
      created_at: Date;
    }>(
      `INSERT INTO traffic_analyses
         (created_by, source_name, source_mime_type, video_duration_sec, sampling_fps,
          sampled_frames_count, processing_time_ms, model_name, metrics, frames)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'YOLO11n-ONNX', $8::jsonb, $9::jsonb)
       RETURNING id, created_at`,
      [
        input.createdBy,
        input.sourceName,
        input.mimeType,
        duration,
        TRAFFIC_SAMPLING_FPS,
        frameFiles.length,
        processingTimeMs,
        JSON.stringify(metrics),
        JSON.stringify(frames),
      ],
    );
    const row = insert.rows[0]!;
    return {
      id: row.id,
      sourceName: input.sourceName,
      sourceMimeType: input.mimeType,
      videoDurationSec: Number(duration.toFixed(2)),
      samplingFps: TRAFFIC_SAMPLING_FPS,
      sampledFramesCount: frameFiles.length,
      processingTimeMs,
      modelName: "YOLO11n-ONNX",
      metrics,
      frames,
      signalReviews: [],
      signalAssignments: [],
      signalAssignmentHistory: [],
      createdAt: row.created_at.toISOString(),
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch((error: unknown) => {
      console.warn("Could not remove temporary traffic video files:", error);
    });
  }
}

function quoteCsvCell(value: string | number) {
  const raw = String(value);
  const safe = typeof value === "string" && /^[\s]*[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function serializeTrafficSignalReviewCsv(reviews: TrafficSignalReviewExportRow[]): string {
  const columns = [
    "review_id",
    "analysis_id",
    "source_report",
    "source_mime_type",
    "signal_number",
    "sampled_frame",
    "timestamp_sec",
    "person_track_id",
    "vehicle_track_id",
    "vehicle_class",
    "decision",
    "note",
    "reviewer",
    "reviewed_at",
    "decision_scope",
  ];
  const scope = "Staff review decision only; not an incident or accident confirmation.";
  return [
    columns.map(quoteCsvCell).join(","),
    ...reviews.map((review) => [
      review.reviewId,
      review.analysisId,
      review.sourceName,
      review.sourceMimeType,
      review.signalNumber,
      review.frameIndex ?? "",
      review.timestampSec ?? "",
      review.personTrackId ?? "",
      review.vehicleTrackId ?? "",
      review.vehicleClass ?? "",
      review.decision,
      review.note,
      review.reviewerName ?? "Former staff account",
      review.reviewedAt,
      scope,
    ].map(quoteCsvCell).join(",")),
  ].join("\r\n");
}

export function serializeTrafficCsv(analysis: TrafficAnalysis): string {
  const quote = quoteCsvCell;
  const rows = [
    ["record_type", "source_name", "source_mime_type", "model", "timestamp_sec", "frame_index", "track_id", "related_track_id", "class", "confidence_pct", "x_norm", "y_norm", "width_norm", "height_norm", "metric_key", "metric_value", "notes"].map(quote).join(","),
    ["metadata", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "video_duration_sec", analysis.videoDurationSec, ""].map(quote).join(","),
    ["metadata", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "sampled_frames_count", analysis.sampledFramesCount, ""].map(quote).join(","),
    ["metadata", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "sampling_fps", analysis.samplingFps, ""].map(quote).join(","),
    ["metadata", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "processing_time_ms", analysis.processingTimeMs, ""].map(quote).join(","),
    ["summary", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "total_unique_vehicles", analysis.metrics.totalUniqueVehicles, ""].map(quote).join(","),
    ...Object.entries(analysis.metrics.classCounts).map(([label, count]) =>
      ["summary", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", `class_count_${label}`, count, ""].map(quote).join(","),
    ),
    ["estimate", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, analysis.metrics.peakTrafficTimestampSec, "", "", "", "", "", "", "", "", "", "peak_vehicles_in_frame", analysis.metrics.peakVehiclesInFrame, ""].map(quote).join(","),
    ["estimate", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "average_frame_coverage_pct", analysis.metrics.averageFrameCoveragePct, analysis.metrics.congestionMethod].map(quote).join(","),
    ["estimate", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "congestion_level", analysis.metrics.congestionLevel, analysis.metrics.congestionMethod].map(quote).join(","),
    ["estimate", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "average_detection_confidence_pct", analysis.metrics.averageDetectionConfidencePct, "Mean confidence of included model detections; not accuracy."].map(quote).join(","),
    ["limitation", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "speed", "unavailable", analysis.metrics.pixelMovementDisclaimer].map(quote).join(","),
    ["limitation", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "prediction_signal_optimization_sustainability", "unavailable", "No connected historical prediction, signal-control simulation, or calibrated emissions service."].map(quote).join(","),
    ["limitation", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "proximity_signal_evaluation", "not_evaluated", "No consented, frame-labeled road clips are available; precision, false-positive, and missed-signal rates are unknown."].map(quote).join(","),
    ["assumption", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "tracking", "best_effort_camera_local_tracks", "Tracks can fragment or merge and are not identities."].map(quote).join(","),
    ["assumption", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, "", "", "", "", "", "", "", "", "", "", "detections", "model_output", "Objects can be missed, duplicated, or misclassified; review the original clip before decisions."].map(quote).join(","),
    ...analysis.metrics.potentialSafetySignals.map((signal) =>
      ["potential_safety_signal", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, signal.timestampSec, signal.frameIndex, signal.personTrackId, signal.vehicleTrackId, signal.vehicleClass, "", "", "", "", "", "reason", signal.reason, "Image-space proximity review signal only; not a confirmed accident or measured physical distance."].map(quote).join(","),
    ),
    ...analysis.signalReviews.flatMap((review) => {
      const signal = analysis.metrics.potentialSafetySignals[review.signalIndex];
      const reviewerLabel = review.reviewerName ?? "Former staff account";
      const context = `Signal ${review.signalIndex + 1}; reviewed by ${reviewerLabel} at ${review.reviewedAt}. Review decision only; not an incident confirmation.`;
      return [
        ["signal_review", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, signal?.timestampSec ?? "", signal?.frameIndex ?? "", signal?.personTrackId ?? "", signal?.vehicleTrackId ?? "", signal?.vehicleClass ?? "", "", "", "", "", "", "decision", review.decision, context].map(quote).join(","),
        ["signal_review", analysis.sourceName, analysis.sourceMimeType, analysis.modelName, signal?.timestampSec ?? "", signal?.frameIndex ?? "", signal?.personTrackId ?? "", signal?.vehicleTrackId ?? "", signal?.vehicleClass ?? "", "", "", "", "", "", "note", review.note, context].map(quote).join(","),
      ];
    }),
  ];
  for (const frame of analysis.frames) {
    for (const detection of frame.detections) {
      rows.push([
        "detection",
        analysis.sourceName,
        analysis.sourceMimeType,
        analysis.modelName,
        frame.timestampSec,
        "",
        detection.trackId,
        "",
        detection.label,
        Number((detection.confidence * 100).toFixed(2)),
        ...detection.bbox.map((value) => Number(value.toFixed(6))),
        "",
        "",
        "",
      ].map(quote).join(","));
    }
  }
  return rows.join("\r\n");
}

export function trafficMimeTypeIsSupported(mimeType: string) {
  return MIME_TYPES.has(mimeType);
}
