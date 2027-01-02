import { expect, test } from "bun:test";
import { Hono } from "hono";
import { noIdleTimeout } from "./no-idle-timeout";

test("lifts the server's idle timeout for this request only; works without a server", async () => {
  const calls: [string, number][] = [];
  const app = new Hono().get("/slow", noIdleTimeout, (c) => c.text("ok")).get("/fast", (c) => c.text("ok"));
  const server = { timeout: (req: Request, seconds: number) => void calls.push([new URL(req.url).pathname, seconds]) };
  await app.fetch(new Request("http://localhost/slow"), server);
  await app.fetch(new Request("http://localhost/fast"), server);
  expect(calls).toEqual([["/slow", 0]]);
  expect(await (await app.request("/slow")).text()).toBe("ok");
});
