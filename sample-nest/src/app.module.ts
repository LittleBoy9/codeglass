import { Module } from '@nestjs/common';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { UsersService } from './users/users.service';
import { InMemoryUserRepository, USER_REPOSITORY } from './users/user.repository';

@Module({
  controllers: [AuthController],
  providers: [AuthService, UsersService, { provide: USER_REPOSITORY, useClass: InMemoryUserRepository }],
})
export class AppModule {}
