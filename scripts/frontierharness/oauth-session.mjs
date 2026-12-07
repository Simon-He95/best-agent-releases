import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { dirname } from "node:path";

// Mints the one Dim OAuth session a benchmark run spends, from a refresh chain
// that belongs to this repository alone. The relay reads the same
// {access, baseUrl, expires} shape it always has, so nothing downstream changes.
//
// Modes:
//   node oauth-session.mjs          mint a session
//   node oauth-session.mjs --open   decrypt the session a mint job handed over
//
// Environment:
//   FH_DIM_OAUTH_REFRESH   {refresh, clientId, tokenEndpoint, baseUrl, scope}, optional
//   FH_DIM_OAUTH_SESSION   {access, baseUrl, expires}, static fallback, optional
//   FH_RELAY_SESSION_KEY   symmetric key that wraps the session between jobs, required
//   FH_RELAY_SESSION_OUT   where to write the session; encrypted when the key is set
//   FH_SECRET_WRITER       fine-grained PAT with secrets:write, only used after a rotation
//
// This repository is public, so its run artifacts are public too. A live access
// token therefore never leaves the mint job in the clear: the hand-off file is
// AES-256-GCM ciphertext under a key that stays in repository secrets.

const minimumMs = 7 * 3_600_000;
const timeoutMs = 20_000;
const out = process.env.FH_RELAY_SESSION_OUT ?? "relay-session.json";
const sealedPath = `${out}.sealed`;
const summary = process.env.GITHUB_STEP_SUMMARY;
const opening = process.argv.includes("--open");

const note = (line) => {
  console.log(line);
  if (summary) appendFileSync(summary, line + "\n");
};
const mask = (secret) => {
  if (secret) console.log(`::add-mask::${secret}`);
};

function key() {
  const value = process.env.FH_RELAY_SESSION_KEY?.trim();
  if (!value) throw new Error("FH_RELAY_SESSION_KEY is unset; the session cannot be wrapped");
  if (value.length < 32) throw new Error("FH_RELAY_SESSION_KEY is shorter than 32 characters");
  return createHash("sha256").update(value).digest();
}

function seal(plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return JSON.stringify({
    version: 1,
    cipher: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  });
}

function open(sealed) {
  const envelope = JSON.parse(sealed);
  if (envelope?.version !== 1 || envelope?.cipher !== "aes-256-gcm") {
    throw new Error("the sealed session has an unexpected shape");
  }
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.data, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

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

// Rotation is destructive, measured on the live endpoint: the moment a refresh
// token is exchanged, the one the caller held answers `invalid_grant`. A run that
// exchanges without a working writer therefore destroys the chain, and the next
// run silently drops to the static session until that token expires too. Before
// spending the token, prove the writer can store its successor.
function writerReady() {
  if (!process.env.FH_SECRET_WRITER) {
    return { ok: false, reason: "FH_SECRET_WRITER is unset" };
  }
  if (!process.env.GITHUB_REPOSITORY) {
    return { ok: false, reason: "GITHUB_REPOSITORY is unset" };
  }
  // Reading the repository public key is the exact permission `gh secret set`
  // needs first, so it fails the same way the write would, before the token is
  // gone.
  const probe = spawnSync(
    "gh",
    ["api", `repos/${process.env.GITHUB_REPOSITORY}/actions/secrets/public-key`, "--jq", ".key_id"],
    {
      env: { ...process.env, GH_TOKEN: process.env.FH_SECRET_WRITER },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  if (probe.status === 0) return { ok: true };
  const detail =
    String(probe.stderr ?? "").trim().split("\n")[0] || `gh exited ${probe.status}`;
  return { ok: false, reason: detail };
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

if (opening) {
  writeFileSync(out, open(readFileSync(sealedPath, "utf8")) + "\n", { mode: 0o600 });
  note(`Opened the relay session into ${out}.`);
} else {
  let session;
  let reason = "FH_DIM_OAUTH_REFRESH is unset";
  const source = record("FH_DIM_OAUTH_REFRESH");
  if (source) {
    const writer = writerReady();
    if (!writer.ok) {
      // Spending a destructive one-shot credential without a place to put its
      // successor is worse than not refreshing: it turns a recoverable state
      // into a dead chain.
      reason = `the rotated token could not be stored back (${writer.reason})`;
      note(
        `::warning::Skipped the refresh without consuming the stored token: ${reason}.`,
      );
    } else {
      try {
        session = await exchange(source);
        note("Refreshed the Dim OAuth session.");
      } catch (failure) {
        reason = failure.message;
        note(`::warning::Refreshing the Dim OAuth session failed: ${reason}`);
      }
    }
  }

  if (!session) {
    const fallback = record("FH_DIM_OAUTH_SESSION");
    if (!fallback?.access) throw new Error(`No usable Dim OAuth session: ${reason}, and no static session is set`);
    mask(fallback.access);
    session = project(fallback.access, fallback.baseUrl, Number(fallback.expires));
    note(`Falling back to the static session until ${new Date(session.expires).toISOString()}.`);
  }

  mkdirSync(dirname(sealedPath), { recursive: true });
  writeFileSync(sealedPath, seal(JSON.stringify(session)) + "\n", { mode: 0o600 });
  note(
    `Sealed the relay session for ${((session.expires - Date.now()) / 3_600_000).toFixed(1)} hours ` +
      `into ${sealedPath}.`,
  );
}
