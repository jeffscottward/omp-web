import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveDefaultClientDist } from "./app.js";

describe("resolveDefaultClientDist", () => {
  const cwd = join("repo", "checkout");
  const adjacentClient = join(cwd, "src", "client");

  it("uses dist/client when running the server from a source checkout", () => {
    const exists = (path: string): boolean => path === join(adjacentClient, "index.html");

    expect(resolveDefaultClientDist(adjacentClient, cwd, exists)).toBe(join(cwd, "dist", "client"));
  });

  it("uses the adjacent built client in a packaged server", () => {
    const exists = (path: string): boolean =>
      path === join(adjacentClient, "index.html") || path === join(adjacentClient, "assets");

    expect(resolveDefaultClientDist(adjacentClient, cwd, exists)).toBe(adjacentClient);
  });
});
