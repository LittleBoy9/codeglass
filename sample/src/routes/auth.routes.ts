import { loginHandler } from '../controllers/auth.controller';
import { requireAuth } from '../middleware/requireAuth';

type Handler = (...args: any[]) => unknown;
interface App { post(path: string, ...h: Handler[]): void; get(path: string, ...h: Handler[]): void }

export function registerAuthRoutes(app: App) {
  app.post('/login', loginHandler);
  app.get('/me', requireAuth, (req: any, res: any) => res.json({ id: req.userId }));
}
