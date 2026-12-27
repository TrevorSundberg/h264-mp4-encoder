// A static file server for the browser tests.
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".map": "application/json", ".svg": "image/svg+xml" };

/** `mounts` maps URL prefixes to directories. `headersFor(path)` may add headers, and redirects with `Location`. */
export async function serve(mounts, headersFor = () => ({})) {
  const server = createServer(({ url }, response) => {
    const path = decodeURIComponent(new URL(url, "http://localhost").pathname);
    if (path === "/favicon.ico") return void response.writeHead(204).end(); // Browsers ask for it by themselves.
    const { Location } = headersFor(path);
    if (Location) return void response.writeHead(302, { Location }).end();
    const prefix = Object.keys(mounts).sort((a, b) => b.length - a.length).find(candidate => path.startsWith(candidate));
    const relative = normalize(path.slice(prefix?.length ?? 0) || "index.html");
    const file = prefix === undefined || relative.startsWith("..") || relative.startsWith(sep + "..") ? undefined : join(mounts[prefix], relative);
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }
    response.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Cache-Control": "no-store", ...headersFor(path) });
    createReadStream(file).pipe(response);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://localhost:${server.address().port}`,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}
