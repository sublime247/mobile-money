import { syntheticProbeSuccess } from "../../src/monitoring/metrics";
import { runCorridorProbes } from "../../src/workers/syntheticProbeWorker";

describe("synthetic corridor probes", () => {
  const env = { ...process.env };

  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it("marks a failed quote and a mainnet challenge as unsuccessful", async () => {
    process.env.SYNTHETIC_QUOTE_URL = "https://anchor.example.test/sep38/price";
    process.env.SYNTHETIC_SEP10_URL = "https://anchor.example.test/auth";
    process.env.SYNTHETIC_PROBE_ACCOUNT = "GACCOUNT";
    jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce({ ok: false } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          transaction: "xdr",
          network_passphrase: "Public Global Stellar Network ; September 2015",
        }),
      } as Response);

    await runCorridorProbes();

    const { values } = await syntheticProbeSuccess.get();
    expect(values.map((v) => [v.labels.probe, v.value])).toEqual([
      ["quote", 0],
      ["sep10", 0],
    ]);
  });
});
