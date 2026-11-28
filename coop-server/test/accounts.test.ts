/*
 * SPDX-FileCopyrightText: 2026 pokerogue-coop contributors
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAccountsApi } from "../src/accounts-api.ts";
import { type RelayServer, startRelayServer } from "../src/relay-server.ts";
import { UserStore } from "../src/user-store.ts";

/**
 * The players' accounts and saves (D48) over HTTP, against a real server on a free port with a temporary save directory:
 * registering and logging in, one player's saves apart from another's, the page that may save (`clientSessionId`), the
 * run slots, daily clears, the limits, and what a restart keeps.
 */

const servers: RelayServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "coop-accounts-"));
  dirs.push(dir);
  return dir;
}

interface Options {
  dir?: string;
  withoutSaveDir?: boolean;
  allowRegistration?: boolean;
  maxAccounts?: number;
  allowedOrigins?: string[] | null;
}

async function start(options: Options = {}): Promise<{ base: string; dir: string; server: RelayServer }> {
  const dir = options.dir ?? tempDir();
  const server = await startRelayServer({
    port: 0,
    host: "127.0.0.1",
    ...(options.withoutSaveDir ? {} : { saveDir: dir }),
    ...(options.allowRegistration === undefined ? {} : { allowRegistration: options.allowRegistration }),
    ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    allowedOrigins: options.allowedOrigins ?? null,
  });
  servers.push(server);
  return { base: `http://127.0.0.1:${server.port}/coop/api`, dir, server };
}

/** A system save as the game writes it, with what the server checks */
function system(battles = 0, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ dexData: { 1: { caughtAttr: 1 } }, starterData: {}, gameStats: { battles }, ...extra });
}

function session(seed: string, gameMode = 0): string {
  return JSON.stringify({ seed, gameMode, waveIndex: 5, timestamp: 1 });
}

class Player {
  token = "";
  readonly page = `page-${Math.random().toString(36).slice(2)}`;
  readonly base: string;
  readonly name: string;
  readonly password: string;

  constructor(base: string, name: string, password = "hunter22") {
    this.base = base;
    this.name = name;
    this.password = password;
  }

  form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${this.base}${path}`, {
      method: "POST",
      body: new URLSearchParams(fields).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    });
  }

  register(): Promise<Response> {
    return this.form("/account/register", { username: this.name, password: this.password });
  }

  async login(password = this.password): Promise<Response> {
    const response = await this.form("/account/login", { username: this.name, password });
    if (response.ok) {
      this.token = ((await response.json()) as { token: string }).token;
    }
    return response;
  }

  async join(): Promise<void> {
    expect((await this.register()).status).toBe(200);
    expect((await this.login()).status).toBe(200);
  }

  get(path: string, query: Record<string, string | number | boolean> = {}, page = this.page): Promise<Response> {
    const params = new URLSearchParams({
      clientSessionId: page,
      ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
    });
    return fetch(`${this.base}${path}?${params}`, { headers: { authorization: this.token } });
  }

  post(path: string, body: string, query: Record<string, string | number> = {}, page = this.page): Promise<Response> {
    const params = new URLSearchParams({
      clientSessionId: page,
      ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
    });
    return fetch(`${this.base}${path}?${params}`, {
      method: "POST",
      body,
      headers: { authorization: this.token, "content-type": "application/json" },
    });
  }
}

describe("accounts (D48)", () => {
  it("registers, logs in, and answers /account/info with the player's name", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    const info = await fetch(`${base}/account/info`, { headers: { authorization: ash.token } });
    expect(info.status).toBe(200);
    expect(await info.json()).toEqual({
      username: "Ash",
      lastSessionSlot: -1,
      discordId: "",
      googleId: "",
      hasAdminRole: false,
    });
  });

  it("refuses a request without a valid token (401)", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/account/info`)).status).toBe(401);
    expect((await fetch(`${base}/account/info`, { headers: { authorization: "nope" } })).status).toBe(401);
    expect((await fetch(`${base}/savedata/system/get?clientSessionId=a`)).status).toBe(401);
  });

  it("refuses a bad username, a short password and a taken name (case-insensitive)", async () => {
    const { base } = await start();
    const bad = new Player(base, "no spaces!");
    expect((await bad.register()).status).toBe(400);
    expect(await (await bad.register()).text()).toBe("invalid username");
    const short = new Player(base, "Ash", "12345");
    expect(await (await short.register()).text()).toBe("invalid password");
    await new Player(base, "Ash").join();
    const again = await new Player(base, "ASH").register();
    expect(again.status).toBe(400);
    expect(await again.text()).toBe("failed to add account record");
  });

  it("answers a wrong password and an unknown name the same, and never stores the password", async () => {
    const { base, dir } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    const wrong = await ash.login("not-the-password");
    expect(wrong.status).toBe(401);
    const unknown = await new Player(base, "Misty").login();
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toBe(await wrong.text());
    const file = readFileSync(join(dir, "users", "ash", "account.json"), "utf8");
    expect(file).not.toContain("hunter22");
    expect(file).not.toContain(ash.token);
  });

  it("stops a run of wrong passwords (429), even for the right one afterwards", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    // From one address the limit of logins is reached before the ten wrong passwords of one name are
    let last = 0;
    for (let attempt = 0; attempt < 12; attempt++) {
      last = (await ash.login("wrong-password")).status;
    }
    expect(last).toBe(429);
    expect((await ash.login()).status).toBe(429);
  });

  it("logs out: the token stops working", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    expect((await fetch(`${base}/account/logout`, { headers: { authorization: ash.token } })).status).toBe(200);
    expect((await fetch(`${base}/account/info`, { headers: { authorization: ash.token } })).status).toBe(401);
  });

  it("changes the password and logs the other devices out", async () => {
    const { base } = await start();
    const phone = new Player(base, "Ash");
    await phone.join();
    const laptop = new Player(base, "Ash");
    await laptop.login();
    const changed = await laptop.form(
      "/account/changepw",
      { password: "better-password" },
      { authorization: laptop.token },
    );
    expect(changed.status).toBe(200);
    expect((await fetch(`${base}/account/info`, { headers: { authorization: phone.token } })).status).toBe(401);
    expect((await fetch(`${base}/account/info`, { headers: { authorization: laptop.token } })).status).toBe(200);
    expect((await new Player(base, "Ash").login()).status).toBe(401);
    expect((await new Player(base, "Ash", "better-password").login()).status).toBe(200);
  });

  it("can have registration closed, and a limit of accounts", async () => {
    const closed = await start({ allowRegistration: false });
    expect((await new Player(closed.base, "Ash").register()).status).toBe(403);
    const small = await start({ maxAccounts: 1 });
    await new Player(small.base, "Ash").join();
    const second = await new Player(small.base, "Misty").register();
    expect(second.status).toBe(400);
    expect(await second.text()).toMatch(/no room/);
  });

  it("answers 404 to everything when the server has no save directory", async () => {
    const { base } = await start({ withoutSaveDir: true });
    expect((await fetch(`${base}/account/info`)).status).toBe(404);
  });
});

describe("size limit (D48)", () => {
  it("answers 413 to a save over the limit, before reading it all, and keeps the old one", async () => {
    const dir = tempDir();
    const handler = createAccountsApi({ store: new UserStore(dir), maxSaveBytes: 64 * 1024 });
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      handler(request, response, "127.0.0.1", url.pathname.replace("/coop/api", ""), url.searchParams);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/coop/api`;
      const ash = new Player(base, "Ash");
      await ash.join();
      await ash.get("/savedata/system/get");
      expect((await ash.post("/savedata/system/update", system(1))).status).toBe(200);
      const status = await new Promise<number>((resolve, reject) => {
        const body = system(0, { padding: "x".repeat(200 * 1024) });
        const request = httpRequest(
          `${base}/savedata/system/update?clientSessionId=${ash.page}`,
          {
            method: "POST",
            agent: false,
            headers: { authorization: ash.token, "content-length": Buffer.byteLength(body) },
          },
          response => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        // The server may close while the upload is still going out: an error after the answer, not instead of it
        request.on("error", error => setTimeout(() => reject(error), 200).unref());
        request.end(body);
      });
      expect(status).toBe(413);
      expect(await (await ash.get("/savedata/system/get")).text()).toBe(system(1));
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe("saves (D48)", () => {
  it("has no system save for a new player (404), and keeps what a player saves", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    expect((await ash.get("/savedata/system/get")).status).toBe(404);
    const saved = await ash.post("/savedata/system/update", system(7));
    expect(saved.status).toBe(200);
    expect(await saved.text()).toBe("");
    const loaded = await ash.get("/savedata/system/get");
    expect(loaded.status).toBe(200);
    expect(await loaded.text()).toBe(system(7));
  });

  it("keeps each player's saves apart", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    const misty = new Player(base, "Misty");
    await ash.join();
    await misty.join();
    await ash.get("/savedata/system/get");
    await misty.get("/savedata/system/get");
    await ash.post("/savedata/system/update", system(1, { who: "ash" }));
    await misty.post("/savedata/system/update", system(2, { who: "misty" }));
    expect(JSON.parse(await (await ash.get("/savedata/system/get")).text()).who).toBe("ash");
    expect(JSON.parse(await (await misty.get("/savedata/system/get")).text()).who).toBe("misty");
    await ash.post("/savedata/session/update", session("ash-run"), { slot: 0 });
    expect((await misty.get("/savedata/session/get", { slot: 0 })).status).toBe(404);
  });

  it("refuses what is not a system save", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    await ash.get("/savedata/system/get");
    expect((await ash.post("/savedata/system/update", "not json")).status).toBe(400);
    expect((await ash.post("/savedata/system/update", JSON.stringify({ hello: 1 }))).status).toBe(400);
    expect((await ash.get("/savedata/system/get")).status).toBe(404);
  });

  it("lets only the page that loaded the account save it (session out of date)", async () => {
    const { base } = await start();
    const first = new Player(base, "Ash");
    await first.join();
    await first.get("/savedata/system/get");
    expect((await first.post("/savedata/system/update", system(1))).status).toBe(200);

    // Ash opens the game on another device: that page loads the account, and becomes the one that saves
    const second = new Player(base, "Ash");
    await second.login();
    await second.get("/savedata/system/get");
    const stale = await first.post("/savedata/system/update", system(99));
    expect(stale.status).toBe(400);
    expect(await stale.text()).toMatch(/^session out of date/);
    expect((await second.post("/savedata/system/update", system(2))).status).toBe(200);

    // The page that is out of date is told so by verify, with the account
    const verify = (await (await first.get("/savedata/system/verify")).json()) as {
      valid: boolean;
      systemData: unknown;
    };
    expect(verify.valid).toBe(false);
    expect(verify.systemData).toEqual(JSON.parse(system(2)));
    expect(((await (await second.get("/savedata/system/verify")).json()) as { valid: boolean }).valid).toBe(true);
  });

  it("adopts the first page after the server restarted", async () => {
    const first = await start();
    const ash = new Player(first.base, "Ash");
    await ash.join();
    await ash.get("/savedata/system/get");
    await ash.post("/savedata/system/update", system(3));
    await first.server.close();
    servers.pop();

    const second = await start({ dir: first.dir });
    const again = new Player(second.base, "Ash");
    again.token = ash.token; // still logged in: the logins are kept
    expect((await again.post("/savedata/system/update", system(4), {}, "page-after-restart")).status).toBe(200);
    expect(await (await again.get("/savedata/system/get", {}, "page-after-restart")).text()).toBe(system(4));
  });

  it("keeps five run slots, the last one used, and deletes them", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    await ash.get("/savedata/system/get");
    const info = async () =>
      (
        (await (await fetch(`${base}/account/info`, { headers: { authorization: ash.token } })).json()) as {
          lastSessionSlot: number;
        }
      ).lastSessionSlot;

    expect((await ash.get("/savedata/session/get", { slot: 2 })).status).toBe(404);
    expect(await (await ash.get("/savedata/session/get", { slot: 2 })).text()).toBe("save does not exist");
    expect((await ash.post("/savedata/session/update", session("one"), { slot: 2 })).status).toBe(200);
    expect(await info()).toBe(2);
    expect(await (await ash.get("/savedata/session/get", { slot: 2 })).text()).toBe(session("one"));
    expect((await ash.post("/savedata/session/update", session("one"), { slot: 5 })).status).toBe(400);
    expect((await ash.post("/savedata/session/update", "{}", { slot: 1 })).status).toBe(400);

    expect(await (await ash.get("/savedata/session/delete", { slot: 2 })).text()).toBe("");
    expect((await ash.get("/savedata/session/get", { slot: 2 })).status).toBe(404);
    expect(await info()).toBe(-1);
  });

  it("saves the system and a run together with updateall", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    await ash.get("/savedata/system/get");
    const body = JSON.stringify({
      system: JSON.parse(system(4)),
      session: JSON.parse(session("all")),
      sessionSlotId: 3,
      clientSessionId: ash.page,
    });
    const all = await fetch(`${base}/savedata/updateall`, {
      method: "POST",
      body,
      headers: { authorization: ash.token },
    });
    expect(all.status).toBe(200);
    expect(await all.text()).toBe("");
    expect(JSON.parse(await (await ash.get("/savedata/system/get")).text()).gameStats.battles).toBe(4);
    expect(JSON.parse(await (await ash.get("/savedata/session/get", { slot: 3 })).text()).seed).toBe("all");

    const stale = await fetch(`${base}/savedata/updateall`, {
      method: "POST",
      body: body.replace(ash.page, "another-page"),
      headers: { authorization: ash.token },
    });
    expect(await stale.text()).toMatch(/^session out of date/);
  });

  it("clears a run slot and counts a daily run once per seed", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    await ash.get("/savedata/system/get");

    // A classic run's victory is a new clear; a defeat is not
    await ash.post("/savedata/session/update", session("classic", 0), { slot: 0 });
    expect(await (await ash.get("/savedata/session/newclear", { slot: 0, isVictory: true })).json()).toBe(true);

    // A daily run counts once
    await ash.post("/savedata/session/update", session("2026-11-28", 3), { slot: 1 });
    expect(await (await ash.get("/savedata/session/newclear", { slot: 1, isVictory: false })).json()).toBe(false);
    expect(await (await ash.get("/savedata/session/newclear", { slot: 1, isVictory: true })).json()).toBe(true);
    expect(await (await ash.get("/savedata/session/newclear", { slot: 1, isVictory: true })).json()).toBe(false);

    const cleared = await ash.post("/savedata/session/clear", session("classic", 0), { slot: 0, trainerId: 1 });
    expect(await cleared.json()).toEqual({ success: true });
    expect((await ash.get("/savedata/session/get", { slot: 0 })).status).toBe(404);
  });

  it("gives everybody the same daily seed, and the title screen's counts", async () => {
    const { base } = await start();
    const ash = new Player(base, "Ash");
    await ash.join();
    await ash.get("/savedata/system/get");
    await ash.post("/savedata/system/update", system(12));
    const seed = await (await fetch(`${base}/daily/seed`)).text();
    expect(Buffer.from(seed, "base64").toString()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(await (await fetch(`${base}/game/titlestats`)).json()).toEqual({ playerCount: 0, battleCount: 12 });
  });

  it("keeps accounts, saves and logins over a restart, and never leaves a temporary file", async () => {
    const first = await start();
    const ash = new Player(first.base, "Ash");
    await ash.join();
    await ash.get("/savedata/system/get");
    await ash.post("/savedata/system/update", system(5));
    await ash.post("/savedata/session/update", session("kept"), { slot: 4 });
    await first.server.close();
    servers.pop();

    const second = await start({ dir: first.dir });
    const again = new Player(second.base, "Ash");
    expect((await again.login()).status).toBe(200);
    await again.get("/savedata/system/get");
    expect(await (await again.get("/savedata/system/get")).text()).toBe(system(5));
    expect(JSON.parse(await (await again.get("/savedata/session/get", { slot: 4 })).text()).seed).toBe("kept");
    expect(existsSync(join(first.dir, "users", "ash", `system.json.${process.pid}.tmp`))).toBe(false);
  });

  it("answers a page of another allowed origin, with the headers a preflight asks for", async () => {
    const { base } = await start({ allowedOrigins: ["http://localhost:8000"] });
    const preflight = await fetch(`${base}/account/login`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:8000",
        "access-control-request-headers": "authorization,pkr-client-version",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://localhost:8000");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
    const refused = await fetch(`${base}/account/info`, { headers: { origin: "https://evil.example" } });
    expect(refused.status).toBe(403);
  });
});
