import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Cloud, Wifi } from "lucide-react";
import { useLang } from "@/lib/i18n";
import { VisionBoxFeed, type VisionBoxFeedAlert } from "@/components/vt/VisionBoxFeed";
import { VisionBoxAiHud, type VisionBoxTelemetry } from "@/components/vt/VisionBoxAiHud";

const modeStorageKey = "vt-visionbox-stream-mode-v2";
type StreamMode = "relay" | "local";
type RelayAlert = Omit<NonNullable<VisionBoxFeedAlert>, "detection_source"> & {
  detection_source?: "hardware" | "yolo_person" | "zone_alert" | "face_match";
  alert_reason?: "zone_entry" | "loitering" | null;
  zone_name?: string | null;
};

type Props = {
  nodeId?: string;
  nodeOnline?: boolean;
  showInput?: boolean;
  alert?: RelayAlert | null;
  watchlistActive?: boolean;
  publicDemo?: boolean;
  staffEditor?: boolean;
  className?: string;
  onRelayStatus?: (nodeId: string, online: boolean | null) => void;
};

function readMode(): StreamMode {
  try {
    return localStorage.getItem(modeStorageKey) === "local" ? "local" : "relay";
  } catch {
    return "relay";
  }
}

type OverlayOptions = { confidence: number; iou: number; classFilter: "all" | "person" | "watchlist_priority" };
type RelayConnectionState = "connected" | "reconnecting" | "offline";

function CloudRelayFeed({ nodeId, alert, watchlistActive = false, publicDemo, staffEditor, onRelayStatus, className = "" }: Props & { nodeId: string }) {
  const { t } = useLang();
  const [online, setOnline] = useState(false);
  const [connectionState, setConnectionState] = useState<RelayConnectionState>("reconnecting");
  const [frameVersion, setFrameVersion] = useState(0);
  const [frameLatencyMs, setFrameLatencyMs] = useState<number | null>(null);
  const [viewerFps, setViewerFps] = useState<number | null>(null);
  const [endToEndLatencyMs, setEndToEndLatencyMs] = useState<number | null>(null);
  const [telemetry, setTelemetry] = useState<VisionBoxTelemetry | null>(null);
  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const frameContainerRef = useRef<HTMLDivElement>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const lastFrameAtRef = useRef(0);
  const frameArrivalsRef = useRef<number[]>([]);
  const overlayOptionsRef = useRef<OverlayOptions>({ confidence: 0.4, iou: 0.45, classFilter: "all" });

  const sendSocketMessage = useCallback((message: unknown) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }, []);
  const updateOverlayOptions = useCallback((options: OverlayOptions) => {
    overlayOptionsRef.current = options;
    sendSocketMessage({ type: "overlay-options", overlay: options });
  }, [sendSocketMessage]);

  useEffect(() => {
    let active = true;
    let reconnectAttempts = 0;
    let reconnectTimer = 0;
    let currentSocket: WebSocket | null = null;
    let pendingMetadata: { receivedAt: string; frameId: string; capturedAt: string | null } | null = null;
    let pendingFrame: {
      blob: Blob;
      metadata: { receivedAt: string; frameId: string; capturedAt: string | null } | null;
    } | null = null;
    let decoding = false;
    const canvas = frameCanvasRef.current;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    frameArrivalsRef.current = [];
    lastFrameAtRef.current = 0;
    setFrameVersion(0);
    setFrameLatencyMs(null);
    setViewerFps(null);
    setEndToEndLatencyMs(null);
    setOnline(false);
    setTelemetry(null);

    const decodePendingFrame = async () => {
      if (decoding || !active) return;
      decoding = true;
      try {
        while (active && pendingFrame) {
          const next = pendingFrame;
          pendingFrame = null;
          const bitmap = await createImageBitmap(next.blob);
          if (!active) {
            bitmap.close();
            break;
          }
          const target = frameCanvasRef.current;
          const context = target?.getContext("2d");
          if (target && context) {
            if (target.width !== bitmap.width || target.height !== bitmap.height) {
              target.width = bitmap.width;
              target.height = bitmap.height;
            }
            context.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height);
            lastFrameAtRef.current = Date.now();
            setOnline(true);
            setFrameVersion((version) => version + 1);
            const sentAt = Date.parse(next.metadata?.receivedAt ?? "");
            setFrameLatencyMs(Number.isFinite(sentAt) ? Math.max(0, Date.now() - sentAt) : null);
            const capturedAt = Date.parse(next.metadata?.capturedAt ?? "");
            const endToEnd = Number.isFinite(capturedAt) ? Date.now() - capturedAt : null;
            setEndToEndLatencyMs(endToEnd !== null && endToEnd >= 0 ? endToEnd : null);
            const renderedAt = performance.now();
            const arrivals = frameArrivalsRef.current.filter((time) => renderedAt - time <= 5_000);
            arrivals.push(renderedAt);
            frameArrivalsRef.current = arrivals;
            setViewerFps(arrivals.length > 1
              ? ((arrivals.length - 1) * 1000) / Math.max(1, arrivals.at(-1)! - arrivals[0]!)
              : null);
            reconnectAttempts = 0;
          }
          bitmap.close();
        }
      } catch {
        if (active) setOnline(false);
      } finally {
        decoding = false;
        if (active && pendingFrame) void decodePendingFrame();
      }
    };

    const connect = () => {
      if (!active || !navigator.onLine) {
        setConnectionState("offline");
        return;
      }
      setConnectionState("reconnecting");
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${window.location.host}/ws/stream`);
      currentSocket = socket;
      socketRef.current = socket;
      socket.binaryType = "arraybuffer";

      socket.onopen = () => {
        if (!active || currentSocket !== socket) return;
        setConnectionState("connected");
        socket.send(JSON.stringify({
          type: "subscribe",
          nodeId,
          overlay: overlayOptionsRef.current,
        }));
      };
      socket.onmessage = (event) => {
        if (!active || currentSocket !== socket) return;
        if (typeof event.data === "string") {
          try {
            const message = JSON.parse(event.data) as {
              type?: string;
              receivedAt?: string;
              frameId?: string;
              capturedAt?: string | null;
              telemetry?: VisionBoxTelemetry;
            };
            if (message.type === "frame" && message.receivedAt) {
              pendingMetadata = {
                receivedAt: message.receivedAt,
                frameId: message.frameId ?? "",
                capturedAt: message.capturedAt ?? null,
              };
            } else if (message.type === "overlay" && message.telemetry) {
              setTelemetry({ ...message.telemetry, clientReceivedAt: performance.now() });
            } else if (message.type === "error") {
              setTelemetry(null);
            }
          } catch {
            setTelemetry(null);
          }
          return;
        }
        const bytes = event.data instanceof ArrayBuffer ? event.data : null;
        if (!bytes) return;
        pendingFrame = {
          blob: new Blob([bytes], { type: "image/jpeg" }),
          metadata: pendingMetadata,
        };
        pendingMetadata = null;
        void decodePendingFrame();
      };
      socket.onerror = () => socket.close();
      socket.onclose = () => {
        if (!active || currentSocket !== socket) return;
        currentSocket = null;
        socketRef.current = null;
        setTelemetry(null);
        if (!navigator.onLine) {
          setConnectionState("offline");
          return;
        }
        setConnectionState("reconnecting");
        const delay = Math.min(10_000, 500 * (2 ** Math.min(reconnectAttempts, 5)));
        reconnectAttempts += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };
    const onBrowserOffline = () => {
      setConnectionState("offline");
      currentSocket?.close();
    };
    const onBrowserOnline = () => {
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      reconnectTimer = 0;
      if (!currentSocket || currentSocket.readyState === WebSocket.CLOSED) connect();
    };

    window.addEventListener("offline", onBrowserOffline);
    window.addEventListener("online", onBrowserOnline);
    connect();
    const freshnessTimer = window.setInterval(() => {
      const fresh = lastFrameAtRef.current > 0 && Date.now() - lastFrameAtRef.current <= 5000;
      setOnline((current) => current === fresh ? current : fresh);
      if (!fresh) setTelemetry(null);
    }, 1000);
    return () => {
      active = false;
      window.clearInterval(freshnessTimer);
      window.removeEventListener("offline", onBrowserOffline);
      window.removeEventListener("online", onBrowserOnline);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      currentSocket?.close(1000, "Feed unmounted");
      currentSocket = null;
      socketRef.current = null;
      pendingFrame = null;
    };
  }, [nodeId]);

  useEffect(() => {
    onRelayStatus?.(nodeId, online);
  }, [nodeId, online, onRelayStatus]);

  const connectionLabel = connectionState === "connected"
    ? online
      ? `${t("● WS CONNECTED · LIVE RELAY", "● WebSocket متصل · بث مباشر")}${frameLatencyMs === null ? "" : ` · ~${frameLatencyMs} ms`}`
      : t("● CONNECTED · WAITING FOR FRAME", "● متصل · بانتظار إطار")
    : connectionState === "reconnecting"
      ? t("● RECONNECTING", "● يعيد الاتصال")
      : t("● OFFLINE", "● غير متصل");

  return (
    <div className={`min-w-0 ${className}`}>
      <div ref={frameContainerRef} className="relative aspect-video min-w-0 overflow-hidden border border-border bg-black">
        <canvas ref={frameCanvasRef} width={0} height={0} aria-label={t(`Live ${nodeId} cloud relay feed`, `بث ${nodeId} المباشر عبر السحابة`)} className="absolute inset-0 h-full w-full object-contain" />
        {staffEditor && !publicDemo && (
          <VisionBoxAiHud
            nodeId={nodeId}
            active={online}
            imageRef={frameCanvasRef}
            containerRef={frameContainerRef}
            watchlistActive={watchlistActive}
            frameVersion={frameVersion}
            telemetry={online ? telemetry : null}
            connectionState={connectionState}
            viewerFps={viewerFps}
            endToEndLatencyMs={endToEndLatencyMs}
            frameLatencyMs={frameLatencyMs}
            onOverlayOptionsChange={updateOverlayOptions}
            staffEditor
          />
        )}

        <span
          dir="ltr"
          aria-live="polite"
          className={`absolute start-2 top-2 z-10 border px-2 py-1 font-mono text-[9px] tracking-wider ${
            connectionState === "connected" && online
              ? "animate-pulse border-success/50 bg-success/15 text-success"
              : connectionState === "reconnecting"
                ? "border-warning/50 bg-warning/10 text-warning"
                : "border-border bg-background/85 text-muted-foreground"
          }`}
        >
          {connectionLabel}
        </span>

        {alert && (
          <div dir="ltr" aria-live="polite" className="absolute inset-x-2 top-9 z-10 flex min-w-0 items-center justify-between gap-2 border border-warning/60 bg-background/90 px-2 py-1.5 font-mono text-[9px] text-warning">
            <span className="truncate">
              {publicDemo
                ? t("DEMO ALERT", "تنبيه تجريبي")
                : alert.detection_source === "zone_alert"
                  ? alert.alert_reason === "loitering" ? t("LOITERING REVIEW", "مراجعة بقاء") : t("ZONE ENTRY REVIEW", "مراجعة دخول منطقة")
                : alert.verification_status === "pending_review"
                  ? t("POTENTIAL MATCH", "تطابق محتمل")
                  : alert.verification_status === "confirmed"
                    ? t("MATCH CONFIRMED", "تم تأكيد التطابق")
                    : t("ALERT DISMISSED", "تم استبعاد التنبيه")}
              {" · "}{Math.round(alert.confidence_score * 100)}%
              {alert.track_id ? ` · ${alert.track_id}` : ""}
            </span>
            {!publicDemo && <span className="shrink-0 text-muted-foreground">{new Date(alert.detected_at).toLocaleTimeString()}</span>}
          </div>
        )}

        <div dir="ltr" className="absolute inset-x-0 bottom-0 z-10 flex justify-between gap-2 bg-background/75 px-1.5 py-1 font-mono text-[9px] text-muted-foreground">
          <span>{nodeId}</span>
          <span>{t("CLOUD RELAY", "بث سحابي")}</span>
        </div>

        {!online && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/75 px-4 text-center">
            <Camera className="h-5 w-5 text-muted-foreground" />
            <p className="font-mono text-[10px] uppercase tracking-wider text-foreground">
              {connectionState === "offline"
                ? t(`${nodeId} stream offline`, `بث ${nodeId} غير متصل`)
                : t(`Waiting for ${nodeId} frames…`, `بانتظار إطارات ${nodeId}…`)}
            </p>
            {frameVersion === 0 && (
              <p className="max-w-sm text-[10px] leading-4 text-muted-foreground">
                {t("The live relay appears as soon as the node sends its next frame.", "سيظهر البث المباشر فور إرسال العقدة للإطار التالي.")}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function VisionBoxRelayFeed({
  nodeId = "VisionBox-01",
  nodeOnline = true,
  showInput = false,
  alert = null,
  watchlistActive = false,
  publicDemo = false,
  staffEditor,
  className = "",
  onRelayStatus,
}: Props) {
  const { t } = useLang();
  const [mode, setMode] = useState<StreamMode>(() => showInput ? readMode() : "relay");

  function changeMode(nextMode: StreamMode) {
    setMode(nextMode);
    try {
      localStorage.setItem(modeStorageKey, nextMode);
    } catch {
      // The selected mode remains available for this page if storage is blocked.
    }
  }

  useEffect(() => {
    if (mode === "local") onRelayStatus?.(nodeId, null);
  }, [mode, nodeId, onRelayStatus]);

  return (
    <div className={`min-w-0 space-y-2 ${className}`}>
      {showInput && (
        <div className="grid grid-cols-2 gap-1 border border-border p-1" role="group" aria-label={t("Camera stream mode", "وضع بث الكاميرا")}>
          <button
            type="button"
            aria-pressed={mode === "relay"}
            onClick={() => changeMode("relay")}
            className={`flex min-w-0 items-center justify-center gap-1.5 px-2 py-2 font-mono text-[9px] uppercase tracking-wider ${mode === "relay" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground"}`}
          >
            <Cloud className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{t("Cloud relay", "بث سحابي")}</span>
          </button>
          <button
            type="button"
            aria-pressed={mode === "local"}
            onClick={() => changeMode("local")}
            className={`flex min-w-0 items-center justify-center gap-1.5 px-2 py-2 font-mono text-[9px] uppercase tracking-wider ${mode === "local" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground"}`}
          >
            <Wifi className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{t("Local camera", "كاميرا محلية")}</span>
          </button>
        </div>
      )}

      {mode === "relay"
        ? <CloudRelayFeed nodeId={nodeId} nodeOnline={nodeOnline} alert={alert} watchlistActive={watchlistActive} publicDemo={publicDemo} {...(staffEditor !== undefined ? { staffEditor } : {})} {...(onRelayStatus ? { onRelayStatus } : {})} />
        : <VisionBoxFeed showInput={showInput} alert={alert as VisionBoxFeedAlert} publicDemo={publicDemo} />}

      {showInput && mode === "relay" && (
        <p className="text-[10px] leading-4 text-muted-foreground">
          {t("Frames are delivered over WebSocket Secure. The stream is visible to public demo visitors.", "تُنقل الإطارات عبر WebSocket آمن، ويمكن لزوار العرض العام مشاهدة البث.")}
        </p>
      )}
    </div>
  );
}
