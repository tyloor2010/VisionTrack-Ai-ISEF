import { createFileRoute } from "@tanstack/react-router";
import { SmartMobility } from "@/components/vt/SmartMobility";
import { useAuth } from "@/lib/auth";
import { useLang } from "@/lib/i18n";

export const Route = createFileRoute("/dashboard/smart-mobility")({
  staticData: { sitemap: false },
  head: () => ({
    meta: [
      { title: "Smart Mobility — VisionTrack AI" },
      { name: "description", content: "Analyze traffic video with real server-side YOLO11n detections and transparent frame-density estimates." },
      { property: "og:title", content: "Smart Mobility — VisionTrack AI" },
      { property: "og:description", content: "Real traffic-video analysis with visible model and estimation limits." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: SmartMobilityPage,
});

function SmartMobilityPage() {
  const { user, loading } = useAuth();
  const { t } = useLang();
  const publicDemoAccount = user && ["admin@visiontrackai.site", "operator@visiontrackai.site"].includes(user.email.toLowerCase());
  if (loading) {
    return <div className="grid min-h-[50vh] place-items-center font-mono text-xs uppercase tracking-widest text-muted-foreground">{t("Checking secure session…", "جارٍ التحقق من الجلسة…")}</div>;
  }
  if (!user || (user.role !== "admin" && user.role !== "operator") || publicDemoAccount) {
    return <section className="mx-auto my-12 max-w-xl border border-border bg-card p-6 text-center">
      <h1 className="text-xl font-semibold">{t("Private staff access required", "يتطلب الوصول حساب موظف خاص")}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{t("Traffic uploads and saved analyses are restricted to private administrators and operators; public demo accounts cannot upload operational video.", "رفع الفيديوهات والتحليلات المحفوظة مقصوران على المسؤولين والمشغلين الخاصين؛ لا يمكن لحسابات العرض العامة رفع فيديوهات تشغيلية.")}</p>
    </section>;
  }
  return (
    <div className="min-w-0 overflow-x-hidden p-4 sm:p-6">
      <SmartMobility />
    </div>
  );
}
