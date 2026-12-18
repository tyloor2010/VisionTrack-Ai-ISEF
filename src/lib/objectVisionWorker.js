import { FilesetResolver, ObjectDetector } from "@mediapipe/tasks-vision";

let objectDetector;
let delegate = "CPU";

const scope = self;
const wasmBase = new URL(
  `${import.meta.env.BASE_URL}models/object-detector/`,
  scope.location.origin,
).href;
const modelAssetPath = new URL(
  `${import.meta.env.BASE_URL}models/efficientdet_lite2.tflite`,
  scope.location.origin,
).href;
async function loadFileset() {
  const wasmModuleUrl = new URL("vision_wasm_module_internal.js", wasmBase).href;
  await import(/* @vite-ignore */ wasmModuleUrl);
  return FilesetResolver.forVisionTasks(wasmBase, true);
}

async function createDetectorWithTimeout(fileset, selectedDelegate, options, timeoutMs) {
  let timedOut = false;
  let timeoutId;
  const creation = ObjectDetector.createFromOptions(fileset, {
    ...options,
    baseOptions: { modelAssetPath, delegate: selectedDelegate },
  }).then((detector) => {
    if (timedOut) {
      detector.close();
      return null;
    }
    return detector;
  });

  try {
    const detector = await Promise.race([
      creation,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          reject(
            new Error(
              `${selectedDelegate} ObjectDetector initialization timed out after ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
    if (!detector) {
      throw new Error(
        `${selectedDelegate} ObjectDetector finished after its initialization timeout`,
      );
    }
    return detector;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function initialize() {
  try {
    const fileset = await loadFileset();
    const options = {
      runningMode: "VIDEO",
      scoreThreshold: 0.30,
      maxResults: 30,
    };
    const failures = [];

    for (const selectedDelegate of ["GPU", "CPU"]) {
      try {
        const timeoutMs = selectedDelegate === "GPU" ? 10_000 : 60_000;
        objectDetector = await createDetectorWithTimeout(
          fileset,
          selectedDelegate,
          options,
          timeoutMs,
        );
        delegate = selectedDelegate;
        break;
      } catch (error) {
        objectDetector?.close();
        objectDetector = undefined;
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${selectedDelegate}: ${message}`);
        console.error(`[EfficientDet] ${selectedDelegate} initialization failed: ${message}`);
      }
    }

    if (!objectDetector) {
      throw new Error(
        `ObjectDetector could not initialize with GPU or CPU (${failures.join(" | ")})`,
      );
    }

    console.info(`[EfficientDet] Ready with ${delegate}; model: ${modelAssetPath}`);
    scope.postMessage({ type: "ready", delegate });
  } catch (error) {
    objectDetector?.close();
    objectDetector = undefined;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[EfficientDet] Local initialization failed: ${message}`);
    scope.postMessage({ type: "init-error", message });
  }
}

function intersectionOverUnion(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const union = a.width * a.height + b.width * b.height - intersection;
  return union > 0 ? intersection / union : 0;
}

function mapDetections(
  detections,
  offsetX,
  offsetY,
  frameWidth,
  frameHeight,
  inputWidth,
  inputHeight,
) {
  return detections.flatMap((detection) => {
    const box = detection.boundingBox;
    const category = detection.categories[0];
    if (!box || !category) return [];
    const className = category.categoryName || category.displayName || "object";
    const minimumScore = 0.3;
    if (category.score < minimumScore) return [];
    const scaleX = frameWidth / inputWidth;
    const scaleY = frameHeight / inputHeight;
    const left = Math.max(0, Math.min(frameWidth, (box.originX + offsetX) * scaleX));
    const top = Math.max(0, Math.min(frameHeight, (box.originY + offsetY) * scaleY));
    const right = Math.max(
      left,
      Math.min(frameWidth, (box.originX + box.width + offsetX) * scaleX),
    );
    const bottom = Math.max(
      top,
      Math.min(frameHeight, (box.originY + box.height + offsetY) * scaleY),
    );
    if (right <= left || bottom <= top) return [];
    return [{
      bbox: {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
      },
      className,
      score: category.score,
    }];
  });
}

function suppressDuplicates(objects) {
  const kept = [];
  for (const object of [...objects].sort((a, b) => b.score - a.score)) {
    if (kept.some((candidate) =>
      candidate.className === object.className
      && intersectionOverUnion(candidate.bbox, object.bbox) > 0.45,
    )) continue;
    kept.push(object);
  }
  return kept;
}

scope.onmessage = async (event) => {
  const message = event.data;
  if (message.type === "initialize") {
    await initialize();
    return;
  }

  if (message.type !== "frame") return;
  const { id, bitmap, timestamp, includeCenterCrop, frameWidth, frameHeight } = message;
  try {
    if (!objectDetector) throw new Error("EfficientDet object model is not initialized");
    if (
      typeof id !== "number" || !bitmap || bitmap.width <= 0 || bitmap.height <= 0
      || !Number.isFinite(frameWidth) || !Number.isFinite(frameHeight)
      || frameWidth <= 0 || frameHeight <= 0
    ) {
      throw new Error("Object frame payload is missing a valid bitmap or frame dimensions");
    }
    const objects = mapDetections(
      objectDetector.detectForVideo(bitmap, timestamp).detections,
      0,
      0,
      frameWidth,
      frameHeight,
      bitmap.width,
      bitmap.height,
    );
    if (includeCenterCrop) {
      const cropWidth = Math.max(1, Math.round(bitmap.width * 0.55));
      const cropHeight = Math.max(1, Math.round(bitmap.height * 0.55));
      const cropX = Math.round((bitmap.width - cropWidth) / 2);
      const cropY = Math.round((bitmap.height - cropHeight) / 2);
      let crop;
      try {
        crop = await createImageBitmap(bitmap, cropX, cropY, cropWidth, cropHeight);
        const cropDetections = objectDetector.detectForVideo(crop, timestamp + 0.01).detections;
        objects.push(...mapDetections(
          cropDetections,
          cropX,
          cropY,
          frameWidth,
          frameHeight,
          bitmap.width,
          bitmap.height,
        ));
      } catch (error) {
        console.warn(`[EfficientDet] Center-crop pass failed; retaining full-frame detections: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        crop?.close();
      }
    }
    scope.postMessage({ type: "objects", id, objects: suppressDuplicates(objects) });
  } catch (error) {
    console.error(`[EfficientDet] Frame ${String(id)} failed: ${error instanceof Error ? error.message : String(error)}`);
    scope.postMessage({
      type: "frame-error",
      id,
      message: error instanceof Error ? error.message : "Object detection failed",
    });
  } finally {
    bitmap.close();
  }
};
