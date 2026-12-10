import type { Req, Res } from '../controllers/auth.controller';
import { verifyToken } from '../services/token.service';

export function requireAuth(req: Req, res: Res, next: () => void) {
  const token = req.headers['cookie']?.replace('session=', '');
  const payload = token ? verifyToken(token) : undefined;
  if (!payload) return res.status(401).json({ error: 'Not signed in' });
  req.userId = payload.sub;
  next();
}
