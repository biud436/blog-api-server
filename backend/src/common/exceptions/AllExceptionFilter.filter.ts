import {
    ArgumentsHost,
    Catch,
    ExceptionFilter,
    HttpCode,
    HttpException,
    HttpStatus,
} from '@nestjs/common';
import { ServerLog } from 'src/common/libs/logger/ServerLog';
import { Request, Response } from 'express';
import { RedirectException } from './redirect.exception';
import { HttpErrorByCode } from '@nestjs/common/utils/http-error-by-code.util';

@Catch(HttpException)
export class AllExceptionFilter implements ExceptionFilter {
    catch(exception: HttpException, host: ArgumentsHost) {
        const ctx = host.switchToHttp();
        const response = ctx.getResponse() as Response;
        const request = ctx.getRequest() as Request;
        const status = exception.getStatus();

        console.log(exception);

        response.status(status).json({
            statusCode: status,
            message: exception.message ?? 'Internal Server Error',
            error: exception.name ?? 'Internal Server Error',
            // v12: 예외에 errorCode 가 지정된 경우에만 응답에 포함한다.
            ...(exception.errorCode && { errorCode: exception.errorCode }),
        });
    }
}
