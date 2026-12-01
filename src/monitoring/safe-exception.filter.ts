import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { Response } from 'express';
import { safeErrorCode } from './metrics.service';

// Preserve normal Nest validation/business errors. Unexpected errors are logged
// with a correlation ID and sanitized code; pg details and secrets stay out of logs.
@Catch()
export class SafeExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('ApiErrors');
  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) {
      // Terminate a partially written response rather than sending a second body.
      res.end();
      return;
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      res.status(status).json(typeof body === 'string' ? { statusCode: status, message: body } : body);
      return;
    }
    this.logger.error({
      event: 'unhandled_api_error', requestId: res.getHeader('X-Request-Id') ?? null,
      code: safeErrorCode(exception),
    });
    res.status(500).json({ statusCode: 500, message: 'Internal server error' });
  }
}
