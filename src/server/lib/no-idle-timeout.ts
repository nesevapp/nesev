import type { Server } from "bun";
import type { MiddlewareHandler } from "hono";

/**
 * For routes that may take longer than Bun.serve's 10 s without sending anything: it would drop the connection, and the
 * web app would show an error although the work goes on. Without a server (MCP process, tests) there is nothing to do.
 */
export const noIdleTimeout: MiddlewareHandler = async (c, next) => {
  (c.env as Partial<Server<undefined>> | undefined)?.timeout?.(c.req.raw, 0);
  await next();
};
