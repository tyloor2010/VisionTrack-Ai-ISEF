import { describe, expect, it } from "vitest";
import {
  buildTrafficTracker,
  serializeTrafficCsv,
  serializeTrafficSignalReviewCsv,
  summarizeTrafficFrames,
  type TrafficSignalReviewExportRow,
  type TrafficAnalysis,
  type TrafficFrame,
} from "./smart-mobility";

describe("Smart Mobility traffic results", () => {
  it("keeps camera-local IDs across adjacent sampled frames", () => {
    const tracker = buildTrafficTracker();
    const first = tracker([
      { label: "car", classId: 2, confidence: 0.91, bbox: [0.2, 0.3, 0.2, 0.25] },
    ], 0);
    const second = tracker([
      { label: "car", classId: 2, confidence: 0.88, bbox: [0.21, 0.3, 0.2, 0.25] },
      { label: "person", classId: 0, confidence: 0.77, bbox: [0.7, 0.2, 0.08, 0.3] },
    ], 0.5);

    expect(first[0]?.trackId).toBe("#CAR-01");
    expect(second[0]?.trackId).toBe("#CAR-01");
    expect(second[1]?.trackId).toBe("#PERSON-01");
  });

  it("derives unique counts, peak frame, flow, and coverage from detections", () => {
    const frames: TrafficFrame[] = [
      {
        timestampSec: 0,
        truncatedDetectionCount: 0,
        detections: [
          { label: "car", classId: 2, confidence: 0.9, bbox: [0.1, 0.1, 0.2, 0.2], trackId: "#CAR-01" },
          { label: "person", classId: 0, confidence: 0.8, bbox: [0.6, 0.1, 0.1, 0.3], trackId: "#PERSON-01" },
        ],
      },
      {
        timestampSec: 0.5,
        truncatedDetectionCount: 0,
        detections: [
          { label: "car", classId: 2, confidence: 0.88, bbox: [0.11, 0.1, 0.2, 0.2], trackId: "#CAR-01" },
          { label: "bus", classId: 5, confidence: 0.76, bbox: [0.4, 0.2, 0.25, 0.3], trackId: "#BUS-01" },
        ],
      },
      {
        timestampSec: 5,
        truncatedDetectionCount: 1,
        detections: [
          { label: "bus", classId: 5, confidence: 0.7, bbox: [0.42, 0.2, 0.25, 0.3], trackId: "#BUS-01" },
          { label: "bicycle", classId: 1, confidence: 0.72, bbox: [0.75, 0.5, 0.1, 0.15], trackId: "#BICYCLE-01" },
        ],
      },
    ];

    const metrics = summarizeTrafficFrames(frames, 6);
    expect(metrics.totalUniqueVehicles).toBe(3);
    expect(metrics.classCounts).toMatchObject({ car: 1, bus: 1, bicycle: 1, pedestrian: 1 });
    expect(metrics.peakTrafficTimestampSec).toBe(0.5);
    expect(metrics.peakVehiclesInFrame).toBe(2);
    expect(metrics.truncatedDetectionCount).toBe(1);
    expect(metrics.flowTimeline).toEqual([
      { bucketStartSec: 0, newVehicleTracks: 2 },
      { bucketStartSec: 5, newVehicleTracks: 1 },
    ]);
    expect(metrics.congestionMethod).toContain("not calibrated road capacity");
  });

  it("reports cautious image-space proximity signals with frame and reason", () => {
    const metrics = summarizeTrafficFrames([{
      timestampSec: 1.5,
      truncatedDetectionCount: 0,
      detections: [
        { label: "person", classId: 0, confidence: 0.82, bbox: [0.3, 0.4, 0.1, 0.3], trackId: "#PERSON-01" },
        { label: "car", classId: 2, confidence: 0.91, bbox: [0.32, 0.55, 0.4, 0.3], trackId: "#CAR-01" },
        { label: "bus", classId: 5, confidence: 0.75, bbox: [0.8, 0.1, 0.1, 0.2], trackId: "#BUS-01" },
      ],
    }], 2);

    expect(metrics.potentialSafetySignals).toEqual([{
      frameIndex: 1,
      timestampSec: 1.5,
      personTrackId: "#PERSON-01",
      vehicleTrackId: "#CAR-01",
      vehicleClass: "car",
      reason: "boxes_overlap_in_image",
    }]);
    expect(metrics.safetySignalTruncatedCount).toBe(0);
    expect(metrics.pixelMovementDisclaimer).toContain("No calibrated real-world speed");
  });

  it("exports source, assumptions, and limitations without spreadsheet formulas", () => {
    const analysis: TrafficAnalysis = {
      id: 1,
      sourceName: "=unsafe-source.mp4",
      sourceMimeType: "video/mp4",
      videoDurationSec: 1,
      samplingFps: 2,
      sampledFramesCount: 1,
      processingTimeMs: 10,
      modelName: "YOLO11n-ONNX",
      metrics: summarizeTrafficFrames([], 1),
      frames: [],
      signalReviews: [],
      signalAssignments: [],
      signalAssignmentHistory: [],
      createdAt: "2026-12-03T12:00:00.000Z",
    };
    const csv = serializeTrafficCsv(analysis);

    expect(csv).toContain("'=unsafe-source.mp4");
    expect(csv).toContain('"assumption"');
    expect(csv).toContain('"limitation"');
    expect(csv).toContain("proximity_signal_evaluation");
    expect(csv).toContain('"video_duration_sec"');
  });

  it("exports a multi-report review log with reviewer attribution and non-incident scope", () => {
    const row: TrafficSignalReviewExportRow = {
      reviewId: 8,
      analysisId: 42,
      sourceName: "junction-1.mp4",
      sourceMimeType: "video/mp4",
      signalNumber: 2,
      frameIndex: 5,
      timestampSec: 2.5,
      personTrackId: "#PERSON-03",
      vehicleTrackId: "#CAR-02",
      vehicleClass: "car",
      decision: "dismissed",
      note: "=needs review",
      reviewerName: "Operator One",
      reviewedAt: "2026-12-03T10:15:00.000Z",
    };
    const csv = serializeTrafficSignalReviewCsv([row]);

    expect(csv).toContain('"review_id","analysis_id","source_report"');
    expect(csv).toContain('"42","junction-1.mp4"');
    expect(csv).toContain('"dismissed","\'=needs review","Operator One"');
    expect(csv).toContain("Staff review decision only; not an incident or accident confirmation.");
    expect(csv.split("\r\n")).toHaveLength(2);
  });
});
