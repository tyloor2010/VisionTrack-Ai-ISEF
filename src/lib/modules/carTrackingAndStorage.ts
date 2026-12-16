export interface TrackedVehicle {
  trackId: string;
  label: string;
  confidence: number;
  bbox: { x: number; y: number; width: number; height: number };
  velocityPxPerSec: number;
  status: "MOVING" | "STATIONARY" | "APPROACHING";
  firstSeen: number;
  lastSeen: number;
  snapshotDataUrl?: string;
}

export interface StoredDetectionRecord {
  id: string;
  timestamp: number;
  category: "VEHICLE" | "PERSON" | "OBJECT";
  label: string;
  confidence: number;
  trackId?: string;
  metadata?: Record<string, unknown>;
  imageDataUrl?: string;
}

const VEHICLE_CLASSES = new Set(["car", "truck", "bus", "motorcycle", "bicycle"]);
const activeVehicles = new Map<string, TrackedVehicle>();
let vehicleSeq = 100;

function computeIoU(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

export function updateCarTracks(
  detections: Array<{ label: string; score: number; bbox: { x: number; y: number; width: number; height: number } }>,
  now = Date.now()
): TrackedVehicle[] {
  const vehicles = detections.filter((d) => VEHICLE_CLASSES.has(d.label.toLowerCase()));
  const matchedIds = new Set<string>();

  for (const det of vehicles) {
    let bestId: string | null = null;
    let bestIoU = 0.25;

    for (const [id, prev] of activeVehicles.entries()) {
      if (matchedIds.has(id)) continue;
      const iou = computeIoU(prev.bbox, det.bbox);
      if (iou > bestIoU) {
        bestIoU = iou;
        bestId = id;
      }
    }

    if (bestId) {
      const prev = activeVehicles.get(bestId)!;
      const dt = Math.max(0.05, (now - prev.lastSeen) / 1000);
      const dx = det.bbox.x + det.bbox.width / 2 - (prev.bbox.x + prev.bbox.width / 2);
      const dy = det.bbox.y + det.bbox.height / 2 - (prev.bbox.y + prev.bbox.height / 2);
      const speed = Math.round(Math.hypot(dx, dy) / dt);
      const areaGrowth = (det.bbox.width * det.bbox.height) / Math.max(1, prev.bbox.width * prev.bbox.height);

      const status: TrackedVehicle["status"] =
        areaGrowth > 1.08 && speed > 15 ? "APPROACHING" : speed > 12 ? "MOVING" : "STATIONARY";

      activeVehicles.set(bestId, {
        ...prev,
        label: det.label.toUpperCase(),
        confidence: det.score,
        bbox: det.bbox,
        velocityPxPerSec: speed,
        status,
        lastSeen: now,
      });
      matchedIds.add(bestId);
    } else {
      const newId = `VEH-${++vehicleSeq}`;
      activeVehicles.set(newId, {
        trackId: newId,
        label: det.label.toUpperCase(),
        confidence: det.score,
        bbox: det.bbox,
        velocityPxPerSec: 0,
        status: "STATIONARY",
        firstSeen: now,
        lastSeen: now,
      });
      matchedIds.add(newId);
    }
  }

  for (const [id, v] of activeVehicles.entries()) {
    if (now - v.lastSeen > 2500) activeVehicles.delete(id);
  }

  return Array.from(activeVehicles.values());
}

// IndexedDB Persistent Image & Telemetry Storage
const DB_NAME = "VisionTrackOfflineDB";
const STORE_NAME = "detections_archive";

function openVisionDB(): Promise<IDBDatabase> {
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

export async function saveDetectionSnapshot(record: StoredDetectionRecord): Promise<void> {
  try {
    const db = await openVisionDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn("[VisionStorage] Fallback save skipped:", err);
  }
}

export async function getAllStoredDetections(): Promise<StoredDetectionRecord[]> {
  try {
    const db = await openVisionDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const items = (req.result as StoredDetectionRecord[]) || [];
        resolve(items.sort((a, b) => b.timestamp - a.timestamp));
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function clearStoredDetections(): Promise<void> {
  const db = await openVisionDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
