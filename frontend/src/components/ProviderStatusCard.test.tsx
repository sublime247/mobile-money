import React from "react";
import {
  ProviderStatusCard,
  ProviderHealthState,
  getProviderStatusConfig,
} from "./ProviderStatusCard";

describe("ProviderStatusCard Component Unit Tests", () => {
  const states: ProviderHealthState[] = [
    "HEALTHY",
    "DEGRADED",
    "CIRCUIT_OPEN",
    "MAINTENANCE",
  ];

  it("exports ProviderStatusCard component", () => {
    expect(ProviderStatusCard).toBeDefined();
    expect(typeof ProviderStatusCard).toBe("function");
  });

  it("provides status configuration for all 4 health states", () => {
    for (const state of states) {
      const cfg = getProviderStatusConfig(state);
      expect(cfg.label).toBeTruthy();
      expect(cfg.badgeLight).toBeTruthy();
      expect(cfg.badgeDark).toBeTruthy();
      expect(cfg.defaultMessage).toBeTruthy();
    }
  });

  it("renders valid React elements for light and dark themes across all states", () => {
    for (const state of states) {
      for (const theme of ["light", "dark"] as const) {
        const element = ProviderStatusCard({
          providerId: "mtn-cm",
          providerName: "MTN MoMo Cameroon",
          corridor: "CM · XAF",
          status: state,
          latencyMs: 210,
          successRate: 99.1,
          theme,
        });
        expect(element).toBeTruthy();
        expect(React.isValidElement(element)).toBe(true);
      }
    }
  });

  it("invokes onRefresh callback with providerId when retry/refresh button is clicked", () => {
    const onRefresh = jest.fn();
    const element = ProviderStatusCard({
      providerId: "orange-sn",
      providerName: "Orange Money Senegal",
      corridor: "SN · XOF",
      status: "CIRCUIT_OPEN",
      onRefresh,
    }) as React.ReactElement;

    const findButton = (node: React.ReactNode): React.ReactElement | null => {
      if (!React.isValidElement(node)) return null;
      if (node.type === "button") return node;
      const children = (node.props as { children?: React.ReactNode }).children;
      if (!children) return null;
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        const found = findButton(child);
        if (found) return found;
      }
      return null;
    };

    const button = findButton(element);
    expect(button).not.toBeNull();
    (button!.props as { onClick: () => void }).onClick();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledWith("orange-sn");
  });
});
