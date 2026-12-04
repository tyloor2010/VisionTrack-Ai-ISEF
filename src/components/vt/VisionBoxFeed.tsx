import { useEffect, useId, useState } from "react";
import { Camera, Radio } from "lucide-react";
import { useLang } from "@/lib/i18n";
import { parseVisionBoxStreamAddress } from "@/lib/visionBoxStream";

const storageKey = "vt-visionbox-ip";
const legacyStorageKey = "vt-camera-stream-url";

export type VisionBoxFeedAlert = {
  confidence_score: number;
  face_similarity?: number | null;
  detection_source?: "hardware" | "yolo_person" | "zone_alert" | "face_match";
  track_id?: string | null;
  verification_status: "pending_review" | "confirmed" | "dismissed";
  detected_at: string;
} | null;

type Props = {
  showInput?: boolean;
  alert?: VisionBoxFeedAlert;
  publicDemo?: boolean;
  className?: string;
};

function readSavedIp(): string {
  try {
    const savedIp = parseVisionBoxStreamAddress(localStorage.getItem(storageKey) ?? "");
    if (savedIp) return savedIp;

    const legacyUrl = localStorage.getItem(legacyStorageKey);
    if (legacyUrl) {
      const hostname = new URL(legacyUrl).hostname;
      const legacyIp = parseVisionBoxStreamAddress(hostname);
      if (legacyIp) return legacyIp;
    }
  } catch {
    // Storage can be unavailable in restricted browser contexts.
  }
  return "";
}

export function VisionBoxFeed({ showInput = false, alert = null, publicDemo = false, className = "" }: Props) {
  const { t } = useLang();
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const [ip, setIp] = useState("");
  const [status, setStatus] = useState<"empty" | "connecting" | "live" | "offline">("empty");
  const [attempt, setAttempt] = useState(0);
  const invalidDraft = draft.trim().length > 0 && !parseVisionBoxStreamAddress(draft);

  useEffect(() => {
    const savedIp = readSavedIp();
    setDraft(savedIp);
    setIp(savedIp);
    if (savedIp) {
      setStatus("connecting");
      try {
        localStorage.setItem(storageKey, savedIp);
      } catch {
        // The current tab can still use the address without persistent storage.
      }
    }
  }, []);

  useEffect(() => {
    const syncSavedIp = (event: StorageEvent) => {
      if (event.key !== storageKey) return;
      const nextIp = event.newValue ?? "";
      const validIp = parseVisionBoxStreamAddress(nextIp) ?? "";
      setDraft(validIp);
      setIp(validIp);
      setStatus(validIp ? "connecting" : "empty");
      setAttempt((value) => value + 1);
    };
    window.addEventListener("storage", syncSavedIp);
    return () => window.removeEventListener("storage", syncSavedIp);
  }, []);

  useEffect(() => {
    if (status !== "offline" || !ip) return;
    const retry = window.setTimeout(() => {
      setStatus("connecting");
      setAttempt((value) => value + 1);
    }, 8000);
    return () => window.clearTimeout(retry);
  }, [status, ip]);

  function updateIp(value: string) {
    setDraft(value);
    const nextIp = value.trim();
    if (!nextIp) {
      setIp("");
      setStatus("empty");
      try {
        localStorage.removeItem(storageKey);
      } catch {
        // Storage can be unavailable in restricted browser contexts.
      }
      return;
    }
    const parsedIp = parseVisionBoxStreamAddress(nextIp);
    if (!parsedIp) return;

    setDraft(parsedIp);
    setIp(parsedIp);
    setStatus("connecting");
    setAttempt((current) => current + 1);
    try {
      localStorage.setItem(storageKey, parsedIp);
    } catch {
      // The current tab can still use the address without persistent storage.
    }
  }

  const statusLabel = status === "live"
    ? t("● LIVE HARDWARE", "● بث الأجهزة مباشر")
    : status === "connecting"
      ? t("● CONNECTING", "● جارٍ الاتصال")
      : status === "offline"
        ? t("● OFFLINE", "● غير متصل")
        : t("● NOT CONFIGURED", "● غير مُعد");
  const statusClass = status === "live"
    ? "border-success/50 bg-success/15 text-success"
    : status === "offline"
      ? "border-det-red/50 bg-det-red/15 text-det-red"
      : "border-border bg-background/80 text-muted-foreground";

  return (
    <div className={`min-w-0 space-y-2 ${className}`}>
      {showInput && (
        <div className="space-y-1.5">
          <label htmlFor={inputId} className="block font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
            {t("Connect VisionBox-01 Live Stream", "اتصال بالبث المباشر VisionBox-01")}
          </label>
          <div className="flex min-w-0 items-center gap-2 border border-border bg-background px-3 focus-within:border-primary">
            <Radio className="h-4 w-4 shrink-0 text-primary" />
            <input
              id={inputId}
              type="text"
              dir="ltr"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              placeholder="192.168.1.17"
              value={draft}
              onChange={(event) => updateIp(event.target.value)}
              aria-describedby={`${inputId}-hint`}
              className="min-w-0 flex-1 bg-transparent py-2.5 font-mono text-sm text-foreground outline-none placeholder:text-muted-foreground/60"
            />
          </div>
          <p id={`${inputId}-hint`} className={`text-[10px] leading-4 ${invalidDraft ? "text-warning" : "text-muted-foreground"}`}>
            {invalidDraft
              ? t("Enter a private IP or paste the full http://IP:81/stream address.", "أدخل IP محليًا أو الصق الرابط كاملًا بصيغة http://IP:81/stream.")
              : t("Paste an IP or http://192.168.1.17:81/stream. Saved in this browser; HTTPS may block HTTP—use Cloud Relay if blocked.", "الصق IP أو http://192.168.1.17:81/stream. يُحفظ في المتصفح؛ قد تمنع صفحة HTTPS بث HTTP، فاستخدم Cloud Relay عند الحظر.")}
          </p>
        </div>
      )}

      <div className="relative aspect-video min-w-0 overflow-hidden border border-border bg-black">
        {ip && (
          <img
            key={`${ip}-${attempt}`}
            src={`http://${ip}:81/stream`}
            alt={t("Live VisionBox-01 ESP32-CAM feed", "بث كاميرا ESP32-CAM من VisionBox-01")}
            className="absolute inset-0 h-full w-full object-contain"
            onLoad={() => setStatus("live")}
            onError={() => setStatus("offline")}
          />
        )}

        <span dir="ltr" aria-live="polite" className={`absolute start-2 top-2 z-10 border px-2 py-1 font-mono text-[9px] tracking-wider ${statusClass}`}>
          {statusLabel}
        </span>

        {alert && (
          <div dir="ltr" aria-live="polite" className="absolute inset-x-2 top-9 z-10 flex min-w-0 items-center justify-between gap-2 border border-warning/60 bg-background/90 px-2 py-1.5 font-mono text-[9px] text-warning">
            <span className="truncate">
              {publicDemo
                ? t("DEMO ALERT", "تنبيه تجريبي")
                : alert.detection_source === "face_match"
                  ? t("FACE SIMILARITY · REVIEW REQUIRED", "تشابه وجه · يتطلب مراجعة")
                : alert.detection_source === "yolo_person"
                  ? t("UNVERIFIED PERSON CANDIDATE", "مرشح شخص غير مؤكد")
                : alert.verification_status === "pending_review"
                  ? t("POTENTIAL MATCH", "تطابق محتمل")
                  : alert.verification_status === "confirmed"
                    ? t("MATCH CONFIRMED", "تم تأكيد التطابق")
                    : t("ALERT DISMISSED", "تم استبعاد التنبيه")}
              {" · "}{alert.detection_source === "face_match"
                ? `${Math.round((alert.face_similarity ?? 0) * 100)}% SIMILARITY`
                : `${Math.round(alert.confidence_score * 100)}%`}
              {alert.track_id ? ` · ${alert.track_id}` : ""}
            </span>
            {!publicDemo && <span className="shrink-0 text-muted-foreground">{new Date(alert.detected_at).toLocaleTimeString()}</span>}
          </div>
        )}

        <div dir="ltr" className="absolute inset-x-0 bottom-0 z-10 flex justify-between gap-2 bg-background/75 px-1.5 py-1 font-mono text-[9px] text-muted-foreground">
          <span>VisionBox-01</span>
          <span>ESP32-CAM</span>
        </div>

        {status !== "live" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/75 px-4 text-center">
            <Camera className={`h-5 w-5 ${status === "offline" ? "text-det-red" : "text-muted-foreground"}`} />
            <p className="font-mono text-[10px] uppercase tracking-wider text-foreground">
              {status === "offline"
                ? t("Camera offline or blocked", "الكاميرا غير متصلة أو محجوبة")
                : status === "connecting"
                  ? t("Connecting to VisionBox-01…", "جارٍ الاتصال بـ VisionBox-01…")
                  : t("Enter the ESP32-CAM IP to connect", "أدخل عنوان IP لكاميرا ESP32-CAM")}
            </p>
            <p className="max-w-sm text-[10px] leading-4 text-muted-foreground">
              {status === "offline"
                ? t("Check the camera address and LAN access. HTTPS pages may block plain HTTP streams.", "تحقق من عنوان الكاميرا واتصال الشبكة. قد تحظر صفحات HTTPS بث HTTP غير المشفر.")
                : ip
                  ? `http://${ip}:81/stream`
                  : t("The stream opens directly from this browser; it is not proxied through the server.", "يُفتح البث مباشرة من هذا المتصفح ولا يمر عبر الخادم.")}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
