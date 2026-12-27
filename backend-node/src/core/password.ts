import bcrypt from "bcryptjs";

function truncatePasswordBytes(plainPassword: string): string {
  // Match Python bcrypt 72-byte UTF-8 truncation limit cleanly
  const buf = Buffer.from(plainPassword || "", "utf8");
  return buf.subarray(0, 72).toString("utf8");
}

export function hashPassword(plainPassword: string): string {
  const truncated = truncatePasswordBytes(plainPassword);
  return bcrypt.hashSync(truncated, 12);
}

export function verifyPassword(plainPassword: string, passwordHash: string): boolean {
  try {
    if (!passwordHash) return false;
    return bcrypt.compareSync(truncatePasswordBytes(plainPassword), passwordHash);
  } catch {
    return false;
  }
}
