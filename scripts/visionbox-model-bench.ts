import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { benchmarkYoloFrame } from "../server/yolo";

const MODEL_REVISION = "f6e6632dd00304494343d672b093bd0e9ee99a47";
const MODEL_416_URL = `https://huggingface.co/vitorsalomao/yolo11n-onnx/resolve/${MODEL_REVISION}/yolo11n_416.onnx?download=true`;
const MODEL_416_SHA256 = "5c1693d60aa16efe327e134301005fb3f01d8aea2e45e00fe34ba347df691d4c";
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempModelPath = path.join(os.tmpdir(), `visiontrack-yolo11n-416-${process.pid}.onnx`);
const assetNames = [
  "crowd-cv.jpg",
  "crosswalk-cv.jpg",
  "street-cv.jpg",
  "night-cv.jpg",
  "bus-station.jpg",
  "sidewalk.jpg",
  "traffic-hud.jpg",
  "aerial-v2x.jpg",
];

function percentile(values: number[], percentileValue: number): number | null {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.min(ordered.length - 1, Math.floor((percentileValue / 100) * ordered.length))] ?? null;
}

function intersectionOverUnion(
  a: { bbox: [number, number, number, number] },
  b: { bbox: [number, number, number, number] },
): number {
  const [ax, ay, aw, ah] = a.bbox;
  const [bx, by, bw, bh] = b.bbox;
  const left = Math.max(ax, bx);
  const top = Math.max(ay, by);
  const right = Math.min(ax + aw, bx + bw);
  const bottom = Math.min(ay + ah, by + bh);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const union = aw * ah + bw * bh - intersection;
  return union > 0 ? intersection / union : 0;
}

try {
  const model640Path = path.join(appRoot, "server", "models", "yolo11n.onnx");
  const model640Bytes = await readFile(model640Path);
  const response = await fetch(MODEL_416_URL);
  if (!response.ok) throw new Error(`Could not fetch the pinned 416 model (HTTP ${response.status}).`);
  const model416Bytes = Buffer.from(await response.arrayBuffer());
  const checksum = createHash("sha256").update(model416Bytes).digest("hex");
  if (checksum !== MODEL_416_SHA256) throw new Error("The downloaded 416 model did not match its pinned SHA-256.");
  await writeFile(tempModelPath, model416Bytes, { flag: "wx" });

  const ort = await import("onnxruntime-node");
  const sessionOptions = { executionProviders: ["cpu"], graphOptimizationLevel: "all" as const, intraOpNumThreads: 2 };
  const session416 = await ort.InferenceSession.create(tempModelPath, sessionOptions);
  const session640 = await ort.InferenceSession.create(model640Path, sessionOptions);
  const sharp = (await import("sharp")).default;
  const timings = { "416": [] as number[], "640": [] as number[] };
  const stageTimings = {
    "416": { preprocessing: [] as number[], tensorBuild: [] as number[], postprocessing: [] as number[] },
    "640": { preprocessing: [] as number[], tensorBuild: [] as number[], postprocessing: [] as number[] },
  };
  let totalBaselineDetections = 0;
  let total416Matches = 0;
  let total416Detections = 0;

  try {
    const preparedFrames = await Promise.all(assetNames.map(async (name) => {
      const source = await readFile(path.join(appRoot, "src", "assets", name));
      return sharp(source).resize(640, 480, { fit: "cover" }).jpeg({ quality: 82 }).toBuffer();
    }));

    // Warm both sessions before recording sample timings.
    await benchmarkYoloFrame(preparedFrames[0]!, session416, 416);
    await benchmarkYoloFrame(preparedFrames[0]!, session640, 640);

    for (const frame of preparedFrames) {
      const [result416, result640] = await Promise.all([
        benchmarkYoloFrame(frame, session416, 416),
        benchmarkYoloFrame(frame, session640, 640),
      ]);
      timings["416"].push(result416.inferenceMs);
      timings["640"].push(result640.inferenceMs);
      stageTimings["416"].preprocessing.push(result416.preprocessingMs);
      stageTimings["416"].tensorBuild.push(result416.tensorBuildMs);
      stageTimings["416"].postprocessing.push(result416.postprocessingMs);
      stageTimings["640"].preprocessing.push(result640.preprocessingMs);
      stageTimings["640"].tensorBuild.push(result640.tensorBuildMs);
      stageTimings["640"].postprocessing.push(result640.postprocessingMs);
      const baseline = result640.detections.filter((detection) => detection.confidence >= 0.25);
      const candidate = result416.detections.filter((detection) => detection.confidence >= 0.25);
      totalBaselineDetections += baseline.length;
      total416Detections += candidate.length;
      const matchedCandidateIndices = new Set<number>();
      for (const detection of baseline) {
        const matchIndex = candidate.findIndex((other, index) =>
          !matchedCandidateIndices.has(index)
          && other.classId === detection.classId
          && intersectionOverUnion(other, detection) >= 0.5,
        );
        if (matchIndex >= 0) {
          total416Matches += 1;
          matchedCandidateIndices.add(matchIndex);
        }
      }
    }

    const summarize = (values: number[]) => ({
      samples: values.length,
      meanMs: Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1)),
      medianMs: Number(percentile(values, 50)?.toFixed(1)),
      p95Ms: Number(percentile(values, 95)?.toFixed(1)),
    });
    console.log(JSON.stringify({
      result: "passed",
      modelRevision: MODEL_REVISION,
      model416Sha256: checksum,
      frameSamples: assetNames.length,
      frameSize: "640x480 JPEG",
      inference: {
        "320": "not available: the pinned model repository has no 320x320 export; no synthetic runtime-size result reported",
        "416": summarize(timings["416"]),
        "640": summarize(timings["640"]),
      },
      preprocessingAndPostprocessing: {
        "416": {
          preprocessing: summarize(stageTimings["416"].preprocessing),
          tensorBuildInWorker: summarize(stageTimings["416"].tensorBuild),
          postprocessing: summarize(stageTimings["416"].postprocessing),
        },
        "640": {
          preprocessing: summarize(stageTimings["640"].preprocessing),
          tensorBuildInWorker: summarize(stageTimings["640"].tensorBuild),
          postprocessing: summarize(stageTimings["640"].postprocessing),
        },
      },
      "416Vs640Agreement": {
        comparedAgainst: "640 detections, confidence >= 0.25, class and IoU >= 0.50",
        matched640Detections: total416Matches,
        total640Detections: totalBaselineDetections,
        baselineAgreementPercent: totalBaselineDetections
          ? Number((total416Matches / totalBaselineDetections * 100).toFixed(1))
          : null,
        total416Detections,
        note: "Agreement with the 640 model is not ground-truth accuracy or identity verification.",
      },
      recommendation: "Keep the existing 640x640 production input until representative labeled data and a supported 320 export are available.",
    }));
  } finally {
    await Promise.all([session416.release(), session640.release()]);
  }
} finally {
  await rm(tempModelPath, { force: true });
}
