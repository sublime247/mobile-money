/**
 * Quote Calculator Accessibility & Keyboard Navigation Tests (#2708)
 *
 * Verifies:
 *   - Dynamic quote rate, fee, and settlement totals are wrapped in aria-live="polite"
 *   - Currency selectors, amount inputs, and swap button have accessible labels
 *   - Swap button and keyboard navigation update direction and live outputs
 *   - Styles include focus-visible rings and tabular-nums / layout-shift prevention
 */

"use strict";

const fs = require("fs");
const path = require("path");

const indexHtml = fs.readFileSync(
  path.join(__dirname, "../../../public/index.html"),
  "utf8",
);
const stylesCss = fs.readFileSync(
  path.join(__dirname, "../../../public/styles.css"),
  "utf8",
);

describe("Quote Calculator Accessibility (#2708)", () => {
  beforeEach(() => {
    document.documentElement.innerHTML = indexHtml;
  });

  afterEach(() => {
    document.body.innerHTML = "";
    jest.resetModules();
  });

  it("wraps dynamic quote rate, operator fee, and final settlement in an aria-live='polite' region", () => {
    const liveRegion = document.getElementById("calc-live-region");
    expect(liveRegion).not.toBeNull();
    expect(liveRegion.getAttribute("aria-live")).toBe("polite");
    expect(liveRegion.getAttribute("aria-atomic")).toBe("true");

    expect(liveRegion.querySelector("#rate-display")).not.toBeNull();
    expect(liveRegion.querySelector("#fee-display")).not.toBeNull();
    expect(liveRegion.querySelector("#final-display")).not.toBeNull();
  });

  it("provides clear labels for amount inputs, currency selectors, and swap button", () => {
    const sendLabel = document.querySelector('label[for="calc-send-amount"]');
    const receiveLabel = document.querySelector(
      'label[for="calc-receive-amount"]',
    );
    const sendCurrency = document.getElementById("calc-send-currency");
    const receiveAsset = document.getElementById("calc-receive-asset");
    const swapBtn = document.getElementById("calc-swap-btn");

    expect(sendLabel).not.toBeNull();
    expect(receiveLabel).not.toBeNull();
    expect(sendCurrency.getAttribute("aria-label")).toBeTruthy();
    expect(receiveAsset.getAttribute("aria-label")).toBeTruthy();
    expect(swapBtn).not.toBeNull();
    expect(swapBtn.getAttribute("aria-label")).toBeTruthy();
    expect(swapBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("supports keyboard flow and toggling currency direction via swap button", () => {
    const app = require("../../../public/app.js");
    const swapBtn = document.getElementById("calc-swap-btn");
    const sendInput = document.getElementById("calc-send-amount");
    const rateDisplay = document.getElementById("rate-display");
    const finalDisplay = document.getElementById("final-display");

    sendInput.value = "1000";
    app.calculateConversion();
    const initialFinal = finalDisplay.textContent;
    expect(initialFinal).toContain("USDC");

    // Toggle direction via click (same handler triggered by Enter/Space on <button>)
    swapBtn.click();
    expect(swapBtn.getAttribute("aria-pressed")).toBe("true");
    expect(finalDisplay.textContent).toContain("XAF");
    expect(rateDisplay.textContent).toContain("1 USDC =");

    // Toggle back via Alt+S keyboard shortcut
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", altKey: true, bubbles: true }),
    );
    expect(swapBtn.getAttribute("aria-pressed")).toBe("false");
    expect(finalDisplay.textContent).toContain("USDC");
  });

  it("defines focus-visible rings and layout-shift prevention rules in public/styles.css", () => {
    expect(stylesCss).toContain(":focus-visible");
    expect(stylesCss).toContain(".input-wrapper:focus-within");
    expect(stylesCss).toContain("font-variant-numeric: tabular-nums");
    expect(stylesCss).toContain("contain: layout style");
  });
});
