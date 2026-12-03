import { loginIp } from '../common/login-ip';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/teacher-auth.guard';
import { Public } from '../auth/public.decorator';
import {
  RequireAnyFeature,
  TeacherInfraRoute,
} from '../feature-access/feature-access.decorator';
import { FeatureAccessService } from '../feature-access/feature-access.service';
import {
  ChangePasswordDto,
  ConfirmBindEmailDto,
  LoginTeacherDto,
  LogoutTeacherDto,
  RegisterTeacherDto,
  ResetPasswordWithCodeDto,
  SendBindEmailCodeDto,
  SendPasswordResetCodeDto,
} from './teacher-auth.dto';
import { TeacherAuthService } from './teacher-auth.service';

@Controller('auth/teacher')
export class TeacherAuthController {
  constructor(
    private readonly teacherAuthService: TeacherAuthService,
    private readonly featureAccessService: FeatureAccessService,
  ) {}

  /** 注册教师账号并返回登录态。 */
  @Post('register')
  @Public()
  register(
    @Body() dto: RegisterTeacherDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.teacherAuthService.register(dto, loginIp(request));
  }

  /** 教师账号登录。 */
  @Post('login')
  @Public()
  login(@Body() dto: LoginTeacherDto, @Req() request: AuthenticatedRequest) {
    return this.teacherAuthService.login(dto, loginIp(request));
  }

  /** 发送忘记密码 6 位数字验证码至教师注册邮箱。 */
  @Post('forgot-password/send-code')
  @Public()
  @HttpCode(200)
  sendPasswordResetCode(
    @Body() dto: SendPasswordResetCodeDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.teacherAuthService.sendPasswordResetCode(dto, loginIp(request));
  }

  /** 校验 6 位邮箱验证码并将密码重置为 123456。 */
  @Post('forgot-password/reset')
  @Public()
  @HttpCode(200)
  resetPasswordWithCode(
    @Body() dto: ResetPasswordWithCodeDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.teacherAuthService.resetPasswordWithCode(dto, loginIp(request));
  }

  /** 已登录教师自助修改密码（属于基础账号能力，不受业务功能授权拦截）。 */
  @Post('change-password')
  @TeacherInfraRoute()
  @HttpCode(200)
  changePassword(
    @Body() dto: ChangePasswordDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.teacherAuthService.changePassword(
      request.teacher!.id,
      dto,
      request.authToken,
    );
  }

  /** 旧账号未绑定真实邮箱时发送 6 位绑定邮箱验证码（基础设施路由，避免被业务拦截锁死）。 */
  @Post('bind-email/send-code')
  @TeacherInfraRoute()
  @HttpCode(200)
  sendBindEmailCode(
    @Body() dto: SendBindEmailCodeDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.teacherAuthService.sendBindEmailCode(
      request.teacher!.id,
      dto,
      loginIp(request),
    );
  }

  /** 校验 6 位绑定邮箱验证码并完成旧账号真实邮箱绑定，返回更新后的教师资料。 */
  @Post('bind-email/confirm')
  @TeacherInfraRoute()
  @HttpCode(200)
  confirmBindEmail(
    @Body() dto: ConfirmBindEmailDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.teacherAuthService.confirmBindEmail(
      request.teacher!.id,
      dto,
      loginIp(request),
    );
  }

  /** 返回当前教师登录资料。 */
  @Get('me')
  @TeacherInfraRoute()
  me(@Req() request: AuthenticatedRequest) {
    return request.teacher;
  }

  /** 返回当前教师生效的功能授权快照，禁止缓存且不接受外部指定 teacherId。 */
  @Get('feature-access')
  @TeacherInfraRoute()
  @Header('Cache-Control', 'no-store')
  featureAccess(
    @Req() request: AuthenticatedRequest,
    @Query('teacherId') queryTeacherId?: string,
  ) {
    if (queryTeacherId !== undefined) {
      throw new BadRequestException('不支持指定 teacherId 查询参数');
    }
    return this.featureAccessService.getTeacherSelfAccess(request.teacher!.id);
  }

  /** 为任务统计、座位表、宠物积分提供最小只读班级名册，不触发默认班级写入或同步。 */
  @Get('feature-context/classrooms')
  @RequireAnyFeature('task-stats', 'seating-chart', 'pet-points')
  @Header('Cache-Control', 'no-store')
  featureContextClassrooms(@Req() request: AuthenticatedRequest) {
    return this.featureAccessService.getReadOnlyClassrooms(request.teacher!.id);
  }

  /** 注销当前教师会话。 */
  @Post('logout')
  @TeacherInfraRoute()
  logout(@Body() dto: LogoutTeacherDto, @Req() request: AuthenticatedRequest) {
    return this.teacherAuthService.logout({
      token: request.authToken || dto.token,
    });
  }
}
