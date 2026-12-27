import jwt, { type SignOptions } from "jsonwebtoken";
import { settings } from "./config.js";

export interface JwtUserClaims {
  sub: string;
  email: string;
  role: "AUDITOR" | "CLIENT";
  org: string;
  iat: number;
  exp: number;
}

export function getJwtSecret(): string {
  return settings.jwtSecretKey || "ledgerpulse-dev-jwt-secret-key-change-in-prod-2026";
}

export function createAccessToken(user: {
  user_id: string;
  email: string;
  role: "AUDITOR" | "CLIENT";
  organization_name: string;
}): { token: string; expiresIn: number } {
  const expiresSeconds = Math.floor((settings.jwtExpireMinutes || 720) * 60);
  const nowSec = Math.floor(Date.now() / 1000);
  const payload: JwtUserClaims = {
    sub: user.user_id,
    email: user.email,
    role: user.role,
    org: user.organization_name,
    iat: nowSec,
    exp: nowSec + expiresSeconds,
  };
  const token = jwt.sign(payload, getJwtSecret(), {
    algorithm: (settings.jwtAlgorithm || "HS256") as SignOptions["algorithm"],
  });
  return { token, expiresIn: expiresSeconds };
}

export function verifyAccessToken(token: string): JwtUserClaims {
  return jwt.verify(token, getJwtSecret(), {
    algorithms: [(settings.jwtAlgorithm || "HS256") as jwt.Algorithm],
  }) as JwtUserClaims;
}
