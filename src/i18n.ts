/**
 * Internationalization for the system-resources plugin.
 *
 * Locales: complete English, Spanish, and French catalogs with English keys
 * and structure. To add a locale: extend {@link Locale}, add a catalog with
 * the same keys (type-checked), and list it in {@link SUPPORTED_LOCALES}.
 *
 * Translated surface (approved A2+B1 scope): the sidebar title only. CPU,
 * RAM, and GPU are invariant technical abbreviations in every locale (as in
 * the approved demo), and the GiB unit stays the SI label "GiB" in all
 * locales — number formatting (decimal separator) is locale-aware through
 * Intl, so "12.5 GiB" (en/es) reads "12,5 GiB" (fr). No other descriptive
 * text exists in the approved widgets, so no other keys are needed.
 *
 * Locale selection:
 * - `options.locale` accepts `en`, `es`, `fr`, or regional BCP 47 tags
 *   (`es-MX`, `fr_FR.UTF-8`…), plus unset/`auto`. An explicit supported
 *   locale always wins. An explicit but unsupported locale falls through to
 *   the same detection as `auto` (host launch locale, then Intl runtime,
 *   then English).
 * - `auto`/unset detects from the host launch locale: `LC_ALL` overrides
 *   `LC_MESSAGES`, which overrides `LANG`; when none is set (or only
 *   `C`/`POSIX` is set), the Intl runtime locale is used. An unsupported
 *   effective host language falls to English. No guessing from prompt
 *   contents and no network.
 *
 * Underscore and env-encoding variants are normalized (`fr_FR.UTF-8` ->
 * `fr-fr`, `es_MX` -> `es-mx`). `C`/`POSIX` are treated as absent.
 */

/** Locales with a complete catalog. */
export type Locale = "en" | "es" | "fr";

/** Locales accepted by {@link resolveLocale}. */
export const SUPPORTED_LOCALES: readonly Locale[] = ["en", "es", "fr"];

/** English is the structural reference and the final fallback. */
const en = {
  /** Sidebar heading (the only localized string in the approved A2+B1 scope). */
  title: "System resources",
} as const;

/** All catalog keys, taken from the English reference. */
export type CatalogKey = keyof typeof en;

/** Normalize a locale tag: lowercase, underscore to hyphen, strip encoding
 * suffixes (`.UTF-8`, `@...`, `;...`), treat `C`/`POSIX` as absent. */
export function normalizeTag(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase().replace(/_/g, "-");
  const tag = s.split(/[.@;,\s]/)[0];
  if (!tag || tag === "c" || tag === "posix") return null;
  return tag;
}

/** Match a normalized tag to a supported locale (exact or base language). */
export function matchTag(tag: string | null): Locale | null {
  if (!tag) return null;
  if ((SUPPORTED_LOCALES as readonly string[]).includes(tag)) return tag as Locale;
  const base = tag.split("-")[0];
  if ((SUPPORTED_LOCALES as readonly string[]).includes(base)) return base as Locale;
  return null;
}

/**
 * Resolve the effective locale.
 *
 * Priority: explicit SUPPORTED `option` (BCP 47/base code) > host launch
 * locale > Intl runtime locale > English. An explicit but unsupported
 * option behaves like `auto`: it falls through to host detection instead
 * of dead-ending at English.
 *
 * Host launch locale: the first SET variable in `LC_ALL` > `LC_MESSAGES` >
 * `LANG` order is the effective host language (LC_ALL overrides lower
 * categories; `C`/`POSIX` count as unset). An unsupported effective host
 * language falls to English immediately: lower-priority variables are not
 * consulted and nothing is inferred from prompt contents.
 */
export function resolveLocale(
  option: unknown,
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): Locale {
  const opt = typeof option === "string" ? option.trim() : "";
  if (opt !== "" && opt.toLowerCase() !== "auto") {
    const explicit = matchTag(normalizeTag(opt));
    if (explicit) return explicit;
    // Explicit but unsupported: fall through to auto detection below.
  }
  for (const key of ["LC_ALL", "LC_MESSAGES", "LANG"] as const) {
    const tag = normalizeTag(env[key]);
    if (tag === null) continue; // unset or C/POSIX: treat as absent
    return matchTag(tag) ?? "en";
  }
  if (typeof Intl !== "undefined") {
    try {
      const runtime = Intl.DateTimeFormat().resolvedOptions().locale;
      const matched = matchTag(normalizeTag(runtime));
      if (matched) return matched;
    } catch {
      // Intl unavailable: fall through to English.
    }
  }
  return "en";
}

const es: Record<CatalogKey, string> = {
  title: "Recursos del sistema",
};

const fr: Record<CatalogKey, string> = {
  title: "Ressources système",
};

/** Complete catalogs, keyed by locale. */
export const CATALOGS: Record<Locale, Record<CatalogKey, string>> = {
  en: { ...en },
  es,
  fr,
};

/** GIB in bytes (the GiB unit label stays invariant; only the number is
 * locale-formatted). */
const GIB = 1024 ** 3;

/** Template variables for {@link Localizer.tf}. */
export type TemplateVars = Record<string, string | number>;

/** Localized strings and Intl formatters for one locale. */
export interface Localizer {
  /** Resolved locale code. */
  readonly locale: Locale;
  /** BCP 47 tag used for Intl formatters. */
  readonly tag: string;
  /** Translate a key. */
  t(key: CatalogKey): string;
  /** Translate a key, substituting `{name}` placeholders. */
  tf(key: CatalogKey, vars?: TemplateVars): string;
  /** Format a byte count as GiB with exactly one decimal, locale decimal
   * separator, no unit (e.g. en "12.5", fr "12,5"). Invalid input formats
   * as "0.0". */
  formatGiB(bytes: number): string;
  /** Format a whole number (already rounded by the view) in the locale
   * (e.g. "42"). Invalid input formats as "0". */
  formatPercent(value: number): string;
}

/** Create the localizer (strings + Intl formatters) for a locale. */
export function createLocalizer(locale: Locale): Localizer {
  const catalog: Record<CatalogKey, string> = CATALOGS[locale] ?? CATALOGS.en;
  const tag = locale;

  const t = (key: CatalogKey): string => catalog[key] ?? CATALOGS.en[key] ?? String(key);

  const tf = (key: CatalogKey, vars?: TemplateVars): string =>
    t(key).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) =>
      vars && name in vars ? String(vars[name]) : match,
    );

  const guard = (value: number): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;

  const gibFormat = new Intl.NumberFormat(tag, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const intFormat = new Intl.NumberFormat(tag, { maximumFractionDigits: 0 });

  const formatGiB = (bytes: number): string => {
    const v = guard(bytes);
    if (v === null || v < 0) return gibFormat.format(0);
    return gibFormat.format(v / GIB);
  };
  const formatPercent = (value: number): string => {
    const v = guard(value);
    if (v === null) return intFormat.format(0);
    return intFormat.format(Math.round(v));
  };

  return {
    locale,
    tag,
    t,
    tf,
    formatGiB,
    formatPercent,
  };
}
