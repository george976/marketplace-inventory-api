import { INestApplication, ValidationPipe } from '@nestjs/common';
import helmet from 'helmet';
import { Request, Response, NextFunction } from 'express';
import { MetricsService } from '../monitoring/metrics.service';
import { SafeExceptionFilter } from '../monitoring/safe-exception.filter';

export function configureApp(app: INestApplication) {
  const metrics = app.get(MetricsService);
  app.use((req: Request, res: Response, next: NextFunction) => metrics.middleware(req, res, next));
  app.use(helmet());
  app.useGlobalFilters(new SafeExceptionFilter());
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.useGlobalPipes(new ValidationPipe({
    whitelist: true, forbidNonWhitelisted: true, forbidUnknownValues: true, transform: true,
    transformOptions: { enableImplicitConversion: false },
    validationError: { target: false, value: false },
  }));
}
