import { useEffect, useState } from "react";
import { api } from "../api";
import { StepsSection, TownsSection, ValueBand, SavingsSection, WhyChooseSection } from "./homeSections";
import HeroPreview, { type CurrentOilPrice } from "./HeroOptions";

/**
 * Citizen's Oil Co-op public marketing homepage.
 * The hero is a click-through preview of four layouts (see HeroOptions).
 */

export default function PublicHomePage() {
  const [price, setPrice] = useState<CurrentOilPrice | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api<{ oilPrice: CurrentOilPrice }>("/api/oil-prices/current")
      .then((res) => {
        if (!cancelled && res.oilPrice) setPrice(res.oilPrice);
      })
      .catch(() => {
        /* keep empty until office publishes a row */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <HeroPreview price={price} />
      <StepsSection />
      <TownsSection />
      <SavingsSection />
      <WhyChooseSection />
      <ValueBand />
    </>
  );
}
