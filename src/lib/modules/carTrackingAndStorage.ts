export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TrackedVehicle {
  trackId: string;
  label: string;
  confidence: number;
  bbox: BBox;
  velocityPxPerSec: number;
  headingDeg: number;
  status: "MOVING" | "STATIONARY" | "APPROACHING";
  firstSeen: number;
  lastSeen: number;
}

export interface StoredDetectionRecord {
  id: string;
  timestamp: number;
  category: "VEHICLE" | "PERSON" | "OBJECT";
  label: string;
  confidence: number;
  trackId?: string;
  status?: string;
  velocityPxPerSec?: number;
  imageDataUrl?: string;
}

const VEHICLE_LABELS = new Set(["car", "truck", "bus", "motorcycle", "bicycle"]);
const activeTracks = new Map<string, TrackedVehicle>();
const lastSavedByTrack = new Map<string, number>();
let seqCounter = 100;

function computeIoU(a: BBox, b: BBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

export function processVehicleTracking(
  rawDetections: Array<any>,
  sourceCanvasOrVideo?: HTMLVideoElement | HTMLCanvasElement | null
): TrackedVehicle[] {
  const now = Date.now();
  const matchedIds = new Set<string>();

  for (const raw of rawDetections) {
    const label = (raw.label || raw.categoryName || "").toLowerCase();
    if (!VEHICLE_LABELS.has(label)) continue;

    const score = raw.score ?? raw.confidence ?? 0;
    const bbox: BBox | null = raw.bbox
      ? raw.bbox
      : raw.boundingBox
      ? {
          x: raw.boundingBox.originX,
          y: raw.boundingBox.originY,
          width: raw.boundingBox.width,
          height: raw.boundingBox.height,
        }
      : null;

    if (!bbox) continue;

    let bestId: string | null = null;
    let bestIoU = 0.22;

    for (const [id, prev] of activeTracks.entries()) {
      if (matchedIds.has(id)) continue;
      const iou = computeIoU(prev.bbox, bbox);
      if (iou > bestIoU) {
        bestIoU = iou;
        bestId = id;
      }
    }

    if (bestId) {
      const prev = activeTracks.get(bestId)!;
      const dt = Math.max(0.05, (now - prev.lastSeen) / 1000);
      const dx = (bbox.x + bbox.width / 2) - (prev.bbox.x + prev.bbox.width / 2);
      const dy = (bbox.y + bbox.height / 2) - (prev.bbox.y + prev.bbox.height / 2);

      const speed = Math.round(Math.hypot(dx, dy) / dt);
      const heading = Math.round(((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360);
      const areaRatio = (bbox.width * bbox.height) / Math.max(1, prev.bbox.width * prev.bbox.height);

      const status: TrackedVehicle["status"] =
        areaRatio > 1.07 && speed > 14 ? "APPROACHING" : speed > 10 ? "MOVING" : "STATIONARY";

      const updated: TrackedVehicle = {
        ...prev,
        label: label.toUpperCase(),
        confidence: score,
        bbox,
        velocityPxPerSec: speed,
        headingDeg: heading,
        status,
        lastSeen: now,
      };
      activeTracks.set(bestId, updated);
      matchedIds.add(bestId);

      const lastSave = lastSavedByTrack.get(bestId) || 0;
      if (now - lastSave > 12000) {
        lastSavedByTrack.set(bestId, now);
        const snapshot = captureFrameDataUrl(sourceCanvasOrVideo);
        void saveDetectionRecord({
          id: `${bestId}-${now}`,
          timestamp: now,
          category: "VEHICLE",
          label: updated.label,
          confidence: updated.confidence,
          trackId: bestId,
          status: updated.status,
          velocityPxPerSec: updated.velocityPxPerSec,
          ...(snapshot ? { imageDataUrl: snapshot } : {}),
        });
      }
    } else {
      const trackId = `VEH-${++seqCounter}`;
      const created: TrackedVehicle = {
        trackId,
        label: label.toUpperCase(),
        confidence: score,
        bbox,
        velocityPxPerSec: 0,
        headingDeg: 0,
        status: "STATIONARY",
        firstSeen: now,
        lastSeen: now,
      };
      activeTracks.set(trackId, created);
      matchedIds.add(trackId);
      lastSavedByTrack.set(trackId, now);

      const snapshot = captureFrameDataUrl(sourceCanvasOrVideo);
      void saveDetectionRecord({
        id: `${trackId}-${now}`,
        timestamp: now,
        category: "VEHICLE",
        label: created.label,
        confidence: created.confidence,
        trackId,
        status: created.status,
        velocityPxPerSec: 0,
        ...(snapshot ? { imageDataUrl: snapshot } : {}),
      });
    }
  }

  for (const [id, item] of activeTracks.entries()) {
    if (now - item.lastSeen > 2500) activeTracks.delete(id);
  }

  const list = Array.from(activeTracks.values());
  (window as any).__VISION_TRACK_VEHICLES__ = list;
  return list;
}

function captureFrameDataUrl(source?: HTMLVideoElement | HTMLCanvasElement | null): string | undefined {
  try {
    const el = source || (document.querySelector("video") as HTMLVideoElement | null);
    if (!el) return undefined;
    const w = el instanceof HTMLVideoElement ? el.videoWidth : el.width;
    const h = el instanceof HTMLVideoElement ? el.videoHeight : el.height;
    if (!w || !h) return undefined;

    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 640 / w);
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.72);
  } catch {
    return undefined;
  }
}

const DB_NAME = "VisionTrackOfflineDB";
const STORE_NAME = "detections_archive";
const MAX_RECORDS = 250;

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveDetectionRecord(record: StoredDetectionRecord): Promise<void> {
  try {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.put(record);
      const countReq = store.count();
      countReq.onsuccess = () => {
        if (countReq.result > MAX_RECORDS) {
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (cursor) cursor.delete();
          };
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {}
}

export async function getStoredDetections(): Promise<StoredDetectionRecord[]> {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = (req.result as StoredDetectionRecord[]) || [];
        resolve(rows.sort((a, b) => b.timestamp - a.timestamp));
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function clearStoredDetections(): Promise<void> {
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

if (typeof window !== "undefined") {
  (window as any).VisionTrackStorage = {
    getStoredDetections,
    saveDetectionRecord,
    clearStoredDetections,
    getActiveVehicles: () => Array.from(activeTracks.values()),
  };
}
