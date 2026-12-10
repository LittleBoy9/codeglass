import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';

@Injectable()
export class AuthService {
  constructor(
    private readonly usersService: UsersService,
    private readonly jwtService: JwtService,
  ) {}

  /** Returns the user if the password matches, otherwise null. */
  async validateUser(email: string, password: string) {
    const user = await this.usersService.findByEmail(email);
    if (user && (await this.usersService.checkPassword(user, password))) return user;
    return null;
  }

  /** Signs a JWT for an authenticated user. */
  login(user: { id: string; email: string }) {
    return { access_token: this.jwtService.sign({ sub: user.id, email: user.email }) };
  }
}
