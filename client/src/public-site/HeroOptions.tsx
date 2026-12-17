import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { siteImageUrl } from "../api";
import { ImageSlot } from "./homeSections";
import { useSiteText } from "./content/SiteContentContext";

export type CurrentOilPrice = {
  weekOf: string;
  coopPrice: number;
};

const HERO_OPTIONS = [
  {
    id: "split",
    label: "Side by side",
    blurb: "Copy on the left, price on the truck.",
  },
  {
    id: "price",
    label: "Price first",
    blurb: "Weekly price leads, like oilco-op.com.",
  },
  {
    id: "photo",
    label: "Photo panel",
    blurb: "Story beside a full-height photo.",
  },
  {
    id: "banner",
    label: "Co-op banner",
    blurb: "Centered, in the old site’s rhythm.",
  },
] as const;

type HeroId = (typeof HERO_OPTIONS)[number]["id"];

const STORAGE_KEY = "oil-hero-preview";

function isHeroId(value: string | null): value is HeroId {
  return HERO_OPTIONS.some((option) => option.id === value);
}

function formatPrice(n: number): string {
  return `$${n.toFixed(3)}`;
}

function formatWeekOf(weekOf: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(weekOf);
  if (!m) return weekOf;
  return `${Number(m[2])}/${Number(m[3])}/${m[1].slice(2)}`;
}

function PhoneIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <path
        d="M5 4h3l1.5 4-2 1.5a11 11 0 0 0 5 5l1.5-2 4 1.5V19a2 2 0 0 1-2.2 2A16 16 0 0 1 4 6.2 2 2 0 0 1 6 4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function useHeroChoice(): [HeroId, (id: HeroId) => void] {
  const [params, setParams] = useSearchParams();
  const [id, setId] = useState<HeroId>(() => {
    const fromUrl = params.get("hero");
    if (isHeroId(fromUrl)) return fromUrl;
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (isHeroId(stored)) return stored;
    } catch {
      /* private mode */
    }
    return "split";
  });

  useEffect(() => {
    const fromUrl = params.get("hero");
    if (isHeroId(fromUrl)) setId(fromUrl);
  }, [params]);

  function choose(next: HeroId) {
    setId(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
    const nextParams = new URLSearchParams(params);
    nextParams.set("hero", next);
    setParams(nextParams, { replace: true });
    window.requestAnimationFrame(() => {
      document.getElementById("home-hero")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  return [id, choose];
}

function HeroActions({ center = false }: { center?: boolean }) {
  const t = useSiteText();
  return (
    <div className={`mkt-hero-actions hx-actions${center ? " hx-actions--center" : ""}`}>
      <Link to="/signup" className="mkt-btn mkt-btn-primary mkt-btn-lg">
        {t("home.heroJoinCta")}
      </Link>
      <a href="tel:8605616011" className="mkt-btn mkt-btn-ghost mkt-btn-lg mkt-hero-phone-btn">
        <PhoneIcon />
        {t("home.heroPhone")}
      </a>
    </div>
  );
}

function CheckLine() {
  const t = useSiteText();
  return (
    <p className="hx-check">
      <span className="mkt-check-badge" aria-hidden>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
          <path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      {t("home.heroCheckLine")}
    </p>
  );
}

function PricingLink({ className = "hx-text-link" }: { className?: string }) {
  const t = useSiteText();
  return (
    <Link to="/heating-prices" className={className}>
      {t("home.heroPricingLink")}
    </Link>
  );
}

function TruckPhoto({ className = "" }: { className?: string }) {
  return (
    <div className={`hx-frame ${className}`.trim()}>
      <ImageSlot
        src={siteImageUrl("/site/truck.jpg")}
        alt="A heating-oil delivery truck at a member's home"
        label="Photo: heating-oil delivery at a member's home"
      />
    </div>
  );
}

function PriceValue({ price, unit }: { price: CurrentOilPrice | null; unit: string }) {
  return (
    <span className="hx-figure">
      {price ? formatPrice(price.coopPrice) : "—"}
      <span className="hx-figure-unit">{unit}</span>
    </span>
  );
}

function WeekLine({ price }: { price: CurrentOilPrice | null }) {
  if (!price) return <span className="hx-week">Posted each week by the office</span>;
  return <span className="hx-week">Week of {formatWeekOf(price.weekOf)}</span>;
}

function SplitHero({ price }: { price: CurrentOilPrice | null }) {
  const t = useSiteText();
  return (
    <section className="hx hx-split" id="home-hero" aria-label="Side by side hero">
      <div className="hx-split-grid">
        <div className="hx-copy">
          <p className="hx-kicker">{t("home.heroBrand")}</p>
          <h1>{t("home.heroHeadline")}</h1>
          <p className="hx-lead">{t("home.heroLead")}</p>
          <HeroActions />
          <CheckLine />
        </div>
        <div className="hx-split-visual">
          <div className="hx-rate">
            <span className="hx-rate-label">{t("home.priceCardLabel")}</span>
            <PriceValue price={price} unit={t("home.heroPriceUnit")} />
            <WeekLine price={price} />
            <PricingLink />
          </div>
          <TruckPhoto className="hx-frame--split" />
        </div>
      </div>
    </section>
  );
}

function PriceHero({ price }: { price: CurrentOilPrice | null }) {
  const t = useSiteText();
  return (
    <section className="hx hx-price" id="home-hero" aria-label="Price first hero">
      <div className="hx-price-grid">
        <div className="hx-price-lead">
          <p className="hx-kicker">{t("home.priceCardLabel")}</p>
          <p className="hx-giant">
            <PriceValue price={price} unit={t("home.heroPriceUnit")} />
          </p>
          <WeekLine price={price} />
          <PricingLink />
        </div>
        <div className="hx-copy">
          <p className="hx-tagline">{t("home.savingsEyebrow")}</p>
          <h1>{t("home.heroHeadline")}</h1>
          <p className="hx-lead">{t("home.heroLead")}</p>
          <HeroActions />
          <CheckLine />
        </div>
      </div>
      <TruckPhoto className="hx-frame--wide" />
    </section>
  );
}

function PhotoHero({ price }: { price: CurrentOilPrice | null }) {
  const t = useSiteText();
  return (
    <section className="hx hx-photo" id="home-hero" aria-label="Photo panel hero">
      <div className="hx-photo-grid">
        <div className="hx-photo-copy">
          <p className="hx-tagline">{t("home.savingsEyebrow")}</p>
          <h1>{t("home.heroHeadline")}</h1>
          <p className="hx-lead">{t("home.heroLead")}</p>
          <div className="hx-chip-row">
            <div className="hx-chip">
              <PriceValue price={price} unit={t("home.heroPriceUnit")} />
              <WeekLine price={price} />
            </div>
            <PricingLink />
          </div>
          <HeroActions />
          <ul className="hx-stats">
            <li>
              <strong>Since {t("home.storyYear1")}</strong>
              <span>Family-owned co-op</span>
            </li>
            <li>
              <strong>{t("home.savingsFigure")}</strong>
              <span>Saved a heating season</span>
            </li>
            <li>
              <strong>5,000+</strong>
              <span>Families saving</span>
            </li>
          </ul>
        </div>
        <TruckPhoto className="hx-frame--panel" />
      </div>
    </section>
  );
}

function BannerHero({ price }: { price: CurrentOilPrice | null }) {
  const t = useSiteText();
  return (
    <section className="hx hx-banner" id="home-hero" aria-label="Co-op banner hero">
      <div className="hx-banner-copy">
        <p className="hx-kicker">{t("home.heroBrand")}</p>
        <p className="hx-tagline hx-tagline--lg">{t("home.savingsEyebrow")}</p>
        <h1>{t("home.heroHeadline")}</h1>
        <p className="hx-lead">{t("home.heroLead")}</p>
        <HeroActions center />
      </div>
      <div className="hx-banner-bar">
        <Link to="/heating-prices" className="hx-bar-cell">
          <span className="hx-bar-label">{t("home.priceCardLabel")}</span>
          <PriceValue price={price} unit={t("home.heroPriceUnit")} />
          <WeekLine price={price} />
        </Link>
        <div className="hx-bar-cell">
          <span className="hx-bar-label">Membership</span>
          <strong className="hx-bar-strong">5,000+ families</strong>
          <span className="hx-week">Across CT, RI, NY & MA</span>
        </div>
        <a href="tel:8605616011" className="hx-bar-cell">
          <span className="hx-bar-label">Call today</span>
          <strong className="hx-bar-strong">{t("home.heroPhone")}</strong>
          <span className="hx-week">We’re in your corner</span>
        </a>
      </div>
      <TruckPhoto className="hx-frame--banner" />
    </section>
  );
}

function HeroSwitcher({ id, onChoose }: { id: HeroId; onChoose: (id: HeroId) => void }) {
  const index = HERO_OPTIONS.findIndex((option) => option.id === id);
  const active = HERO_OPTIONS[index] ?? HERO_OPTIONS[0];

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      const delta = event.key === "ArrowRight" ? 1 : -1;
      const next = HERO_OPTIONS[(index + delta + HERO_OPTIONS.length) % HERO_OPTIONS.length];
      onChoose(next.id);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, onChoose]);

  function step(delta: number) {
    const next = HERO_OPTIONS[(index + delta + HERO_OPTIONS.length) % HERO_OPTIONS.length];
    onChoose(next.id);
  }

  return (
    <div className="hx-switch" role="region" aria-label="Hero design options">
      <div className="hx-switch-head">
        <span className="hx-switch-label">Hero options</span>
        <span className="hx-switch-blurb">
          {index + 1} of {HERO_OPTIONS.length} · {active.blurb}
        </span>
      </div>
      <div className="hx-switch-row">
        <button type="button" className="hx-switch-arrow" onClick={() => step(-1)} aria-label="Previous hero">
          ‹
        </button>
        <div className="hx-switch-btns" role="tablist" aria-label="Choose a hero">
          {HERO_OPTIONS.map((option, i) => (
            <button
              key={option.id}
              type="button"
              role="tab"
              aria-selected={option.id === id}
              className={option.id === id ? "is-active" : ""}
              onClick={() => onChoose(option.id)}
            >
              <strong>
                {i + 1}. {option.label}
              </strong>
            </button>
          ))}
        </div>
        <button type="button" className="hx-switch-arrow" onClick={() => step(1)} aria-label="Next hero">
          ›
        </button>
      </div>
    </div>
  );
}

export default function HeroPreview({ price }: { price: CurrentOilPrice | null }) {
  const [id, choose] = useHeroChoice();
  return (
    <>
      <HeroSwitcher id={id} onChoose={choose} />
      {id === "split" && <SplitHero price={price} />}
      {id === "price" && <PriceHero price={price} />}
      {id === "photo" && <PhotoHero price={price} />}
      {id === "banner" && <BannerHero price={price} />}
    </>
  );
}
