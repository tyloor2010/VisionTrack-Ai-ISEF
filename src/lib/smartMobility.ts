export type TrafficDetection = {
  label: string;
  classId: number;
  confidence: number;
  bbox: [number, number, number, number];
  trackId: string;
};

export type TrafficFrame = {
  timestampSec: number;
  detections: TrafficDetection[];
  truncatedDetectionCount: number;
};

export type TrafficSafetySignal = {
  frameIndex: number;
  timestampSec: number;
  personTrackId: string;
  vehicleTrackId: string;
  vehicleClass: string;
  reason: "boxes_overlap_in_image" | "boxes_close_in_image";
};

export type TrafficSignalReview = {
  id: number;
  signalIndex: number;
  decision: "reviewed" | "dismissed";
  note: string;
  reviewerId: number | null;
  reviewerName: string | null;
  reviewedAt: string;
};

export type TrafficReviewAssignee = {
  id: number;
  name: string;
  role: "admin" | "operator";
};

export type TrafficSignalAssignment = {
  id: number;
  analysisId: number;
  signalIndex: number;
  assigneeId: number | null;
  assigneeName: string | null;
  assigneeRole: "admin" | "operator" | null;
  assignedById: number | null;
  assignedByName: string | null;
  assignedAt: string;
};

export type TrafficSignalAssignmentEvent = {
  id: number;
  analysisId: number;
  signalIndex: number;
  action: "assigned" | "unassigned";
  assigneeId: number | null;
  assigneeName: string | null;
  assignedById: number | null;
  assignedByName: string;
  reason: string | null;
  assignedAt: string;
};

export type TrafficAssignmentActivityEvent = TrafficSignalAssignmentEvent & {
  sourceName: string;
  sourceMimeType: string;
  frameIndex: number | null;
  timestampSec: number | null;
  personTrackId: string | null;
  vehicleTrackId: string | null;
  vehicleClass: string | null;
};

export type TrafficAssignmentReportSummary = {
  analysisId: number;
  sourceName: string;
  withReasonCount: number;
  missingReasonCount: number;
  totalCount: number;
};

export type TrafficAssignmentActivity = {
  events: TrafficAssignmentActivityEvent[];
  ownerNames: string[];
  actorNames: string[];
  hasUnassignedOwner: boolean;
  reportSummaries: TrafficAssignmentReportSummary[];
};

export type TrafficAssignmentActivityFilters = {
  from: string;
  to: string;
  owner?: string;
  actor?: string;
  report?: string;
  reason?: string;
  reasonStatus?: "all" | "has_reason" | "missing_reason";
  action?: "all" | "assigned" | "unassigned";
};

export type TrafficAssignmentUpdate = {
  signalAssignments: TrafficSignalAssignment[];
  signalAssignmentHistory: TrafficSignalAssignmentEvent[];
};

export type BulkTrafficSignalAssignmentResult = {
  assignedSignalIndexes: number[];
  skippedSignals: Array<{
    signalIndex: number;
    reason: "already_reviewed" | "assignment_failed";
  }>;
  signalAssignments: TrafficSignalAssignment[];
  signalAssignmentHistory: TrafficSignalAssignmentEvent[];
  incidentStatus: "unchanged";
};

export type TrafficMetrics = {
  totalUniqueVehicles: number;
  classCounts: Record<string, number>;
  peakTrafficTimestampSec: number;
  peakVehiclesInFrame: number;
  averageFrameCoveragePct: number;
  congestionLevel: "low" | "moderate" | "heavy";
  congestionMethod: string;
  averageDetectionConfidencePct: number;
  sampledFps: number;
  truncatedDetectionCount: number;
  truncationDisclaimer: string;
  flowTimeline: { bucketStartSec: number; newVehicleTracks: number }[];
  pixelMovementDisclaimer: string;
  potentialSafetySignals: TrafficSafetySignal[];
  safetySignalTruncatedCount: number;
};

export type TrafficAnalysis = {
  id: number;
  sourceName: string;
  sourceMimeType: string;
  videoDurationSec: number;
  samplingFps: number;
  sampledFramesCount: number;
  processingTimeMs: number;
  modelName: string;
  metrics: TrafficMetrics;
  frames: TrafficFrame[];
  signalReviews: TrafficSignalReview[];
  signalAssignments: TrafficSignalAssignment[];
  signalAssignmentHistory: TrafficSignalAssignmentEvent[];
  createdAt: string;
};

export type TrafficAnalysisSummary = Omit<TrafficAnalysis, "frames" | "signalAssignmentHistory">;

export type TrafficProgress = {
  type: "progress";
  stage: "receiving" | "extracting" | "inferencing" | "saving";
  progressPct: number;
  sampledFramesCount: number;
  processedFramesCount: number;
  videoDurationSec?: number;
  processingTimeMs?: number;
};

export const MAX_TRAFFIC_VIDEO_BYTES = 50 * 1024 * 1024;
const TRAFFIC_VIDEO_MIME_TYPES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-msvideo",
  "video/avi",
]);
const TRAFFIC_VIDEO_EXTENSIONS = /\.(mp4|mov|webm|avi)$/i;

export function validateTrafficVideoFile(file: File): string | null {
  if (!TRAFFIC_VIDEO_EXTENSIONS.test(file.name)) {
    return "Choose an MP4, MOV, WebM, or AVI video.";
  }
  if (file.type && !TRAFFIC_VIDEO_MIME_TYPES.has(file.type.toLowerCase())) {
    return "The selected file type is not supported. Choose an MP4, MOV, WebM, or AVI video.";
  }
  if (file.size > MAX_TRAFFIC_VIDEO_BYTES) {
    return "Video exceeds the 50 MB upload limit.";
  }
  if (file.size < 512) {
    return "The selected video is empty or too small to decode.";
  }
  return null;
}

type TrafficStreamEvent =
  | TrafficProgress
  | { type: "result"; analysis: TrafficAnalysis }
  | { type: "error"; stage: string; message: string };

function videoMimeType(file: File) {
  if (file.type) return file.type;
  const extension = file.name.split(".").at(-1)?.toLowerCase();
  if (extension === "mov") return "video/quicktime";
  if (extension === "webm") return "video/webm";
  if (extension === "avi") return "video/x-msvideo";
  return "video/mp4";
}

export function analyzeTrafficVideo(
  file: File,
  onUploadProgress: (percent: number) => void,
  onProcessingProgress: (event: TrafficProgress) => void,
  signal?: AbortSignal,
): Promise<TrafficAnalysis> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    if (signal?.aborted) {
      reject(new Error("Video analysis was cancelled."));
      return;
    }
    let responseOffset = 0;
    let lineBuffer = "";
    let analysis: TrafficAnalysis | null = null;
    let streamError: string | null = null;
    xhr.open("POST", "/api/smart-mobility/analyze");
    xhr.withCredentials = true;
    xhr.timeout = 240_000;
    xhr.setRequestHeader("Content-Type", videoMimeType(file));
    xhr.setRequestHeader("X-Video-Name", encodeURIComponent(file.name));
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onUploadProgress(Math.round((event.loaded / event.total) * 100));
    });
    const removeAbortListener = () => signal?.removeEventListener("abort", abortRequest);
    const abortRequest = () => xhr.abort();
    signal?.addEventListener("abort", abortRequest, { once: true });
    const consume = () => {
      const response = xhr.responseText;
      lineBuffer += response.slice(responseOffset);
      responseOffset = response.length;
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let event: TrafficStreamEvent;
        try {
          event = JSON.parse(line) as TrafficStreamEvent;
        } catch {
          streamError = "The analysis server returned an unreadable progress event.";
          continue;
        }
        if (event.type === "progress") onProcessingProgress(event);
        if (event.type === "result") analysis = event.analysis;
        if (event.type === "error") streamError = event.message;
      }
    };
    xhr.addEventListener("progress", consume);
    xhr.addEventListener("load", () => {
      consume();
      removeAbortListener();
      if (xhr.status < 200 || xhr.status >= 300) {
        let message = `Video analysis failed (HTTP ${xhr.status}).`;
        try {
          const payload = JSON.parse(xhr.responseText) as { error?: string };
          message = payload.error ?? message;
        } catch {
          // Keep the explicit HTTP error when the response is not JSON.
        }
        reject(new Error(message));
        return;
      }
      if (streamError) {
        reject(new Error(streamError));
        return;
      }
      if (!analysis) {
        reject(new Error("The analysis finished without a result."));
        return;
      }
      resolve(analysis);
    });
    xhr.addEventListener("error", () => {
      removeAbortListener();
      reject(new Error("Network error while uploading or analyzing the video."));
    });
    xhr.addEventListener("timeout", () => {
      removeAbortListener();
      reject(new Error("Video analysis timed out. Try a shorter clip."));
    });
    xhr.addEventListener("abort", () => {
      removeAbortListener();
      reject(new Error("Video analysis was cancelled."));
    });
    xhr.send(file);
  });
}

export async function fetchTrafficAnalyses(): Promise<TrafficAnalysisSummary[]> {
  const response = await fetch("/api/smart-mobility/analyses", {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `Could not load analysis history (HTTP ${response.status}).`);
  }
  const payload = await response.json() as { analyses: TrafficAnalysisSummary[] };
  return payload.analyses;
}

export async function fetchTrafficReviewers(): Promise<TrafficReviewAssignee[]> {
  const response = await fetch("/api/smart-mobility/reviewers", {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `Could not load eligible reviewers (HTTP ${response.status}).`);
  }
  const payload = await response.json() as { reviewers: TrafficReviewAssignee[] };
  return payload.reviewers;
}

export async function fetchTrafficAssignmentActivity(
  filters: TrafficAssignmentActivityFilters,
): Promise<TrafficAssignmentActivity> {
  const query = new URLSearchParams({ from: filters.from, to: filters.to });
  if (filters.owner) query.set("owner", filters.owner);
  if (filters.actor) query.set("actor", filters.actor);
  if (filters.report) query.set("report", filters.report);
  if (filters.reason) query.set("reason", filters.reason);
  if (filters.reasonStatus && filters.reasonStatus !== "all") query.set("reasonStatus", filters.reasonStatus);
  if (filters.action && filters.action !== "all") query.set("action", filters.action);
  const response = await fetch(`/api/smart-mobility/assignment-history?${query}`, {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `Could not load handoff activity (HTTP ${response.status}).`);
  }
  return response.json() as Promise<TrafficAssignmentActivity>;
}

export async function fetchTrafficAnalysis(id: number): Promise<TrafficAnalysis> {
  const response = await fetch(`/api/smart-mobility/analyses/${id}`, {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `Could not load traffic analysis (HTTP ${response.status}).`);
  }
  const payload = await response.json() as { analysis: TrafficAnalysis };
  return payload.analysis;
}

export async function assignTrafficSignal(
  analysisId: number,
  signalIndex: number,
  assigneeId: number | null,
  reason: string,
): Promise<TrafficAssignmentUpdate> {
  const response = await fetch(`/api/smart-mobility/analyses/${analysisId}/signals/${signalIndex}/assignment`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ assigneeId, reason }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `Could not assign this signal (HTTP ${response.status}).`);
  }
  return response.json() as Promise<TrafficAssignmentUpdate>;
}

export async function assignAllPendingTrafficSignals(
  analysisId: number,
  assigneeId: number,
  reason: string,
): Promise<BulkTrafficSignalAssignmentResult> {
  const response = await fetch(`/api/smart-mobility/analyses/${analysisId}/assignments`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ assigneeId, reason }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `Could not assign pending signals (HTTP ${response.status}).`);
  }
  return response.json() as Promise<BulkTrafficSignalAssignmentResult>;
}

export async function submitTrafficSignalReview(
  analysisId: number,
  signalIndex: number,
  decision: TrafficSignalReview["decision"],
  note: string,
): Promise<TrafficSignalReview[]> {
  const response = await fetch(`/api/smart-mobility/analyses/${analysisId}/signals/${signalIndex}/reviews`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision, note }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `Could not save the signal review (HTTP ${response.status}).`);
  }
  const payload = await response.json() as { signalReviews: TrafficSignalReview[] };
  return payload.signalReviews;
}

export async function fetchTrafficSignalReviewExport(from: string, to: string): Promise<Blob> {
  const query = new URLSearchParams({ from, to });
  const response = await fetch(`/api/smart-mobility/signal-reviews/export?${query}`, {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(payload.error ?? `Could not export signal reviews (HTTP ${response.status}).`);
  }
  return response.blob();
}

export function trafficExportUrl(id: number, format: "csv" | "json") {
  return `/api/smart-mobility/analyses/${id}/export?format=${format}`;
}
