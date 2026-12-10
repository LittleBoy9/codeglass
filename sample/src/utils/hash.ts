/** Toy hash so the sample has no dependencies. Use bcrypt/argon2 in real code. */
export function hashPassword(password: string, salt: string): string {
  let h = 0;
  for (const ch of salt + password) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return h.toString(16);
}

/** Hashes the given password with the user's salt and compares it to the stored hash. */
export function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  return hashPassword(password, salt) === expectedHash;
}
