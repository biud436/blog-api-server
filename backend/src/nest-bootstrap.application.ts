/* eslint-disable @typescript-eslint/no-non-null-assertion */
import { ClassSerializerInterceptor, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory, Reflector } from '@nestjs/core';
import {
  ExpressAdapter,
  NestExpressApplication,
} from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { ServerLog } from './common/libs/logger/ServerLog';
import * as path from 'path';
import winstonLogger from 'src/common/config/winston-config';
import session from 'express-session';
import passport from 'passport';
import { createClient } from 'redis';
import { getSwaggerLoginCheckMiddleware } from './common/middlewares/swagger.middleware';
import { RedisStore } from 'connect-redis';
import { EventEmitter } from 'events';
import { useGlobalPipes } from './common/middlewares/global-pipes.middleware';
import { useStaticImageFiles } from './common/middlewares/images.middleware';
import { useHelmet } from './common/middlewares/helmet.middleware';
import { useCookieParser } from './common/middlewares/cookie-parser.middleware';
import {
  ServerConfig,
  ServerConfigFactory,
} from './common/config/server-config';
import { SlackLog } from './common/libs/logger/SlackLog';

export class NestBootstrapApplication extends EventEmitter {
  private static INSTANCE: NestBootstrapApplication;
  private static CONFIG: ConfigService;
  private static LOGGER: Logger = new Logger(NestBootstrapApplication.name);

  private _application: NestExpressApplication | null = null;

  private static readonly SWAGGER_GLOB = ['/docs', '/docs-json'];
  private static readonly DEFAULT_VIEW_ENGINE = 'hbs';

  private static readonly REDIS_HOST =
    process.platform === 'linux' ? 'redis' : 'localhost';
  private static readonly REDIS_PORT = 6379;

  private config: ServerConfig | null = null;

  private constructor() {
    super();

    ServerConfigFactory.EVENT.on('load', (config: ServerConfig) => {
      this.config = config;
    });

    this.on('ready', () => {
      this.prepare().start();
    });
    this.on('[debug]', (message: string) => {
      NestBootstrapApplication.LOGGER.verbose(message);
      SlackLog.info(message);
    });
  }

  get app(): NestExpressApplication | null {
    return this._application;
  }

  public prepare(): NestBootstrapApplication {
    process.on('uncaughtException', (err) => {
      ServerLog.error(err.stack);
    });
    process.on('unhandledRejection', (err) => {
      ServerLog.error((err as any).stack);
    });

    this.createConfigFactory();

    return this;
  }

  createConfigFactory() {
    const factory = new ServerConfigFactory();

    factory.ready();
  }

  private getDefaultViewEngine(): string {
    return NestBootstrapApplication.DEFAULT_VIEW_ENGINE;
  }

  /**
   * 서버 시작
   */
  public async start(): Promise<void> {
    if (this.isDelvelopment()) {
      this.emit('[debug]', '서버가 개발 모드에서 시작되었습니다');
    }

    this._application = await NestFactory.create<NestExpressApplication>(
      AppModule,
      // v13 부터 기본 어댑터가 NodeAdapter 로 바뀌므로 Express 를 명시한다.
      new ExpressAdapter(),
      {
        ...winstonLogger,
        logger: new Logger(), // chalk 버그 방지
        // v12: 선언 순서가 아니라 구체적인 경로(/posts/search)를 /posts/:id 보다 먼저 매칭한다.
        routeResolutionStrategy: 'specificity',
        // v12: 같은 메서드·경로가 두 번 등록되면 부팅을 중단한다.
        // 가려짐(shadow)은 specificity 전략이 해소하므로 검사하지 않는다.
        routeConflictPolicy: { duplicate: 'error', shadow: 'off' },
      },
    );

    // SIGTERM 수신 시 onModuleDestroy(예: Redis 연결 종료)를 실행하고,
    // v12 Express 어댑터가 처리 중인 요청을 마저 응답한 뒤 종료하도록 한다.
    this._application.enableShutdownHooks();

    // Nest.js v8 버전에서는 "ConfigService"라고 하면 오류가 나니 다음과 같이 해야 한다.
    NestBootstrapApplication.CONFIG = <ConfigService>(
      await this._application.resolve<ConfigService>(ConfigService)
    );

    this.initWithMiddleware(this._application)
      .initWithApiDocs()
      .useNginxProxy(); // 쿠키 (NGINX 프록시 설정)

    await this._application.listen(this.config!.server.port ?? 3000);
  }

  private useGlobalPipes = useGlobalPipes;
  private useStaticImageFiles = useStaticImageFiles;
  private useHelmet = useHelmet;
  private useCookieParser = useCookieParser;

  /**
   * 미들웨어를 초기화합니다.
   *
   * @param app {NestExpressApplication}
   * @returns
   */
  private initWithMiddleware(
    app: NestExpressApplication,
  ): NestBootstrapApplication {
    this.useGlobalPipes(app);
    this.useClassSerializerInterceptor(app);
    this.useStaticImageFiles(app);
    this.useHelmet(app);

    app.useStaticAssets(path.join(__dirname, '..', 'public'));
    app.setBaseViewsDir(path.join(__dirname, '..', 'views'));
    app.setViewEngine(this.getDefaultViewEngine());

    this.useStickySession(app);
    this.useCookieParser(app);
    this.useCors(app);

    app.useGlobalGuards();

    // 주석을 풀면 스웨거 접근 시 로그인 체크를 하게 됩니다.
    // this.useSwagger(app);

    this.emit('[debug]', '미들웨어를 초기화하였습니다');

    return this;
  }

  private useSwagger(app: NestExpressApplication) {
    const configService = NestBootstrapApplication.CONFIG;

    app.use(
      NestBootstrapApplication.SWAGGER_GLOB,
      getSwaggerLoginCheckMiddleware(configService),
    );
  }

  private useCors(app: NestExpressApplication) {
    const whitelist = this.isDelvelopment()
      ? this.config!.server.whitelist
      : [...this.config!.server.host.production];

    app.enableCors({
      origin: (origin: any, callback: any) => {
        if (!origin || whitelist.indexOf(origin) !== -1) {
          callback(null, true);
        } else {
          callback(new Error('Not allowed by CORS'));
        }
      },
      credentials: true,
    });
  }

  private useStickySession(
    app: NestExpressApplication,
  ): NestBootstrapApplication {
    const redisStoreMiddleware = createClient({
      socket: {
        host: NestBootstrapApplication.REDIS_HOST,
        port: NestBootstrapApplication.REDIS_PORT,
      },
      legacyMode: true,
    });

    redisStoreMiddleware.connect().catch(console.error);

    app.use(
      session({
        secret: NestBootstrapApplication.CONFIG.getOrThrow('APP_SECRET'),
        resave: false,
        saveUninitialized: false,
        store: new RedisStore({ client: redisStoreMiddleware }),
        cookie: {
          httpOnly: true,
          signed: true,
          sameSite: 'none',
          secure: process.env.NODE_ENV === 'production',
        },
      }),
    );

    app.use(passport.initialize());
    app.use(passport.session());

    return this;
  }

  /**
   * class-transform을 전역적으로 수행합니다.
   * `@Exclude()` 데코레이터가 마킹된 속성이 자동으로 제외됩니다.
   *
   * @link https://wanago.io/2020/06/08/api-nestjs-serializing-response-interceptors/
   * @param app
   * @returns
   */
  private useClassSerializerInterceptor(app: NestExpressApplication) {
    app.useGlobalInterceptors(
      new ClassSerializerInterceptor(app.get(Reflector)),
    );
  }

  private useNginxProxy(): NestBootstrapApplication {
    // NGINX 내부에서 EXPRESS가 실행 중이기 때문에 이 옵션을 전달해야 합니다.
    // 그렇지 않으면 쿠키가 설정되지 않습니다.
    // https://expressjs.com/ko/guide/behind-proxies.html
    this._application?.set('trust proxy', 1);

    return this;
  }

  private getSwaggerConfigBuilder() {
    const builder = new DocumentBuilder()
      .setTitle('블로그 서버의 API')
      .setDescription(
        [
          `[블로그](https://blog.biud436.com)에서 사용되는 API 문서를 제공합니다.`,
          '별도의 인증 없이 API 호출이 가능합니다.',
        ].join('<p></p>'),
      )
      .addBearerAuth({
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      })
      .setContact('the developer', '', 'biud436@gmail.com');

    if (this.isDelvelopment()) {
      builder.addServer(this.config!.server.host.local, '로컬 서버');
    } else {
      builder.addServer(this.config!.server.host.production[0], '배포 서버');
    }
    builder.setVersion('1.0');

    return builder.build();
  }

  private initWithApiDocs(): NestBootstrapApplication {
    const config = this.getSwaggerConfigBuilder();
    const document = SwaggerModule.createDocument(this._application!, config);

    SwaggerModule.setup('docs', this._application!, document, {
      explorer: true,
      swaggerOptions: {
        defaultModelsExpandDepth: -1, // API 문서에서 하단 객체 제거
        persistAuthorization: true, // 새로고침 해도 로그인 고정
      },
      customfavIcon: '/favicon.png',
      customJs: '/js/swagger-ui-inject.js',
    });

    return this;
  }

  private isDelvelopment(): boolean {
    return process.env.NODE_ENV !== 'production';
  }

  public static getInstance() {
    if (!NestBootstrapApplication.INSTANCE) {
      NestBootstrapApplication.INSTANCE = new NestBootstrapApplication();
    }
    return NestBootstrapApplication.INSTANCE;
  }
}
