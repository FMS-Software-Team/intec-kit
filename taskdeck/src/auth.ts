// Auth tối thiểu: users + JWT HS256 + MỘT hàm authorization duy nhất cho cả CLI lẫn Web.
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { SignJWT, jwtVerify } from "jose";
import { newId } from "./db.ts";
import type { Queryable } from "./db.ts";

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: string,
  keyLength: number,
  options: { N: number; r: number; p: number },
) => Promise<Buffer>;

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const KEY_LENGTH = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = await scrypt(password, salt, KEY_LENGTH, SCRYPT_PARAMS);
  return [
    "scrypt",
    String(SCRYPT_PARAMS.N),
    String(SCRYPT_PARAMS.r),
    String(SCRYPT_PARAMS.p),
    salt,
    derived.toString("hex"),
  ].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6) return false;
  const scheme = parts[0];
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const hashHex = parts[5];
  if (scheme !== "scrypt" || !salt || !hashHex) return false;
  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p)) return false;

  const expected = Buffer.from(hashHex, "hex");
  if (expected.length === 0) return false;
  const derived = await scrypt(password, salt, expected.length, { N: n, r, p });
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: string;
}

export async function createUser(
  client: Queryable,
  username: string,
  password: string,
  role = "approver",
): Promise<string> {
  const id = newId();
  await client.query(
    "INSERT INTO users (id, username, password_hash, role) VALUES ($1, $2, $3, $4)",
    [id, username, await hashPassword(password), role],
  );
  return id;
}

export async function authenticate(
  client: Queryable,
  username: string,
  password: string,
): Promise<{ id: string; username: string; role: string } | undefined> {
  const result = await client.query<UserRow>("SELECT * FROM users WHERE username = $1", [username]);
  const user = result.rows[0];
  if (!user) return undefined;
  if (!(await verifyPassword(password, user.password_hash))) return undefined;
  return { id: user.id, username: user.username, role: user.role };
}

export interface Claims {
  sub: string;
  username: string;
  role: string;
}

export class AuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthorizationError";
  }
}

const secretKey = (secret: string): Uint8Array => new TextEncoder().encode(secret);

export async function issueToken(
  user: { id: string; username: string; role: string },
  secret: string,
): Promise<string> {
  return new SignJWT({ username: user.username, role: user.role })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(secretKey(secret));
}

export async function verifyToken(token: string, secret: string): Promise<Claims> {
  const { payload } = await jwtVerify(token, secretKey(secret));
  const username = payload["username"];
  const role = payload["role"];
  if (typeof payload.sub !== "string" || typeof username !== "string" || typeof role !== "string") {
    throw new AuthorizationError("malformed token");
  }
  return { sub: payload.sub, username, role };
}

export const APPROVER_ROLES: readonly string[] = ["approver", "admin"];

/**
 * Hàm authorization DUY NHẤT cho hành động approve. CLI và Web đều gọi hàm này;
 * không có nhánh "vì là CLI nên bỏ qua".
 */
export function requireApprover(claims: Claims | undefined): Claims {
  if (!claims) throw new AuthorizationError("authentication required");
  if (!APPROVER_ROLES.includes(claims.role)) throw new AuthorizationError("approver role required");
  return claims;
}
