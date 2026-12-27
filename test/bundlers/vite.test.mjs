import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build, createLogger, createServer, version } from "vite";
import { checkDirectory, checkUrl, createApp, ENTRIES } from "./bundle.mjs";

function quietLogger() {
  const messages = [];
  const logger = createLogger("silent");
  for (const level of ["warn", "warnOnce", "error"]) logger[level] = message => messages.push(`${level}: ${message}`);
  return { logger, messages };
}

for (const entry of ENTRIES) {
  test(`Vite ${version}, production build, ${entry}`, async () => {
    const root = createApp("app", entry);
    const { logger, messages } = quietLogger();
    await build({ root, configFile: false, customLogger: logger, build: { outDir: join(root, "dist") } });
    assert.deepEqual(messages, []);
    await checkDirectory(join(root, "dist"), entry);
  });

  test(`Vite ${version}, dev server, ${entry}`, async () => {
    const root = createApp("app", entry);
    const { logger, messages } = quietLogger();
    const server = await createServer({ root, configFile: false, customLogger: logger, server: { host: "127.0.0.1", port: 0, strictPort: false } });
    try {
      await server.listen();
      await checkUrl(`http://127.0.0.1:${server.httpServer.address().port}/index.html`, entry);
      assert.deepEqual(messages, []);
    } finally {
      await server.close();
    }
  });
}
