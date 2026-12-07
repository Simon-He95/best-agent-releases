import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";

// Mints the one Dim OAuth session a benchmark run spends, from a refresh chain
// that belongs to this repository alone. The relay reads the same
// {access, baseUrl, expires} shape it always has, so nothing downstream changes.
//
// Inputs (environment):
//   FH_DIM_OAUTH_REFRESH   {refresh, clientId, tokenEndpoint, baseUrl, scope}, optional
//   FH_DIM_OAUTH_SESSION   {access, baseUrl, expires}, static fallback, optional
//   FH_RELAY_SESSION_OUT   where to write the minted session
//   FH_SECRET_WRITER       fine-grained PAT with secrets:write, only used after a rotation
//
// The relay itself refuses a session with less than seven hours left, so this
// script holds the same bar and reports the real token endpoint status instead
// of letting fifty-seven task jobs discover it one at a time.

const minimumMs = 7 * 3_600_000;
const timeoutMs = 20_000;
const out = process.env.FH_RELAY_SESSION_OUT ?? "relay-session.json";
const summary = process.env.GITHUB_STEP_SUMMARY;

const note = (line) => {
  console.log(line);
  if (summary) appendFileSync(summary, line + "\n");
};
const mask = (secret) => {
  if (secret) console.log(`::add-mask::${secret}`);
};

function record(name) {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${name} is not JSON`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} is not an object`);
  }
  return value;
}

function httpsEndpoint(value) {
  if (typeof value !== "string" || !value) return undefined;
  let url;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.hostname === "api.deepseek.com") return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  return url;
}

function project(access, baseUrl, expires) {
  if (typeof access !== "string" || !access) throw new Error("the access token is missing");
  if (!httpsEndpoint(baseUrl)) throw new Error("the relay base URL is not a plain HTTPS endpoint");
  if (!Number.isFinite(expires)) throw new Error("the expiry is not a number");
  if (expires < Date.now() + minimumMs) {
    throw new Error(`it expires ${new Date(expires).toISOString()}, under the seven hour bar`);
  }
  return { access, baseUrl: baseUrl.replace(/\/$/, ""), expires };
}

async function exchange(source) {
  if (typeof source.refresh !== "string" || !source.refresh) throw new Error("the refresh token is missing");
  const clientId = source.clientId;
  if (typeof clientId !== "string" || !clientId) throw new Error("the client id is missing");
  const tokenEndpoint = httpsEndpoint(source.tokenEndpoint ?? "https://dimagent.cn/oauth/token");
  if (!tokenEndpoint) throw new Error("the token endpoint is not a plain HTTPS endpoint");

  const response = await fetch(tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "HTTP-Referer": "https://dimagent.cn/",
      "X-Title": "DimCode",
      "User-Agent": "DimAgent/benchmark",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: source.refresh,
      client_id: clientId,
    }).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = typeof payload?.error === "string" ? payload.error : "unknown_error";
    throw new Error(`the token endpoint returned HTTP ${response.status} (${code})`);
  }
  const access = typeof payload?.access_token === "string" ? payload.access_token : "";
  mask(access);
  if (
    payload?.token_type !== undefined &&
    String(payload.token_type).toLowerCase() !== "bearer"
  ) {
    throw new Error("the token response carried an unsupported token type");
  }
  const rotated =
    typeof payload.refresh_token === "string" && payload.refresh_token
      ? payload.refresh_token
      : source.refresh;
  mask(rotated);
  if (rotated !== source.refresh) {
    store({
      ...source,
      refresh: rotated,
      scope: typeof payload.scope === "string" && payload.scope ? payload.scope : source.scope,
    });
  }
  const lifetime = Number(payload.expires_in ?? 3_600);
  return project(
    access,
    source.baseUrl ?? "https://dimagent.cn/v1",
    Date.now() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : 3_600) * 1_000,
  );
}

// The token endpoint rotates its refresh token on some responses. When it does,
// the secret this run started from is spent, so the next run has to start from
// the rotation. Without a writer the rotation is still reported, because a
// silent loss here looks exactly like "the credentials expired again" later.
function store(next) {
  if (!process.env.FH_SECRET_WRITER) {
    note(
      "::warning::The token endpoint rotated the refresh token and FH_SECRET_WRITER is unset; " +
        "this run keeps the new token, the stored secret goes stale.",
    );
    return;
  }
  if (!process.env.GITHUB_REPOSITORY) {
    note("::warning::The refresh token rotated but GITHUB_REPOSITORY is unset; the secret was not updated.");
    return;
  }
  const written = spawnSync("gh", ["secret", "set", "FH_DIM_OAUTH_REFRESH", "-R", process.env.GITHUB_REPOSITORY], {
    input: JSON.stringify(next),
    env: { ...process.env, GH_TOKEN: process.env.FH_SECRET_WRITER },
    encoding: "utf8",
    timeout: 60_000,
  });
  if (written.status === 0) {
    note("The refresh token rotated and the stored secret was updated.");
    return;
  }
  const detail = String(written.stderr ?? "").trim().split("\n")[0];
  note(`::warning::The refresh token rotated but writing the secret failed (exit ${written.status}): ${detail}`);
}

let session;
let reason = "FH_DIM_OAUTH_REFRESH is unset";
const source = record("FH_DIM_OAUTH_REFRESH");
if (source) {
  try {
    session = await exchange(source);
    note("Refreshed the Dim OAuth session.");
  } catch (failure) {
    reason = failure.message;
    note(`::warning::Refreshing the Dim OAuth session failed: ${reason}`);
  }
}

if (!session) {
  const fallback = record("FH_DIM_OAUTH_SESSION");
  if (!fallback?.access) throw new Error(`No usable Dim OAuth session: ${reason}, and no static session is set`);
  mask(fallback.access);
  session = project(fallback.access, fallback.baseUrl, Number(fallback.expires));
  note(`Falling back to the static session until ${new Date(session.expires).toISOString()}.`);
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(session) + "\n", { mode: 0o600 });
note(`Relay session ready for ${((session.expires - Date.now()) / 3_600_000).toFixed(1)} hours.`);
