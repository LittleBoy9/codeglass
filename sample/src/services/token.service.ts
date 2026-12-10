import { log } from '../utils/logger';

const SECRET = 'dev-secret';

function sign(payload: object): string {
  const body = btoa(JSON.stringify(payload));
  return `${body}.${btoa(SECRET + body)}`;
}

// Creates a signed session token that expires in one hour.
export function issueToken(userId: string): string {
  const token = sign({ sub: userId, exp: Date.now() + 60 * 60 * 1000 });
  log('token issued', { userId });
  return token;
}

export function verifyToken(token: string): { sub: string } | undefined {
  const [body, sig] = token.split('.');
  if (!body || sig !== btoa(SECRET + body)) return undefined;
  const payload = JSON.parse(atob(body));
  return payload.exp > Date.now() ? payload : undefined;
}
