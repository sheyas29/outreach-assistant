import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { CookieOptions, Request, RequestHandler, Response } from "express";
import type { AuthUser } from "@outreach/shared";
import type { PoolClient } from "pg";
import { pool } from "./db/pool.ts";

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return salt.toString("hex") + ":" + key.toString("hex");
}

export async function verifyPassword(password: string, stored?: string) {
  // Spend the same scrypt work for unknown accounts.
  const [salt, key] = stored?.split(":") ?? [];
  const actual = await derive(password, salt ? Buffer.from(salt, "hex") : Buffer.alloc(16));
  const expected = key ? Buffer.from(key, "hex") : Buffer.alloc(64);
  return actual.length === expected.length && timingSafeEqual(actual, expected) && !!stored;
}

const production = process.env.NODE_ENV === "production";
const cookieName = production ? "__Host-outreach" : "outreach";
const cookieOptions: CookieOptions = {
  path: "/", httpOnly: true, secure: production, sameSite: production ? "none" : "lax",
};
const maxAge = 7 * 24 * 60 * 60 * 1000;
export const digest = (value: string) => createHash("sha256").update(value).digest();

function sessionHash(req: Request) {
  const token = req.headers.cookie?.split(";").map(pair => pair.trim())
    .find(pair => pair.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  return token && /^[\da-f]{64}$/.test(token) ? digest(token).toString("hex") : undefined;
}

export async function createSession(userId: string, db: PoolClient | typeof pool = pool) {
  const token = randomBytes(32).toString("hex");
  await db.query("DELETE FROM sessions WHERE expires_at <= now()");
  await db.query("INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)",
    [userId, digest(token).toString("hex"), new Date(Date.now() + maxAge)]);
  return token;
}

export function setSession(res: Response, token: string) {
  res.cookie(cookieName, token, { ...cookieOptions, maxAge });
}

export const signOut: RequestHandler = async (req, res) => {
  const hash = sessionHash(req);
  if (hash) await pool.query("DELETE FROM sessions WHERE token_hash = $1", [hash]);
  res.clearCookie(cookieName, cookieOptions).json({ ok: true });
};

export const requireAuth: RequestHandler = async (req, res, next) => {
  const hash = sessionHash(req);
  if (hash) {
    const { rows } = await pool.query<AuthUser>(
      `SELECT u.id, u.name, u.email FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`, [hash]);
    req.user = rows[0];
  }
  if (!req.user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
};
