import type { NextFunction, Request, Response } from "express";
import type { Storage } from "./store/types.ts";
import { logAuditEvent } from "./db.ts";
import { logger } from "./logger.ts";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function routePath(req: Request, baseUrl: string): string {
  const path = req.route?.path;
  const route = typeof path === "string" ? path : Array.isArray(path) ? String(path[0] ?? "") : "";
  return `${baseUrl}${route || req.path}`.replace(/\/+/g, "/");
}

function resourceOf(req: Request, res: Response): { type: string; id: string | null } {
  const endpoint = req.route?.path;
  const route = typeof endpoint === "string"
    ? endpoint
    : Array.isArray(endpoint)
    ? String(endpoint[0] ?? "")
    : req.path;
  const type = route.split("/").filter(Boolean)[0] ?? "unknown";
  const params = req.params as Record<string, unknown>;
  const id = resLocalsResourceId(res) ??
    [params.id, params.deliveryId, params.address].find(
      (value): value is string | number => typeof value === "string" || typeof value === "number",
    ) ??
    null;
  return { type, id: id === null ? null : String(id) };
}

function resLocalsResourceId(res: Response | undefined): string | number | undefined {
  const value = res?.locals?.auditResourceId;
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

export function auditWrites(db: Storage) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!WRITE_METHODS.has(req.method)) {
      next();
      return;
    }

    const baseUrl = req.baseUrl;
    const originalEnd = res.end.bind(res);
    let responseEnding = false;
    res.end = ((...args: Parameters<Response["end"]>) => {
      if (responseEnding) return originalEnd(...args);
      responseEnding = true;

      const { type, id } = resourceOf(req, res);
      const apiKeyId = (req as Request & { apiKeyId?: unknown }).apiKeyId;
      const result = res.locals.auditResult ??
        (res.statusCode >= 200 && res.statusCode < 300 ? "success" : `http_${res.statusCode}`);
      const action = `${req.method} ${routePath(req, baseUrl)}`;

      const endResponse = (): Response => originalEnd(...args);
      void logAuditEvent(db, {
        action,
        actor: typeof apiKeyId === "number" ? `api_key:${apiKeyId}` : "internal",
        resourceType: type,
        resourceId: id,
        ipAddress: req.ip || req.socket.remoteAddress || null,
        result: typeof result === "string" ? result : `http_${res.statusCode}`,
        success: res.statusCode >= 200 && res.statusCode < 300,
      }).catch((err: unknown) => {
        logger.error({ err, action }, "audit log write failed");
      }).then(endResponse);
      return res;
    }) as Response["end"];

    next();
  };
}
