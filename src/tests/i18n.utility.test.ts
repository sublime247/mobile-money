import { NextFunction, Request, Response } from "express";
import {
  i18nMiddleware,
  resolveLocaleFromRequest,
  translate,
} from "../utils/i18n";
import enLocale from "../locales/en.json";
import frLocale from "../locales/fr.json";

function flattenLocaleKeys(
  obj: Record<string, unknown>,
  prefix = "",
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      Object.assign(
        result,
        flattenLocaleKeys(value as Record<string, unknown>, fullKey),
      );
    } else {
      result[fullKey] = String(value ?? "");
    }
  }
  return result;
}

describe("i18n utility", () => {
  it("resolves the highest quality supported Accept-Language", () => {
    const req = {
      headers: {
        "accept-language": "sw;q=0.6, fr;q=0.9, en;q=0.8",
      },
    } as Request;

    expect(resolveLocaleFromRequest(req)).toBe("fr");
  });

  it("falls back to english for unsupported languages", () => {
    const req = {
      headers: {
        "accept-language": "de-DE,de;q=0.8",
      },
    } as Request;

    expect(resolveLocaleFromRequest(req)).toBe("en");
  });

  it("attaches locale to request and response locals", () => {
    const req = {
      headers: {
        "accept-language": "sw",
      },
    } as Request;
    const res = {
      locals: {},
    } as Response;
    const next = jest.fn() as NextFunction;

    i18nMiddleware(req, res, next);

    expect(req.locale).toBe("sw");
    expect(res.locals.locale).toBe("sw");
    expect(next).toHaveBeenCalled();
  });

  it("translates known keys and falls back to english resources", () => {
    expect(translate("errors.INVALID_INPUT", "sw")).toBe("Ingizo si sahihi");
    expect(translate("errors.INVALID_INPUT", "de")).toBe(
      "Invalid input provided",
    );
  });

  it("prioritizes query ?lang= preference over Accept-Language with safe fallback to en", () => {
    const frQueryReq = {
      query: { lang: "fr-CM" },
      headers: { "accept-language": "en-US,en;q=0.9" },
    } as unknown as Request;
    expect(resolveLocaleFromRequest(frQueryReq)).toBe("fr");

    const unsupportedQueryReq = {
      query: { lang: "ja-JP" },
      headers: { "accept-language": "de-DE" },
    } as unknown as Request;
    expect(resolveLocaleFromRequest(unsupportedQueryReq)).toBe("en");
  });

  it("enforces complete EN/FR key parity with non-empty values and no unused fr keys", () => {
    const enFlat = flattenLocaleKeys(enLocale as unknown as Record<string, unknown>);
    const frFlat = flattenLocaleKeys(frLocale as unknown as Record<string, unknown>);

    const missingInFr = Object.keys(enFlat).filter(
      (key) => !(key in frFlat) || frFlat[key].trim().length === 0,
    );
    const unusedInFr = Object.keys(frFlat).filter((key) => !(key in enFlat));

    expect(missingInFr).toEqual([]);
    expect(unusedInFr).toEqual([]);
  });

  it("provides French error messages for MTN/Orange Cameroon and Senegal flows", () => {
    expect(translate("errors.MTN_CM_TIMEOUT", "fr")).toContain(
      "MTN Mobile Money Cameroun",
    );
    expect(translate("errors.MTN_CM_INSUFFICIENT_FUNDS", "fr")).toContain(
      "Solde MTN Mobile Money Cameroun",
    );
    expect(translate("errors.ORANGE_CM_TIMEOUT", "fr")).toContain(
      "Orange Money Cameroun",
    );
    expect(translate("errors.ORANGE_SN_TIMEOUT", "fr")).toContain(
      "Orange Money Senegal",
    );
    expect(translate("errors.ORANGE_SN_OTP_EXPIRED", "fr")).toContain(
      "#144#391#",
    );
    expect(translate("checkout.confirm_button", "fr")).toBe(
      "Confirmer le paiement",
    );
    expect(translate("kyc.prompt_title", "fr")).toBe(
      "Verification d'identite requise",
    );
  });
});
