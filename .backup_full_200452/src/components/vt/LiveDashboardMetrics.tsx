import { useEffect, useState } from "react";
import { Panel } from "@/components/vt/ui";
import { useLang } from "@/lib/i18n";

type DashboardMetrics = {
  active_cases: number;
  active_regions: number;
  online_visionbox_nodes: number;
  total_visionbox_nodes: number;
  pending_reviews: number;
  confirmed_detections: number;
  average_ai_latency_ms: number | null;
  updated_at: string;
};

export function LiveDashboardMetrics() {
  const { t } = useLang();
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let active = true;
    let inFlight = false;

    const refresh = async () => {
      if (inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const response = await fetch("/api/dashboard/metrics", { cache: "no-store" });
        if (!response.ok) throw new Error("Metrics request failed.");
        const payload = await response.json() as { metrics: DashboardMetrics };
        if (active) {
          setMetrics(payload.metrics);
          setUnavailable(false);
        }
      } catch {
        if (active) setUnavailable(true);
      } finally {
        inFlight = false;
      }
    };

    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const values = [
    {
      label: t("Active cases", "الحالات النشطة"),
      value: metrics ? String(metrics.active_cases) : "—",
      detail: t("Open search records", "بلاغات البحث المفتوحة"),
    },
    {
      label: t("VisionBox nodes", "أجهزة VisionBox"),
      value: metrics ? `${metrics.online_visionbox_nodes} / ${metrics.total_visionbox_nodes}` : "—",
      detail: t("Online / registered", "متصل / مسجل"),
    },
    {
      label: t("Pending reviews", "مراجعات معلقة"),
      value: metrics ? String(metrics.pending_reviews) : "—",
      detail: t("Potential alerts awaiting staff decision", "تنبيهات محتملة بانتظار قرار المشغّل"),
    },
    {
      label: t("Confirmed sightings", "مشاهدات مؤكدة"),
      value: metrics ? String(metrics.confirmed_detections) : "—",
      detail: t("Human-reviewed detections", "عمليات رصد راجعها المشغّل"),
    },
    {
      label: t("Active regions", "المناطق النشطة"),
      value: metrics ? String(metrics.active_regions) : "—",
      detail: t("Active case and recent detection areas", "مناطق الحالات النشطة والتنبيهات الحديثة"),
    },
    {
      label: t("Average AI latency", "متوسط زمن الذكاء الاصطناعي"),
      value: metrics?.average_ai_latency_ms == null ? "—" : `${metrics.average_ai_latency_ms.toFixed(1)} ms`,
      detail: t("Live VisionBox inference", "استدلال VisionBox المباشر"),
    },
  ];

  return (
    <section aria-label={t("Live dashboard statistics", "إحصاءات لوحة القيادة المباشرة")} aria-live="polite">
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-6">
        {values.map((item) => (
          <Panel key={item.label} className="min-w-0 p-4">
            <p className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">{item.label}</p>
            <p dir="ltr" className="mt-2 text-2xl font-bold text-primary">{item.value}</p>
            <p className="mt-1 text-[10px] leading-4 text-muted-foreground">{item.detail}</p>
          </Panel>
        ))}
      </div>
      {unavailable && (
        <p role="status" className="mt-2 text-[10px] text-warning">
          {t("Live metrics are temporarily unavailable; showing the last successful values.", "الإحصاءات المباشرة غير متاحة مؤقتًا؛ تُعرض آخر قيم ناجحة.")}
        </p>
      )}
    </section>
  );
}
