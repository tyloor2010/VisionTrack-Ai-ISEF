export const YOLO_SEGMENTATION_INPUT_SIZE = 640;
export const YOLO_SEGMENTATION_SCORE_THRESHOLD = 0.35;
export const YOLO_SEGMENTATION_NMS_THRESHOLD = 0.45;
export const YOLO_SEGMENTATION_MAX_DETECTIONS = 30;

export const COCO_CLASSES = [
  "person",
  "bicycle",
  "car",
  "motorcycle",
  "airplane",
  "bus",
  "train",
  "truck",
  "boat",
  "traffic light",
  "fire hydrant",
  "stop sign",
  "parking meter",
  "bench",
  "bird",
  "cat",
  "dog",
  "horse",
  "sheep",
  "cow",
  "elephant",
  "bear",
  "zebra",
  "giraffe",
  "backpack",
  "umbrella",
  "handbag",
  "tie",
  "suitcase",
  "frisbee",
  "skis",
  "snowboard",
  "sports ball",
  "kite",
  "baseball bat",
  "baseball glove",
  "skateboard",
  "surfboard",
  "tennis racket",
  "bottle",
  "wine glass",
  "cup",
  "fork",
  "knife",
  "spoon",
  "bowl",
  "banana",
  "apple",
  "sandwich",
  "orange",
  "broccoli",
  "carrot",
  "hot dog",
  "pizza",
  "donut",
  "cake",
  "chair",
  "couch",
  "potted plant",
  "bed",
  "dining table",
  "toilet",
  "tv",
  "laptop",
  "mouse",
  "remote",
  "keyboard",
  "cell phone",
  "microwave",
  "oven",
  "toaster",
  "sink",
  "refrigerator",
  "book",
  "clock",
  "vase",
  "scissors",
  "teddy bear",
  "hair drier",
  "toothbrush",
] as const;

export type LetterboxTransform = {
  scale: number;
  padX: number;
  padY: number;
  sourceWidth: number;
  sourceHeight: number;
};

export type YoloSegDetection = {
  classId: number;
  label: string;
  score: number;
  box: { x: number; y: number; width: number; height: number };
  mask?: Float32Array;
};

type FloatTensor = {
  data: Float32Array;
  dims: readonly number[];
};

type Candidate = {
  classId: number;
  score: number;
  box: { x: number; y: number; width: number; height: number };
  coefficients: Float32Array;
};

export function getPrototypeMaskShape(dimensions: readonly number[]) {
  const shape = dimensions[0] === 1 ? dimensions.slice(1) : dimensions;
  const standardChannelAxis = shape.indexOf(32);
  const channelAxis =
    standardChannelAxis >= 0 ? standardChannelAxis : shape.indexOf(Math.min(...shape));
  const channelsFirst = channelAxis === 0;
  return {
    channels: shape[channelAxis]!,
    channelsFirst,
    height: shape[channelsFirst ? 1 : 0]!,
    width: shape[channelsFirst ? 2 : 1]!,
  };
}

function intersectionOverUnion(first: Candidate["box"], second: Candidate["box"]): number {
  const left = Math.max(first.x, second.x);
  const top = Math.max(first.y, second.y);
  const right = Math.min(first.x + first.width, second.x + second.width);
  const bottom = Math.min(first.y + first.height, second.y + second.height);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const union = first.width * first.height + second.width * second.height - intersection;
  return union > 0 ? intersection / union : 0;
}

function sigmoid(value: number): number {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const exponential = Math.exp(value);
  return exponential / (1 + exponential);
}

function readPrototypeMask(
  coefficients: Float32Array,
  prototype: FloatTensor,
  channelsFirst: boolean,
  channels: number,
  height: number,
  width: number,
  box: Candidate["box"],
): Float32Array {
  const mask = new Float32Array(height * width);
  const planeSize = height * width;
  const left = Math.max(0, Math.floor(box.x * width / YOLO_SEGMENTATION_INPUT_SIZE));
  const top = Math.max(0, Math.floor(box.y * height / YOLO_SEGMENTATION_INPUT_SIZE));
  const right = Math.min(
    width,
    Math.ceil((box.x + box.width) * width / YOLO_SEGMENTATION_INPUT_SIZE),
  );
  const bottom = Math.min(
    height,
    Math.ceil((box.y + box.height) * height / YOLO_SEGMENTATION_INPUT_SIZE),
  );
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const pixel = y * width + x;
      let value = 0;
      for (let channel = 0; channel < channels; channel += 1) {
        const prototypeIndex = channelsFirst
          ? channel * planeSize + pixel
          : pixel * channels + channel;
        value += (coefficients[channel] ?? 0) * (prototype.data[prototypeIndex] ?? 0);
      }
      mask[pixel] = sigmoid(value);
    }
  }
  return mask;
}

export function decodeYoloSegmentation(
  detectionTensor: FloatTensor,
  prototypeTensor: FloatTensor,
  transform: LetterboxTransform,
  includeMasks: boolean,
): YoloSegDetection[] {
  if (detectionTensor.dims.length !== 3 || detectionTensor.dims[0] !== 1) {
    throw new Error(
      "YOLO segmentation detections must have shape [1, features, anchors] or [1, anchors, features].",
    );
  }
  if (prototypeTensor.dims.length !== 4 || prototypeTensor.dims[0] !== 1) {
    throw new Error("YOLO segmentation prototypes must have a batch dimension of one.");
  }

  const detectionShape = detectionTensor.dims;
  const prototypeShape = getPrototypeMaskShape(prototypeTensor.dims);
  const expectedFeatureCount = 4 + prototypeShape.channels + COCO_CLASSES.length;
  const featuresFirst =
    detectionShape[1] === expectedFeatureCount ||
    (detectionShape[2] !== expectedFeatureCount && detectionShape[1]! < detectionShape[2]!);
  const featureCount = detectionShape[featuresFirst ? 1 : 2]!;
  const anchorCount = detectionShape[featuresFirst ? 2 : 1]!;
  const { channels: maskChannels, channelsFirst, height, width } = prototypeShape;
  const classCount = featureCount - 4 - maskChannels;

  if (classCount <= 0 || !Number.isInteger(classCount)) {
    throw new Error(
      `Unsupported YOLO segmentation output: ${featureCount} detection features and ${maskChannels} mask channels.`,
    );
  }

  const candidates: Candidate[] = [];
  const valueAt = (feature: number, anchor: number) =>
    detectionTensor.data[
      featuresFirst ? feature * anchorCount + anchor : anchor * featureCount + feature
    ] ?? 0;
  for (let anchor = 0; anchor < anchorCount; anchor += 1) {
    let classId = 0;
    let score = valueAt(4, anchor);
    for (let classIndex = 1; classIndex < classCount; classIndex += 1) {
      const classScore = valueAt(4 + classIndex, anchor);
      if (classScore > score) {
        score = classScore;
        classId = classIndex;
      }
    }
    if (score < YOLO_SEGMENTATION_SCORE_THRESHOLD) continue;

    const centerX = valueAt(0, anchor);
    const centerY = valueAt(1, anchor);
    const boxWidth = valueAt(2, anchor);
    const boxHeight = valueAt(3, anchor);
    candidates.push({
      classId,
      score,
      box: {
        x: centerX - boxWidth / 2,
        y: centerY - boxHeight / 2,
        width: boxWidth,
        height: boxHeight,
      },
      coefficients: Float32Array.from({ length: maskChannels }, (_, index) =>
        valueAt(4 + classCount + index, anchor),
      ),
    });
  }

  candidates.sort((first, second) => second.score - first.score);
  const kept: Candidate[] = [];
  for (const candidate of candidates.slice(0, 300)) {
    if (
      kept.some(
        (previous) =>
          previous.classId === candidate.classId &&
          intersectionOverUnion(previous.box, candidate.box) > YOLO_SEGMENTATION_NMS_THRESHOLD,
      )
    )
      continue;
    kept.push(candidate);
    if (kept.length >= YOLO_SEGMENTATION_MAX_DETECTIONS) break;
  }

  return kept
    .map((candidate) => {
      const sourceLeft = Math.max(0, (candidate.box.x - transform.padX) / transform.scale);
      const sourceTop = Math.max(0, (candidate.box.y - transform.padY) / transform.scale);
      const sourceRight = Math.min(
        transform.sourceWidth,
        (candidate.box.x + candidate.box.width - transform.padX) / transform.scale,
      );
      const sourceBottom = Math.min(
        transform.sourceHeight,
        (candidate.box.y + candidate.box.height - transform.padY) / transform.scale,
      );
      const detection: YoloSegDetection = {
        classId: candidate.classId,
        label: COCO_CLASSES[candidate.classId] ?? `class ${candidate.classId}`,
        score: candidate.score,
        box: {
          x: sourceLeft,
          y: sourceTop,
          width: Math.max(0, sourceRight - sourceLeft),
          height: Math.max(0, sourceBottom - sourceTop),
        },
      };
      if (includeMasks) {
        detection.mask = readPrototypeMask(
          candidate.coefficients,
          prototypeTensor,
          channelsFirst,
          maskChannels,
          height,
          width,
          candidate.box,
        );
      }
      return detection;
    })
    .filter((detection) => detection.box.width > 0 && detection.box.height > 0);
}
