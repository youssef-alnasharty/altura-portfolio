"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { commerceFetch } from "@/lib/commerce-api";
import type { Product } from "@/data/products";

import { formatMoney } from "@/lib/money";
import { ProductColorSwatches } from "./ProductColorSwatches";
import { productAssetPath } from "./ProductVisual";
import { CatalogFallbackNotice } from "./CatalogFallbackNotice";

const sizes = ["XS", "S", "M", "L", "XL", "L-XL", "OS", "S-M"];

type Availability = {
  slug: string;
  variants: Array<{ color: string; size: string; inStock: boolean }>;
};
type DisplayVariant = { product: Product; color: string; size?: string };
type SortMode = "featured" | "price-asc" | "price-desc" | "name-asc";

function slug(value: string) {
  return value.toLowerCase().replace(/\s+/g, "-");
}

function BalmoralCollectionCard({
  product,
  color,
  size,
}: DisplayVariant) {
  const [chosen, setChosen] = useState(color);
  const selectedColor = product.colors.includes(chosen) ? chosen : color;
  const href = `/products/${product.id}?color=${encodeURIComponent(selectedColor)}` +
    (size ? `&size=${encodeURIComponent(size)}` : "");
  const src = productAssetPath(product, selectedColor, "front");

  return (
    <div className="product-preview d-grid product-archives__product">
      <Link href={href} className="product-preview__link td-none" aria-label={`${product.name}, ${selectedColor}${size ? ", " + size : ""}`}>
        <figure className="product-preview__thumbnail col-start-1 row-start-1 w-100 position-relative overflow-clip">
          <img
            key={src}
            src={src}
            alt={`${product.name} in ${selectedColor}`}
            width={1800}
            height={2250}
            loading="lazy"
            className="product-preview__img image-as-background"
          />
        </figure>
        <div className="product-preview__content position-relative d-flex flex-column">
          <h3 className="product-preview__title fz-13 fz-xl-14 fw-400 lh-normal m-0">{product.name}</h3>
        </div>
      </Link>
      <div className="product-preview__meta d-flex">
        <p className="product-preview__price d-flex fz-13 fz-xl-14 fw-400 lh-normal m-0">
          <span>{formatMoney(product.price, product.currency)}</span>
        </p>
        <ProductColorSwatches product={product} color={selectedColor} onChange={setChosen} />
      </div>
    </div>
  );
}

export function CollectionPage({ title, source }: { title: string; source: Product[] }) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [stock, setStock] = useState<"all" | "in" | "out">("all");
  const [selectedSizes, setSelectedSizes] = useState<string[]>([]);
  const [sort, setSort] = useState<SortMode>("featured");

  const panel = useRef<HTMLDialogElement>(null);
  const hasFilters = stock !== "all" || selectedSizes.length > 0;
  const [refresh, setRefresh] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; data: Availability[] | null } | null>(null);
  const slugs = [...new Set(source.map(p => p.id))].join(",");
  const key = JSON.stringify([slugs, selectedSizes, stock, refresh]);
  const current = hasFilters && snapshot?.key === key ? snapshot : null;
  useEffect(() => {
    if (!hasFilters || !slugs) { setSnapshot(null); return; }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const products = slugs.split(",");
      const batches: Promise<Availability[]>[] = [];
      for (let i = 0; i < products.length; i += 50) {
        const batch = products.slice(i, i + 50).join(",");
        batches.push(commerceFetch<Availability[]>("/catalog/availability?slugs=" + encodeURIComponent(batch),
          { signal: controller.signal, cache: "no-store" }, { timeoutMs: 8000 }));
      }
      void Promise.all(batches)
        .then(responses => {
          if (!responses.every(Array.isArray)) throw new Error("Invalid availability response");
          if (!controller.signal.aborted) setSnapshot({ key, data: responses.flat() });
        })
        .catch(() => { if (!controller.signal.aborted) setSnapshot({ key, data: null }); });
    }, 120);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [hasFilters, slugs, key]);

  const ordered = useMemo(() => {
    const items = [...source];
    const featuredRank: Record<string, number> = {
      "meridian-tee": 1,
      "northline-tee": 2,
      "range-tee": 3,
      "clubhouse-tee": 4,
      "trail-cap": 5,
      "half-tights": 6,
      "winter-tights": 7,
    };
    switch (sort) {
      case "price-asc":
        items.sort((a, b) => a.price - b.price);
        break;
      case "price-desc":
        items.sort((a, b) => b.price - a.price);
        break;
      case "name-asc":
        items.sort((a, b) => a.name.localeCompare(b.name));
        break;
      default:
        items.sort((a, b) => (featuredRank[a.id] ?? 99) - (featuredRank[b.id] ?? 99));
        break;
    }
    return items;
  }, [source, sort]);

  const displayVariants = useMemo<DisplayVariant[]>(() => {
    if (!hasFilters) return ordered.flatMap(product => product.colors.map(color => ({ product, color })));
    if (!current?.data) return [];
    const live = new Map(current.data.map(entry => [entry.slug, entry.variants]));
    return ordered.flatMap(product => {
      const variants = live.get(product.id) ?? [];
      const matches = product.colors.flatMap(color => {
        const choices = variants.filter(v => v.color === color && (!selectedSizes.length || selectedSizes.includes(v.size)));
        const available = choices.find(v => v.inStock);
        if (!choices.length || (stock === "out" && available) || (stock === "in" && !available)) return [];
        return [{ color, size: (available ?? choices[0]).size }];
      });
      // Only show a swatch when it qualifies for this exact size and stock filter.
      return matches.map(({ color, size }) => ({ product: { ...product, colors: [color] }, color, size }));
    });
  }, [current, hasFilters, ordered, selectedSizes, stock]);

  function clearFilters() { setStock("all"); setSelectedSizes([]); }
  function closeFilters() {
    panel.current?.close();
  }

  function toggleSize(size: string) {
    // Default the first size choice to buyable items. All and Sold out remain explicit options.
    if (!selectedSizes.length && stock === "all") setStock("in");
    setSelectedSizes((current) => (current.includes(size) ? current.filter((item) => item !== size) : [...current, size]));
  }

  const collectionImage =
    title === "Shop All" || title === "Fall 26"
      ? "/editorial/new-arrivals.jpg"
      : title === "Accessories" || title === "Headwear"
        ? "/editorial/accessories.jpg"
        : title === "Bottoms" || title === "Shorts"
          ? "/editorial/bottoms.jpg"
          : title === "Tights"
            ? "/editorial/race-day.jpg"
            : "/editorial/tops.jpg";

  // Same Balmoral B&W runner hero for Accessories/Bottoms/Tops/Collection and all their sub-pages — requested to be identical
  const balmoralHero = "/editorial/accessories-hero-balmoral.jpg";
  const isAccessoriesFamily = ["Accessories", "Headwear", "Socks", "Other"].includes(title);
  const isBottomsFamily = ["Bottoms", "Shorts", "Tights", "Pants"].includes(title);
  const isTopsFamily = ["Tops", "T-Shirts", "Tank Tops", "Pullovers", "Jackets"].includes(title);
  const isCollectionFamily = ["Shop All", "Fall 26", "Performance", "Lifestyle", "Collection", "Complete Fleet"].includes(title);
  const heroImage = isAccessoriesFamily || isBottomsFamily || isTopsFamily || isCollectionFamily ? balmoralHero : collectionImage;

  const availabilityStatus = (
    <>
      {hasFilters && !!slugs && !current && <p role="status" className="stock-state">Checking availability…</p>}
      {hasFilters && current && !current.data && <div role="alert" className="stock-state">
        Availability could not be confirmed. <button onClick={() => setRefresh(n => n + 1)}>Try again</button>
      </div>}
    </>
  );

  return (
    <main className="collection-page" data-purpose="collection-page">
      {/* Balmoral-style hero — pb-row-page-header */}
      <section className="shopify-section section--pb-row-page-header" aria-labelledby="collection-heading">
        <div
          className="pb-row-wrapper pt-0 pb-0 pt-md-0 pb-md-0 pt-xl-0 pb-xl-0 mt-0 mb-10 mt-md-0 mb-md-10 mt-xl-0 mb-xl-10 --has-text-color --has-bg-color"
          style={{ ["--zindex" as any]: 0, ["--text-color" as any]: "#ffffff", ["--bg-color" as any]: "#000000" } as React.CSSProperties}
        >
          <div
            id={`pb-row-page-header-${slug(title)}`}
            className="pb-row pb-row-page-header container-fluid position-relative d-grid row-gap-20 pb-30 pb-md-12 pb-xl-10"
          >
            <div className="pb-row-page-header__media position-absolute t-0 l-0 w-100 h-100 pointer-events-none" aria-hidden="true">
              <picture className="pb-row-page-header__picture position-absolute t-0 l-0 w-100 h-100">
                {/* Use Next Image for optimization but keep picture structure like Balmoral */}
                <Image
                  src={heroImage}
                  alt=""
                  fill
                  sizes="100vw"
                  priority
                  className="pb-row-page-header__img image-as-background"
                  style={{ objectFit: "cover" }}
                />
              </picture>
            </div>
            <header className="pb-row-page-header__header position-relative col-start-1 col-span-4 col-span-xl-9 row-start-md-1 align-self-end d-flex align-items-start">
              <h1 id="collection-heading" className="pb-row-page-header__title ff-heading fz-20 fz-md-32 fz-xl-40 fw-400 lh-normal m-0">
                {title}
              </h1>
            </header>
          </div>
        </div>
      </section>
      <CatalogFallbackNotice visible={source.some((product) => product.catalogSource === "static-fallback")} />

      {/* Balmoral-style product archives */}
      <div className="shopify-section">
        <div
          className="product-archives position-relative container-fluid d-flex flex-column grid-gap-10 grid-gap-xl-5 mb-20 mb-xl-30"
          data-module="product-archives"
        >
          <header className="product-archives__header d-flex align-items-center justify-content-between" style={{ minHeight: "24px" }}>
            <h2 className="product-archives__title ff-heading fz-13 fz-md-14 fz-xl-15 fw-400 lh-normal m-0" style={{ lineHeight: 1.2 }}>
              {hasFilters && current?.data ? `${displayVariants.length} matches` : "Collection"}
              {hasFilters && <button type="button" className="stock-clear" onClick={clearFilters}>Clear filters</button>}
            </h2>
            <button
              className="btn product-archives__filterBtn fz-13 fz-md-14 fz-xl-15 tt-none --link --link-no-underline --link-icon-left"
              aria-controls="product-archives__filters"
              aria-expanded={filtersOpen}
              aria-label="Filter by"
              onClick={() => { panel.current?.showModal(); setFiltersOpen(true); }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                fontSize: "14px",
                fontWeight: 400,
                lineHeight: 1,
                letterSpacing: "0",
                textTransform: "none",
              }}
            >
              <span
                className="btn__icon --icon-filter d-inline-flex align-items-center justify-content-center"
                aria-hidden="true"
                style={{ opacity: 0.7, display: "inline-flex", flexShrink: 0, width: "12px", height: "10px", lineHeight: 0 }}
              >
                <svg width="12" height="10" viewBox="0 0 12 10" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style={{ display: "block" }}>
                  <line x1="12" y1="8" x2="0" y2="8" stroke="currentColor" strokeWidth="1" />
                  <line x1="9" y1="6" x2="9" y2="10" stroke="currentColor" strokeWidth="1" />
                  <line x1="12" y1="2" x2="0" y2="2" stroke="currentColor" strokeWidth="1" />
                  <line x1="3" y1="0" x2="3" y2="4" stroke="currentColor" strokeWidth="1" />
                </svg>
              </span>
              <span className="btn__label" aria-hidden="true" style={{ display: "inline-block", lineHeight: 1 }}>
                Filter by
              </span>
            </button>
          </header>

          <dialog
            ref={panel}
            onClose={() => setFiltersOpen(false)}
            aria-label="Filter and sort"
            id="product-archives__filters"
            className="product-archives__filters"
          >
            <h2 className="stock-heading">Filter and sort</h2>
            <button
              className="btn product-archives__filters__closeBtn --ui d-inline-flex align-items-center justify-content-center"
              aria-label="Close"
              onClick={closeFilters}
              style={{
                width: "28px",
                height: "28px",
                border: "1px solid currentColor",
                borderRadius: "50%",
                background: "transparent",
                flexShrink: 0,
              }}
            >
              <span className="btn__icon --icon-close d-inline-flex align-items-center justify-content-center" aria-hidden="true" style={{ lineHeight: 0 }}>
                <svg width="11" height="11" viewBox="0 0 11 11" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ display: "block" }}>
                  <path d="M10.3535 0.353516L0.353516 10.3535" stroke="currentColor" />
                  <path d="M10.3535 10.3535L0.353516 0.353515" stroke="currentColor" />
                </svg>
              </span>
            </button>

            <fieldset className="stock-options">
              <legend>Availability</legend>
              {(["all", "in", "out"] as const).map(option => (
                <label key={option}>
                  <input name="availability" type="radio" checked={stock === option} onChange={() => setStock(option)} />
                  <span>{option === "all" ? "All" : option === "in" ? "In stock" : "Sold out"}</span>
                </label>
              ))}
            </fieldset>
            <fieldset className="stock-options">
              <legend>Size</legend>
              {sizes.filter(size => source.some(p => p.sizes.includes(size))).map(size => (
                <label key={size}>
                  <input type="checkbox" checked={selectedSizes.includes(size)} onChange={() => toggleSize(size)} />
                  <span>{size}</span>
                </label>
              ))}
            </fieldset>
            <label className="stock-sort">Sort
              <select aria-label="Sort" value={sort} onChange={e => setSort(e.target.value as SortMode)}>
                <option value="featured">Featured</option>
                <option value="price-asc">Price, low to high</option>
                <option value="price-desc">Price, high to low</option>
                <option value="name-asc">Alphabetically</option>
              </select>
            </label>
            {filtersOpen && availabilityStatus}
            <div className="stock-actions">
              <button type="button" className="stock-clear" disabled={!hasFilters} onClick={clearFilters}>Reset</button>
              <button type="button" className="stock-apply" onClick={closeFilters}>
                {hasFilters && !current?.data ? "Done" : `View results (${displayVariants.length})`}
              </button>
            </div>
          </dialog>
          {!filtersOpen && availabilityStatus}
          <div className="product-archives__productsWrap d-flex flex-column row-gap-40" style={{ opacity: 1, transition: "opacity 0.25s linear" } as React.CSSProperties}>
            <ol
              className="product-archives__products d-grid grid-column-2 grid-column-md-4 col-gap-10 row-gap-20 row-gap-md-10 row-gap-xl-30 list-none m-0 p-0"
              style={{ display: "grid" } as React.CSSProperties}
            >
              {displayVariants.map(({ product, color, size }, index) => (
                <li key={`${product.id}-${color}`} style={{ ["--index" as any]: index + 1 } as React.CSSProperties}>
                  <BalmoralCollectionCard product={product} color={color} size={size} />
                </li>
              ))}
            </ol>
            {(!hasFilters || !slugs || current?.data) && displayVariants.length === 0 && <div className="collection-empty" style={{ padding: "40px 0", textAlign: "center", color: "var(--text-muted)" }}>No products match the selected filters.</div>}
          </div>
        </div>
      </div>
    </main>
  );
}
