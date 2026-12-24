import { timingSafeEqual } from "node:crypto";
import { json, Router, type RequestHandler } from "express";
import { SignInSchema, SignUpSchema, type AuthUser } from "@outreach/shared";
import { createSession, digest, hashPassword, requireAuth, setSession, signOut, verifyPassword } from "../auth.ts";
import { pool } from "../db/pool.ts";
import { transaction } from "../db/transaction.ts";
import { env } from "../env.ts";

export const auth = Router();

const attempts = new Map<string, { until: number; count: number }>();
const limit: RequestHandler = (req, res, next) => {
  const now = Date.now();
  const ip = req.ip ?? "unknown";
  // Fixed windows expire in insertion order.
  for (const [key, entry] of attempts) {
    if (entry.until > now) break;
    attempts.delete(key);
  }
  const entry = attempts.get(ip) ?? { until: now + 60_000, count: 0 };
  if (++entry.count > 10 || (!attempts.has(ip) && attempts.size >= 10_000)) {
    res.set("Retry-After", String(Math.ceil((entry.until - now) / 1000)))
      .status(429).json({ error: "Too many attempts. Try again in a minute." });
    return;
  }
  attempts.set(ip, entry);
  next();
};

auth.post("/signup", limit, json({ limit: "16kb" }), async (req, res) => {
  const { email, name, password, inviteCode } = SignUpSchema.parse(req.body);
  if (env.SIGNUP_INVITE_CODE && !timingSafeEqual(digest(inviteCode ?? ""), digest(env.SIGNUP_INVITE_CODE))) {
    res.status(403).json({ error: "Enter a valid invite code to create an account." });
    return;
  }
  const passwordHash = await hashPassword(password);
  const result = await transaction(async client => {
    const { rows } = await client.query<AuthUser>(
      `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO NOTHING RETURNING id, email, name`, [email, name, passwordHash]);
    const user = rows[0];
    if (user) return { user, token: await createSession(user.id, client) };
  });
  if (!result) {
    res.status(409).json({ error: "This email is already registered." });
    return;
  }
  setSession(res, result.token);
  res.status(201).json(result.user);
});

auth.post("/signin", limit, json({ limit: "16kb" }), async (req, res) => {
  const { email, password } = SignInSchema.parse(req.body);
  const { rows } = await pool.query<AuthUser & { password_hash: string }>(
    "SELECT id, email, name, password_hash FROM users WHERE email = $1", [email]);
  const user = rows[0];
  if (!await verifyPassword(password, user?.password_hash) || !user) {
    res.status(401).json({ error: "Invalid email or password." });
    return;
  }
  setSession(res, await createSession(user.id));
  res.json({ id: user.id, email: user.email, name: user.name });
});

auth.get("/me", requireAuth, (req, res) => { res.json(req.user); });
auth.post("/signout", requireAuth, signOut);
