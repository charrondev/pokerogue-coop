/*
 * SPDX-FileCopyrightText: 2026 pokerogue-coop contributors
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { drain, readBody } from "./client-logs.ts";
import { originAllowed, TokenBucket } from "./limits.ts";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  SESSION_SLOTS,
  USERNAME_PATTERN,
  type UserRecord,
  type UserStore,
} from "./user-store.ts";

/**
 * The account and save API of a co-op server (DECISIONS D48): the requests the game already makes to PokéRogue's server when
 * it is built with accounts (`VITE_BYPASS_LOGIN=0`, `src/api/`), answered here from the players' own files
 * ({@linkcode UserStore}). The game is built with `VITE_SERVER_URL` set to `<this server>/coop/api`. Only what a player
 * needs is here: no admin tools, no Discord or Google.
 *
 * | Request | Answer |
 * |---|---|
 * | `POST /account/register`, `/account/login` (`username`, `password`) | `200` (login: `{token}`), or `400`/`401`/`429` with the reason as text |
 * | `GET /account/info`, `/account/logout`; `POST /account/changepw` (`password`) | with the token in `Authorization`; `401` without a valid one |
 * | `GET /savedata/system/get`, `POST .../update`, `GET .../verify` | the player's system save |
 * | `GET /savedata/session/get`, `POST .../update`, `GET .../delete`, `POST .../clear`, `GET .../newclear`; `POST /savedata/updateall` | the player's five run slots |
 * | `GET /daily/seed`, `GET /game/titlestats` | the day's seed; players online and battles won |
 *
 * As at PokéRogue's server, the page that loaded the account last (`clientSessionId`) is the one that may save: another
 * page of the same player is answered "session out of date" and reloads from the server.
 *
 * @module
 */

/** A saved run, or the system save, is far smaller than this; a body over it is refused */
export const MAX_SAVE_BYTES = 8 * 1_048_576;
const MAX_FORM_BYTES = 4096;
// What the game's login and registration forms know a refusal by, and show in the player's language (`src/ui/handlers/`)
const ERR_INVALID_USERNAME = "invalid username";
const ERR_INVALID_PASSWORD = "invalid password";
const ERR_USERNAME_IN_USE = "failed to add account record";
/** `GameModes.DAILY` of the game */
const GAME_MODE_DAILY = 3;
/** Wrong passwords for one name before it is told to wait, and for how long (ms) */
const FAILURES_BEFORE_WAIT = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;

export interface AccountsApiOptions {
  store: UserStore;
  /** `ALLOWED_ORIGINS` (D23) */
  allowedOrigins?: readonly string[] | null;
  /** Whether a new account may be registered. Default `true`. */
  allowRegistration?: boolean;
  /** The largest save accepted ({@linkcode MAX_SAVE_BYTES}); the tests use a small one */
  maxSaveBytes?: number;
  /** The players connected now, for the title screen */
  playersOnline?: () => number;
  /** Requests per minute one IP may make, and how many at once */
  requestsPerMinute?: number;
  burst?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/** Answers a request under the API's path; the caller finds the IP and cuts the path off the front */
export type AccountsApiHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  ip: string,
  subpath: string,
  query: URLSearchParams,
) => void;

/** `drain`: the request's body was not read: it is thrown away once the answer is out (answering first, so the client sees it) */
type Answer = { status: number; body?: unknown; headers?: Record<string, string>; drain?: boolean };

const TEXT = "text/plain; charset=utf-8";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @returns The object a save text holds, if it is the system save of the game (the dex and the starters) */
function parseSystem(data: unknown): Record<string, unknown> | null {
  return isRecord(data) && isRecord(data["dexData"]) && isRecord(data["starterData"]) ? data : null;
}

function parseSession(data: unknown): Record<string, unknown> | null {
  return isRecord(data) && typeof data["seed"] === "string" ? data : null;
}

function battlesOf(system: Record<string, unknown>): number | null {
  const stats = system["gameStats"];
  const battles = isRecord(stats) ? stats["battles"] : undefined;
  return typeof battles === "number" && Number.isSafeInteger(battles) && battles >= 0 ? battles : null;
}

/** @returns The fields of a form (`application/x-www-form-urlencoded`, which the game sends, or JSON) */
function parseFields(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  if (text.trimStart().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        for (const [name, value] of Object.entries(parsed)) {
          if (typeof value === "string") {
            fields[name] = value;
          }
        }
      }
    } catch {
      // No fields
    }
    return fields;
  }
  for (const [name, value] of new URLSearchParams(text)) {
    fields[name] = value;
  }
  return fields;
}

export function createAccountsApi(options: AccountsApiOptions): AccountsApiHandler {
  const { store } = options;
  const allowedOrigins = options.allowedOrigins ?? null;
  const allowRegistration = options.allowRegistration ?? true;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const burst = options.burst ?? 120;
  const perMs = (options.requestsPerMinute ?? 240) / 60_000;
  const maxSaveBytes = options.maxSaveBytes ?? MAX_SAVE_BYTES;
  const decoder = new TextDecoder("utf-8", { fatal: true });

  const buckets = new Map<string, TokenBucket>();
  /** Logins, registrations and password changes count much more: a password cannot be guessed at the rate of a save */
  const authBuckets = new Map<string, TokenBucket>();
  const failures = new Map<string, { count: number; since: number }>();
  /** The `clientSessionId` of the page that loaded each player's account last */
  const activePages = new Map<string, string>();

  const take = (map: Map<string, TokenBucket>, ip: string, capacity: number, perMinute: number): boolean => {
    const time = now();
    for (const [key, bucket] of map) {
      if (bucket.idle(time)) {
        map.delete(key);
      }
    }
    let bucket = map.get(ip);
    if (bucket === undefined) {
      bucket = new TokenBucket(capacity, perMinute / 60_000, time);
      map.set(ip, bucket);
    }
    return bucket.take(time);
  };

  const waiting = (key: string): boolean => {
    const entry = failures.get(key);
    if (entry === undefined) {
      return false;
    }
    if (now() - entry.since >= FAILURE_WINDOW_MS) {
      failures.delete(key);
      return false;
    }
    return entry.count >= FAILURES_BEFORE_WAIT;
  };
  const failed = (key: string): void => {
    const entry = failures.get(key);
    if (entry === undefined || now() - entry.since >= FAILURE_WINDOW_MS) {
      failures.set(key, { count: 1, since: now() });
    } else {
      entry.count++;
    }
  };

  /** Whether this page is the one that may save the player's account; the first page after a restart is adopted */
  const isActivePage = (key: string, page: string | null): boolean => {
    const active = activePages.get(key);
    if (active === undefined && page !== null && page !== "") {
      activePages.set(key, page);
      return true;
    }
    return active === page;
  };

  const outOfDate: Answer = { status: 400, body: "session out of date" };
  const unauthorized: Answer = { status: 401, body: "unauthorized" };
  const empty: Answer = { status: 200, body: "" };

  const tooLarge: Answer = { status: 413, body: "body too large", headers: { connection: "close" }, drain: true };
  const readText = async (request: IncomingMessage, max: number): Promise<string | Answer> => {
    if (Number(request.headers["content-length"]) > max) {
      return tooLarge;
    }
    const read = await readBody(request, max);
    if (!read.ok) {
      if (read.reason === "tooLarge") {
        return tooLarge;
      }
      return { status: 499, body: "" };
    }
    try {
      return decoder.decode(read.body);
    } catch {
      return { status: 400, body: "not utf-8" };
    }
  };

  const infoOf = (user: UserRecord) => ({
    username: user.username,
    lastSessionSlot: user.lastSessionSlot,
    discordId: "",
    googleId: "",
    hasAdminRole: false,
  });

  const slotOf = (query: URLSearchParams): number | null => {
    const raw = query.get("slot");
    const slot = raw === null || raw === "" ? Number.NaN : Number(raw);
    return Number.isInteger(slot) && slot >= 0 && slot < SESSION_SLOTS ? slot : null;
  };

  const route = async (
    request: IncomingMessage,
    ip: string,
    subpath: string,
    query: URLSearchParams,
  ): Promise<Answer> => {
    const method = request.method === "HEAD" ? "GET" : request.method;
    const token = request.headers.authorization;

    // #region Open requests

    if (method === "GET" && subpath === "/daily/seed") {
      // One seed for everyone each day (UTC), as the game makes its own for an offline daily run
      return { status: 200, body: Buffer.from(new Date(now()).toISOString().slice(0, 10)).toString("base64") };
    }
    if (method === "GET" && subpath === "/game/titlestats") {
      return { status: 200, body: { playerCount: options.playersOnline?.() ?? 0, battleCount: store.totalBattles() } };
    }
    if (method === "POST" && (subpath === "/account/register" || subpath === "/account/login")) {
      if (!take(authBuckets, ip, 8, 6)) {
        return {
          status: 429,
          body: "Too many attempts. Wait a minute and try again.",
          headers: { connection: "close" },
          drain: true,
        };
      }
      const text = await readText(request, MAX_FORM_BYTES);
      if (typeof text !== "string") {
        return text;
      }
      const { username = "", password = "" } = parseFields(text);
      if (subpath === "/account/register") {
        if (!allowRegistration) {
          return { status: 403, body: "New accounts are not open on this server." };
        }
        if (!USERNAME_PATTERN.test(username)) {
          return { status: 400, body: ERR_INVALID_USERNAME };
        }
        if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
          return { status: 400, body: ERR_INVALID_PASSWORD };
        }
        const result = await store.register(username, password);
        if (result === "taken") {
          return { status: 400, body: ERR_USERNAME_IN_USE };
        }
        if (result === "full") {
          return { status: 400, body: "This server has no room for more accounts." };
        }
        log(`coop accounts: registered ${username}`);
        return empty;
      }
      const key = username.toLowerCase();
      if (waiting(key)) {
        return { status: 429, body: "Too many wrong passwords for this username. Try again in a few minutes." };
      }
      const login = await store.login(username, password);
      if (login === null) {
        failed(key);
        return { status: 401, body: "Wrong username or password." };
      }
      failures.delete(key);
      return { status: 200, body: { token: login } };
    }

    // #endregion

    const found = store.authenticate(token);
    if (found === null) {
      return { ...unauthorized, drain: true };
    }
    const { key, user } = found;
    const page = query.get("clientSessionId");

    // #region The account

    if (method === "GET" && subpath === "/account/info") {
      return { status: 200, body: infoOf(user) };
    }
    if (method === "GET" && subpath === "/account/logout") {
      await store.logout(token);
      return empty;
    }
    if (method === "POST" && subpath === "/account/changepw") {
      if (!take(authBuckets, ip, 8, 6)) {
        return {
          status: 429,
          body: "Too many attempts. Wait a minute and try again.",
          headers: { connection: "close" },
          drain: true,
        };
      }
      const text = await readText(request, MAX_FORM_BYTES);
      if (typeof text !== "string") {
        return text;
      }
      const { password = "" } = parseFields(text);
      if (!(await store.changePassword(key, token, password))) {
        return { status: 400, body: ERR_INVALID_PASSWORD };
      }
      return empty;
    }

    // #endregion

    // #region The system save

    if (method === "GET" && subpath === "/savedata/system/get") {
      if (page === null || page === "") {
        return { status: 400, body: "clientSessionId is missing" };
      }
      // Loading the account makes this page the one that saves it
      activePages.set(key, page);
      const system = await store.readSystem(key);
      return system === null ? { status: 404, body: "save does not exist" } : { status: 200, body: system };
    }
    if (method === "GET" && subpath === "/savedata/system/verify") {
      if (isActivePage(key, page)) {
        return { status: 200, body: { valid: true, systemData: null } };
      }
      const system = await store.readSystem(key);
      return { status: 200, body: { valid: false, systemData: system === null ? null : JSON.parse(system) } };
    }
    if (method === "POST" && subpath === "/savedata/system/update") {
      const text = await readText(request, maxSaveBytes);
      if (typeof text !== "string") {
        return text;
      }
      if (!isActivePage(key, page)) {
        return outOfDate;
      }
      let system: Record<string, unknown> | null = null;
      try {
        system = parseSystem(JSON.parse(text));
      } catch {
        // Not JSON
      }
      if (system === null) {
        return { status: 400, body: "not a system save" };
      }
      await store.writeSystem(key, text, battlesOf(system));
      return empty;
    }

    // #endregion

    // #region The run slots

    if (method === "GET" && subpath === "/savedata/session/get") {
      const slot = slotOf(query);
      if (slot === null) {
        return { status: 400, body: "bad slot" };
      }
      const session = await store.readSession(key, slot);
      return session === null ? { status: 404, body: "save does not exist" } : { status: 200, body: session };
    }
    if (method === "POST" && subpath === "/savedata/session/update") {
      const slot = slotOf(query);
      const text = await readText(request, maxSaveBytes);
      if (typeof text !== "string") {
        return text;
      }
      if (slot === null) {
        return { status: 400, body: "bad slot" };
      }
      if (!isActivePage(key, page)) {
        return outOfDate;
      }
      let session: Record<string, unknown> | null = null;
      try {
        session = parseSession(JSON.parse(text));
      } catch {
        // Not JSON
      }
      if (session === null) {
        return { status: 400, body: "not a session save" };
      }
      await store.writeSession(key, slot, text);
      return empty;
    }
    if (method === "GET" && subpath === "/savedata/session/delete") {
      const slot = slotOf(query);
      if (slot === null) {
        return { status: 400, body: "bad slot" };
      }
      if (!isActivePage(key, page)) {
        return outOfDate;
      }
      await store.deleteSession(key, slot);
      return empty;
    }
    if (method === "POST" && subpath === "/savedata/session/clear") {
      // The run is over: its slot is emptied. `success` is "a new clear" (a daily run counts once a day)
      const slot = slotOf(query);
      const text = await readText(request, maxSaveBytes);
      if (typeof text !== "string") {
        return text;
      }
      if (slot === null) {
        return { status: 400, body: { error: "bad slot", success: false } };
      }
      if (!isActivePage(key, page)) {
        return { status: 400, body: { error: "session out of date", success: false } };
      }
      await store.deleteSession(key, slot);
      return { status: 200, body: { success: true } };
    }
    if (method === "GET" && subpath === "/savedata/session/newclear") {
      // Whether the run just ended counts as a new clear: only a daily run's victory is one once per seed; any other
      // run does (the game asks only the daily ones)
      const slot = slotOf(query);
      if (slot === null) {
        return { status: 400, body: "bad slot" };
      }
      if (!isActivePage(key, page)) {
        return outOfDate;
      }
      if (query.get("isVictory") !== "true") {
        return { status: 200, body: false };
      }
      let session: Record<string, unknown> | null = null;
      try {
        const text = await store.readSession(key, slot);
        session = text === null ? null : parseSession(JSON.parse(text));
      } catch {
        // Not readable: counted as an ordinary run
      }
      if (session === null || session["gameMode"] !== GAME_MODE_DAILY) {
        return { status: 200, body: true };
      }
      return { status: 200, body: await store.markDailyCleared(key, String(session["seed"])) };
    }
    if (method === "POST" && subpath === "/savedata/updateall") {
      const text = await readText(request, 2 * maxSaveBytes);
      if (typeof text !== "string") {
        return text;
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return { status: 400, body: "not JSON" };
      }
      if (!isRecord(body)) {
        return { status: 400, body: "bad request" };
      }
      if (!isActivePage(key, typeof body["clientSessionId"] === "string" ? body["clientSessionId"] : null)) {
        return outOfDate;
      }
      const system = parseSystem(body["system"]);
      const session = parseSession(body["session"]);
      const slot = body["sessionSlotId"];
      if (system === null || session === null || typeof slot !== "number" || !Number.isInteger(slot)) {
        return { status: 400, body: "bad request" };
      }
      if (slot < 0 || slot >= SESSION_SLOTS) {
        return { status: 400, body: "bad slot" };
      }
      await store.writeSystem(key, JSON.stringify(system), battlesOf(system));
      await store.writeSession(key, slot, JSON.stringify(session));
      return empty;
    }

    // #endregion

    return { status: 404, body: "not found", drain: true };
  };

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
    ip: string,
    subpath: string,
    query: URLSearchParams,
  ): Promise<void> => {
    request.on("error", () => {});
    const origin = request.headers.origin;
    const originOk = originAllowed(origin, request.headers.host, allowedOrigins);
    const cors: Record<string, string> =
      originOk && origin !== undefined && origin !== ""
        ? { "access-control-allow-origin": origin, vary: "Origin" }
        : {};
    const send = (answer: Answer): void => {
      if (answer.status === 499) {
        return; // the client went away
      }
      const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? "");
      response.writeHead(answer.status, {
        "content-type": typeof answer.body === "string" || answer.body === undefined ? TEXT : "application/json",
        "cache-control": "no-store",
        ...cors,
        ...answer.headers,
      });
      response.end(request.method === "HEAD" ? undefined : text);
      if (answer.drain === true) {
        // The answer is written first; then the rest of the upload is read and thrown away (up to a cap), so that the
        // client gets to read the answer instead of a reset connection
        drain(request);
      }
    };

    const method = request.method;
    if (method !== "GET" && method !== "HEAD" && method !== "POST" && method !== "OPTIONS") {
      send({ status: 405, body: "method not allowed", headers: { allow: "GET, HEAD, POST, OPTIONS" } });
      return;
    }
    if (!originOk) {
      response.writeHead(403, { "content-type": TEXT, "cache-control": "no-store" });
      response.end("origin not allowed");
      return;
    }
    if (method === "OPTIONS") {
      response.writeHead(204, {
        ...cors,
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": "authorization, content-type, pkr-client-version",
        "access-control-max-age": "600",
        "cache-control": "no-store",
      });
      response.end();
      return;
    }
    if (!take(buckets, ip, burst, perMs * 60_000)) {
      send({ status: 429, body: "too many requests", headers: { connection: "close" }, drain: true });
      return;
    }
    send(await route(request, ip, subpath, query));
  };

  return (request, response, ip, subpath, query) => {
    handle(request, response, ip, subpath, query).catch(error => {
      log(`coop accounts: ${error instanceof Error ? error.message : String(error)}`);
      if (response.writableEnded) {
        return;
      }
      if (response.headersSent) {
        response.destroy();
      } else {
        response.writeHead(500, { "content-type": TEXT, "cache-control": "no-store" });
        response.end("server error");
      }
    });
  };
}
