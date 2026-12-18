import { Request, Response, NextFunction } from "express";
import {
  REQUEST_ID_HEADER,
  resolveTraceId,
  runWithRequestContext,
} from "../utils/requestContext";

export interface RequestWithRequestId extends Request {
  /** Historical alias used by error handling and existing middleware. */
  id: string;
  requestId: string;
}

/**
 * Resolve the ID for one HTTP hop. A missing or unsafe incoming
 * `X-Request-ID` is replaced with a UUID v4 before it is echoed back or
 * written to logs, so a client cannot inject newlines into a header or spoil
 * a structured log line.
 *
 * The ID is kept in AsyncLocalStorage for the whole async request, letting
 * services, provider adapters, and SQL error logs read it without threading
 * it through every call.
 */
export const requestId = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  const id = resolveTraceId(req.headers[REQUEST_ID_HEADER]);
  const scoped = req as RequestWithRequestId;
  scoped.id = id;
  scoped.requestId = id;
  res.setHeader("X-Request-ID", id);

  runWithRequestContext({ requestId: id, trace_id: id }, () => next());
};
