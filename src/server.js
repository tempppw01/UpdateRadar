import { createServer } from "node:http";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, relative } from "node:path";
import { searchAppStore, searchDockerHubRepositories, searchGithubRepositories, searchNintendoSwitchGames, searchQnapApps, searchSteamGames } from "./catalog.js";
import { pollAll, sourcesDueForPolling } from "./radar.js";
import { JsonSourceStore, SourceValidationError } from "./sources.js";
import { JsonEventStore } from "./store.js";
import { JsonSettingsStore } from "./settings.js";
import { listModels, translateText } from "./translation.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const publicPath = join(root, "public");
const sourcesPath = process.env.SOURCES_PATH ?? join(root, "data/sources.json");
const defaultSourcesPath = process.env.DEFAULT_SOURCES_PATH ?? join(root, "defaults/sources.json");
const eventStore = new JsonEventStore(process.env.EVENTS_PATH ?? join(root, "data/events.json"));
const sourceStore = new JsonSourceStore(sourcesPath);
const settingsStore = new JsonSettingsStore(process.env.SETTINGS_PATH ?? join(root, "data/settings.json"));
const requestBodyLimitBytes = 100 * 1024;
const backupBodyLimitBytes = 5 * 1024 * 1024;

function pollingTickMs(value = process.env.POLL_TICK_SECONDS ?? "60") {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(Math.max(Math.round(seconds * 1_000), 15_000), 60 * 60_000);
}

function pollingBatchSize(value = process.env.POLL_BATCH_SIZE ?? "12") {
  const size = Number(value);
  return Math.min(Math.max(Number.isFinite(size) ? Math.floor(size) : 12, 1), 100);
}

async function sources() {
  return sourceStore.list();
}

export async function initializeSources(path = sourcesPath, seedPath = defaultSourcesPath) {
  try {
    await readFile(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await mkdir(dirname(path), { recursive: true });
    await copyFile(seedPath, path);
  }
}

function send(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(`${JSON.stringify(body)}\n`);
}

async function requestBody(request, { maxBytes = requestBodyLimitBytes } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new SourceValidationError("请求内容过大");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new SourceValidationError("请求内容必须是 JSON");
  }
}

const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml"
};

async function sendPublicFile(response, path, method) {
  const requested = path === "/" ? "index.html" : path.slice(1);
  const file = join(publicPath, requested);
  const relativePath = relative(publicPath, file);
  if (relativePath.startsWith("..") || isAbsolute(relativePath) || !(await stat(file)).isFile()) return false;
  const extension = file.slice(file.lastIndexOf("."));
  response.writeHead(200, { "Content-Type": contentTypes[extension] ?? "application/octet-stream" });
  response.end(method === "HEAD" ? undefined : await readFile(file));
  return true;
}

export function createApp({ store = eventStore, getSources = sources, sourceRepository = sourceStore, settingsRepository = settingsStore, appStoreSearch = searchAppStore, githubSearch = searchGithubRepositories, dockerHubSearch = searchDockerHubRepositories, qnapSearch = searchQnapApps, nintendoSearch = searchNintendoSwitchGames, steamSearch = searchSteamGames, translator = translateText, modelLister = listModels } = {}) {
  let activePoll = null;
  const runPoll = async (force = false, requestedSourceIds = []) => {
    const requested = [...new Set(requestedSourceIds.filter(Boolean))].sort();
    const key = JSON.stringify([force, requested]);
    // Sharing an in-flight run is only correct when it covers the same request.
    // A different source selection has to wait rather than receive stale results.
    if (activePoll?.key === key) return activePoll.promise;
    const task = async () => {
      const sourceList = await getSources();
      const requestedSet = new Set(requested);
      const selectedSources = requestedSet.size ? sourceList.filter((source) => requestedSet.has(source.id)) : sourceList;
      let results;
      if (force) results = await pollAll(selectedSources, { store });
      else {
        const { due } = sourcesDueForPolling(selectedSources, await store.sourcePollStates());
        results = await pollAll(due.slice(0, pollingBatchSize()), { store });
      }
      await store.recordPollResults(results, selectedSources);
      if (typeof store.prune === "function") await store.prune((await settingsRepository.events()).limitPerCategory);
      await store.markSyncedAt();
      return results;
    };
    const start = activePoll ? activePoll.promise : Promise.resolve();
    const promise = start.then(task, task).finally(() => {
      if (activePoll?.promise === promise) activePoll = null;
    });
    activePoll = { key, promise };
    return promise;
  };
  const app = createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host ?? "localhost"}`);
    try {
      if (request.method === "GET" && url.pathname === "/health") {
        const [configuredSources, pollStates, lastSyncedAt] = await Promise.all([
          getSources(),
          typeof store.sourcePollStates === "function" ? store.sourcePollStates() : {},
          typeof store.lastSyncedAt === "function" ? store.lastSyncedAt() : null
        ]);
        const enabled = configuredSources.filter((source) => source.enabled);
        const failing = enabled.filter((source) => pollStates[source.id]?.lastError);
        return send(response, 200, { status: "ok", sources: { total: configuredSources.length, enabled: enabled.length }, polling: { lastSyncedAt, failing: failing.length } });
      }
      if (request.method === "GET" && url.pathname === "/v1/sources") {
        return send(response, 200, await getSources());
      }
      if (request.method === "GET" && url.pathname === "/v1/catalog/app-store") {
        const term = url.searchParams.get("term")?.trim() ?? "";
        if (term.length < 2) throw new SourceValidationError("请至少输入两个字符来搜索 App Store");
        const country = (url.searchParams.get("country") ?? "us").trim().toLowerCase();
        if (!/^[a-z]{2}$/.test(country)) throw new SourceValidationError("App Store 国家/地区代码应为两个字母");
        const platform = (url.searchParams.get("platform") ?? "ios").trim().toLowerCase();
        if (!new Set(["ios", "mac"]).has(platform)) throw new SourceValidationError("App Store 平台仅支持 iOS 或 macOS");
        return send(response, 200, await appStoreSearch({ term, country, platform, limit: url.searchParams.get("limit") }));
      }
      if (request.method === "GET" && url.pathname === "/v1/catalog/github") {
        const query = url.searchParams.get("query")?.trim() ?? "";
        if (query.length < 2) throw new SourceValidationError("GitHub search query must contain at least two characters");
        return send(response, 200, await githubSearch({ query, limit: url.searchParams.get("limit") }));
      }
      if (request.method === "GET" && url.pathname === "/v1/catalog/docker-hub") {
        const query = url.searchParams.get("query")?.trim() ?? "";
        if (query.length < 2) throw new SourceValidationError("请至少输入两个字符来搜索 Docker Hub");
        return send(response, 200, await dockerHubSearch({ query, limit: url.searchParams.get("limit") }));
      }
      if (request.method === "GET" && url.pathname === "/v1/catalog/qnap") {
        const term = (url.searchParams.get("term") ?? url.searchParams.get("query"))?.trim() ?? "";
        const os = url.searchParams.get("os")?.trim().toLowerCase() ?? "qts";
        if (term.length < 2) throw new SourceValidationError("请至少输入两个字符来搜索 QNAP App Center");
        if (!new Set(["qts", "quts_hero", "qutscloud", "qvp"]).has(os)) throw new SourceValidationError("不支持的 QNAP 系统类型");
        return send(response, 200, await qnapSearch({ term, os, limit: url.searchParams.get("limit") }));
      }
      if (request.method === "GET" && url.pathname === "/v1/catalog/nintendo-switch") {
        const term = (url.searchParams.get("term") ?? url.searchParams.get("query"))?.trim() ?? "";
        if (term.length < 2) throw new SourceValidationError("请至少输入两个字符来搜索 Nintendo Switch 游戏");
        return send(response, 200, await nintendoSearch({ term, limit: url.searchParams.get("limit") }));
      }
      if (request.method === "GET" && url.pathname === "/v1/catalog/steam") {
        const term = (url.searchParams.get("term") ?? url.searchParams.get("query"))?.trim() ?? "";
        if (term.length < 2) throw new SourceValidationError("请至少输入两个字符来搜索 Steam 游戏");
        return send(response, 200, await steamSearch({ term, limit: url.searchParams.get("limit") }));
      }
      if (request.method === "GET" && url.pathname === "/v1/settings/translation") {
        return send(response, 200, await settingsRepository.publicTranslation());
      }
      if (request.method === "GET" && url.pathname === "/v1/settings/events") {
        return send(response, 200, await settingsRepository.events());
      }
      if (request.method === "PUT" && url.pathname === "/v1/settings/events") {
        return send(response, 200, await settingsRepository.updateEvents(await requestBody(request)));
      }
      if (request.method === "PUT" && url.pathname === "/v1/settings/translation") {
        await settingsRepository.updateTranslation(await requestBody(request));
        return send(response, 200, await settingsRepository.publicTranslation());
      }
      if (request.method === "POST" && url.pathname === "/v1/translate") {
        const body = await requestBody(request);
        return send(response, 200, { text: await translator(body.text, await settingsRepository.translation()) });
      }
      if (request.method === "POST" && url.pathname === "/v1/translation/models") {
        const body = await requestBody(request);
        const saved = await settingsRepository.translation();
        const config = {
          ...saved,
          baseUrl: String(body.baseUrl || saved.baseUrl).trim(),
          apiKey: String(body.apiKey || saved.apiKey).trim()
        };
        return send(response, 200, { models: await modelLister(config) });
      }
      if (request.method === "GET" && url.pathname === "/v1/backup") {
        const translation = await settingsRepository.publicTranslation();
        return send(response, 200, { version: 1, exportedAt: new Date().toISOString(), sources: await getSources(), events: await settingsRepository.events(), translation });
      }
      if (request.method === "POST" && url.pathname === "/v1/backup") {
        const backup = await requestBody(request, { maxBytes: backupBodyLimitBytes });
        if (backup.version !== 1) throw new SourceValidationError("Unsupported backup version");
        const sources = await sourceRepository.replaceAll(backup.sources);
        if (backup.translation && typeof backup.translation === "object") {
          await settingsRepository.updateTranslation({
            provider: backup.translation.provider,
            baseUrl: backup.translation.baseUrl,
            model: backup.translation.model,
            targetLanguage: backup.translation.targetLanguage,
            microsoftRegion: backup.translation.microsoftRegion
          });
        }
        if (backup.events && typeof backup.events === "object") await settingsRepository.updateEvents(backup.events);
        await store.removeOutsideSourceIds(sources.map((source) => source.id));
        return send(response, 200, { sources: sources.length });
      }
      if (request.method === "POST" && url.pathname === "/v1/sources") {
        return send(response, 201, await sourceRepository.create(await requestBody(request)));
      }
      if (request.method === "DELETE" && url.pathname === "/v1/sources") {
        const body = await requestBody(request);
        if (!Array.isArray(body.ids)) throw new SourceValidationError("ids must be an array");
        const removed = await sourceRepository.removeMany(body.ids);
        const eventsRemoved = await store.removeBySourceIds(body.ids);
        return send(response, 200, { removed, eventsRemoved });
      }
      const sourceMatch = url.pathname.match(/^\/v1\/sources\/([a-z0-9-]+)$/);
      if (sourceMatch && request.method === "PUT") {
        const source = await sourceRepository.update(sourceMatch[1], await requestBody(request));
        return source ? send(response, 200, source) : send(response, 404, { error: "Source not found" });
      }
      if (sourceMatch && request.method === "DELETE") {
        if (await sourceRepository.remove(sourceMatch[1])) {
          return send(response, 200, { removed: true, eventsRemoved: await store.removeBySourceIds([sourceMatch[1]]) });
        }
        return send(response, 404, { error: "Source not found" });
      }
      if (request.method === "GET" && url.pathname === "/v1/events") {
        return send(response, 200, await store.list({
          sourceId: url.searchParams.get("sourceId") ?? undefined,
          kind: url.searchParams.get("kind") ?? undefined,
          tag: url.searchParams.get("tag") ?? undefined,
          limit: url.searchParams.get("limit") ?? undefined
        }));
      }
      if (request.method === "GET" && url.pathname === "/v1/recommendations") {
        const activeSources = await getSources();
        const chartSources = activeSources.filter((source) => source.kind === "app-store-charts" && source.enabled);
        const recommendations = [];
        const pollState = await store.sourcePollStates();
        for (const source of chartSources) {
          const snapshot = pollState[source.id]?.chartSnapshot;
          if (!snapshot?.previousChart?.length) continue;
          const country = source.country ?? "cn";
          const chart = source.chart ?? "top-free";
          const label = { "top-free": "免费榜", "top-paid": "付费榜", "top-grossing": "畅销榜" }[chart] ?? chart;
          const platform = source.platform ?? "iphone";
          const entries = snapshot.previousChart.slice(0, 30).map((entry) => ({
            appId: entry.appId,
            title: entry.title,
            ordinal: entry.ordinal,
            icon: entry.icon,
            developer: entry.developer,
            country,
            chart,
            chartLabel: label,
            platform,
            url: `https://apps.apple.com/${country}/app/id${entry.appId}`
          }));
          recommendations.push(...entries);
        }
        recommendations.sort((a, b) => a.ordinal - b.ordinal);
        return send(response, 200, recommendations.slice(0, 100));
      }
      if (request.method === "GET" && url.pathname === "/v1/sync-status") {
        const [lastSyncedAt, sources] = await Promise.all([store.lastSyncedAt(), store.sourcePollStates()]);
        return send(response, 200, { lastSyncedAt, sources });
      }
      if (request.method === "POST" && url.pathname === "/v1/poll") {
        return send(response, 200, await runPoll(url.searchParams.get("force") === "true", url.searchParams.getAll("sourceId")));
      }
      if (["GET", "HEAD"].includes(request.method) && !url.pathname.startsWith("/v1/")) {
        try {
          if (await sendPublicFile(response, url.pathname, request.method)) return;
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      return send(response, 404, { error: "Not found" });
    } catch (error) {
      const status = error instanceof SourceValidationError ? 400 : 500;
      if (status === 500) console.error(`${request.method} ${url.pathname} failed:`, error);
      return send(response, status, { error: status === 400 ? "Validation error" : "Internal error", message: error.message });
    }
  });
  app.runPoll = runPoll;
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8787);
  initializeSources()
    .then(() => {
      const app = createApp();
      app.listen(port, () => console.log(`UpdateRadar listening on http://localhost:${port}`));
      const interval = pollingTickMs();
      if (!interval) return;
      const scheduledPoll = () => app.runPoll().then((results) => {
        const failed = results.filter((result) => !result.ok).length;
        console.log(`Scheduled sync completed: ${results.length - failed} checked, ${failed} unavailable`);
      }).catch((error) => console.error("Scheduled sync failed", error));
      const initialPoll = setTimeout(scheduledPoll, 5_000);
      const timer = setInterval(scheduledPoll, interval);
      initialPoll.unref();
      timer.unref();
    })
    .catch((error) => { console.error("Unable to initialize data directory", error); process.exitCode = 1; });
}
