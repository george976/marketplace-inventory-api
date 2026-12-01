import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ConsoleLogger } from '@nestjs/common';
import { AppModule } from './app.module';
import { configureApp } from './config/bootstrap';
import { SETTINGS, Settings } from './config/config.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { logger: new ConsoleLogger({ json: true }) });
  configureApp(app);
  app.enableShutdownHooks();
  const settings = app.get<Settings>(SETTINGS);
  await app.listen(settings.port, '0.0.0.0');
}
bootstrap().catch(err => { console.error(JSON.stringify({ event: 'startup_failed', code: 'ERROR' })); process.exit(1); });
