import { authService, AuthError } from '../services/auth.service';
import { issueToken } from '../services/token.service';

export interface Req { body: any; headers: Record<string, string | undefined>; userId?: string }
export interface Res { status(code: number): Res; json(data: unknown): void; cookie(name: string, value: string): void }

function validateLoginBody(body: any): { email: string; password: string } {
  if (typeof body?.email !== 'string' || typeof body?.password !== 'string') {
    throw new AuthError('Email and password are required');
  }
  return { email: body.email.trim(), password: body.password };
}

function setSessionCookie(res: Res, token: string) {
  res.cookie('session', token);
}

/** Handles POST /login: validates the body, checks credentials, then sets a session cookie. */
export async function loginHandler(req: Req, res: Res) {
  try {
    const { email, password } = validateLoginBody(req.body);
    const user = await authService.authenticate(email, password);
    const token = issueToken(user.id);
    setSessionCookie(res, token);
    res.json({ id: user.id, email: user.email });
  } catch (err) {
    res.status(401).json({ error: (err as Error).message });
  }
}
