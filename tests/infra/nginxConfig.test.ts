import { describe, it, expect } from "@jest/globals";
import fs from "fs";
import path from "path";

const config = fs.readFileSync(
  path.resolve(__dirname, "../../nginx.conf"),
  "utf-8",
);

const sseBlock = config.match(
  /location ~ \^\/api\/transactions\/\[\^\/\]\+\/events\$ \{([^}]*)\}/,
)?.[1];

describe("nginx.conf", () => {
  it("streams transaction events without buffering", () => {
    expect(sseBlock).toBeDefined();
    expect(sseBlock).toContain("proxy_buffering off;");
    expect(sseBlock).toMatch(/proxy_read_timeout \w+;/);
  });

  it("hides the server version and allows only TLS 1.2 and 1.3", () => {
    expect(config).toContain("server_tokens off;");
    expect(config).toContain("ssl_protocols TLSv1.2 TLSv1.3;");
  });
});
