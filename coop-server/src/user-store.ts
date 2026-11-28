/*
 * SPDX-FileCopyrightText: 2026 pokerogue-coop contributors
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The players' accounts and saves (DECISIONS D48), on disk under `SAVE_DIR/users/<name>/`:
 * - `account.json`: the name, the password (scrypt, salted), the login tokens (hashed), the last session slot, the daily runs
 *   the player cleared and the number of battles they have won;
 * - `system.json`: the player's system save (the dex, candies, eggs, unlocks, vouchers, stats), as the game writes it;
 * - `session<slot>.json`: a saved run of each of the five slots.
 *
 * The server never reads a save's contents beyond checking it is the right kind of object: the game's own loading and
 * migrations do the rest. Every write lands whole (a temporary file, then a rename), one at a time per player.
 * Names are not case-sensitive (`Ash` and `ash` are one player); a directory is named by the name in lower case, which the
 * name's alphabet keeps safe as a file name.
 *
 * @module
 */

/** A name as the game's registration form says: letters, numbers and underscores */
export const USERNAME_PATTERN = /^[A-Za-z0-9_]{1,16}$/;
export const PASSWORD_MIN_LENGTH = 6;
/** A longer password is refused: hashing it costs the same, and it need not be this long */
export const PASSWORD_MAX_LENGTH = 128;
/** How long a login lasts without the player coming back (ms) */
export const TOKEN_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
/** Logins a player may have at once (a phone, a laptop, ...): the oldest is forgotten past this */
export const MAX_TOKENS = 8;
export const SESSION_SLOTS = 5;
const MAX_CLEARED_DAILIES = 400;

interface Token {
  /** SHA-256 of the token, in hex: a copy of the file does not log anyone in */
  hash: string;
  /** When it was given (ms since the epoch) */
  at: number;
}

/** What `account.json` holds */
export interface UserRecord {
  username: string;
  salt: string;
  hash: string;
  registeredAt: string;
  lastLoggedIn: string;
  lastSessionSlot: number;
  battles: number;
  clearedDailies: string[];
  tokens: Token[];
}

export type RegisterResult = "ok" | "invalidUsername" | "invalidPassword" | "taken" | "full";

export interface UserStoreOptions {
  now?: () => number;
  log?: (message: string) => void;
  maxAccounts?: number;
}

/** What a stored user's key is: the name in lower case */
export function userKey(username: string): string {
  return username.toLowerCase();
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((done, fail) => scrypt(password, salt, 32, (error, key) => (error ? fail(error) : done(key))));
}

function isRecordShape(value: unknown): value is UserRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record["username"] === "string"
    && USERNAME_PATTERN.test(record["username"])
    && typeof record["salt"] === "string"
    && typeof record["hash"] === "string"
    && Array.isArray(record["tokens"])
  );
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, text);
  await rename(temp, file);
}

export class UserStore {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly maxAccounts: number;
  private readonly users = new Map<string, UserRecord>();
  /** token hash → user key */
  private readonly tokens = new Map<string, string>();
  private readonly queues = new Map<string, Promise<unknown>>();

  /** Reads every account at once: the server starts with them all in memory (a saved game is read when it is asked for) */
  constructor(dir: string, options: UserStoreOptions = {}) {
    this.dir = join(dir, "users");
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.maxAccounts = options.maxAccounts ?? 1000;
    mkdirSync(this.dir, { recursive: true });
    for (const name of readdirSync(this.dir)) {
      try {
        const record: unknown = JSON.parse(readFileSync(join(this.dir, name, "account.json"), "utf8"));
        if (!isRecordShape(record) || userKey(record.username) !== name) {
          throw new Error("not an account");
        }
        this.users.set(name, record);
        for (const token of record.tokens) {
          this.tokens.set(token.hash, name);
        }
      } catch (error) {
        this.log(`coop accounts: ${name} was not loaded (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }

  get size(): number {
    return this.users.size;
  }

  /** The battles every account has won, for the title screen */
  totalBattles(): number {
    let total = 0;
    for (const user of this.users.values()) {
      total += user.battles;
    }
    return total;
  }

  // #region Accounts and logins

  async register(username: string, password: string): Promise<RegisterResult> {
    if (!USERNAME_PATTERN.test(username)) {
      return "invalidUsername";
    }
    if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
      return "invalidPassword";
    }
    const key = userKey(username);
    if (this.users.has(key)) {
      return "taken";
    }
    if (this.users.size >= this.maxAccounts) {
      return "full";
    }
    const salt = randomBytes(16);
    const hash = await derive(password, salt);
    // The hashing took a moment: another registration of the same name may have come in
    if (this.users.has(key)) {
      return "taken";
    }
    const at = new Date(this.now()).toISOString();
    const record: UserRecord = {
      username,
      salt: salt.toString("hex"),
      hash: hash.toString("hex"),
      registeredAt: at,
      lastLoggedIn: at,
      lastSessionSlot: -1,
      battles: 0,
      clearedDailies: [],
      tokens: [],
    };
    this.users.set(key, record);
    try {
      await mkdir(this.userDir(key), { recursive: true });
      await this.saveRecord(key);
    } catch (error) {
      this.users.delete(key);
      throw error;
    }
    return "ok";
  }

  /** @returns A new login token, or `null` when the name or the password is wrong */
  async login(username: string, password: string): Promise<string | null> {
    const key = userKey(username);
    const record = this.users.get(key);
    // An unknown name costs the same time as a wrong password
    const salt = Buffer.from(record?.salt ?? "00".repeat(16), "hex");
    const derived = await derive(password.slice(0, PASSWORD_MAX_LENGTH), salt);
    const known = Buffer.from(record?.hash ?? "00".repeat(32), "hex");
    if (record === undefined || !timingSafeEqual(derived, known)) {
      return null;
    }
    const token = randomBytes(32).toString("hex");
    const at = this.now();
    record.tokens = record.tokens.filter(entry => at - entry.at < TOKEN_LIFETIME_MS);
    while (record.tokens.length >= MAX_TOKENS) {
      const oldest = record.tokens.shift();
      if (oldest !== undefined) {
        this.tokens.delete(oldest.hash);
      }
    }
    const hash = sha256(token);
    record.tokens.push({ hash, at });
    this.tokens.set(hash, key);
    record.lastLoggedIn = new Date(at).toISOString();
    await this.saveRecord(key);
    return token;
  }

  /** @returns The player a login token belongs to, or `null` */
  authenticate(token: string | undefined): { key: string; user: UserRecord } | null {
    if (token === undefined || token === "") {
      return null;
    }
    const hash = sha256(token);
    const key = this.tokens.get(hash);
    const user = key === undefined ? undefined : this.users.get(key);
    const entry = user?.tokens.find(candidate => candidate.hash === hash);
    if (key === undefined || user === undefined || entry === undefined || this.now() - entry.at >= TOKEN_LIFETIME_MS) {
      return null;
    }
    return { key, user };
  }

  async logout(token: string | undefined): Promise<void> {
    const found = this.authenticate(token);
    if (found === null || token === undefined) {
      return;
    }
    const hash = sha256(token);
    found.user.tokens = found.user.tokens.filter(entry => entry.hash !== hash);
    this.tokens.delete(hash);
    await this.saveRecord(found.key);
  }

  /** The new password logs every other device out */
  async changePassword(key: string, keepToken: string | undefined, password: string): Promise<boolean> {
    const user = this.users.get(key);
    if (user === undefined || password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
      return false;
    }
    const salt = randomBytes(16);
    user.salt = salt.toString("hex");
    user.hash = (await derive(password, salt)).toString("hex");
    const keep = keepToken === undefined ? null : sha256(keepToken);
    for (const entry of user.tokens) {
      if (entry.hash !== keep) {
        this.tokens.delete(entry.hash);
      }
    }
    user.tokens = user.tokens.filter(entry => entry.hash === keep);
    await this.saveRecord(key);
    return true;
  }

  // #endregion

  // #region Saves

  readSystem(key: string): Promise<string | null> {
    return this.read(key, "system.json");
  }

  /** @param battles - The battles the save says were won, for the title screen's count */
  async writeSystem(key: string, text: string, battles: number | null): Promise<void> {
    await this.write(key, "system.json", text);
    const user = this.users.get(key);
    if (user !== undefined && battles !== null && user.battles !== battles) {
      user.battles = battles;
      await this.saveRecord(key);
    }
  }

  readSession(key: string, slot: number): Promise<string | null> {
    return this.read(key, sessionFile(slot));
  }

  async writeSession(key: string, slot: number, text: string): Promise<void> {
    await this.write(key, sessionFile(slot), text);
    await this.setLastSessionSlot(key, slot);
  }

  async deleteSession(key: string, slot: number): Promise<void> {
    await this.enqueue(key, () => rm(join(this.userDir(key), sessionFile(slot)), { force: true }));
    const user = this.users.get(key);
    if (user?.lastSessionSlot === slot) {
      await this.setLastSessionSlot(key, -1);
    }
  }

  /**
   * A cleared daily run counts once per seed.
   * @returns Whether it is the first clear of this seed
   */
  async markDailyCleared(key: string, seed: string): Promise<boolean> {
    const user = this.users.get(key);
    if (user === undefined || user.clearedDailies.includes(seed)) {
      return false;
    }
    user.clearedDailies = [...user.clearedDailies, seed].slice(-MAX_CLEARED_DAILIES);
    await this.saveRecord(key);
    return true;
  }

  private async setLastSessionSlot(key: string, slot: number): Promise<void> {
    const user = this.users.get(key);
    if (user !== undefined && user.lastSessionSlot !== slot) {
      user.lastSessionSlot = slot;
      await this.saveRecord(key);
    }
  }

  // #endregion

  private userDir(key: string): string {
    return join(this.dir, key);
  }

  private saveRecord(key: string): Promise<void> {
    return this.enqueue(key, async () => {
      const user = this.users.get(key);
      if (user !== undefined) {
        await writeAtomic(join(this.userDir(key), "account.json"), JSON.stringify(user));
      }
    });
  }

  private read(key: string, file: string): Promise<string | null> {
    return this.enqueue(key, async () => {
      try {
        return await readFile(join(this.userDir(key), file), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw error;
      }
    });
  }

  private write(key: string, file: string, text: string): Promise<void> {
    return this.enqueue(key, () => writeAtomic(join(this.userDir(key), file), text));
  }

  /** One job at a time per player, so that two saves of the same player never write over each other halfway */
  private enqueue<T>(key: string, job: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(key) ?? Promise.resolve()).then(job, job);
    const tail = run.catch(() => {});
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    });
    return run;
  }
}

function sessionFile(slot: number): string {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SESSION_SLOTS) {
    throw new RangeError("no such slot");
  }
  return `session${slot}.json`;
}
