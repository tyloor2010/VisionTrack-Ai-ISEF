import { describe, expect, it } from "vitest";
import { decodeYoloSegmentation, type LetterboxTransform } from "./yoloSegmentation";

const transform: LetterboxTransform = {
  scale: 1,
  padX: 0,
  padY: 0,
  sourceWidth: 640,
  sourceHeight: 640,
};

describe("YOLOv8 segmentation output decoding", () => {
  it("decodes class confidence and boxes from channels-first model output", () => {
    const detections = new Float32Array(116 * 2);
    const put = (feature: number, anchor: number, value: number) => {
      detections[feature * 2 + anchor] = value;
    };
    put(0, 0, 120);
    put(1, 0, 140);
    put(2, 0, 80);
    put(3, 0, 100);
    put(4, 0, 0.92);
    put(4 + 80, 0, 1);
    put(0, 1, 400);
    put(1, 1, 420);
    put(2, 1, 80);
    put(3, 1, 100);
    put(4 + 2, 1, 0.97);

    const prototypes = new Float32Array(32 * 8 * 8);
    prototypes.fill(1);
    const decoded = decodeYoloSegmentation(
      { data: detections, dims: [1, 116, 2] },
      { data: prototypes, dims: [1, 32, 8, 8] },
      transform,
      true,
    );

    expect(decoded.map(({ label }) => label)).toEqual(["car", "person"]);
    expect(decoded[0]?.score).toBeCloseTo(0.97);
    expect(decoded[1]?.score).toBeCloseTo(0.92);
    expect(decoded[1]?.box).toEqual({ x: 80, y: 90, width: 80, height: 100 });
    expect(decoded[1]?.mask).toHaveLength(64);
    expect(decoded[1]?.mask?.[0]).toBe(0);
    expect(decoded[1]?.mask?.[9]).toBeGreaterThan(0.5);
  });

  it("supports anchors-first outputs and suppresses duplicate boxes of the same class", () => {
    const detections = new Float32Array(2 * 116);
    const put = (anchor: number, feature: number, value: number) => {
      detections[anchor * 116 + feature] = value;
    };
    for (const [anchor, score] of [
      [0, 0.9],
      [1, 0.8],
    ] as const) {
      put(anchor, 0, 320 + anchor);
      put(anchor, 1, 320);
      put(anchor, 2, 100);
      put(anchor, 3, 100);
      put(anchor, 4, score);
    }

    const decoded = decodeYoloSegmentation(
      { data: detections, dims: [1, 2, 116] },
      { data: new Float32Array(32 * 8 * 8), dims: [1, 32, 8, 8] },
      transform,
      false,
    );

    expect(decoded).toHaveLength(1);
    expect(decoded[0]?.score).toBeCloseTo(0.9);
    expect(decoded[0]).not.toHaveProperty("mask");
  });
});
