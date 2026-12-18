import { z } from "zod";
import { registry } from "../registry";

registry.registerPath({
  method: "post",
  path: "/api/v1/moov/benin/collections",
  tags: ["Providers"],
  summary: "Initiate a Moov Africa Benin push USSD collection",
  description:
    "Sends a push USSD deposit prompt (XOF) to a Moov Benin subscriber.",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            phoneNumber: z.string(),
            amount: z.union([z.number(), z.string()]),
            reference: z.string().optional(),
            description: z.string().optional(),
          }),
        },
      },
    },
  },
  responses: {
    202: { description: "Push USSD collection accepted or timed out awaiting status check" },
    400: { description: "Missing or invalid phoneNumber / amount" },
    422: { description: "Provider rejected collection request" },
    502: { description: "Retryable upstream provider failure" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/moov/benin/collections/{reference}/status",
  tags: ["Providers"],
  summary: "Check Moov Africa Benin collection status",
  description:
    "Fallback status check for unconfirmed Moov Benin push USSD collections.",
  request: {
    params: z.object({
      reference: z.string(),
    }),
  },
  responses: {
    200: { description: "Current collection status" },
    400: { description: "Missing reference parameter" },
  },
});
