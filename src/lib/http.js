import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

// Upstreams answer a burst of near-identical requests with 429/431 instead of data.
// Retrying those statuses with jittered backoff keeps a short burst from turning
// into a permanently failing source, and the jitter stops every worker from
// retrying in lockstep and re-creating the same burst.
const retryableStatuses = new Set([408, 425, 429, 431, 500, 502, 503, 504]);
const maxBackoffMs = 8_000;

const sleep = (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); });

function isPrivateIpv4(address) {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19));
}

function isPrivateIpv6(address) {
  const value = address.toLowerCase().split("%")[0];
  if (value === "::" || value === "::1") return true;
  if (value.startsWith("::ffff:")) {
    const mapped = value.slice(7);
    if (isIP(mapped) === 4) return isPrivateIpv4(mapped);
    const groups = mapped.split(":");
    if (groups.length === 2) {
      const high = Number.parseInt(groups[0], 16);
      const low = Number.parseInt(groups[1], 16);
      return isPrivateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
  }
  return /^(fc|fd|fe[89ab])/.test(value);
}

async function assertPublicHttpUrl(input) {
  let url;
  try { url = new URL(input); } catch { throw new Error("Only public HTTP(S) URLs are allowed"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Only public HTTP(S) URLs are allowed");
  }
  const addresses = isIP(url.hostname)
    ? [{ address: url.hostname }]
    : await lookup(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isIP(address) === 4 ? isPrivateIpv4(address) : isPrivateIpv6(address))) {
    throw new Error("Requests to private or non-public network addresses are blocked");
  }
  return url;
}

function retryDelayMs(attempt, response) {
  const retryAfter = Number(response?.headers?.get?.("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter >= 0) return Math.min(retryAfter * 1_000, maxBackoffMs);
  const ceiling = Math.min(500 * 2 ** attempt, maxBackoffMs);
  return Math.round(ceiling * (0.5 + Math.random() * 0.5));
}

export async function fetchText(url, options = {}) {
  const target = await assertPublicHttpUrl(url);
  const attempts = Math.min(Math.max(Number(options.retries ?? 2) || 0, 0), 5) + 1;
  const delayFor = typeof options.retryDelayMs === "function" ? options.retryDelayMs : (attempt, response) => retryDelayMs(attempt, response);
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let response;
    try {
      response = await fetch(target, {
        headers: {
          Accept: "application/json, application/rss+xml, application/atom+xml, text/html;q=0.9",
          "User-Agent": "UpdateRadar/0.1 (+https://github.com/tempppw01/UpdateRadar)",
          ...options.headers
        },
        // A signal is single-use, so every attempt needs a fresh timeout.
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
        redirect: "error"
      });
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) break;
      await sleep(delayFor(attempt));
      continue;
    }

    if (response.ok) return response.text();
    const status = response.status;
    if (!retryableStatuses.has(status) || attempt === attempts - 1) {
      throw new Error(`Request to ${target} failed with ${status}`);
    }
    try {
      await response.body?.cancel();
    } catch {
      // Draining the rejected body is best effort; the request is retried anyway.
    }
    await sleep(delayFor(attempt, response));
    lastError = new Error(`Request to ${target} failed with ${status}`);
  }

  throw lastError instanceof Error ? lastError : new Error(`Request to ${target} failed`);
}
