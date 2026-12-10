import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';

/** Logs how long each request takes. */
@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const started = Date.now();
    return next.handle().pipe(tap(() => console.log(`took ${Date.now() - started}ms`)));
  }
}

declare function tap(fn: () => void): any;
