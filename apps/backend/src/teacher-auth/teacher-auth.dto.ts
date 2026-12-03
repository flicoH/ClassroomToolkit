export class RegisterTeacherDto {
  username!: string;
  password!: string;
  name?: string;
  email!: string;
  avatar?: string;
}

export class LoginTeacherDto {
  username!: string;
  password!: string;
}

export class LogoutTeacherDto {
  token!: string;
}

export class SendPasswordResetCodeDto {
  email!: string;
  username?: string;
}

export class ResetPasswordWithCodeDto {
  email!: string;
  code!: string;
  username?: string;
}

export class ChangePasswordDto {
  currentPassword!: string;
  newPassword!: string;
}

export class SendBindEmailCodeDto {
  email!: string;
}

export class ConfirmBindEmailDto {
  email!: string;
  code!: string;
}
