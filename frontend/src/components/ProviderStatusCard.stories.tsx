import type { Meta, StoryObj } from "@storybook/react";
import { ProviderStatusCard } from "./ProviderStatusCard";

const meta: Meta<typeof ProviderStatusCard> = {
  title: "Components/ProviderStatusCard",
  component: ProviderStatusCard,
  parameters: {
    layout: "centered",
    docs: {
      description: {
        component:
          "Displays real-time health status (HEALTHY, DEGRADED, CIRCUIT_OPEN, MAINTENANCE), latency, success rate, and retry/refresh actions for mobile money provider corridors in light and dark themes.",
      },
    },
  },
  tags: ["autodocs"],
  argTypes: {
    status: {
      control: "select",
      options: ["HEALTHY", "DEGRADED", "CIRCUIT_OPEN", "MAINTENANCE"],
      description: "Current operational health state of the provider",
    },
    theme: {
      control: "radio",
      options: ["light", "dark"],
      description: "Visual theme mode for the status card",
    },
    isRefreshing: {
      control: "boolean",
      description: "Disables the retry/refresh button while a probe is running",
    },
    onRefresh: {
      action: "onRefresh",
      description: "Callback invoked with providerId when retry/refresh is clicked",
    },
  },
};

export default meta;
type Story = StoryObj<typeof ProviderStatusCard>;

export const HealthyLight: Story = {
  args: {
    providerId: "mtn-cm",
    providerName: "MTN MoMo Cameroon",
    corridor: "CM · XAF",
    status: "HEALTHY",
    latencyMs: 185,
    successRate: 99.6,
    lastCheckedAt: "2026-12-18T04:00:00Z",
    theme: "light",
  },
};

export const HealthyDark: Story = {
  args: {
    ...HealthyLight.args,
    theme: "dark",
  },
};

export const DegradedLight: Story = {
  args: {
    providerId: "orange-sn",
    providerName: "Orange Money Senegal",
    corridor: "SN · XOF",
    status: "DEGRADED",
    latencyMs: 1420,
    successRate: 91.2,
    lastCheckedAt: "2026-12-18T04:01:00Z",
    statusMessage: "Upstream USSD gateway experiencing elevated response times.",
    theme: "light",
  },
};

export const DegradedDark: Story = {
  args: {
    ...DegradedLight.args,
    theme: "dark",
  },
};

export const CircuitOpenLight: Story = {
  args: {
    providerId: "airtel-cd",
    providerName: "Airtel Money DRC",
    corridor: "CD · CDF",
    status: "CIRCUIT_OPEN",
    latencyMs: 5000,
    successRate: 42.5,
    lastCheckedAt: "2026-12-18T04:02:00Z",
    statusMessage:
      "Circuit breaker open after 5 consecutive 5xx responses. Auto-probe scheduled in 60s.",
    theme: "light",
  },
};

export const CircuitOpenDark: Story = {
  args: {
    ...CircuitOpenLight.args,
    theme: "dark",
  },
};

export const MaintenanceLight: Story = {
  args: {
    providerId: "orange-cm",
    providerName: "Orange Money Cameroon",
    corridor: "CM · XAF",
    status: "MAINTENANCE",
    lastCheckedAt: "2026-12-18T04:03:00Z",
    statusMessage:
      "Scheduled partner maintenance window from 02:00 to 04:30 UTC.",
    theme: "light",
  },
};

export const MaintenanceDark: Story = {
  args: {
    ...MaintenanceLight.args,
    theme: "dark",
  },
};

let interactionRefreshCount = 0;

export const RetryRefreshInteraction: Story = {
  args: {
    providerId: "mtn-cm",
    providerName: "MTN MoMo Cameroon",
    corridor: "CM · XAF",
    status: "CIRCUIT_OPEN",
    latencyMs: 3200,
    successRate: 61.0,
    lastCheckedAt: "2026-12-18T04:04:00Z",
    theme: "light",
    onRefresh: (providerId: string) => {
      if (providerId === "mtn-cm") {
        interactionRefreshCount += 1;
      }
    },
  },
  play: async ({ canvasElement }) => {
    const before = interactionRefreshCount;
    const button = canvasElement.querySelector<HTMLButtonElement>(
      '[data-testid="provider-refresh-button"]',
    );
    if (!button) {
      throw new Error("Expected retry/refresh button to be rendered");
    }
    button.click();
    if (interactionRefreshCount !== before + 1) {
      throw new Error(
        `Expected onRefresh callback to increment count to ${before + 1}, got ${interactionRefreshCount}`,
      );
    }
  },
};
