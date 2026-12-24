import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";

const local = "http://localhost:5173";
const pages = "https://my-app.pages.dev";

it.each([
  { config: local, allowed: [local] },
  { config: ` ${local}, , ${pages},`, allowed: [local, pages] },
])("allows only the origins in $config", async ({ config, allowed }) => {
  vi.resetModules();
  vi.stubEnv("ALLOWED_ORIGINS", config);
  vi.stubEnv("DATABASE_URL", "postgresql://localhost/outreach");
  const { app } = await import("../src/app.ts");
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/health`;
    for (const origin of [local, pages, pages + ".example.org"]) {
      const response = await fetch(url, { method: "OPTIONS", headers: { origin } });
      expect(response.headers.get("access-control-allow-credentials")).toBe("true");
      expect(response.headers.get("access-control-allow-origin"))
        .toBe(allowed.includes(origin) ? origin : null);
    }
  } finally {
    server.close();
    vi.unstubAllEnvs();
  }
});
