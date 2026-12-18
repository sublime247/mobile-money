import { en } from "./en";
import { fr } from "./fr";

export type FrontendLocale = "en" | "fr";

export const FRONTEND_LOCALES: readonly FrontendLocale[] = ["en", "fr"];

export const frontendMessages = {
  en,
  fr,
} as const;

/**
 * Resolves a locale string (e.g. "fr-CM", "fr-SN", "en-US") to a supported
 * frontend locale, safely falling back to "en".
 */
export function resolveFrontendLocale(input?: string | null): FrontendLocale {
  if (!input) return "en";
  const base = input.trim().toLowerCase().replace(/_/g, "-").split("-")[0];
  return base === "fr" ? "fr" : "en";
}

/**
 * Detects the active frontend locale from URL query (`?lang=` / `?locale=`),
 * explicit Accept-Language header, or `navigator.language`, with safe fallback to "en".
 */
export function detectBrowserLocale(options?: {
  search?: string;
  acceptLanguage?: string;
  navigatorLanguage?: string;
}): FrontendLocale {
  const search =
    options?.search ??
    (typeof window !== "undefined" ? window.location.search : "");
  if (search) {
    const params = new URLSearchParams(search);
    const queryLocale = params.get("lang") || params.get("locale");
    if (queryLocale) {
      return resolveFrontendLocale(queryLocale);
    }
  }

  if (options?.acceptLanguage) {
    const candidates = options.acceptLanguage
      .split(",")
      .map((part) => {
        const [lang, ...rest] = part.trim().split(";");
        const qParam = rest.find((p) => p.trim().startsWith("q="));
        const q = qParam ? Number(qParam.trim().slice(2)) : 1;
        return { lang: lang.trim(), q: Number.isNaN(q) ? 1 : q };
      })
      .sort((a, b) => b.q - a.q);

    for (const candidate of candidates) {
      const base = candidate.lang.toLowerCase().split("-")[0];
      if (base === "fr" || base === "en") {
        return base;
      }
    }
  }

  const navLang =
    options?.navigatorLanguage ??
    (typeof navigator !== "undefined" ? navigator.language : undefined);
  return resolveFrontendLocale(navLang);
}

/**
 * Looks up a dot-separated translation key (e.g. "checkout.title" or "errors.MTN_CM_TIMEOUT")
 * in the specified locale, falling back to English if missing.
 */
export function t(
  key: string,
  locale: FrontendLocale = "en",
): string {
  const parts = key.split(".");
  const lookup = (bundle: Record<string, unknown>): string | undefined => {
    let current: unknown = bundle;
    for (const part of parts) {
      if (current && typeof current === "object" && part in current) {
        current = (current as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof current === "string" ? current : undefined;
  };

  return (
    lookup(frontendMessages[locale] as unknown as Record<string, unknown>) ??
    lookup(frontendMessages.en as unknown as Record<string, unknown>) ??
    key
  );
}
