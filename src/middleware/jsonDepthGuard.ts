import type { NextFunction, Request, Response } from "express";

export const DEFAULT_MAX_JSON_DEPTH = 10;

function configuredMaxDepth(): number {
  const value = Number(process.env.JSON_MAX_DEPTH);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_JSON_DEPTH;
}

/** Walks without recursion, so a hostile payload cannot overflow the stack. */
export function exceedsDepth(value: unknown, maxDepth: number): boolean {
  const pending: Array<[unknown, number]> = [[value, 1]];
  while (pending.length > 0) {
    const [node, depth] = pending.pop()!;
    if (node === null || typeof node !== "object" || Buffer.isBuffer(node)) {
      continue;
    }
    if (depth > maxDepth) return true;
    for (const child of Object.values(node)) pending.push([child, depth + 1]);
  }
  return false;
}

/** Rejects parsed bodies nested more than `maxDepth` levels with a 400. */
export function jsonDepthGuard(maxDepth: number = configuredMaxDepth()) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (exceedsDepth(req.body, maxDepth)) {
      res.status(400).json({
        code: "PAYLOAD_TOO_DEEP",
        message: `Request body exceeds the maximum nesting depth of ${maxDepth}`,
        statusCode: 400,
      });
      return;
    }
    next();
  };
}
