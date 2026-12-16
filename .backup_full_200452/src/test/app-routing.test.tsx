import { createRouter, rootRouteId } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";

import { routeTree } from "@/routeTree.gen";

// Match routes without running loaders or rendering: loaders may need a server or
// network the test run lacks, and jsdom never loads the stylesheets React waits on.
describe("App routing", () => {
  it("matches a page for / instead of falling back to not found", () => {
    const router = createRouter({ routeTree });

    const matches = router.matchRoutes("/");

    expect(matches.at(-1)?.routeId).not.toBe(rootRouteId);
  });

  it("serves the devices page and drops the old drones page", () => {
    const router = createRouter({ routeTree });

    expect(Object.keys(router.routesById)).toContain("/devices");
    expect(router.matchRoutes("/devices").at(-1)?.routeId).not.toBe(rootRouteId);
    expect(Object.keys(router.routesById)).not.toContain("/drones");
  });

  it("matches the new secure login route", () => {
    const router = createRouter({ routeTree });
    expect(router.matchRoutes("/login").at(-1)?.routeId).not.toBe(rootRouteId);
  });

  it.each([
    "/dashboard",
    "/dashboard/",
    "/dashboard/media",
    "/dashboard/smart-mobility",
    "/dashboard/case/VT-2041",
  ])("keeps the lazy dashboard route %s addressable", (path) => {
    const router = createRouter({ routeTree });
    expect(router.matchRoutes(path).at(-1)?.routeId).not.toBe(rootRouteId);
  });
});
