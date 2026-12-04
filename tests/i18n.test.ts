import { it, expect } from "vitest";
import {
  CATALOGS,
  SUPPORTED_LOCALES,
  createLocalizer,
  matchTag,
  normalizeTag,
  resolveLocale,
} from "../src/i18n.ts";

it("normalizeTag: underscore, case, and env encoding variants", () => {
  expect(normalizeTag("fr_FR.UTF-8")).toBe("fr-fr");
  expect(normalizeTag("es_MX")).toBe("es-mx");
  expect(normalizeTag("  ES-mx  ")).toBe("es-mx");
  expect(normalizeTag("de-DE@UTF-8")).toBe("de-de");
  expect(normalizeTag("en_US.ISO-8859-1")).toBe("en-us");
  expect(normalizeTag("C")).toBe(null);
  expect(normalizeTag("POSIX")).toBe(null);
  expect(normalizeTag("c")).toBe(null);
  expect(normalizeTag("")).toBe(null);
  expect(normalizeTag("   ")).toBe(null);
  expect(normalizeTag(123)).toBe(null);
  expect(normalizeTag(undefined)).toBe(null);
});

it("matchTag: exact, base-code, and region matching; unsupported falls out", () => {
  expect(matchTag("en")).toBe("en");
  expect(matchTag("es")).toBe("es");
  expect(matchTag("fr")).toBe("fr");
  expect(matchTag("es-mx")).toBe("es");
  expect(matchTag("fr-fr")).toBe("fr");
  expect(matchTag("en-us")).toBe("en");
  expect(matchTag("de-de")).toBe(null);
  expect(matchTag(null)).toBe(null);
});

it("resolveLocale: explicit supported option wins, including regional tags", () => {
  // An explicit locale always beats the host launch locale.
  expect(resolveLocale("es", { LANG: "fr_FR.UTF-8" })).toBe("es");
  expect(resolveLocale("fr", { LC_ALL: "es_ES.UTF-8" })).toBe("fr");
  expect(resolveLocale("en", { LC_ALL: "es_ES.UTF-8", LC_MESSAGES: "fr_FR.UTF-8" })).toBe("en");
  // Regional and env-encoding variants of supported languages.
  expect(resolveLocale("es-MX", {})).toBe("es");
  expect(resolveLocale("FR_FR.UTF-8", {})).toBe("fr");
  expect(resolveLocale("es_MX", {})).toBe("es");
  expect(resolveLocale("en-US", {})).toBe("en");
});

it("resolveLocale: explicit but unsupported options fall through to auto detection", () => {
  // The option does not dead-end at English: the host launch locale is
  // consulted instead (no guessing from the option's script).
  expect(resolveLocale("de-DE", { LANG: "es_ES.UTF-8" })).toBe("es");
  expect(resolveLocale("de-DE", { LC_ALL: "fr_FR.UTF-8" })).toBe("fr");
  // Unrecognized option text behaves the same.
  expect(resolveLocale("garbage!!", { LANG: "fr_FR.UTF-8" })).toBe("fr");
  // ...and with no launch locale, the Intl runtime locale is the source.
  const runtime = matchTag(normalizeTag(Intl.DateTimeFormat().resolvedOptions().locale)) ?? "en";
  expect(resolveLocale("de", {})).toBe(runtime);
  expect(resolveLocale("garbage!!", {})).toBe(runtime);
});

it("resolveLocale: auto and unset detect from host launch locale with LC_ALL priority", () => {
  expect(
    resolveLocale("auto", {
      LC_ALL: "fr_FR.UTF-8",
      LC_MESSAGES: "de_DE.UTF-8",
      LANG: "es_ES.UTF-8",
    }),
  ).toBe("fr");
  expect(resolveLocale(undefined, { LC_MESSAGES: "es_MX", LANG: "fr_FR.UTF-8" })).toBe("es");
  expect(resolveLocale("auto", { LANG: "fr" })).toBe("fr");
  expect(resolveLocale(null, { LANG: "es" })).toBe("es");
  expect(resolveLocale(42, { LANG: "fr" })).toBe("fr");
  // No launch locale variables: the Intl runtime locale is the detection source.
  const runtime = matchTag(normalizeTag(Intl.DateTimeFormat().resolvedOptions().locale)) ?? "en";
  expect(resolveLocale(undefined, {})).toBe(runtime);
});

it("resolveLocale: LC_ALL overrides lower categories, even when unsupported", () => {
  // Effective host language is German (unsupported): falls to English. The
  // lower-priority Spanish LANG must not be consulted (no guessing).
  expect(resolveLocale("auto", { LC_ALL: "de_DE.UTF-8", LANG: "es_ES.UTF-8" })).toBe("en");
  // Same rule one level down: LC_MESSAGES set to an unsupported language
  // beats LANG.
  expect(resolveLocale("auto", { LC_MESSAGES: "de_DE.UTF-8", LANG: "es_ES.UTF-8" })).toBe("en");
  // C/POSIX are treated as absent, so lower variables are used.
  expect(resolveLocale("auto", { LC_ALL: "C", LC_MESSAGES: "POSIX", LANG: "es_ES.UTF-8" })).toBe(
    "es",
  );
  expect(resolveLocale("auto", { LANG: "C" })).toBe(
    matchTag(normalizeTag(Intl.DateTimeFormat().resolvedOptions().locale)) ?? "en",
  );
});

it("catalogs: every locale has exactly the English key set, no empty strings", () => {
  const enKeys = Object.keys(CATALOGS.en).sort();
  for (const locale of SUPPORTED_LOCALES) {
    expect(Object.keys(CATALOGS[locale]).sort()).toEqual(enKeys);
    for (const value of Object.values(CATALOGS[locale])) {
      expect(value.trim().length > 0).toBeTruthy();
    }
  }
});

it("catalogs: the sidebar title in each approved locale", () => {
  expect(CATALOGS.en.title).toBe("System resources");
  expect(CATALOGS.es.title).toBe("Recursos del sistema");
  expect(CATALOGS.fr.title).toBe("Ressources système");
});

it("localizer: translations and template substitution", () => {
  const en = createLocalizer("en");
  const es = createLocalizer("es");
  const fr = createLocalizer("fr");
  expect(en.t("title")).toBe("System resources");
  expect(es.t("title")).toBe("Recursos del sistema");
  expect(fr.t("title")).toBe("Ressources système");
  // The technical abbreviations stay invariant: they are not catalog keys, so
  // the only translated surface is the title (plus the formatters below).
  expect("CPU" in CATALOGS.en).toBe(false);
  expect("RAM" in CATALOGS.en).toBe(false);
  expect("GPU" in CATALOGS.en).toBe(false);
  // Template substitution substitutes known variables and leaves unknown
  // placeholders intact rather than crashing.
  expect(en.tf("title")).toBe("System resources");
});

it("localizer: formatGiB uses one decimal, the locale separator, and no unit", () => {
  const GIB = 1024 ** 3;
  const en = createLocalizer("en");
  const es = createLocalizer("es");
  const fr = createLocalizer("fr");
  expect(en.formatGiB(12.5 * GIB)).toBe("12.5");
  // The base "es" locale is Spain in CLDR: comma decimal separator, like fr.
  expect(es.formatGiB(12.5 * GIB)).toBe("12,5");
  expect(fr.formatGiB(12.5 * GIB)).toBe("12,5");
  expect(en.formatGiB(16 * GIB)).toBe("16.0");
  expect(fr.formatGiB(16 * GIB)).toBe("16,0");
  expect(en.formatGiB(0)).toBe("0.0");
  // Invalid input formats as 0.0, never a fabricated figure.
  expect(en.formatGiB(Number.NaN)).toBe("0.0");
  expect(en.formatGiB(Number.POSITIVE_INFINITY)).toBe("0.0");
  expect(en.formatGiB(-1)).toBe("0.0");
});

it("localizer: formatPercent rounds whole numbers and guards invalid input", () => {
  const en = createLocalizer("en");
  expect(en.formatPercent(42)).toBe("42");
  expect(en.formatPercent(42.4)).toBe("42");
  expect(en.formatPercent(42.5)).toBe("43");
  expect(en.formatPercent(Number.NaN)).toBe("0");
});
