import fs from "fs";
import path from "path";
import Ajv from "ajv";
import { loadAll } from "js-yaml";

const K8S_DIR = path.resolve(__dirname, "../../k8s");

interface Manifest {
  file: string;
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string };
  spec: any;
}

const files = fs
  .readdirSync(K8S_DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .sort();

const manifests: Manifest[] = files.flatMap((file) =>
  (loadAll(fs.readFileSync(path.join(K8S_DIR, file), "utf-8")) as any[])
    .filter(Boolean)
    .map((doc) => ({ ...doc, file })),
);

const ofKind = (kind: string) => manifests.filter((m) => m.kind === kind);
const deployment = (name: string) =>
  ofKind("Deployment").find((d) => d.metadata.name === name);

// ── Schemas ─────────────────────────────────────────────────────────────────
// The parts of the Kubernetes and KEDA schemas these manifests use.
// additionalProperties: false turns a misspelled field into a failure, which is
// what `kubectl --dry-run` would report, without needing kubectl or a cluster.

const metadata = {
  type: "object",
  required: ["name"],
  properties: {
    name: { type: "string", pattern: "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" },
  },
};

const intOrPercent = {
  anyOf: [
    { type: "integer", minimum: 0 },
    { type: "string", pattern: "^[0-9]+%$" },
  ],
};

const quantity = {
  type: "string",
  pattern: "^[0-9]+(\\.[0-9]+)?(m|k|M|G|T|Ki|Mi|Gi|Ti)?$",
};

const scaleTargetRef = {
  type: "object",
  additionalProperties: false,
  required: ["apiVersion", "kind", "name"],
  properties: {
    apiVersion: { const: "apps/v1" },
    kind: { const: "Deployment" },
    name: { type: "string" },
  },
};

const scalingRules = {
  type: "object",
  additionalProperties: false,
  properties: {
    stabilizationWindowSeconds: { type: "integer", minimum: 0, maximum: 3600 },
    selectPolicy: { enum: ["Max", "Min", "Disabled"] },
    policies: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type", "value", "periodSeconds"],
        properties: {
          type: { enum: ["Pods", "Percent"] },
          value: { type: "integer", minimum: 1 },
          periodSeconds: { type: "integer", minimum: 1, maximum: 1800 },
        },
      },
    },
  },
};

const behavior = {
  type: "object",
  additionalProperties: false,
  properties: { scaleUp: scalingRules, scaleDown: scalingRules },
};

const metricTarget = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "averageUtilization"],
      properties: {
        type: { const: "Utilization" },
        averageUtilization: { type: "integer", minimum: 1 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "averageValue"],
      properties: { type: { const: "AverageValue" }, averageValue: quantity },
    },
  ],
};

const resource = (apiVersion: string, kind: string, spec: object) => ({
  type: "object",
  additionalProperties: false,
  required: ["apiVersion", "kind", "metadata", "spec"],
  properties: {
    apiVersion: { const: apiVersion },
    kind: { const: kind },
    metadata,
    spec,
  },
});

const schemas: Record<string, object> = {
  PodDisruptionBudget: resource("policy/v1", "PodDisruptionBudget", {
    type: "object",
    additionalProperties: false,
    required: ["selector"],
    // Kubernetes rejects a budget that sets both fields
    oneOf: [{ required: ["minAvailable"] }, { required: ["maxUnavailable"] }],
    properties: {
      minAvailable: intOrPercent,
      maxUnavailable: intOrPercent,
      selector: {
        type: "object",
        additionalProperties: false,
        required: ["matchLabels"],
        properties: { matchLabels: { type: "object", minProperties: 1 } },
      },
    },
  }),
  HorizontalPodAutoscaler: resource(
    "autoscaling/v2",
    "HorizontalPodAutoscaler",
    {
      type: "object",
      additionalProperties: false,
      required: ["scaleTargetRef", "minReplicas", "maxReplicas", "metrics"],
      properties: {
        scaleTargetRef,
        minReplicas: { type: "integer", minimum: 1 },
        maxReplicas: { type: "integer", minimum: 1 },
        behavior,
        metrics: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["type", "resource"],
            properties: {
              type: { const: "Resource" },
              resource: {
                type: "object",
                additionalProperties: false,
                required: ["name", "target"],
                properties: {
                  name: { enum: ["cpu", "memory"] },
                  target: metricTarget,
                },
              },
            },
          },
        },
      },
    },
  ),
  ScaledObject: resource("keda.sh/v1alpha1", "ScaledObject", {
    type: "object",
    additionalProperties: false,
    required: ["scaleTargetRef", "triggers"],
    properties: {
      scaleTargetRef,
      minReplicaCount: { type: "integer", minimum: 0 },
      maxReplicaCount: { type: "integer", minimum: 1 },
      pollingInterval: { type: "integer", minimum: 1 },
      cooldownPeriod: { type: "integer", minimum: 0 },
      advanced: {
        type: "object",
        additionalProperties: false,
        properties: {
          horizontalPodAutoscalerConfig: {
            type: "object",
            additionalProperties: false,
            properties: { name: { type: "string" }, behavior },
          },
        },
      },
      triggers: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["type", "metadata"],
          properties: {
            type: { type: "string" },
            metricType: { enum: ["Utilization", "AverageValue", "Value"] },
            // KEDA trigger metadata values must all be strings
            metadata: {
              type: "object",
              minProperties: 1,
              additionalProperties: { type: "string" },
            },
          },
        },
      },
    },
  }),
};

const ajv = new Ajv({ allErrors: true, strict: false });

function schemaErrors(manifest: Manifest): unknown[] {
  const { file: _file, ...doc } = manifest;
  const validate = ajv.compile(schemas[manifest.kind]);
  return validate(doc) ? [] : (validate.errors ?? []);
}

/** CPU in cores or memory in bytes. */
function parseQuantity(value: string): number {
  const match = /^([0-9.]+)(m|k|M|G|T|Ki|Mi|Gi|Ti)?$/.exec(value);
  if (!match) throw new Error(`Invalid quantity: ${value}`);
  const units: Record<string, number> = {
    m: 1e-3,
    k: 1e3,
    M: 1e6,
    G: 1e9,
    T: 1e12,
    Ki: 2 ** 10,
    Mi: 2 ** 20,
    Gi: 2 ** 30,
    Ti: 2 ** 40,
  };
  return Number(match[1]) * (match[2] ? units[match[2]] : 1);
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("k8s manifests", () => {
  it("every document has apiVersion, kind and metadata.name", () => {
    expect(manifests.length).toBeGreaterThan(0);
    for (const m of manifests) {
      expect(m).toEqual(
        expect.objectContaining({
          apiVersion: expect.any(String),
          kind: expect.any(String),
          metadata: expect.objectContaining({ name: expect.any(String) }),
        }),
      );
    }
  });

  it("does not define the same resource twice", () => {
    const ids = manifests.map((m) => `${m.kind}/${m.metadata.name}`);
    expect(ids).toEqual([...new Set(ids)]);
  });

  describe.each(Object.keys(schemas))("%s", (kind) => {
    it("matches the schema", () => {
      expect(ofKind(kind).length).toBeGreaterThan(0);
      for (const m of ofKind(kind)) {
        expect({ file: m.file, errors: schemaErrors(m) }).toEqual({
          file: m.file,
          errors: [],
        });
      }
    });
  });

  it("the schema check rejects misspelled and conflicting fields", () => {
    const [pdb] = ofKind("PodDisruptionBudget");
    const withSpec = (extra: object) => ({
      ...pdb,
      spec: { ...pdb.spec, ...extra },
    });
    expect(schemaErrors(withSpec({ maxUnavailble: 1 }))).not.toEqual([]);
    expect(
      schemaErrors(withSpec({ minAvailable: 1, maxUnavailable: 1 })),
    ).not.toEqual([]);
  });

  describe("container resources", () => {
    const containers = ofKind("Deployment").flatMap((d) => {
      const pod = d.spec.template.spec;
      return [...(pod.initContainers ?? []), ...pod.containers].map(
        (c: any) => [`${d.metadata.name}/${c.name}`, c] as [string, any],
      );
    });

    it.each(containers)("%s sets requests and limits", (_name, container) => {
      const { requests, limits } = container.resources ?? {};
      for (const key of ["cpu", "memory"]) {
        expect(requests?.[key]).toBeDefined();
        expect(limits?.[key]).toBeDefined();
        expect(parseQuantity(requests[key])).toBeLessThanOrEqual(
          parseQuantity(limits[key]),
        );
      }
    });
  });

  describe("disruption budgets", () => {
    it.each(["mobile-money", "mobile-money-worker"])(
      "exactly one budget covers the %s pods and keeps one available",
      (name) => {
        const labels = deployment(name)!.spec.template.metadata.labels;
        const budgets = ofKind("PodDisruptionBudget").filter((p) =>
          Object.entries(p.spec.selector.matchLabels).every(
            ([k, v]) => labels[k] === v,
          ),
        );
        // The eviction API refuses pods that match more than one budget
        expect(budgets).toHaveLength(1);

        const { minAvailable, maxUnavailable } = budgets[0].spec;
        expect(minAvailable ?? maxUnavailable).toBe(1);
      },
    );
  });

  describe("autoscaling", () => {
    const scalers = [
      ...ofKind("HorizontalPodAutoscaler").map((h) => ({
        target: h.spec.scaleTargetRef.name,
        min: h.spec.minReplicas,
        max: h.spec.maxReplicas,
      })),
      ...ofKind("ScaledObject").map((s) => ({
        target: s.spec.scaleTargetRef.name,
        min: s.spec.minReplicaCount,
        max: s.spec.maxReplicaCount,
      })),
    ];

    it.each(["mobile-money", "mobile-money-worker"])(
      "%s has one autoscaler with at least 2 replicas",
      (name) => {
        const matching = scalers.filter((s) => s.target === name);
        expect(matching).toHaveLength(1);
        // 2 or more, so the disruption budget neither blocks drains nor
        // allows every pod to be evicted
        expect(matching[0].min).toBeGreaterThanOrEqual(2);
        expect(matching[0].max).toBeGreaterThan(matching[0].min);

        const { replicas } = deployment(name)!.spec;
        expect(replicas).toBeGreaterThanOrEqual(matching[0].min);
        expect(replicas).toBeLessThanOrEqual(matching[0].max);
      },
    );

    it("every scale target exists", () => {
      for (const s of scalers) expect(deployment(s.target)).toBeDefined();
    });

    it("the API scales on CPU and memory", () => {
      const [hpa] = ofKind("HorizontalPodAutoscaler");
      expect(hpa.spec.metrics.map((m: any) => m.resource.name)).toEqual([
        "cpu",
        "memory",
      ]);
    });

    it("the worker scales on queue depth, CPU and memory", () => {
      const [scaled] = ofKind("ScaledObject");
      expect(scaled.spec.triggers.map((t: any) => t.type)).toEqual([
        "metrics-api",
        "cpu",
        "memory",
      ]);
    });

    it("the queue depth URL uses a port the Service exposes", () => {
      const [scaled] = ofKind("ScaledObject");
      const { url } = scaled.spec.triggers[0].metadata;
      const { groups } = /^http:\/\/(?<host>[^.:/]+)[^:/]*:(?<port>\d+)\//.exec(
        url,
      )!;
      const service = ofKind("Service").find(
        (s) => s.metadata.name === groups!.host,
      );
      expect(service?.spec.ports.map((p: any) => p.port)).toContain(
        Number(groups!.port),
      );
    });
  });
});
