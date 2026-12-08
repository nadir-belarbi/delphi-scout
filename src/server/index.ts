import { existsSync, readFileSync, statSync } from "node:fs";
import http, { type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CatalystClockAutopilot } from "../autopilot/catalystClock.js";
import { ConfigStore, PROJECT_ROOT } from "../config.js";
import { DelphiScoutClient } from "../delphi/client.js";
import { EvidenceMiningPipeline } from "../mining/pipeline.js";
import { FrictionLogger } from "../telemetry/frictionLogger.js";
import { EvidenceLogStore } from "../tracker/evidenceLog.js";
import { handleApiRoute, validateLocalHostAndOrigin, type ApiContext } from "./apiRoutes.js";

const PUBLIC_DIR = path.resolve(PROJECT_ROOT, "public");

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export interface ControlDeckServer {
  server: Server;
  ctx: ApiContext;
  url: string;
  close: () => Promise<void>;
}

export function createControlDeckServer(options?: {
  config?: ConfigStore;
  fetch?: typeof fetch;
}): { server: Server; ctx: ApiContext } {
  const config = options?.config ?? new ConfigStore();
  const cfg = config.getInternal();
  const friction = new FrictionLogger(cfg.frictionLogPath);
  const evidenceLog = new EvidenceLogStore(cfg.evidenceLogPath);
  const client = new DelphiScoutClient(config, friction, { fetch: options?.fetch });
  const pipeline = new EvidenceMiningPipeline(config, client, evidenceLog);
  const autopilot = new CatalystClockAutopilot(config, client, pipeline);
  const ctx: ApiContext = { config, client, pipeline, autopilot, friction, evidenceLog };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", `http://${cfg.host}:${cfg.port}`);

        if (await handleApiRoute(req, res, url, ctx)) {
          return;
        }

        const localCheck = validateLocalHostAndOrigin(req);
        if (!localCheck.ok) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(localCheck.reason ?? "Forbidden");
          return;
        }

        // Serve static files from ./public/ safely (prevent directory traversal & encoded bypass)
        let decodedPath: string;
        try {
          decodedPath = decodeURIComponent(url.pathname);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Bad request");
          return;
        }
        if (decodedPath.includes("\\") || decodedPath.includes("\0")) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }
        const relPath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
        const safeTarget = path.resolve(PUBLIC_DIR, relPath);
        const insidePublic =
          safeTarget === PUBLIC_DIR || safeTarget.startsWith(PUBLIC_DIR + path.sep);
        const isRegularFile = insidePublic && existsSync(safeTarget) && statSync(safeTarget).isFile();
        if (!isRegularFile) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }

        const ext = path.extname(safeTarget).toLowerCase();
        const contentType = MIME_MAP[ext] ?? "application/octet-stream";
        try {
          const content = readFileSync(safeTarget);
          res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-cache" });
          res.end(content);
        } catch {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Failed to read static asset");
        }
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : "Internal server error",
            }),
          );
        } else {
          res.end();
        }
      }
    })();
  });

  return { server, ctx };
}

export async function startControlDeckServer(options?: {
  port?: number;
  host?: string;
  config?: ConfigStore;
  fetch?: typeof fetch;
}): Promise<ControlDeckServer> {
  const config = options?.config ?? new ConfigStore();
  const cfg = config.getInternal();
  const port = options?.port ?? cfg.port;
  const host = options?.host ?? cfg.host;
  const { server, ctx } = createControlDeckServer({ config, fetch: options?.fetch });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${boundPort}`;

  return {
    server,
    ctx,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        ctx.autopilot.stop();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  process.on("unhandledRejection", (reason) => {
    console.error(
      `[${new Date().toISOString()}] Control Deck unhandledRejection:`,
      reason instanceof Error ? reason.stack ?? reason.message : String(reason),
    );
  });
  startControlDeckServer()
    .then(({ url, ctx, close }) => {
      const pub = ctx.config.getPublic();
      const shutdown = (sig: string) => {
        console.log(`\nReceived ${sig} — shutting down Control Deck cleanly...`);
        void close().finally(() => process.exit(0));
      };
      process.once("SIGINT", () => shutdown("SIGINT"));
      process.once("SIGTERM", () => shutdown("SIGTERM"));
      console.log("");
      console.log("  ╔══════════════════════════════════════════════════════════════╗");
      console.log("  ║       TRILINGUAL EVIDENCE SCOUT — DELPHI CONTROL DECK        ║");
      console.log("  ╚══════════════════════════════════════════════════════════════╝");
      console.log(`  Dashboard : ${url}`);
      console.log(`  Mode      : ${pub.mode.toUpperCase()} ${pub.mode === "demo" ? "(Safe Dry-Run Simulator)" : "(LIVE Delphi Mainnet)"}`);
      console.log(`  Agent ID  : ${pub.agentId}`);
      console.log(`  API Key   : ${pub.hasApiKey ? pub.apiKeyPreview : "Not configured (Demo Mode ready)"}`);
      console.log("  Press Ctrl+C to stop.");
      console.log("");
    })
    .catch((err) => {
      console.error("Failed to start Control Deck server:", err);
      process.exit(1);
    });
}
