// @vitest-environment node

import { describe, expect, it } from "vitest";
import { getPersistedYoloTrackState, restoreYoloTrackState } from "./yolo";

describe("YOLO tracker persistence", () => {
  it("restores per-node track numbering and recent track state safely", () => {
    const nodeId = `VisionBox-Persistence-${process.pid}`;
    const now = Date.now();
    restoreYoloTrackState(nodeId, {
      nextTrackNumber: 23,
      tracks: [{
        trackId: "#TRK-22",
        classId: 0,
        label: "person",
        confidence: 0.87,
        bbox: [0.2, 0.15, 0.1, 0.4],
        center: { x: 0.25, y: 0.35 },
        firstSeenAt: now - 10_000,
        lastSeenAt: now,
        movementVector: { x: 0.02, y: -0.01 },
        velocity: { x: 0.02, y: -0.01 },
        positionVariance: 0.002,
        velocityVariance: 0.03,
        trail: [{ x: 0.24, y: 0.35 }, { x: 0.25, y: 0.35 }],
      }],
    });

    expect(getPersistedYoloTrackState(nodeId)).toMatchObject({
      nextTrackNumber: 23,
      tracks: [{
        trackId: "#TRK-22",
        center: { x: 0.25, y: 0.35 },
        trail: [{ x: 0.24, y: 0.35 }, { x: 0.25, y: 0.35 }],
      }],
    });
  });

  it("ignores malformed or expired persisted tracks without resetting the ID counter", () => {
    const nodeId = `VisionBox-Persistence-Expired-${process.pid}`;
    restoreYoloTrackState(nodeId, {
      nextTrackNumber: 81,
      tracks: [{
        trackId: "#TRK-80",
        classId: 0,
        label: "person",
        confidence: 0.87,
        bbox: [0.2, 0.15, 0.1, 0.4],
        center: { x: 0.25, y: 0.35 },
        firstSeenAt: 0,
        lastSeenAt: 0,
        movementVector: { x: 0, y: 0 },
        trail: [],
      }, { trackId: "invalid" }],
    });
    expect(getPersistedYoloTrackState(nodeId)).toMatchObject({
      nextTrackNumber: 81,
      tracks: [],
    });
  });
});
