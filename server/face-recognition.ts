import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tensorizeRgbForOnnxInWorker } from "./yolo";

export type FacePersonBox = {
  trackId: string;
  bbox: [number, number, number, number];
};

export type FaceInferenceResult = {
  embedding: number[];
  reviewCrop: Buffer;
  bbox: [number, number, number, number];
  faceScore: number;
  inferenceMs: number;
};

type YuNetFace = {
  bbox: [number, number, number, number];
  landmarks: [number, number][];
  score: number;
};

type TensorOutput = { data: Float32Array; dims: readonly number[] };
type InferenceSession = import("onnxruntime-node").InferenceSession;
type SharpFactory = typeof import("sharp");
type RawImage = { data: Buffer; width: number; height: number };

const INPUT_SIZE = 640;
const FACE_SIZE = 112;
const FACE_SCORE_THRESHOLD = 0.65;
const FACE_MATCH_MAX_FPS = 2.5;
const MAX_FACE_PROCESSING_CONCURRENCY = 2;
const MAX_INPUT_PIXELS = 40_000_000;
const MAX_MODEL_DOWNLOAD_BYTES = 45 * 1024 * 1024;
const MODEL_REVISION = {
  yunet: "f12e12798e8314f7c074a6656816c048dcc95b7a",
  sface: "ba91a3b91d00d76e86540d4013f944bd6b514e39",
} as const;
const MODEL_SHA256 = {
  yunet: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
  sface: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
} as const;
const MODEL_FILES = {
  yunet: {
    filename: "face_detection_yunet_2023mar.onnx",
    url: `https://media.githubusercontent.com/media/opencv/opencv_zoo/${MODEL_REVISION.yunet}/models/face_detection_yunet/face_detection_yunet_2023mar.onnx`,
  },
  sface: {
    filename: "face_recognition_sface_2021dec.onnx",
    url: `https://media.githubusercontent.com/media/opencv/opencv_zoo/${MODEL_REVISION.sface}/models/face_recognition_sface/face_recognition_sface_2021dec.onnx`,
  },
} as const;
const modelsDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), "models");
const yunetPath = path.join(modelsDirectory, MODEL_FILES.yunet.filename);
const sfacePath = path.join(modelsDirectory, MODEL_FILES.sface.filename);
const FACE_TEMPLATE: [number, number][] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];
const STRIDES = [8, 16, 32] as const;

let yunetSession: InferenceSession | null = null;
let sfaceSession: InferenceSession | null = null;
let modelInitialization: Promise<void> | null = null;
let sharpFactory: SharpFactory | null = null;
let modelError: string | null = null;
let retryAt = 0;
const nodeLocks = new Set<string>();
const lastNodeInferenceAt = new Map<string, number>();
let activeFaceInferences = 0;

function digest(buffer: Buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function ensureModelFile(
  name: keyof typeof MODEL_FILES,
  filePath: string,
): Promise<string> {
  const expectedHash = MODEL_SHA256[name];
  try {
    const current = await readFile(filePath);
    if (digest(current) === expectedHash) return filePath;
  } catch {
    // The pinned model is fetched below on first startup.
  }

  await mkdir(modelsDirectory, { recursive: true });
  const response = await fetch(MODEL_FILES[name].url, {
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`${name} model download returned HTTP ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length < 10_000 || bytes.length > MAX_MODEL_DOWNLOAD_BYTES) {
    throw new Error(`${name} model download had an unexpected size.`);
  }
  if (digest(bytes) !== expectedHash) {
    throw new Error(`${name} model checksum did not match the pinned OpenCV Zoo revision.`);
  }

  const tempPath = `${filePath}.${process.pid}.tmp`;
  await writeFile(tempPath, bytes, { mode: 0o600 });
  await rename(tempPath, filePath);
  return filePath;
}

async function getSharp() {
  if (!sharpFactory) sharpFactory = await import("sharp");
  return sharpFactory;
}

function tensorMetadataIsValid(
  metadata: unknown,
  shape: string,
) {
  if (
    typeof metadata !== "object"
    || metadata === null
    || !("isTensor" in metadata)
    || metadata.isTensor !== true
    || !("type" in metadata)
    || metadata.type !== "float32"
    || !("shape" in metadata)
    || !Array.isArray(metadata.shape)
  ) return false;
  return metadata.shape.join("x") === shape;
}

async function initializeModels() {
  const [yunetFile, sfaceFile] = await Promise.all([
    ensureModelFile("yunet", yunetPath),
    ensureModelFile("sface", sfacePath),
  ]);
  const ort = await import("onnxruntime-node");
  const options = {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all" as const,
    logSeverityLevel: 3 as const,
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  };
  const [yunet, sface] = await Promise.all([
    ort.InferenceSession.create(yunetFile, options),
    ort.InferenceSession.create(sfaceFile, options),
  ]);
  const validYuNet = yunet.inputNames[0] === "input"
    && tensorMetadataIsValid(yunet.inputMetadata[0], "1x3x640x640")
    && ["cls_8", "obj_8", "bbox_8", "kps_8", "cls_16", "obj_16", "bbox_16", "kps_16", "cls_32", "obj_32", "bbox_32", "kps_32"]
      .every((name) => yunet.outputNames.includes(name));
  const validSFace = sface.inputNames[0] === "data"
    && tensorMetadataIsValid(sface.inputMetadata[0], "1x3x112x112")
    && sface.outputNames[0] === "fc1"
    && tensorMetadataIsValid(sface.outputMetadata[0], "1x128");
  if (!validYuNet || !validSFace) {
    await Promise.allSettled([yunet.release(), sface.release()]);
    throw new Error("YuNet or SFace exposed an unexpected ONNX tensor shape.");
  }
  yunetSession = yunet;
  sfaceSession = sface;
  modelError = null;
  retryAt = 0;
  console.info("YuNet and SFace ONNX models ready (CPU, pinned OpenCV Zoo weights).");
}

export async function initializeFaceRecognitionModels(): Promise<void> {
  if (yunetSession && sfaceSession) return;
  if (modelInitialization) return modelInitialization;
  if (Date.now() < retryAt) {
    throw new Error(modelError ?? "Facial recognition models are temporarily unavailable.");
  }
  modelInitialization = initializeModels()
    .catch((error: unknown) => {
      modelError = error instanceof Error ? error.message.slice(0, 240) : "Model initialization failed.";
      retryAt = Date.now() + 60_000;
      throw error;
    })
    .finally(() => {
      modelInitialization = null;
    });
  return modelInitialization;
}

export function getFaceModelStatus() {
  return {
    ready: Boolean(yunetSession && sfaceSession),
    loading: Boolean(modelInitialization),
    error: modelError,
    matchThresholdDefault: 0.4,
    models: [
      { name: "YuNet face detector", revision: MODEL_REVISION.yunet, license: "MIT" },
      { name: "SFace 128-D recognizer", revision: MODEL_REVISION.sface, license: "Apache-2.0" },
    ],
  };
}

export async function smokeTestSFaceInference(): Promise<void> {
  await initializeFaceRecognitionModels();
  if (!sfaceSession) throw new Error("SFace model is not available.");
  const ort = await import("onnxruntime-node");
  const inputName = sfaceSession.inputNames[0];
  const outputName = sfaceSession.outputNames[0];
  if (!inputName || !outputName) throw new Error("SFace model has no input or output tensor.");
  const inputData = await tensorizeRgbForOnnxInWorker(
    Buffer.alloc(FACE_SIZE * FACE_SIZE * 3),
    FACE_SIZE,
    1,
  );
  const output = await sfaceSession.run({
    [inputName]: new ort.Tensor("float32", inputData, [1, 3, FACE_SIZE, FACE_SIZE]),
  });
  const tensor = output[outputName];
  if (
    !tensor
    || !(tensor.data instanceof Float32Array)
    || tensor.data.length !== 128
    || Array.from(tensor.data).some((value) => !Number.isFinite(value))
  ) {
    throw new Error("SFace smoke inference did not return a finite 128-dimensional vector.");
  }
}

export function decodeYuNetOutputs(
  outputs: Record<string, TensorOutput>,
  inputWidth = INPUT_SIZE,
  inputHeight = INPUT_SIZE,
  threshold = FACE_SCORE_THRESHOLD,
): YuNetFace[] {
  const faces: YuNetFace[] = [];
  for (let level = 0; level < STRIDES.length; level += 1) {
    const stride = STRIDES[level]!;
    const sideWidth = Math.floor(inputWidth / stride);
    const sideHeight = Math.floor(inputHeight / stride);
    const cls = outputs[`cls_${stride}`]?.data;
    const obj = outputs[`obj_${stride}`]?.data;
    const bbox = outputs[`bbox_${stride}`]?.data;
    const keypoints = outputs[`kps_${stride}`]?.data;
    if (
      !cls || !obj || !bbox || !keypoints
      || cls.length !== sideWidth * sideHeight
      || obj.length !== cls.length
      || bbox.length !== cls.length * 4
      || keypoints.length !== cls.length * 10
    ) {
      throw new Error(`YuNet stride-${stride} output has an unexpected shape.`);
    }

    for (let row = 0; row < sideHeight; row += 1) {
      for (let column = 0; column < sideWidth; column += 1) {
        const index = row * sideWidth + column;
        const classScore = Math.max(0, Math.min(1, cls[index]!));
        const objectScore = Math.max(0, Math.min(1, obj[index]!));
        const score = Math.sqrt(classScore * objectScore);
        if (score < threshold) continue;

        const centerX = (column + bbox[index * 4]!) * stride;
        const centerY = (row + bbox[index * 4 + 1]!) * stride;
        const width = Math.exp(Math.max(-8, Math.min(8, bbox[index * 4 + 2]!))) * stride;
        const height = Math.exp(Math.max(-8, Math.min(8, bbox[index * 4 + 3]!))) * stride;
        const left = Math.max(0, centerX - width / 2);
        const top = Math.max(0, centerY - height / 2);
        const right = Math.min(inputWidth, centerX + width / 2);
        const bottom = Math.min(inputHeight, centerY + height / 2);
        if (right <= left || bottom <= top) continue;

        const landmarks: [number, number][] = [];
        for (let point = 0; point < 5; point += 1) {
          landmarks.push([
            (keypoints[index * 10 + point * 2]! + column) * stride,
            (keypoints[index * 10 + point * 2 + 1]! + row) * stride,
          ]);
        }
        faces.push({
          bbox: [left, top, right - left, bottom - top],
          landmarks,
          score,
        });
      }
    }
  }

  faces.sort((a, b) => b.score - a.score);
  const retained: YuNetFace[] = [];
  for (const face of faces) {
    if (!retained.some((other) => intersectionOverUnion(face.bbox, other.bbox) > 0.3)) {
      retained.push(face);
    }
    if (retained.length >= 20) break;
  }
  return retained;
}

function intersectionOverUnion(
  a: [number, number, number, number],
  b: [number, number, number, number],
) {
  const width = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
  const height = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
  const intersection = width * height;
  const union = a[2] * a[3] + b[2] * b[3] - intersection;
  return union > 0 ? intersection / union : 0;
}

function alignFace(
  image: RawImage,
  landmarks: [number, number][],
): Buffer {
  if (landmarks.length !== 5) throw new Error("SFace requires five face landmarks.");
  const sourceMean = [0, 0];
  const targetMean = [0, 0];
  for (let index = 0; index < 5; index += 1) {
    sourceMean[0]! += landmarks[index]![0] / 5;
    sourceMean[1]! += landmarks[index]![1] / 5;
    targetMean[0]! += FACE_TEMPLATE[index]![0] / 5;
    targetMean[1]! += FACE_TEMPLATE[index]![1] / 5;
  }
  let denominator = 0;
  let aNumerator = 0;
  let bNumerator = 0;
  for (let index = 0; index < 5; index += 1) {
    const sx = landmarks[index]![0] - sourceMean[0]!;
    const sy = landmarks[index]![1] - sourceMean[1]!;
    const dx = FACE_TEMPLATE[index]![0] - targetMean[0]!;
    const dy = FACE_TEMPLATE[index]![1] - targetMean[1]!;
    denominator += sx * sx + sy * sy;
    aNumerator += sx * dx + sy * dy;
    bNumerator += sx * dy - sy * dx;
  }
  if (denominator < 1) throw new Error("Face landmarks do not support stable alignment.");
  const a = aNumerator / denominator;
  const b = bNumerator / denominator;
  const tx = targetMean[0]! - a * sourceMean[0]! + b * sourceMean[1]!;
  const ty = targetMean[1]! - b * sourceMean[0]! - a * sourceMean[1]!;
  const scaleSquared = a * a + b * b;
  if (!Number.isFinite(scaleSquared) || scaleSquared < 1e-8) {
    throw new Error("Face landmarks do not support stable alignment.");
  }
  const inverseScaleSquared = 1 / scaleSquared;
  const output = Buffer.alloc(FACE_SIZE * FACE_SIZE * 3);

  for (let y = 0; y < FACE_SIZE; y += 1) {
    for (let x = 0; x < FACE_SIZE; x += 1) {
      const translatedX = x - tx;
      const translatedY = y - ty;
      const sourceX = (a * translatedX + b * translatedY) * inverseScaleSquared;
      const sourceY = (-b * translatedX + a * translatedY) * inverseScaleSquared;
      const x0 = Math.floor(sourceX);
      const y0 = Math.floor(sourceY);
      if (x0 < 0 || y0 < 0 || x0 + 1 >= image.width || y0 + 1 >= image.height) continue;
      const dx = sourceX - x0;
      const dy = sourceY - y0;
      const topLeft = (y0 * image.width + x0) * 3;
      const topRight = topLeft + 3;
      const bottomLeft = topLeft + image.width * 3;
      const bottomRight = bottomLeft + 3;
      const outputOffset = (y * FACE_SIZE + x) * 3;
      for (let channel = 0; channel < 3; channel += 1) {
        const top = image.data[topLeft + channel]! * (1 - dx) + image.data[topRight + channel]! * dx;
        const bottom = image.data[bottomLeft + channel]! * (1 - dx) + image.data[bottomRight + channel]! * dx;
        output[outputOffset + channel] = Math.max(0, Math.min(255, Math.round(top * (1 - dy) + bottom * dy)));
      }
    }
  }
  return output;
}

function assessFaceQuality(aligned: Buffer) {
  let brightness = 0;
  const grayscale = new Float32Array(FACE_SIZE * FACE_SIZE);
  for (let index = 0; index < FACE_SIZE * FACE_SIZE; index += 1) {
    const offset = index * 3;
    const value = aligned[offset]! * 0.299 + aligned[offset + 1]! * 0.587 + aligned[offset + 2]! * 0.114;
    grayscale[index] = value;
    brightness += value;
  }
  brightness /= FACE_SIZE * FACE_SIZE;
  let laplacianSum = 0;
  let laplacianSquared = 0;
  let samples = 0;
  for (let y = 1; y < FACE_SIZE - 1; y += 1) {
    for (let x = 1; x < FACE_SIZE - 1; x += 1) {
      const index = y * FACE_SIZE + x;
      const laplacian = 4 * grayscale[index]!
        - grayscale[index - 1]!
        - grayscale[index + 1]!
        - grayscale[index - FACE_SIZE]!
        - grayscale[index + FACE_SIZE]!;
      laplacianSum += laplacian;
      laplacianSquared += laplacian * laplacian;
      samples += 1;
    }
  }
  const sharpness = samples ? laplacianSquared / samples - (laplacianSum / samples) ** 2 : 0;
  return { brightness, sharpness };
}

async function loadRawRgb(imageBytes: Buffer): Promise<RawImage> {
  const sharp = await getSharp();
  const { data, info } = await sharp.default(imageBytes, {
    failOn: "error",
    limitInputPixels: MAX_INPUT_PIXELS,
  })
    .rotate()
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (
    info.width < 128 || info.height < 128
    || info.width * info.height > MAX_INPUT_PIXELS
    || info.channels !== 3
  ) {
    throw new Error("Image dimensions are too small or unsupported for face review.");
  }
  return { data, width: info.width, height: info.height };
}

function cropRawRgb(image: RawImage, left: number, top: number, width: number, height: number): RawImage {
  const output = Buffer.alloc(width * height * 3);
  for (let row = 0; row < height; row += 1) {
    const sourceStart = ((top + row) * image.width + left) * 3;
    image.data.copy(output, row * width * 3, sourceStart, sourceStart + width * 3);
  }
  return { data: output, width, height };
}

async function detectFaces(image: RawImage) {
  await initializeFaceRecognitionModels();
  const sharp = await getSharp();
  const scale = Math.min(INPUT_SIZE / image.width, INPUT_SIZE / image.height);
  const resizedWidth = Math.max(1, Math.round(image.width * scale));
  const resizedHeight = Math.max(1, Math.round(image.height * scale));
  const padLeft = Math.floor((INPUT_SIZE - resizedWidth) / 2);
  const padTop = Math.floor((INPUT_SIZE - resizedHeight) / 2);
  const { data, info } = await sharp.default(image.data, {
    raw: { width: image.width, height: image.height, channels: 3 },
  })
    .resize(INPUT_SIZE, INPUT_SIZE, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 1 },
    })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== INPUT_SIZE || info.height !== INPUT_SIZE || info.channels !== 3) {
    throw new Error("YuNet preprocessing did not produce a 640x640 RGB frame.");
  }
  const ort = await import("onnxruntime-node");
  const inputName = yunetSession?.inputNames[0];
  if (!yunetSession || !inputName) throw new Error("YuNet model is not available.");
  const inputData = await tensorizeRgbForOnnxInWorker(data, INPUT_SIZE, 1, true);
  const outputs = await yunetSession.run({
    [inputName]: new ort.Tensor("float32", inputData, [1, 3, INPUT_SIZE, INPUT_SIZE]),
  });
  const faces = decodeYuNetOutputs(outputs as Record<string, TensorOutput>)
    .map((face) => {
      const mappedLeft = (face.bbox[0] - padLeft) / scale;
      const mappedTop = (face.bbox[1] - padTop) / scale;
      const mappedRight = (face.bbox[0] + face.bbox[2] - padLeft) / scale;
      const mappedBottom = (face.bbox[1] + face.bbox[3] - padTop) / scale;
      const left = Math.max(0, Math.min(image.width, mappedLeft));
      const top = Math.max(0, Math.min(image.height, mappedTop));
      const right = Math.max(left, Math.min(image.width, mappedRight));
      const bottom = Math.max(top, Math.min(image.height, mappedBottom));
      return {
        bbox: [left, top, right - left, bottom - top] as [number, number, number, number],
        landmarks: face.landmarks.map(([x, y]) => [
          (x - padLeft) / scale,
          (y - padTop) / scale,
        ] as [number, number]),
        score: face.score,
      };
    })
    .filter((face) => face.bbox[2] >= 1 && face.bbox[3] >= 1);
  return faces;
}

async function embedDetectedFace(image: RawImage, face: YuNetFace) {
  const aligned = alignFace(image, face.landmarks);
  const quality = assessFaceQuality(aligned);
  if (quality.brightness < 20 || quality.brightness > 238) {
    throw new Error("Face photo is too dark or overexposed; provide a clear, evenly lit image.");
  }
  if (quality.sharpness < 12) {
    throw new Error("Face photo is too blurry; provide a sharper image.");
  }

  const ort = await import("onnxruntime-node");
  const inputName = sfaceSession?.inputNames[0];
  const outputName = sfaceSession?.outputNames[0];
  if (!sfaceSession || !inputName || !outputName) throw new Error("SFace model is not available.");
  const inputData = await tensorizeRgbForOnnxInWorker(aligned, FACE_SIZE, 1);
  const output = await sfaceSession.run({
    [inputName]: new ort.Tensor("float32", inputData, [1, 3, FACE_SIZE, FACE_SIZE]),
  });
  const tensor = output[outputName];
  if (!tensor || !(tensor.data instanceof Float32Array) || tensor.data.length !== 128) {
    throw new Error("SFace did not return a 128-dimensional embedding.");
  }
  return { embedding: normalizeEmbedding([...tensor.data]), aligned };
}

function normalizeEmbedding(embedding: number[]) {
  if (embedding.length !== 128 || embedding.some((value) => !Number.isFinite(value))) {
    throw new Error("The facial embedding is invalid.");
  }
  const norm = Math.sqrt(embedding.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || norm < 1e-10) throw new Error("The facial embedding has no usable signal.");
  return embedding.map((value) => value / norm);
}

export function cosineSimilarity(left: number[], right: number[]) {
  if (left.length !== right.length || left.length !== 128) return null;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm < 1e-10 || rightNorm < 1e-10) return null;
  return Math.max(-1, Math.min(1, dot / Math.sqrt(leftNorm * rightNorm)));
}

export function encryptFaceEmbedding(embedding: number[], secret = process.env["SESSION_SECRET"]): string {
  if (!secret || secret.length < 32) throw new Error("SESSION_SECRET is unavailable for biometric encryption.");
  const key = Buffer.from(hkdfSync(
    "sha256",
    Buffer.from(secret, "utf8"),
    Buffer.from("VisionTrack-AI", "utf8"),
    Buffer.from("face-embedding-encryption-v1", "utf8"),
    32,
  ));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(normalizeEmbedding(embedding)), "utf8")),
    cipher.final(),
  ]);
  return `v1.${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptFaceEmbedding(value: string, secret = process.env["SESSION_SECRET"]): number[] {
  if (!secret || secret.length < 32) throw new Error("SESSION_SECRET is unavailable for biometric encryption.");
  const [version, ivText, tagText, dataText] = value.split(".");
  if (version !== "v1" || !ivText || !tagText || !dataText) {
    throw new Error("The stored biometric embedding uses an unsupported encryption format.");
  }
  const key = Buffer.from(hkdfSync(
    "sha256",
    Buffer.from(secret, "utf8"),
    Buffer.from("VisionTrack-AI", "utf8"),
    Buffer.from("face-embedding-encryption-v1", "utf8"),
    32,
  ));
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivText, "base64url"));
  decipher.setAuthTag(Buffer.from(tagText, "base64url"));
  const decoded = Buffer.concat([
    decipher.update(Buffer.from(dataText, "base64url")),
    decipher.final(),
  ]).toString("utf8");
  const parsed: unknown = JSON.parse(decoded);
  if (
    !Array.isArray(parsed)
    || parsed.length !== 128
    || parsed.some((value) => typeof value !== "number" || !Number.isFinite(value))
  ) {
    throw new Error("The stored biometric embedding is malformed.");
  }
  return parsed as number[];
}

export async function enrollFaceReference(imageBytes: Buffer): Promise<number[]> {
  const image = await loadRawRgb(imageBytes);
  const faces = await detectFaces(image);
  if (faces.length !== 1) {
    throw new Error(faces.length === 0
      ? "This photo has no clear detectable face."
      : "This photo contains more than one face; submit one person per photo.");
  }
  const face = faces[0]!;
  if (face.score < 0.70 || face.bbox[2] < 48 || face.bbox[3] < 48) {
    throw new Error("The face is too small or unclear; use a closer, front-facing photo.");
  }
  return (await embedDetectedFace(image, face)).embedding;
}

export async function inferFaceForPerson(
  nodeId: string,
  frameBytes: Buffer,
  person: FacePersonBox,
): Promise<FaceInferenceResult | null> {
  const now = Date.now();
  if (lastNodeInferenceAt.size > 512) {
    for (const [knownNodeId, lastSeenAt] of lastNodeInferenceAt) {
      if (now - lastSeenAt > 60 * 60 * 1000) lastNodeInferenceAt.delete(knownNodeId);
    }
    if (lastNodeInferenceAt.size > 512) {
      const oldest = [...lastNodeInferenceAt.entries()]
        .sort((a, b) => a[1] - b[1])
        .slice(0, lastNodeInferenceAt.size - 384);
      for (const [knownNodeId] of oldest) lastNodeInferenceAt.delete(knownNodeId);
    }
  }
  const interval = 1000 / FACE_MATCH_MAX_FPS;
  if (
    nodeLocks.has(nodeId)
    || activeFaceInferences >= MAX_FACE_PROCESSING_CONCURRENCY
    || now - (lastNodeInferenceAt.get(nodeId) ?? 0) < interval
  ) {
    return null;
  }
  nodeLocks.add(nodeId);
  activeFaceInferences += 1;
  lastNodeInferenceAt.set(nodeId, now);

  try {
    const startedAt = performance.now();
    const image = await loadRawRgb(frameBytes);
    const [personX, personY, personWidth, personHeight] = person.bbox;
    const centerX = Math.round((personX + personWidth / 2) * image.width);
    const sourceTop = Math.round(personY * image.height);
    const sourceWidth = Math.round(personWidth * image.width);
    const sourceHeight = Math.round(personHeight * image.height * 0.58);
    const paddingX = Math.round(sourceWidth * 0.12);
    const paddingY = Math.round(sourceHeight * 0.08);
    const left = Math.max(0, centerX - Math.floor(sourceWidth / 2) - paddingX);
    const top = Math.max(0, sourceTop - paddingY);
    const right = Math.min(image.width, centerX + Math.ceil(sourceWidth / 2) + paddingX);
    const bottom = Math.min(image.height, sourceTop + sourceHeight + paddingY);
    const cropWidth = right - left;
    const cropHeight = bottom - top;
    if (cropWidth < 48 || cropHeight < 48) return null;

    const crop = cropRawRgb(image, left, top, cropWidth, cropHeight);
    const faces = await detectFaces(crop);
    if (faces.length !== 1) return null;
    const face = faces[0]!;
    const faceWidth = face.bbox[2];
    const faceHeight = face.bbox[3];
    if (face.score < FACE_SCORE_THRESHOLD || faceWidth < 32 || faceHeight < 32) return null;
    const { embedding, aligned } = await embedDetectedFace(crop, face);
    return {
      embedding,
      reviewCrop: aligned,
      bbox: [
        (left + face.bbox[0]) / image.width,
        (top + face.bbox[1]) / image.height,
        faceWidth / image.width,
        faceHeight / image.height,
      ],
      faceScore: face.score,
      inferenceMs: performance.now() - startedAt,
    };
  } finally {
    nodeLocks.delete(nodeId);
    activeFaceInferences = Math.max(0, activeFaceInferences - 1);
  }
}

export async function createFaceMatchEvidenceSnapshot(
  alignedFace: Buffer,
  similarity: number,
): Promise<Buffer> {
  const sharp = await getSharp();
  const outputSize = 448;
  const svg = Buffer.from(
    `<svg width="${outputSize}" height="${outputSize}" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="2" width="${outputSize - 4}" height="${outputSize - 4}" fill="none" stroke="#ffd23f" stroke-width="6"/><rect x="0" y="0" width="${outputSize}" height="42" fill="#111820" fill-opacity=".9"/><text x="10" y="28" fill="#ffd23f" font-family="sans-serif" font-size="18" font-weight="700">POTENTIAL MATCH · ${Math.round(similarity * 100)}% SIMILARITY</text></svg>`,
  );
  if (alignedFace.length !== FACE_SIZE * FACE_SIZE * 3) {
    throw new Error("The private review crop has invalid dimensions.");
  }
  return sharp.default(alignedFace, {
    raw: { width: FACE_SIZE, height: FACE_SIZE, channels: 3 },
  })
    .resize(outputSize, outputSize, { fit: "fill", kernel: "nearest" })
    .composite([{ input: svg, left: 0, top: 0 }])
    .jpeg({ quality: 76, mozjpeg: true })
    .toBuffer();
}
