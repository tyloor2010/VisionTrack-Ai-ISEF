import { useLang } from "@/lib/i18n";

export const EDITION_LINKS = [
  {
    name: "VisionTrack AI — Space Edition",
    nameAr: "VisionTrack AI — إصدار الفضاء",
    shortName: "Space Edition",
    url: "https://tyloor2010.github.io/VisionTrackAi-Space-Edition/",
    image: "images/orbital-edition.jpg",
    imageAlt: "VisionTrack AI — Space Edition (Orbital)",
    description: "Orbital & Low Earth Orbit space debris detection and edge-AI tracking showcase.",
    descriptionAr:
      "عرض لرصد الحطام الفضائي في المدار الأرضي المنخفض وتتبعِه باستخدام ذكاء اصطناعي طرفي.",
    launchLabel: "Launch Space Edition",
    launchLabelAr: "إطلاق إصدار الفضاء",
  },
  {
    name: "VisionTrack AI — Traffic Edition",
    nameAr: "VisionTrack AI — إصدار المرور",
    shortName: "Traffic Edition",
    url: "https://tyloor2010.github.io/visiontrackai-traffic-edition/",
    image: "images/traffic-edition.jpg",
    imageAlt: "VisionTrack AI — Traffic Edition (Vision Box)",
    description:
      "Real-time traffic regulation, vehicle counting, violation detection, and smart road monitoring.",
    descriptionAr: "تنظيم حركة المرور لحظيًا، وعدّ المركبات، ورصد المخالفات، ومراقبة الطرق الذكية.",
    launchLabel: "Launch Traffic Edition",
    launchLabelAr: "إطلاق إصدار المرور",
  },
] as const;

export function EcosystemSection() {
  const { t } = useLang();

  return (
    <section
      aria-labelledby="ecosystem-title"
      className="border-t border-border bg-card/40 py-14 sm:py-16"
    >
      <div className="mx-auto max-w-6xl px-6">
        <div className="mb-6">
          <p className="font-mono text-[10px] uppercase tracking-[0.2em] text-primary">
            {t("Other Editions", "إصدارات أخرى")}
          </p>
          <h2 id="ecosystem-title" className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">
            {t("VisionTrack AI Ecosystem", "منظومة VisionTrack AI")}
          </h2>
        </div>
        <div className="grid items-stretch gap-4 md:grid-cols-2">
          {EDITION_LINKS.map((edition) => (
            <article
              key={edition.url}
              className="flex h-full flex-col border border-border bg-background/60 p-5 transition-colors hover:border-primary/60 sm:p-6"
            >
              <h3 className="text-lg font-bold">{t(edition.name, edition.nameAr)}</h3>
              <div className="group mt-4 overflow-hidden rounded-md border border-white/10">
                <img
                  src={`${import.meta.env.BASE_URL}${edition.image}`}
                  alt={edition.imageAlt}
                  loading="lazy"
                  className="aspect-video w-full object-cover transition-transform duration-500 group-hover:scale-105"
                />
              </div>
              <p className="mt-2 flex-1 text-sm leading-relaxed text-muted-foreground">
                {t(edition.description, edition.descriptionAr)}
              </p>
              <a
                href={edition.url}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-5 inline-flex min-h-10 items-center self-start border border-primary/60 px-4 font-mono text-xs font-semibold uppercase tracking-wide text-primary transition-colors hover:bg-primary hover:text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t(edition.launchLabel, edition.launchLabelAr)}
              </a>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
