import { useEffect, useRef, useState } from "react";
import {
  decodeYoloSegmentation,
  getPrototypeMaskShape,
  YOLO_SEGMENTATION_INPUT_SIZE,
  type LetterboxTransform,
  type YoloSegDetection,
} from "@/lib/yoloSegmentation";

type Props = {
  source: HTMLVideoElement | HTMLImageElement | null;
  active: boolean;
  mirror: boolean;
  mode: "boxes" | "masks";
};

const MODEL_URL = `${import.meta.env.BASE_URL}models/yolov8n-seg.onnx`;
const MIN_INFERENCE_INTERVAL_MS = 300;
const MASK_COLORS = [
  ...Array.from({ length: 80 }, (_, classId) => {
    const hue = (classId * 137.50776405) % 360;
    const saturation = 0.78;
    const lightness = 0.58;
    const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
    const section = hue / 60;
    const second = chroma * (1 - Math.abs((section % 2) - 1));
    const [red, green, blue] =
      section < 1
        ? [chroma, second, 0]
        : section < 2
          ? [second, chroma, 0]
          : section < 3
            ? [0, chroma, second]
            : section < 4
              ? [0, second, chroma]
              : section < 5
                ? [second, 0, chroma]
                : [chroma, 0, second];
    const offset = lightness - chroma / 2;
    return [red, green, blue].map((channel) => Math.round((channel + offset) * 255)) as [
      number,
      number,
      number,
    ];
  }),
];

async function loadSession() {
  const [ort, wasmMjs, wasmBinary] = await Promise.all([
    import("onnxruntime-web/wasm"),
    import("onnxruntime-web/ort-wasm-simd-threaded.mjs?url"),
    import("onnxruntime-web/ort-wasm-simd-threaded.wasm?url"),
  ]);
  ort.env.wasm.numThreads = window.crossOriginIsolated ? 2 : 1;
  ort.env.wasm.proxy = true;
  ort.env.wasm.wasmPaths = {
    mjs: wasmMjs.default,
    wasm: wasmBinary.default,
  };
  return ort.InferenceSession.create(MODEL_URL, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
}

function getSourceSize(source: HTMLVideoElement | HTMLImageElement) {
  return source instanceof HTMLVideoElement
    ? { width: source.videoWidth, height: source.videoHeight }
    : { width: source.naturalWidth, height: source.naturalHeight };
}

function drawLetterboxedInput(
  source: HTMLVideoElement | HTMLImageElement,
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
): LetterboxTransform | null {
  const { width: sourceWidth, height: sourceHeight } = getSourceSize(source);
  if (sourceWidth <= 0 || sourceHeight <= 0) return null;

  const scale = Math.min(
    YOLO_SEGMENTATION_INPUT_SIZE / sourceWidth,
    YOLO_SEGMENTATION_INPUT_SIZE / sourceHeight,
  );
  const drawWidth = sourceWidth * scale;
  const drawHeight = sourceHeight * scale;
  const padX = (YOLO_SEGMENTATION_INPUT_SIZE - drawWidth) / 2;
  const padY = (YOLO_SEGMENTATION_INPUT_SIZE - drawHeight) / 2;
  if (
    canvas.width !== YOLO_SEGMENTATION_INPUT_SIZE ||
    canvas.height !== YOLO_SEGMENTATION_INPUT_SIZE
  ) {
    canvas.width = YOLO_SEGMENTATION_INPUT_SIZE;
    canvas.height = YOLO_SEGMENTATION_INPUT_SIZE;
  }
  context.fillStyle = "#727272";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, padX, padY, drawWidth, drawHeight);
  return { scale, padX, padY, sourceWidth, sourceHeight };
}

function makeInputTensor(
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  input: Float32Array,
): Float32Array {
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  const planeSize = canvas.width * canvas.height;
  for (let pixel = 0; pixel < planeSize; pixel += 1) {
    const sourceIndex = pixel * 4;
    input[pixel] = (pixels[sourceIndex] ?? 0) / 255;
    input[planeSize + pixel] = (pixels[sourceIndex + 1] ?? 0) / 255;
    input[planeSize * 2 + pixel] = (pixels[sourceIndex + 2] ?? 0) / 255;
  }
  return input;
}

function maskColor(classId: number) {
  return MASK_COLORS[classId % MASK_COLORS.length]!;
}

function drawDetections(
  canvas: HTMLCanvasElement,
  sourceSize: { width: number; height: number },
  detections: YoloSegDetection[],
  transform: LetterboxTransform,
  mode: Props["mode"],
  mirror: boolean,
  maskCanvas: HTMLCanvasElement,
  maskContext: CanvasRenderingContext2D | null,
  maskImage: ImageData | null,
) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create the segmentation overlay canvas.");
  if (canvas.width !== sourceSize.width || canvas.height !== sourceSize.height) {
    canvas.width = sourceSize.width;
    canvas.height = sourceSize.height;
  }
  context.clearRect(0, 0, canvas.width, canvas.height);

  for (const detection of detections) {
    const color = maskColor(detection.classId);
    const colorCss = `rgb(${color[0]} ${color[1]} ${color[2]})`;
    const boxX = mirror ? canvas.width - detection.box.x - detection.box.width : detection.box.x;

    if (mode === "masks" && detection.mask) {
      if (!maskContext || !maskImage) {
        throw new Error("Could not create the segmentation mask canvas.");
      }
      const data = maskImage.data;
      for (let pixel = 0; pixel < detection.mask.length; pixel += 1) {
        const alpha = (detection.mask[pixel] ?? 0) >= 0.45 ? 102 : 0;
        const index = pixel * 4;
        data[index] = color[0];
        data[index + 1] = color[1];
        data[index + 2] = color[2];
        data[index + 3] = alpha;
      }
      maskContext.putImageData(maskImage, 0, 0);

      context.save();
      if (mirror) {
        context.translate(canvas.width, 0);
        context.scale(-1, 1);
      }
      context.beginPath();
      context.rect(detection.box.x, detection.box.y, detection.box.width, detection.box.height);
      context.clip();
      context.drawImage(
        maskCanvas,
        -transform.padX / transform.scale,
        -transform.padY / transform.scale,
        YOLO_SEGMENTATION_INPUT_SIZE / transform.scale,
        YOLO_SEGMENTATION_INPUT_SIZE / transform.scale,
      );
      context.restore();
    }

    context.save();
    context.strokeStyle = colorCss;
    context.lineWidth = Math.max(2, canvas.width / 640);
    context.strokeRect(boxX, detection.box.y, detection.box.width, detection.box.height);
    context.font = `600 ${Math.max(12, canvas.width / 60)}px sans-serif`;
    const label = `${detection.label}: ${Math.round(detection.score * 100)}%`;
    const labelWidth = Math.min(canvas.width, context.measureText(label).width + 12);
    const labelX = Math.max(0, Math.min(boxX, canvas.width - labelWidth));
    const labelY = Math.max(0, detection.box.y - 24);
    context.fillStyle = "rgba(10, 15, 20, 0.88)";
    context.fillRect(labelX, labelY, labelWidth, 22);
    context.fillStyle = "#fff";
    context.fillText(label, labelX + 6, labelY + 15, Math.max(0, labelWidth - 12));
    context.restore();
  }
}

export function YoloSegmentationOverlay({ source, active, mirror, mode }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const modeRef = useRef(mode);
  const mirrorRef = useRef(mirror);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState("");
  modeRef.current = mode;
  mirrorRef.current = mirror;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!active || !source) {
      canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
      setStatus("idle");
      setError("");
      return;
    }

    let stopped = false;
    let timer: number | null = null;
    let loadTimer: number | null = null;
    let session: import("onnxruntime-web").InferenceSession | null = null;
    let inferenceInFlight = false;
    let lastInferenceAt = 0;
    setStatus("loading");
    setError("");

    const inputCanvas = document.createElement("canvas");
    const maskCanvas = document.createElement("canvas");
    const inputContext = inputCanvas.getContext("2d", { willReadFrequently: true });
    if (!inputContext) throw new Error("Could not create the YOLO input canvas.");
    let inputBuffer = new Float32Array(
      YOLO_SEGMENTATION_INPUT_SIZE * YOLO_SEGMENTATION_INPUT_SIZE * 3,
    );
    let maskContext: CanvasRenderingContext2D | null = null;
    let maskImage: ImageData | null = null;

    const releaseSession = () => {
      const currentSession = session;
      session = null;
      if (currentSession) {
        void currentSession.release().catch((caught: unknown) => {
          console.error("Could not release the YOLO segmentation session:", caught);
        });
      }
    };

    const scheduleNextFrame = (delay: number) => {
      if (stopped) return;
      timer = window.setTimeout(() => void runFrame(), delay);
    };

    const runFrame = async () => {
      const currentSession = session;
      if (stopped || !currentSession || inferenceInFlight) return;
      if (document.hidden) {
        scheduleNextFrame(MIN_INFERENCE_INTERVAL_MS);
        return;
      }
      const elapsedSinceStart = performance.now() - lastInferenceAt;
      if (elapsedSinceStart < MIN_INFERENCE_INTERVAL_MS) {
        scheduleNextFrame(MIN_INFERENCE_INTERVAL_MS - elapsedSinceStart);
        return;
      }

      inferenceInFlight = true;
      lastInferenceAt = performance.now();
      let retryDelay = 0;
      try {
        const transform = drawLetterboxedInput(source, inputCanvas, inputContext);
        if (!transform) {
          return;
        }
        if (stopped) return;
        const ort = await import("onnxruntime-web/wasm");
        if (stopped) return;
        if (inputBuffer.byteLength === 0) {
          inputBuffer = new Float32Array(
            YOLO_SEGMENTATION_INPUT_SIZE * YOLO_SEGMENTATION_INPUT_SIZE * 3,
          );
        }
        const input = new ort.Tensor(
          "float32",
          makeInputTensor(inputCanvas, inputContext, inputBuffer),
          [
            1,
            3,
            YOLO_SEGMENTATION_INPUT_SIZE,
            YOLO_SEGMENTATION_INPUT_SIZE,
          ],
        );
        const outputs = await currentSession.run({ [currentSession.inputNames[0]!]: input });
        if (stopped) return;

        const outputTensors = Object.values(outputs);
        const detectionTensor = outputTensors.find((tensor) => tensor.dims.length === 3);
        const prototypeTensor = outputTensors.find((tensor) => tensor.dims.length === 4);
        if (!detectionTensor || !prototypeTensor) {
          throw new Error(
            "The ONNX model must return YOLO detections and segmentation prototypes.",
          );
        }
        const detectionData = detectionTensor.data;
        const prototypeData = prototypeTensor.data;
        if (!(detectionData instanceof Float32Array) || !(prototypeData instanceof Float32Array)) {
          throw new Error("The YOLO segmentation model must return float32 tensors.");
        }
        const detections = decodeYoloSegmentation(
          { data: detectionData, dims: detectionTensor.dims },
          { data: prototypeData, dims: prototypeTensor.dims },
          transform,
          modeRef.current === "masks",
        );
        const { width, height } = getSourceSize(source);
        if (modeRef.current === "masks" && detections.some((detection) => detection.mask)) {
          const { height: maskHeight, width: maskWidth } = getPrototypeMaskShape(
            prototypeTensor.dims,
          );
          if (maskCanvas.width !== maskWidth || maskCanvas.height !== maskHeight) {
            maskCanvas.width = maskWidth;
            maskCanvas.height = maskHeight;
            maskContext = maskCanvas.getContext("2d");
            maskImage = maskContext?.createImageData(maskWidth, maskHeight) ?? null;
          }
          if (!maskContext || !maskImage)
            throw new Error("Could not create the segmentation mask canvas.");
        }
        drawDetections(
          canvas,
          { width, height },
          detections,
          transform,
          modeRef.current,
          mirrorRef.current,
          maskCanvas,
          maskContext,
          maskImage,
        );
        setStatus("ready");
        setError("");
      } catch (caught) {
        if (stopped) return;
        retryDelay = 1000;
        setStatus("error");
        setError(caught instanceof Error ? caught.message : "YOLO segmentation inference failed.");
      } finally {
        inferenceInFlight = false;
        if (stopped) {
          releaseSession();
        } else {
          scheduleNextFrame(
            Math.max(
              retryDelay,
              MIN_INFERENCE_INTERVAL_MS - (performance.now() - lastInferenceAt),
            ),
          );
        }
      }
    };

    loadTimer = window.setTimeout(() => {
      void loadSession()
        .then((loadedSession) => {
          if (stopped) {
            void loadedSession.release().catch((caught: unknown) => {
              console.error("Could not release the YOLO segmentation session:", caught);
            });
            return;
          }
          session = loadedSession;
          setStatus("ready");
          void runFrame();
        })
        .catch((caught: unknown) => {
          if (stopped) return;
          setStatus("error");
          setError(
            caught instanceof Error
              ? caught.message
              : "Could not load the local YOLO segmentation model.",
          );
        });
    }, 0);

    return () => {
      stopped = true;
      if (loadTimer !== null) window.clearTimeout(loadTimer);
      if (timer !== null) window.clearTimeout(timer);
      if (!inferenceInFlight) releaseSession();
      inputCanvas.width = 0;
      inputCanvas.height = 0;
      maskCanvas.width = 0;
      maskCanvas.height = 0;
      canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    };
  }, [active, source]);

  const statusText =
    status === "loading"
      ? "YOLO SEGMENTER · LOADING"
      : status === "ready"
        ? "YOLO SEGMENTER · LIVE"
        : status === "error"
          ? `YOLO SEGMENTER · ERROR${error ? ` · ${error}` : ""}`
          : "";

  return (
    <>
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-20 h-full w-full object-cover md:object-contain"
      />
      {status !== "idle" && (
        <div
          role={status === "error" ? "alert" : "status"}
          title={error || undefined}
          className={`absolute inset-x-2 top-2 z-20 max-w-[calc(100%-1rem)] truncate border bg-[#0A0F14]/85 px-2 py-1 font-mono text-[9px] ${
            status === "error"
              ? "border-[#EF4444]/60 text-[#EF4444]"
              : "border-[#10B981]/50 text-[#10B981]"
          }`}
        >
          {statusText}
        </div>
      )}
    </>
  );
}
