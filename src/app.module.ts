import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { CartModule } from './cart/cart.module';
import { ConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { OrdersModule } from './orders/orders.module';
import { ReservationsModule } from './reservations/reservations.module';
import { RedisModule } from './redis/redis.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { RateLimitModule } from './rate-limit/rate-limit.module';
@Module({ imports: [ConfigModule, DatabaseModule, RedisModule, MonitoringModule, RateLimitModule, AuthModule, CartModule, OrdersModule, ReservationsModule] })
export class AppModule {}
