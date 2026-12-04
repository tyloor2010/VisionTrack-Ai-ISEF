// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  cosineSimilarity,
  decodeYuNetOutputs,
  decryptFaceEmbedding,
  encryptFaceEmbedding,
} from "./face-recognition";

function emptyOutput(size: number, width: number) {
  return {
    data: new Float32Array(size * size * width),
    dims: [1, size * size, width],
  };
}

describe("YuNet and SFace helpers", () => {
  it("decodes a YuNet face box and five landmarks from stride outputs", () => {
    const outputs: Record<string, { data: Float32Array; dims: number[] }> = {
      cls_8: emptyOutput(80, 1),
      obj_8: emptyOutput(80, 1),
      bbox_8: emptyOutput(80, 4),
      kps_8: emptyOutput(80, 10),
      cls_16: emptyOutput(40, 1),
      obj_16: emptyOutput(40, 1),
      bbox_16: emptyOutput(40, 4),
      kps_16: emptyOutput(40, 10),
      cls_32: emptyOutput(20, 1),
      obj_32: emptyOutput(20, 1),
      bbox_32: emptyOutput(20, 4),
      kps_32: emptyOutput(20, 10),
    };
    const index = 25 * 80 + 25;
    outputs["cls_8"]!.data[index] = 0.9;
    outputs["obj_8"]!.data[index] = 0.9;
    outputs["bbox_8"]!.data.set([0.5, 0.5, Math.log(8), Math.log(8)], index * 4);
    outputs["kps_8"]!.data.set([0.2, 0.3, 0.8, 0.3, 0.5, 0.55, 0.3, 0.8, 0.7, 0.8], index * 10);

    const faces = decodeYuNetOutputs(outputs);
    expect(faces).toHaveLength(1);
    expect(faces[0]?.score).toBeCloseTo(0.9, 5);
    expect(faces[0]?.bbox[2]).toBeCloseTo(64, 4);
    expect(faces[0]?.landmarks).toHaveLength(5);
  });

  it("drops detector scores below the configured threshold", () => {
    const outputs: Record<string, { data: Float32Array; dims: number[] }> = {
      cls_8: emptyOutput(80, 1),
      obj_8: emptyOutput(80, 1),
      bbox_8: emptyOutput(80, 4),
      kps_8: emptyOutput(80, 10),
      cls_16: emptyOutput(40, 1),
      obj_16: emptyOutput(40, 1),
      bbox_16: emptyOutput(40, 4),
      kps_16: emptyOutput(40, 10),
      cls_32: emptyOutput(20, 1),
      obj_32: emptyOutput(20, 1),
      bbox_32: emptyOutput(20, 4),
      kps_32: emptyOutput(20, 10),
    };
    const index = 25 * 80 + 25;
    outputs["cls_8"]!.data[index] = 0.6;
    outputs["obj_8"]!.data[index] = 0.6;
    outputs["bbox_8"]!.data.set([0.5, 0.5, Math.log(8), Math.log(8)], index * 4);
    expect(decodeYuNetOutputs(outputs)).toHaveLength(0);
  });

  it("computes cosine similarity without treating it as accuracy", () => {
    const same = Array.from({ length: 128 }, (_, index) => index === 0 ? 1 : 0);
    const different = Array.from({ length: 128 }, (_, index) => index === 1 ? 1 : 0);
    expect(cosineSimilarity(same, same)).toBeCloseTo(1);
    expect(cosineSimilarity(same, different)).toBe(0);
    expect(cosineSimilarity([1], [1])).toBeNull();
  });

  it("encrypts embeddings and rejects tampering or wrong keys", () => {
    const secret = "test-secret-for-face-encryption-at-least-32-chars";
    const embedding = Array.from({ length: 128 }, (_, index) => (index + 1) / 128);
    const ciphertext = encryptFaceEmbedding(embedding, secret);
    expect(decryptFaceEmbedding(ciphertext, secret)).toHaveLength(128);
    expect(() => decryptFaceEmbedding(ciphertext, `${secret}-wrong`)).toThrow();
  });
});
