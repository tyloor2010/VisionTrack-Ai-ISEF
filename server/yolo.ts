import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";

export type YoloDetection = {
  label: string;
  classId: number;
  confidence: number;
  bbox: [number, number, number, number];
};

export type TrackedYoloDetection = YoloDetection & {
  trackId: string;
  dwellSeconds: number;
  movementVector: { x: number; y: number };
  trail: { x: number; y: number }[];
  nearPersonTrackId?: string | null;
  nearPersonDistance?: number | null;
};

export type YoloClassFilter = "all" | "person" | "bags_and_items" | "watchlist_priority";
export type TrackState = {
  trackId: string;
  classId: number;
  label: string;
  confidence: number;
  bbox: [number, number, number, number];
  center: { x: number; y: number };
  firstSeenAt: number;
  lastSeenAt: number;
  movementVector: { x: number; y: number };
  velocity: { x: number; y: number };
  positionVariance: number;
  velocityVariance: number;
  trail: { x: number; y: number }[];
};
export type PersistedTrackState = { nextTrackNumber: number; tracks: TrackState[] };

export type YoloTelemetry = {
  detections: TrackedYoloDetection[];
  tracks: TrackedYoloDetection[];
  inferenceMs: number | null;
  averageInferenceMs: number | null;
  preprocessingMs: number | null;
  tensorBuildMs: number | null;
  postprocessingMs: number | null;
  streamFps: number;
  activeTrackCount: number;
  framesReceived: number;
  framesProcessed: number;
  framesSkipped: number;
  frameDropRate: number;
  sceneBrightness: number | null;
  imageSharpness: number | null;
  lowLightEnhanced: boolean;
  objectCounts: Record<string, number>;
  frameWidth: number | null;
  frameHeight: number | null;
  frameId: string | null;
  frameCapturedAt: string | null;
  frameReceivedAt: string | null;
  overlayFrameId: string | null;
  overlayFrameCapturedAt: string | null;
  overlayFrameReceivedAt: string | null;
  overlayAgeMs: number | null;
  overlayMaxAgeMs: number;
  deviceToServerFps: number;
  inferenceFpsLimit: number;
  modelReady: boolean;
  modelError: string | null;
  processedAt: string | null;
  confidenceThreshold: number;
  nmsIouThreshold: number;
  isProcessing: boolean;
};

type NodeState = {
  isProcessing: boolean;
  frameTimes: number[];
  detections: TrackedYoloDetection[];
  tracks: Map<string, TrackState>;
  nextTrackNumber: number;
  framesReceived: number;
  framesProcessed: number;
  framesSkipped: number;
  inferenceMs: number | null;
  averageInferenceMs: number | null;
  preprocessingMs: number | null;
  tensorBuildMs: number | null;
  postprocessingMs: number | null;
  sceneBrightness: number | null;
  imageSharpness: number | null;
  lowLightEnhanced: boolean;
  frameWidth: number | null;
  frameHeight: number | null;
  frameId: string | null;
  frameCapturedAt: string | null;
  frameReceivedAt: number | null;
  overlayFrameId: string | null;
  overlayFrameCapturedAt: string | null;
  overlayFrameReceivedAt: number | null;
  inferenceFpsLimit: number;
  processedAt: string | null;
  processingError: string | null;
  lastErrorLoggedAt: number;
};

export type PersonDetectionHandler = (
  detections: TrackedYoloDetection[],
  frame: Buffer,
  frameWidth: number,
  frameHeight: number,
) => Promise<void>;

export type ProcessedFrameHandler = (nodeId: string) => Promise<void>;
export type HardwareFrameProvenance = {
  frameId: string;
  receivedAt: number;
  capturedAt: string | null;
};

const MODEL_INPUT_SIZE = 640;
const MAX_INFERENCE_FPS_PER_NODE = (() => {
  const configured = Number(process.env["VISIONBOX_MAX_INFERENCE_FPS"]);
  return Number.isFinite(configured) && configured >= 1 && configured <= 15 ? configured : 5;
})();
const MIN_INFERENCE_FPS_PER_NODE = 0.5;
const MAX_YOLO_OVERLAY_AGE_MS = (() => {
  const configured = Number(process.env["VISIONBOX_OVERLAY_MAX_AGE_MS"]);
  return Number.isInteger(configured) && configured >= 250 && configured <= 10_000 ? configured : 1_500;
})();
const MODEL_MIN_CONFIDENCE = 0.20;
const TRACK_MAX_AGE_MS = 2_500;
const TRACK_MAX_DISTANCE = 0.12;
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.40;
export const DEFAULT_NMS_IOU_THRESHOLD = 0.45;
export const PERSON_ALERT_CONFIDENCE_THRESHOLD = 0.70;
const MAX_TRACKED_NODES = 32;
const MAX_PARALLEL_INFERENCES = 2;
const MODEL_SHA256 = "1d49fd53d95a9793ddb9712095e08bb74f9511d8be216d21bf89bc3f9643a365";
const MODEL_REVISION = "f6e6632dd00304494343d672b093bd0e9ee99a47";
const MODEL_URL = `https://huggingface.co/vitorsalomao/yolo11n-onnx/resolve/${MODEL_REVISION}/yolo11n_640.onnx?download=true`;
const modelPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "models", "yolo11n.onnx");

const COCO_CLASSES = [
  "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat", "traffic light",
  "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow",
  "elephant", "bear", "zebra", "giraffe", "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee",
  "skis", "snowboard", "sports ball", "kite", "baseball bat", "baseball glove", "skateboard", "surfboard",
  "tennis racket", "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
  "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
  "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse", "remote", "keyboard", "cell phone",
  "microwave", "oven", "toaster", "sink", "refrigerator", "book", "clock", "vase", "scissors", "teddy bear",
  "hair drier", "toothbrush",
];
const BAGS_AND_ITEMS = new Set(["backpack", "handbag", "suitcase", "cell phone", "laptop", "book", "umbrella"]);
const BAG_CLASSES = new Set(["backpack", "handbag", "suitcase"]);

type InferenceSession = import("onnxruntime-node").InferenceSession;
type SharpFactory = typeof import("sharp");

const nodeStates = new Map<string, NodeState>();
let session: InferenceSession | null = null;
let sessionPromise: Promise<InferenceSession> | null = null;
let sharpPromise: Promise<SharpFactory> | null = null;
let modelError: string | null = null;
let retryAt = 0;
let activeInferences = 0;
let tensorWorker: Worker | null = null;
let nextTensorJobId = 1;
const pendingTensorJobs = new Map<number, {
  resolve: (tensor: Float32Array) => void;
  reject: (error: Error) => void;
}>();
const tensorWorkerSource = `
  const { parentPort } = require("node:worker_threads");
  parentPort.on("message", ({ id, inputSize, pixelBuffer, scale = 1 / 255, swapRB = false }) => {
    try {
      const pixels = new Uint8Array(pixelBuffer);
      const planeSize = inputSize * inputSize;
      if (pixels.length !== planeSize * 3) throw new Error("Invalid RGB input dimensions.");
      const tensor = new Float32Array(planeSize * 3);
      for (let pixel = 0; pixel < planeSize; pixel += 1) {
        tensor[pixel] = pixels[pixel * 3 + (swapRB ? 2 : 0)] * scale;
        tensor[planeSize + pixel] = pixels[pixel * 3 + 1] * scale;
        tensor[planeSize * 2 + pixel] = pixels[pixel * 3 + (swapRB ? 0 : 2)] * scale;
      }
      parentPort.postMessage({ id, tensorBuffer: tensor.buffer }, [tensor.buffer]);
    } catch (error) {
      parentPort.postMessage({ id, error: error instanceof Error ? error.message : "Tensor preparation failed." });
    }
  });
`;

function handleTensorWorkerFailure(worker: Worker, error: Error) {
  if (tensorWorker !== worker) return;
  tensorWorker = null;
  for (const [jobId, job] of pendingTensorJobs) {
    pendingTensorJobs.delete(jobId);
    job.reject(error);
  }
  void worker.terminate();
}

function getTensorWorker(): Worker {
  if (tensorWorker) return tensorWorker;
  const worker = new Worker(tensorWorkerSource, { eval: true });
  worker.unref();
  worker.on("message", (message: { id?: number; tensorBuffer?: ArrayBuffer; error?: string }) => {
    if (typeof message.id !== "number") return;
    const job = pendingTensorJobs.get(message.id);
    if (!job) return;
    pendingTensorJobs.delete(message.id);
    if (message.error || !message.tensorBuffer) {
      job.reject(new Error(message.error ?? "Tensor worker returned no output."));
    } else {
    job.resolve(new Float32Array(message.tensorBuffer));
    }
    if (pendingTensorJobs.size === 0) worker.unref();
  });
  worker.on("error", (error: Error) => handleTensorWorkerFailure(worker, error));
  worker.on("exit", (code: number) => {
    if (tensorWorker === worker) {
      if (pendingTensorJobs.size > 0 || code !== 0) {
        handleTensorWorkerFailure(worker, new Error(`Tensor worker exited unexpectedly (${code}).`));
      } else {
        tensorWorker = null;
      }
    }
  });
  tensorWorker = worker;
  return worker;
}

export function tensorizeRgbForOnnxInWorker(
  data: Buffer,
  inputSize: number,
  scale = 1 / 255,
  swapRB = false,
): Promise<Float32Array> {
  const worker = getTensorWorker();
  const id = nextTensorJobId++;
  const pixelBytes = new Uint8Array(data.byteLength);
  pixelBytes.set(data);
  return new Promise((resolve, reject) => {
    pendingTensorJobs.set(id, { resolve, reject });
    worker.ref();
    try {
      worker.postMessage({ id, inputSize, pixelBuffer: pixelBytes.buffer, scale, swapRB }, [pixelBytes.buffer]);
    } catch (error) {
      pendingTensorJobs.delete(id);
      if (pendingTensorJobs.size === 0) worker.unref();
      reject(error instanceof Error ? error : new Error("Could not send RGB frame to the tensor worker."));
    }
  });
}

type PendingHardwareFrame = {
  frame: Buffer;
  provenance: HardwareFrameProvenance;
  onPersonDetection?: PersonDetectionHandler;
  onFrameProcessed?: ProcessedFrameHandler;
};
const pendingHardwareFrames = new Map<string, PendingHardwareFrame>();
const pendingFrameTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastInferenceStartedAt = new Map<string, number>();

function sha256(buffer: Buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function ensureModelFile(): Promise<string> {
  let existing: Buffer | null = null;
  try {
    existing = await readFile(modelPath);
  } catch {
    existing = null;
  }
  if (existing && sha256(existing) === MODEL_SHA256) return modelPath;

  await mkdir(path.dirname(modelPath), { recursive: true });
  const response = await fetch(MODEL_URL, { signal: AbortSignal.timeout(90_000) });
  if (!response.ok) throw new Error(`Model download returned HTTP ${response.status}.`);
  const modelBytes = Buffer.from(await response.arrayBuffer());
  if (sha256(modelBytes) !== MODEL_SHA256) {
    throw new Error("Downloaded YOLO11n model checksum did not match the pinned revision.");
  }

  const tempPath = `${modelPath}.${process.pid}.tmp`;
  await writeFile(tempPath, modelBytes);
  await rename(tempPath, modelPath);
  return modelPath;
}

async function loadSession(): Promise<InferenceSession> {
  if (session) return session;
  if (sessionPromise) return sessionPromise;
  if (Date.now() < retryAt) {
    throw new Error(modelError ?? "The YOLO11n model is temporarily unavailable.");
  }

  sessionPromise = (async () => {
    const filePath = await ensureModelFile();
    const ort = await import("onnxruntime-node");
    const loaded = await ort.InferenceSession.create(filePath, {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
      intraOpNumThreads: 2,
    });
    const inputMetadata = loaded.inputMetadata[0];
    const outputMetadata = loaded.outputMetadata[0];
    const inputTensor = inputMetadata?.isTensor ? inputMetadata : null;
    const outputTensor = outputMetadata?.isTensor ? outputMetadata : null;
    if (
      !loaded.inputNames[0]
      || !loaded.outputNames[0]
      || inputTensor?.type !== "float32"
      || inputTensor.shape.join("x") !== "1x3x640x640"
      || outputTensor?.type !== "float32"
      || outputTensor.shape.join("x") !== "1x84x8400"
    ) {
      throw new Error("YOLO11n must expose FP32 input [1,3,640,640] and output [1,84,8400] tensors.");
    }
    session = loaded;
    modelError = null;
    retryAt = 0;
    console.info("YOLO11n ONNX model ready (640x640 FP32 CPU).");
    return loaded;
  })().catch((error: unknown) => {
    modelError = error instanceof Error ? error.message.slice(0, 240) : "Unknown model initialization error.";
    retryAt = Date.now() + 60_000;
    throw error;
  }).finally(() => {
    sessionPromise = null;
  });

  return sessionPromise;
}

async function getSharp(): Promise<SharpFactory> {
  sharpPromise ??= import("sharp");
  return sharpPromise;
}

function getNodeState(nodeId: string): NodeState {
  let state = nodeStates.get(nodeId);
  if (!state) {
    if (nodeStates.size >= MAX_TRACKED_NODES) {
      const oldestNode = nodeStates.keys().next().value as string | undefined;
      if (oldestNode) nodeStates.delete(oldestNode);
    }
    state = {
      isProcessing: false,
      frameTimes: [],
      detections: [],
      tracks: new Map(),
      nextTrackNumber: 1,
      framesReceived: 0,
      framesProcessed: 0,
      framesSkipped: 0,
      inferenceMs: null,
      averageInferenceMs: null,
      preprocessingMs: null,
      tensorBuildMs: null,
      postprocessingMs: null,
      sceneBrightness: null,
      imageSharpness: null,
      lowLightEnhanced: false,
      frameWidth: null,
      frameHeight: null,
      frameId: null,
      frameCapturedAt: null,
      frameReceivedAt: null,
      overlayFrameId: null,
      overlayFrameCapturedAt: null,
      overlayFrameReceivedAt: null,
      inferenceFpsLimit: MAX_INFERENCE_FPS_PER_NODE,
      processedAt: null,
      processingError: null,
      lastErrorLoggedAt: 0,
    };
    nodeStates.set(nodeId, state);
  } else {
    nodeStates.delete(nodeId);
    nodeStates.set(nodeId, state);
  }
  return state;
}

function trackFrame(state: NodeState) {
  const now = Date.now();
  state.frameTimes.push(now);
  state.frameTimes = state.frameTimes.filter((time) => now - time <= 10_000).slice(-32);
}

function streamFps(state: NodeState): number {
  if (state.frameTimes.length < 2) return 0;
  const elapsed = state.frameTimes.at(-1)! - state.frameTimes[0]!;
  if (elapsed <= 0) return 0;
  return Math.round(((state.frameTimes.length - 1) * 1000 / elapsed) * 10) / 10;
}

function decodeOutput(
  data: Float32Array | number[],
  dimensions: readonly number[],
  width: number,
  height: number,
  inputSize = MODEL_INPUT_SIZE,
): YoloDetection[] {
  if (dimensions.length !== 3 || dimensions[0] !== 1) {
    throw new Error(`Unsupported YOLO11n output shape: ${dimensions.join("x")}.`);
  }
  const channelFirst = dimensions[1] === COCO_CLASSES.length + 4;
  const featureCount = channelFirst ? dimensions[1]! : dimensions[2]!;
  const candidateCount = channelFirst ? dimensions[2]! : dimensions[1]!;
  if (featureCount !== COCO_CLASSES.length + 4 || candidateCount <= 0) {
    throw new Error(`Unexpected YOLO11n output features: ${dimensions.join("x")}.`);
  }
  const valueAt = (feature: number, candidate: number) =>
    data[channelFirst ? feature * candidateCount + candidate : candidate * featureCount + feature] ?? 0;
  const scale = Math.min(inputSize / width, inputSize / height);
  const padX = (inputSize - width * scale) / 2;
  const padY = (inputSize - height * scale) / 2;
  const detections: YoloDetection[] = [];

  for (let candidate = 0; candidate < candidateCount; candidate += 1) {
    let classId = -1;
    let confidence = MODEL_MIN_CONFIDENCE;
    for (let classIndex = 0; classIndex < COCO_CLASSES.length; classIndex += 1) {
      const score = valueAt(classIndex + 4, candidate);
      if (score > confidence) {
        classId = classIndex;
        confidence = score;
      }
    }
    if (classId < 0) continue;

    const centerX = valueAt(0, candidate);
    const centerY = valueAt(1, candidate);
    const boxWidth = valueAt(2, candidate);
    const boxHeight = valueAt(3, candidate);
    const left = Math.max(0, (centerX - boxWidth / 2 - padX) / scale);
    const top = Math.max(0, (centerY - boxHeight / 2 - padY) / scale);
    const right = Math.min(width, (centerX + boxWidth / 2 - padX) / scale);
    const bottom = Math.min(height, (centerY + boxHeight / 2 - padY) / scale);
    if (!Number.isFinite(left + top + right + bottom) || right <= left || bottom <= top) continue;

    detections.push({
      label: COCO_CLASSES[classId]!,
      classId,
      confidence,
      bbox: [left / width, top / height, (right - left) / width, (bottom - top) / height],
    });
  }
  return detections;
}

export async function inferYoloFrame(
  frame: Buffer,
  confidenceThreshold = 0.30,
): Promise<{ detections: YoloDetection[]; inferenceMs: number; frameWidth: number; frameHeight: number }> {
  if (!Number.isFinite(confidenceThreshold) || confidenceThreshold < MODEL_MIN_CONFIDENCE || confidenceThreshold > 0.95) {
    throw new Error("The traffic-analysis confidence threshold is invalid.");
  }
  const sharp = await getSharp();
  const metadata = await sharp.default(frame).metadata();
  const frameWidth = metadata.autoOrient?.width ?? metadata.width ?? 0;
  const frameHeight = metadata.autoOrient?.height ?? metadata.height ?? 0;
  if (frameWidth < 1 || frameHeight < 1 || frameWidth * frameHeight > 40_000_000) {
    throw new Error("The extracted frame has invalid or unsupported dimensions.");
  }

  const quality = await analyzeFrameQuality(frame);
  let preprocessor = sharp.default(frame).rotate();
  if (quality.sceneBrightness < 38) {
    preprocessor = preprocessor
      .normalise({ lower: 2, upper: 99 })
      .modulate({ brightness: quality.sceneBrightness < 20 ? 1.45 : 1.25 });
  }
  const { data, info } = await preprocessor
    .resize(MODEL_INPUT_SIZE, MODEL_INPUT_SIZE, {
      fit: "contain",
      background: { r: 114, g: 114, b: 114, alpha: 1 },
    })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== MODEL_INPUT_SIZE || info.height !== MODEL_INPUT_SIZE || info.channels !== 3) {
    throw new Error("Traffic frame preprocessing did not produce a 640x640 RGB image.");
  }

  const planeSize = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
  const tensorData = new Float32Array(planeSize * 3);
  for (let pixel = 0; pixel < planeSize; pixel += 1) {
    tensorData[pixel] = data[pixel * 3]! / 255;
    tensorData[planeSize + pixel] = data[pixel * 3 + 1]! / 255;
    tensorData[planeSize * 2 + pixel] = data[pixel * 3 + 2]! / 255;
  }
  const loaded = await loadSession();
  const ort = await import("onnxruntime-node");
  const inputName = loaded.inputNames[0];
  const outputName = loaded.outputNames[0];
  if (!inputName || !outputName) throw new Error("YOLO11n ONNX input/output names are missing.");

  const inferenceStart = performance.now();
  const outputs = await loaded.run({
    [inputName]: new ort.Tensor("float32", tensorData, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]),
  });
  const inferenceMs = performance.now() - inferenceStart;
  const output = outputs[outputName];
  if (!output || !(output.data instanceof Float32Array)) {
    throw new Error("YOLO11n returned an unsupported traffic-frame tensor.");
  }

  return {
    detections: nonMaximumSuppression(
      decodeOutput(output.data, output.dims, frameWidth, frameHeight),
      confidenceThreshold,
      DEFAULT_NMS_IOU_THRESHOLD,
    ),
    inferenceMs,
    frameWidth,
    frameHeight,
  };
}

function intersectionOverUnion(a: Pick<YoloDetection, "bbox">, b: Pick<YoloDetection, "bbox">): number {
  const [ax, ay, aw, ah] = a.bbox;
  const [bx, by, bw, bh] = b.bbox;
  const width = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const height = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  const intersection = width * height;
  const union = aw * ah + bw * bh - intersection;
  return union > 0 ? intersection / union : 0;
}

function nonMaximumSuppression<T extends YoloDetection>(
  detections: T[],
  confidenceThreshold: number,
  iouThreshold: number,
): T[] {
  const ordered = detections
    .filter((detection) => detection.confidence >= confidenceThreshold)
    .sort((a, b) => b.confidence - a.confidence);
  const selected: T[] = [];
  while (ordered.length > 0 && selected.length < 100) {
    const next = ordered.shift()!;
    selected.push(next);
    for (let index = ordered.length - 1; index >= 0; index -= 1) {
      const candidate = ordered[index]!;
      if (candidate.classId === next.classId && intersectionOverUnion(candidate, next) > iouThreshold) {
        ordered.splice(index, 1);
      }
    }
  }
  return selected;
}

function centerOf(bbox: [number, number, number, number]) {
  return { x: bbox[0] + bbox[2] / 2, y: bbox[1] + bbox[3] / 2 };
}

function predictTrackCenter(track: TrackState, now: number) {
  const elapsed = Math.min(0.75, Math.max(0, (now - track.lastSeenAt) / 1000));
  return {
    x: track.center.x + track.velocity.x * elapsed,
    y: track.center.y + track.velocity.y * elapsed,
  };
}

function updateTracks(state: NodeState, detections: YoloDetection[], now: number): TrackedYoloDetection[] {
  const candidates: { detectionIndex: number; trackId: string; cost: number }[] = [];
  const availableTracks = [...state.tracks.values()]
    .filter((track) => now - track.lastSeenAt <= TRACK_MAX_AGE_MS);

  detections.forEach((detection, detectionIndex) => {
    const detectionCenter = centerOf(detection.bbox);
    for (const track of availableTracks) {
      if (track.classId !== detection.classId) continue;
      const trackCenter = predictTrackCenter(track, now);
      const distance = Math.hypot(
        detectionCenter.x - trackCenter.x,
        detectionCenter.y - trackCenter.y,
      );
      const overlap = intersectionOverUnion(detection, track);
      if (overlap < 0.05 && distance > TRACK_MAX_DISTANCE) continue;
      candidates.push({
        detectionIndex,
        trackId: track.trackId,
        cost: (1 - overlap) * 0.65 + Math.min(1, distance / TRACK_MAX_DISTANCE) * 0.35,
      });
    }
  });
  candidates.sort((a, b) => a.cost - b.cost);

  const trackByDetection = new Map<number, TrackState>();
  const usedTracks = new Set<string>();
  for (const candidate of candidates) {
    if (trackByDetection.has(candidate.detectionIndex) || usedTracks.has(candidate.trackId)) continue;
    const track = state.tracks.get(candidate.trackId);
    if (!track) continue;
    trackByDetection.set(candidate.detectionIndex, track);
    usedTracks.add(candidate.trackId);
  }

  const tracked = detections.map((detection, detectionIndex) => {
    const center = centerOf(detection.bbox);
    let track = trackByDetection.get(detectionIndex);
    if (track) {
      const elapsedSeconds = Math.max(0.05, (now - track.lastSeenAt) / 1000);
      const predicted = predictTrackCenter(track, now);
      const residualX = center.x - predicted.x;
      const residualY = center.y - predicted.y;
      const processNoise = 0.001 + elapsedSeconds * 0.0015;
      const measurementNoise = 0.0025;
      const predictedPositionVariance = track.positionVariance + track.velocityVariance * elapsedSeconds ** 2 + processNoise;
      const positionGain = predictedPositionVariance / (predictedPositionVariance + measurementNoise);
      const velocityGain = Math.min(0.8, Math.max(0.05, track.velocityVariance * elapsedSeconds / (predictedPositionVariance + measurementNoise)));
      track.movementVector = {
        x: Math.max(-1.5, Math.min(1.5, track.velocity.x + velocityGain * residualX / elapsedSeconds)),
        y: Math.max(-1.5, Math.min(1.5, track.velocity.y + velocityGain * residualY / elapsedSeconds)),
      };
      track.velocity = { ...track.movementVector };
      track.center = {
        x: predicted.x + positionGain * residualX,
        y: predicted.y + positionGain * residualY,
      };
      track.positionVariance = Math.max(0.0001, (1 - positionGain) * predictedPositionVariance);
      track.velocityVariance = Math.max(0.001, (1 - velocityGain) * track.velocityVariance + 0.0005);
      track.bbox = detection.bbox;
      track.lastSeenAt = now;
      track.label = detection.label;
      track.confidence = detection.confidence;
      track.trail = [...track.trail.slice(-11), track.center];
    } else {
      const trackId = `#TRK-${String(state.nextTrackNumber++).padStart(2, "0")}`;
      track = {
        trackId,
        classId: detection.classId,
        label: detection.label,
        confidence: detection.confidence,
        bbox: detection.bbox,
        center,
        firstSeenAt: now,
        lastSeenAt: now,
        movementVector: { x: 0, y: 0 },
        velocity: { x: 0, y: 0 },
        positionVariance: 0.0025,
        velocityVariance: 0.04,
        trail: [center],
      };
      state.tracks.set(trackId, track);
    }
    return {
      ...detection,
      bbox: [...detection.bbox] as [number, number, number, number],
      trackId: track.trackId,
      dwellSeconds: Number(Math.max(0, (now - track.firstSeenAt) / 1000).toFixed(1)),
      movementVector: { ...track.movementVector },
      trail: track.trail.map((point) => ({ ...point })),
    };
  });

  for (const [trackId, track] of state.tracks) {
    if (now - track.lastSeenAt > TRACK_MAX_AGE_MS) state.tracks.delete(trackId);
  }
  return tracked;
}

function linkNearbyBags(detections: TrackedYoloDetection[]): TrackedYoloDetection[] {
  const people = detections.filter((detection) => detection.classId === 0);
  return detections.map((detection) => {
    if (!BAG_CLASSES.has(detection.label) || people.length === 0) return detection;
    const bagCenter = centerOf(detection.bbox);
    const nearest = people
      .map((person) => {
        const personCenter = centerOf(person.bbox);
        return {
          person,
          distance: Math.hypot(bagCenter.x - personCenter.x, bagCenter.y - personCenter.y),
          threshold: Math.max(person.bbox[2], person.bbox[3]) * 0.7
            + Math.max(detection.bbox[2], detection.bbox[3]) * 0.45,
        };
      })
      .sort((a, b) => a.distance - b.distance)[0];
    if (!nearest || nearest.distance > nearest.threshold) return detection;
    return {
      ...detection,
      nearPersonTrackId: nearest.person.trackId,
      nearPersonDistance: Number(nearest.distance.toFixed(4)),
    };
  });
}

function matchesClassFilter(detection: TrackedYoloDetection, classFilter: YoloClassFilter) {
  if (classFilter === "person") return detection.classId === 0;
  if (classFilter === "bags_and_items") return BAGS_AND_ITEMS.has(detection.label);
  if (classFilter === "watchlist_priority") {
    return detection.classId === 0 || BAGS_AND_ITEMS.has(detection.label);
  }
  return true;
}

export function getYoloTelemetry(
  nodeId: string,
  confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
  nmsIouThreshold = DEFAULT_NMS_IOU_THRESHOLD,
  classFilter: YoloClassFilter = "all",
): YoloTelemetry {
  const state = nodeStates.get(nodeId);
  const detections = nonMaximumSuppression(
    state?.detections ?? [],
    confidenceThreshold,
    nmsIouThreshold,
  ).filter((detection) => matchesClassFilter(detection, classFilter));
  const objectCounts: Record<string, number> = {};
  for (const detection of detections) {
    objectCounts[detection.label] = (objectCounts[detection.label] ?? 0) + 1;
  }
  return {
    detections,
    tracks: detections,
    inferenceMs: state?.inferenceMs ?? null,
    averageInferenceMs: state?.averageInferenceMs ?? null,
    preprocessingMs: state?.preprocessingMs ?? null,
    tensorBuildMs: state?.tensorBuildMs ?? null,
    postprocessingMs: state?.postprocessingMs ?? null,
    streamFps: state ? streamFps(state) : 0,
    activeTrackCount: new Set(detections.map((detection) => detection.trackId)).size,
    framesReceived: state?.framesReceived ?? 0,
    framesProcessed: state?.framesProcessed ?? 0,
    framesSkipped: state?.framesSkipped ?? 0,
    frameDropRate: state?.framesReceived
      ? state.framesSkipped / state.framesReceived
      : 0,
    sceneBrightness: state?.sceneBrightness ?? null,
    imageSharpness: state?.imageSharpness ?? null,
    lowLightEnhanced: state?.lowLightEnhanced ?? false,
    objectCounts,
    frameWidth: state?.frameWidth ?? null,
    frameHeight: state?.frameHeight ?? null,
    frameId: state?.frameId ?? null,
    frameCapturedAt: state?.frameCapturedAt ?? null,
    frameReceivedAt: state?.frameReceivedAt === null || state?.frameReceivedAt === undefined
      ? null
      : new Date(state.frameReceivedAt).toISOString(),
    overlayFrameId: state?.overlayFrameId ?? null,
    overlayFrameCapturedAt: state?.overlayFrameCapturedAt ?? null,
    overlayFrameReceivedAt: state?.overlayFrameReceivedAt === null || state?.overlayFrameReceivedAt === undefined
      ? null
      : new Date(state.overlayFrameReceivedAt).toISOString(),
    overlayAgeMs: state?.overlayFrameReceivedAt === null || state?.overlayFrameReceivedAt === undefined
      ? null
      : Math.max(0, Date.now() - state.overlayFrameReceivedAt),
    overlayMaxAgeMs: MAX_YOLO_OVERLAY_AGE_MS,
    deviceToServerFps: state ? streamFps(state) : 0,
    inferenceFpsLimit: state?.inferenceFpsLimit ?? MAX_INFERENCE_FPS_PER_NODE,
    modelReady: session !== null,
    modelError: modelError ?? state?.processingError ?? null,
    processedAt: state?.processedAt ?? null,
    confidenceThreshold,
    nmsIouThreshold,
    isProcessing: state?.isProcessing ?? false,
  };
}

export function getPersistedYoloTrackState(nodeId: string): PersistedTrackState | null {
  const state = nodeStates.get(nodeId);
  if (!state) return null;
  return {
    nextTrackNumber: state.nextTrackNumber,
    tracks: [...state.tracks.values()].map((track) => ({
      ...track,
      bbox: [...track.bbox] as [number, number, number, number],
      center: { ...track.center },
      movementVector: { ...track.movementVector },
      velocity: { ...track.velocity },
      trail: track.trail.map((point) => ({ ...point })),
    })),
  };
}

export function restoreYoloTrackState(nodeId: string, snapshot: unknown): void {
  if (typeof snapshot !== "object" || snapshot === null) return;
  const data = snapshot as Partial<PersistedTrackState>;
  const state = getNodeState(nodeId);
  const now = Date.now();
  if (Number.isInteger(data.nextTrackNumber) && data.nextTrackNumber! > 0) {
    state.nextTrackNumber = data.nextTrackNumber!;
  }
  if (!Array.isArray(data.tracks)) return;
  for (const rawTrack of data.tracks) {
    if (typeof rawTrack !== "object" || rawTrack === null) continue;
    const track = rawTrack as TrackState;
    if (
      !/^#TRK-\d{2,8}$/.test(track.trackId)
      || !Number.isInteger(track.classId)
      || track.classId < 0
      || track.classId >= COCO_CLASSES.length
      || !Array.isArray(track.bbox)
      || track.bbox.length !== 4
      || !track.bbox.every(Number.isFinite)
      || !Number.isFinite(track.lastSeenAt)
      || now - track.lastSeenAt > TRACK_MAX_AGE_MS
      || !Number.isFinite(track.firstSeenAt)
      || typeof track.center !== "object"
      || !Number.isFinite(track.center?.x)
      || !Number.isFinite(track.center?.y)
    ) continue;
    const restored: TrackState = {
      ...track,
      bbox: [...track.bbox] as [number, number, number, number],
      center: { ...track.center },
      movementVector: {
        x: Number.isFinite(track.movementVector?.x) ? track.movementVector.x : 0,
        y: Number.isFinite(track.movementVector?.y) ? track.movementVector.y : 0,
      },
      velocity: {
        x: Number.isFinite(track.velocity?.x) ? track.velocity.x : 0,
        y: Number.isFinite(track.velocity?.y) ? track.velocity.y : 0,
      },
      positionVariance: Number.isFinite(track.positionVariance) ? Math.max(0.0001, track.positionVariance) : 0.0025,
      velocityVariance: Number.isFinite(track.velocityVariance) ? Math.max(0.001, track.velocityVariance) : 0.04,
      trail: Array.isArray(track.trail)
        ? track.trail.filter((point) => Number.isFinite(point?.x) && Number.isFinite(point?.y)).slice(-12)
        : [{ ...track.center }],
    };
    state.tracks.set(restored.trackId, restored);
  }
}

function tensorizeRgbInWorker(data: Buffer, inputSize: number): Promise<Float32Array> {
  return tensorizeRgbForOnnxInWorker(data, inputSize);
}

export async function initializeYoloModel(): Promise<void> {
  await loadSession();
}

async function analyzeFrameQuality(frame: Buffer): Promise<{ sceneBrightness: number; imageSharpness: number }> {
  const sharp = await getSharp();
  const { data, info } = await sharp.default(frame)
    .rotate()
    .resize(64, 64, { fit: "fill" })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let totalBrightness = 0;
  let totalGradient = 0;
  let gradientSamples = 0;
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const index = y * info.width + x;
      const value = data[index] ?? 0;
      totalBrightness += value;
      if (x > 0) {
        totalGradient += Math.abs(value - (data[index - 1] ?? value));
        gradientSamples += 1;
      }
      if (y > 0) {
        totalGradient += Math.abs(value - (data[index - info.width] ?? value));
        gradientSamples += 1;
      }
    }
  }
  const pixelCount = Math.max(1, info.width * info.height);
  return {
    sceneBrightness: Math.round(totalBrightness / pixelCount / 255 * 100),
    imageSharpness: Math.round(Math.min(100, totalGradient / Math.max(1, gradientSamples) / 255 * 350)),
  };
}

export function processHardwareFrame(
  nodeId: string,
  frame: Buffer,
  onPersonDetection?: PersonDetectionHandler,
  onFrameProcessed?: ProcessedFrameHandler,
  provenance?: HardwareFrameProvenance,
): void {
  const state = getNodeState(nodeId);
  trackFrame(state);
  state.framesReceived += 1;
  const frameReceivedAt = provenance?.receivedAt ?? Date.now();
  const frameProvenance: HardwareFrameProvenance = {
    frameId: provenance?.frameId ?? `${nodeId}-${frameReceivedAt}-${state.framesReceived}`,
    receivedAt: frameReceivedAt,
    capturedAt: provenance?.capturedAt ?? null,
  };
  state.frameId = frameProvenance.frameId;
  state.frameCapturedAt = frameProvenance.capturedAt;
  state.frameReceivedAt = frameProvenance.receivedAt;
  if (!lastInferenceStartedAt.has(nodeId) && lastInferenceStartedAt.size >= MAX_TRACKED_NODES) {
    const oldestStartedNode = [...lastInferenceStartedAt.keys()]
      .find((startedNodeId) => !nodeStates.get(startedNodeId)?.isProcessing)
      ?? lastInferenceStartedAt.keys().next().value as string | undefined;
    if (oldestStartedNode) lastInferenceStartedAt.delete(oldestStartedNode);
  }
  if (!pendingHardwareFrames.has(nodeId) && pendingHardwareFrames.size >= MAX_TRACKED_NODES) {
    const oldestPendingNode = pendingHardwareFrames.keys().next().value as string | undefined;
    if (oldestPendingNode) {
      const oldestState = nodeStates.get(oldestPendingNode);
      if (oldestState) oldestState.framesSkipped += 1;
      pendingHardwareFrames.delete(oldestPendingNode);
      const timer = pendingFrameTimers.get(oldestPendingNode);
      if (timer) clearTimeout(timer);
      pendingFrameTimers.delete(oldestPendingNode);
    }
  }
  if (pendingHardwareFrames.has(nodeId)) state.framesSkipped += 1;
  pendingHardwareFrames.set(nodeId, {
    frame,
    provenance: frameProvenance,
    ...(onPersonDetection ? { onPersonDetection } : {}),
    ...(onFrameProcessed ? { onFrameProcessed } : {}),
  });
  schedulePendingHardwareFrame(nodeId);
}

function schedulePendingHardwareFrame(nodeId: string) {
  const state = getNodeState(nodeId);
  if (state.isProcessing || activeInferences >= MAX_PARALLEL_INFERENCES) return;
  const pending = pendingHardwareFrames.get(nodeId);
  if (!pending) return;

  const inferenceIntervalMs = 1000 / Math.max(MIN_INFERENCE_FPS_PER_NODE, state.inferenceFpsLimit);
  const nextAllowedAt = (lastInferenceStartedAt.get(nodeId) ?? 0) + inferenceIntervalMs;
  const delayMs = Math.max(0, nextAllowedAt - Date.now());
  if (delayMs > 0) {
    if (!pendingFrameTimers.has(nodeId)) {
      const timer = setTimeout(() => {
        pendingFrameTimers.delete(nodeId);
        schedulePendingHardwareFrame(nodeId);
      }, delayMs);
      pendingFrameTimers.set(nodeId, timer);
    }
    return;
  }

  pendingHardwareFrames.delete(nodeId);
  state.isProcessing = true;
  activeInferences += 1;
  lastInferenceStartedAt.set(nodeId, Date.now());
  void inferHardwareFrame(nodeId, pending).catch((error: unknown) => {
    state.processingError = error instanceof Error ? error.message.slice(0, 240) : "Frame inference failed.";
    if (Date.now() - state.lastErrorLoggedAt > 30_000) {
      console.error(`YOLO11n inference failed for ${nodeId}:`, error);
      state.lastErrorLoggedAt = Date.now();
    }
  }).finally(() => {
    state.isProcessing = false;
    activeInferences = Math.max(0, activeInferences - 1);
    for (const pendingNodeId of pendingHardwareFrames.keys()) {
      schedulePendingHardwareFrame(pendingNodeId);
    }
  });
}

async function inferHardwareFrame(nodeId: string, pending: PendingHardwareFrame): Promise<void> {
  const { frame, provenance, onPersonDetection, onFrameProcessed } = pending;
  const state = getNodeState(nodeId);
  const sharp = await getSharp();
  const metadata = await sharp.default(frame).metadata();
  const width = metadata.autoOrient?.width ?? metadata.width ?? 0;
  const height = metadata.autoOrient?.height ?? metadata.height ?? 0;
  if (width < 1 || height < 1) throw new Error("The uploaded JPEG has no usable dimensions.");
  state.frameWidth = width;
  state.frameHeight = height;
  const quality = await analyzeFrameQuality(frame);
  state.sceneBrightness = quality.sceneBrightness;
  state.imageSharpness = quality.imageSharpness;
  state.lowLightEnhanced = quality.sceneBrightness < 38;

  const loaded = await loadSession();
  const preprocessingStart = performance.now();
  let preprocessor = sharp.default(frame).rotate();
  if (state.lowLightEnhanced) {
    const brightnessBoost = quality.sceneBrightness < 20 ? 1.45 : 1.25;
    preprocessor = preprocessor
      .normalise({ lower: 2, upper: 99 })
      .modulate({ brightness: brightnessBoost });
  }
  const { data, info } = await preprocessor
    .resize(MODEL_INPUT_SIZE, MODEL_INPUT_SIZE, {
      fit: "contain",
      background: { r: 114, g: 114, b: 114, alpha: 1 },
    })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== MODEL_INPUT_SIZE || info.height !== MODEL_INPUT_SIZE || info.channels !== 3) {
    throw new Error("Frame preprocessing did not produce a 640x640 RGB image.");
  }

  const preprocessingMs = performance.now() - preprocessingStart;
  const tensorBuildStart = performance.now();
  const tensorData = await tensorizeRgbInWorker(data, MODEL_INPUT_SIZE);
  const tensorBuildMs = performance.now() - tensorBuildStart;

  const ort = await import("onnxruntime-node");
  const inputName = loaded.inputNames[0];
  const outputName = loaded.outputNames[0];
  if (!inputName || !outputName) throw new Error("YOLO11n ONNX input/output names are missing.");
  const input = new ort.Tensor("float32", tensorData, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);
  const inferenceStart = performance.now();
  const outputs = await loaded.run({ [inputName]: input });
  const inferenceMs = performance.now() - inferenceStart;
  const output = outputs[outputName];
  if (!output || !(output.data instanceof Float32Array)) {
    throw new Error("YOLO11n returned an unsupported output tensor.");
  }

  const postprocessingStart = performance.now();
  const rawDetections = decodeOutput(output.data, output.dims, width, height);
  const detections = linkNearbyBags(updateTracks(
    state,
    nonMaximumSuppression(rawDetections, MODEL_MIN_CONFIDENCE, DEFAULT_NMS_IOU_THRESHOLD),
    Date.now(),
  ));
  const postprocessingMs = performance.now() - postprocessingStart;
  state.detections = detections;
  state.inferenceMs = inferenceMs;
  state.preprocessingMs = preprocessingMs;
  state.tensorBuildMs = tensorBuildMs;
  state.postprocessingMs = postprocessingMs;
  const currentFpsLimit = state.inferenceFpsLimit;
  const inferenceBudgetMs = 1000 / currentFpsLimit;
  if (inferenceMs > inferenceBudgetMs) {
    state.inferenceFpsLimit = Math.max(
      MIN_INFERENCE_FPS_PER_NODE,
      Math.round(currentFpsLimit * (inferenceBudgetMs / inferenceMs) * 0.9 * 100) / 100,
    );
  } else if (inferenceMs < inferenceBudgetMs * 0.65 && currentFpsLimit < MAX_INFERENCE_FPS_PER_NODE) {
    state.inferenceFpsLimit = Math.min(MAX_INFERENCE_FPS_PER_NODE, Math.round((currentFpsLimit + 0.25) * 100) / 100);
  }
  state.framesProcessed += 1;
  state.averageInferenceMs = state.averageInferenceMs === null
    ? inferenceMs
    : (state.averageInferenceMs * (state.framesProcessed - 1) + inferenceMs) / state.framesProcessed;
  state.processedAt = new Date().toISOString();
  state.processingError = null;
  state.overlayFrameId = provenance.frameId;
  state.overlayFrameCapturedAt = provenance.capturedAt;
  state.overlayFrameReceivedAt = provenance.receivedAt;

  if (onPersonDetection) {
    const people = detections.filter((detection) => detection.classId === 0);
    if (people.length > 0) {
      void onPersonDetection(people, frame, width, height).catch((error: unknown) => {
        console.error(`YOLO11n person event processing failed for ${nodeId}:`, error);
      });
    }
  }
  if (onFrameProcessed) {
    void onFrameProcessed(nodeId).catch((error: unknown) => {
      console.error(`YOLO11n tracking-state persistence failed for ${nodeId}:`, error);
    });
  }
}

export async function benchmarkYoloFrame(
  frame: Buffer,
  loaded: InferenceSession,
  inputSize: 416 | 640,
): Promise<{
  preprocessingMs: number;
  tensorBuildMs: number;
  inferenceMs: number;
  postprocessingMs: number;
  detections: YoloDetection[];
}> {
  const preprocessingStart = performance.now();
  const sharp = await getSharp();
  const metadata = await sharp.default(frame).rotate().metadata();
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  if (width < 1 || height < 1) throw new Error("Benchmark JPEG has no usable dimensions.");
  const { data, info } = await sharp.default(frame)
    .rotate()
    .resize(inputSize, inputSize, {
      fit: "contain",
      background: { r: 114, g: 114, b: 114, alpha: 1 },
    })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== inputSize || info.height !== inputSize || info.channels !== 3) {
    throw new Error(`Benchmark preprocessing did not produce a ${inputSize}x${inputSize} RGB image.`);
  }
  const tensorizationStart = performance.now();
  const tensorData = await tensorizeRgbInWorker(data, inputSize);
  const tensorBuildMs = performance.now() - tensorizationStart;
  const preprocessingMs = performance.now() - preprocessingStart - tensorBuildMs;

  const ort = await import("onnxruntime-node");
  const inputName = loaded.inputNames[0];
  const outputName = loaded.outputNames[0];
  if (!inputName || !outputName) throw new Error("Benchmark ONNX input/output names are missing.");
  const input = new ort.Tensor("float32", tensorData, [1, 3, inputSize, inputSize]);
  const inferenceStart = performance.now();
  const outputs = await loaded.run({ [inputName]: input });
  const inferenceMs = performance.now() - inferenceStart;
  const output = outputs[outputName];
  if (!output || !(output.data instanceof Float32Array)) {
    throw new Error("Benchmark model returned an unsupported output tensor.");
  }
  const postprocessingStart = performance.now();
  const detections = nonMaximumSuppression(
    decodeOutput(output.data, output.dims, width, height, inputSize),
    MODEL_MIN_CONFIDENCE,
    DEFAULT_NMS_IOU_THRESHOLD,
  );
  const postprocessingMs = performance.now() - postprocessingStart;
  return { preprocessingMs, tensorBuildMs, inferenceMs, postprocessingMs, detections };
}

export async function createYoloEvidenceSnapshot(
  frame: Buffer,
  detection: TrackedYoloDetection,
  frameWidth: number,
  frameHeight: number,
): Promise<Buffer> {
  const sharp = await getSharp();
  const [x, y, width, height] = detection.bbox;
  const left = Math.max(0, Math.min(frameWidth - 1, Math.floor(x * frameWidth)));
  const top = Math.max(0, Math.min(frameHeight - 1, Math.floor(y * frameHeight)));
  const cropWidth = Math.max(1, Math.min(frameWidth - left, Math.ceil(width * frameWidth)));
  const cropHeight = Math.max(1, Math.min(frameHeight - top, Math.ceil(height * frameHeight)));
  const outputWidth = Math.max(1, Math.round(cropWidth * Math.min(640 / cropWidth, 640 / cropHeight, 1)));
  const outputHeight = Math.max(1, Math.round(cropHeight * Math.min(640 / cropWidth, 640 / cropHeight, 1)));
  const label = `PERSON DETECTION · FACE REDACTED · ${detection.trackId} · ${Math.round(detection.confidence * 100)}%`;
  const svg = Buffer.from(
    `<svg width="${outputWidth}" height="${outputHeight}" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="2" width="${Math.max(0, outputWidth - 4)}" height="${Math.max(0, outputHeight - 4)}" fill="none" stroke="#ef4444" stroke-width="3"/><rect x="0" y="0" width="${outputWidth}" height="24" fill="#101a1b" fill-opacity=".92"/><text x="8" y="17" fill="#fff" font-family="monospace" font-size="12">${label}</text></svg>`,
  );
  return sharp.default(frame, { failOn: "error", limitInputPixels: 40_000_000 })
    .rotate()
    .extract({ left, top, width: cropWidth, height: cropHeight })
    .blur(18)
    .resize(outputWidth, outputHeight, { fit: "fill" })
    .composite([{ input: svg, left: 0, top: 0 }])
    .jpeg({ quality: 65, mozjpeg: true })
    .toBuffer();
}

export async function createHardwareEvidenceSnapshot(
  frame: Buffer,
  boundingBox?: [number, number, number, number],
  label = "HARDWARE CASE CANDIDATE · HUMAN REVIEW REQUIRED",
): Promise<Buffer> {
  const sharp = await getSharp();
  const metadata = await sharp.default(frame).rotate().metadata();
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  if (width < 1 || height < 1) throw new Error("Hardware evidence frame has no usable dimensions.");
  const scale = Math.min(640 / width, 640 / height, 1);
  const outputWidth = Math.max(1, Math.round(width * scale));
  const outputHeight = Math.max(1, Math.round(height * scale));
  const escapeXml = (value: string) => value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&apos;",
  })[character] ?? character);
  const bannerHeight = Math.min(28, outputHeight);
  const labelWidth = Math.min(outputWidth, Math.max(1, Math.min(460, label.length * 8 + 20)));
  const box = boundingBox
    ? {
        x: Math.round(Math.max(0, Math.min(1, boundingBox[0])) * outputWidth),
        y: Math.round(Math.max(0, Math.min(1, boundingBox[1])) * outputHeight),
        width: Math.round(Math.max(0, Math.min(1, boundingBox[2])) * outputWidth),
        height: Math.round(Math.max(0, Math.min(1, boundingBox[3])) * outputHeight),
      }
    : null;
  const boxMarkup = box && box.width > 0 && box.height > 0
    ? `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" fill="none" stroke="#ef4444" stroke-width="3"/>`
    : "";
  const svg = Buffer.from(
    `<svg width="${outputWidth}" height="${outputHeight}" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="${labelWidth}" height="${bannerHeight}" fill="#101a1b" fill-opacity=".94"/><text x="10" y="19" fill="#fff" font-family="monospace" font-size="12">${escapeXml(label)}</text>${boxMarkup}</svg>`,
  );
  return sharp.default(frame)
    .rotate()
    .resize(outputWidth, outputHeight, { fit: "fill" })
    .blur(18)
    .composite([{ input: svg }])
    .jpeg({ quality: 70, mozjpeg: true })
    .toBuffer();
}
