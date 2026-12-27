import { paymobListener } from './modules/payments/paymob-listener';
import { stripeListener } from './modules/payments/stripe-listener';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { cors: false, rawBody: true });
  const config = app.get(ConfigService);

  // Forwarded client addresses are trusted only when deployment explicitly
  // configures a proxy hop count. Direct local development stays untrusted.
  const trustProxy = config.get<boolean | number>('TRUST_PROXY', false);
  app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);

  const port = config.get<number>('PORT', 4000);
  const host = config.get<string>('HOST', '127.0.0.1');
  const apiPrefix = config.get<string>('API_PREFIX', 'api/v1');
  const frontendOrigins = config
    .get<string>('FRONTEND_ORIGIN', 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (process.env.VERCEL === '1' && !config.get<boolean>('PORTFOLIO_DEMO_ENABLED')) throw new Error('Serverless deployment requires the portfolio profile');
  const isDevelopment = config.get<string>('NODE_ENV', 'development') !== 'production';

  // Helmet defaults already include a restrictive Content-Security-Policy,
  // HSTS (production HTTPS), noSniff, frameguard, and referrer-policy.
  // Cross-Origin-Embedder-Policy stays off because Swagger UI loads CDN assets.
  app.use(helmet({ crossOriginEmbedderPolicy: false }));
  app.enableCors({
    origin: (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => {
      if (!origin || frontendOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      // START_ALTURA.bat may select 3000-3010 when a local port is occupied.
      if (isDevelopment && /^http:\/\/localhost:(?:300[0-9]|3010)$/.test(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error('CORS origin not allowed'), false);
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });
  app.setGlobalPrefix(apiPrefix);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.enableShutdownHooks();

  if (isDevelopment) {
  const swaggerConfig = new DocumentBuilder()
    .setTitle('ALTURA Commerce API')
    .setDescription('Local API for ALTURA e-commerce')
    .setVersion('0.7.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup(`${apiPrefix}/docs`, app, document);
  }

  const stripe = process.env.STRIPE_CALLBACK_LISTENER === 'true';
  const paymob = process.env.PAYMOB_CALLBACK_LISTENER === 'true';
  if (stripe && paymob) throw new Error('Choose one sandbox listener');
  const callbacks = stripe || paymob;
  if (callbacks && (port === 4100 || apiPrefix !== 'api/v1' || config.get('PORTFOLIO_DEMO_ENABLED') ||
      new URL(config.getOrThrow<string>('DATABASE_URL')).pathname !== '/altura_sandbox')) {
    throw new Error('Payment listener requires an isolated sandbox and a separate application port');
  }
  await app.listen(port, host);
  if (callbacks) {
    const dispatch = app.getHttpAdapter().getInstance();
    const server = paymob
      ? paymobListener(dispatch, config.get('PAYMENT_MODE') === 'paymob')
      : stripeListener(dispatch, config.get('PAYMENT_MODE') === 'stripe');
    app.getHttpServer().once('close', () => server.close());
    server.listen(4100, host);
  }

  console.log(`ALTURA API: http://${host}:${port}/${apiPrefix}`);
  if (isDevelopment) console.log(`Swagger:   http://${host}:${port}/${apiPrefix}/docs`);
}

void bootstrap();
