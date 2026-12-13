import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findEmits, handlerMatches, joinPath, parseNest, parseConstants } from '../src/host/nest.ts';

const controller = `
import { Controller, Get, Post, UseGuards, Body, Request } from '@nestjs/common';

@Controller('auth')
@UseInterceptors(LoggingInterceptor)
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /** Logs in with email and password. */
  @UseGuards(LocalAuthGuard)
  @Post('login')
  async login(@Request() req) {
    return this.authService.login(req.user);
  }

  @UseGuards(
    JwtAuthGuard,
    RolesGuard,
  )
  @Get('profile')
  getProfile(@Request() req) {
    return req.user;
  }

  @Get() findAll() { return []; }

  @Post({ path: 'register' })
  @UsePipes(new ValidationPipe({ whitelist: true }))
  register(@Body() dto: RegisterDto) {}

  private helper() {}
}
`;

test('parseNest reads controllers, routes and their guards/interceptors/pipes', () => {
  const info = parseNest(controller)!;
  assert.equal(info.controllers.length, 1);
  const c = info.controllers[0];
  assert.equal(c.className, 'AuthController');
  assert.equal(c.prefix, 'auth');
  const routes = c.routes.map((r) => `${r.verb} ${r.path} ${r.method}`);
  assert.deepEqual(routes, ['POST /auth/login login', 'GET /auth/profile getProfile', 'GET /auth findAll', 'POST /auth/register register']);
  const login = c.routes[0];
  assert.deepEqual(login.guards, ['LocalAuthGuard']);
  assert.deepEqual(login.interceptors, ['LoggingInterceptor']);
  assert.equal(controller.split('\n')[login.line].indexOf('login'), login.char);
  assert.deepEqual(c.routes[1].guards, ['JwtAuthGuard', 'RolesGuard']);
  assert.deepEqual(c.routes[3].pipes, ['ValidationPipe']);
});

test('parseNest reads event, message and queue handlers', () => {
  const info = parseNest(`
@Injectable()
export class Listeners {
  @OnEvent('user.created', { async: true })
  async onUserCreated(payload: User) {}

  @EventPattern('order_placed')
  handleOrder(data) {}

  @MessagePattern({ cmd: 'sum' })
  sum(data) {}
}

@Processor('email')
export class EmailProcessor {
  @Process('welcome')
  async sendWelcome(job: Job) {}

  @Process()
  async any(job: Job) {}
}

@Processor('reports')
export class ReportsWorker extends WorkerHost {
  async process(job: Job) {}
}
`)!;
  const hs = info.handlers.map((h) => `${h.kind}:${h.key}:${h.className}.${h.method}`);
  assert.deepEqual(hs, [
    'event:user.created:Listeners.onUserCreated',
    'message:order_placed:Listeners.handleOrder',
    'message:sum:Listeners.sum',
    'queue:welcome:EmailProcessor.sendWelcome',
    'queue:*@email:EmailProcessor.any',
    'queue:*@reports:ReportsWorker.process',
  ]);
});

test('parseNest reads passport strategies, AuthGuard subclasses and the global prefix', () => {
  const jwt = parseNest(`import { Strategy } from 'passport-jwt';\nexport class JwtStrategy extends PassportStrategy(Strategy) {\n  validate(payload) {}\n}`)!;
  assert.deepEqual(jwt.strategies, [{ name: 'jwt', className: 'JwtStrategy' }]);
  const named = parseNest(`export class ApiKeyStrategy extends PassportStrategy(HeaderAPIKeyStrategy, 'api-key') {}`)!;
  assert.deepEqual(named.strategies, [{ name: 'api-key', className: 'ApiKeyStrategy' }]);
  const guard = parseNest(`@Injectable()\nexport class JwtAuthGuard extends AuthGuard('jwt') {}`)!;
  assert.deepEqual(guard.guardStrategies, { JwtAuthGuard: 'jwt' });
  const main = parseNest(`const app = await NestFactory.create(AppModule);\napp.setGlobalPrefix('api/v1');`)!;
  assert.equal(main.globalPrefix, 'api/v1');
  assert.equal(parseNest('export function plain() {}'), undefined);
});

test('findEmits and handlerMatches link emitters to handlers', () => {
  const body = [
    "this.eventEmitter.emit('user.created', user);",
    "await this.emailQueue.add('welcome', { id });",
    "await this.reportsQueue.add(data);",
    "this.client.send({ cmd: 'sum' }, [1, 2]);",
    "this.kafkaClient.emit('order_placed', order);",
  ].join('\n');
  const emits = findEmits(body);
  assert.deepEqual(
    emits.map((e) => `${e.kind}:${e.key}:${e.line}`),
    ['event:user.created:0', 'queue:welcome:1', 'queue::2', 'message:sum:3', 'event:order_placed:4', 'message:order_placed:4'],
  );
  const h = (kind: any, key: string) => ({ kind, key, className: 'C', method: 'm', line: 0, char: 0 });
  assert.ok(handlerMatches(h('event', 'user.created'), emits[0]));
  assert.ok(handlerMatches(h('event', 'user.*'), emits[0]));
  assert.ok(!handlerMatches(h('event', 'order.*'), emits[0]));
  assert.ok(handlerMatches(h('queue', 'welcome'), emits[1]));
  assert.ok(handlerMatches(h('queue', '*@reports'), emits[2]));
  assert.ok(!handlerMatches(h('queue', '*@email'), emits[2]));
  assert.ok(handlerMatches(h('message', 'sum'), emits[3]));
  assert.ok(handlerMatches(h('message', 'order_placed'), emits[4]));
});

test('joinPath normalises slashes', () => {
  assert.equal(joinPath('api/', '/auth', 'login'), '/api/auth/login');
  assert.equal(joinPath(undefined, 'auth', ''), '/auth');
  assert.equal(joinPath(), '/');
});

test('route paths written as constants are kept as placeholders, and constants parse from enums and objects', () => {
  const info = parseNest(
    [
      "@Controller(RouteKey.Asset)",
      'export class AssetController {',
      '  @Post()',
      '  upload() {}',
      "  @Get(Paths.ById)",
      '  get() {}',
      '}',
      "@Controller({ path: 'users', version: '1' })",
      'export class UserController {',
      "  @Get(':id')",
      '  one() {}',
      '}',
    ].join('\n'),
  )!;
  assert.deepEqual(info.controllers[0].routes.map((r) => r.path), ['/{RouteKey.Asset}', '/{RouteKey.Asset}/{Paths.ById}']);
  assert.equal(info.controllers[1].routes[0].path, '/users/:id');

  const enumText = "export enum RouteKey {\n  Asset = 'assets',\n  User = \"users\",\n}\nexport const Paths = { ById: ':id', 'Raw': 'raw' } as const;\nexport const API_ROOT: string = 'v2';";
  assert.deepEqual([...parseConstants(enumText, 'RouteKey')], [['RouteKey.Asset', 'assets'], ['RouteKey.User', 'users']]);
  assert.deepEqual([...parseConstants(enumText, 'Paths')], [['Paths.ById', ':id'], ['Paths.Raw', 'raw']]);
  assert.deepEqual([...parseConstants(enumText, 'API_ROOT')], [['API_ROOT', 'v2']]);
  assert.equal(parseConstants(enumText, 'Missing').size, 0);
});
