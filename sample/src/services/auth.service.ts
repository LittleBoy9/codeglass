import { userRepository, type User } from '../db/user.repository';
import { verifyPassword } from '../utils/hash';
import { log } from '../utils/logger';

const MAX_ATTEMPTS = 5;

export class AuthError extends Error {}

export class AuthService {
  /**
   * Checks an email and password against the stored user.
   * Locks the account after 5 failed attempts.
   * @param email the login email
   */
  async authenticate(email: string, password: string): Promise<User> {
    const user = await userRepository.findByEmail(email);
    if (!user) throw new AuthError('Invalid email or password');
    this.assertNotLocked(user);

    if (!verifyPassword(password, user.salt, user.passwordHash)) {
      await this.recordFailure(user);
      throw new AuthError('Invalid email or password');
    }
    await this.recordSuccess(user);
    return user;
  }

  private assertNotLocked(user: User) {
    if (user.failedAttempts >= MAX_ATTEMPTS) throw new AuthError('Account locked');
  }

  private async recordFailure(user: User) {
    user.failedAttempts++;
    log('login failed', { userId: user.id });
    await userRepository.save(user);
  }

  private async recordSuccess(user: User) {
    user.failedAttempts = 0;
    user.lastLoginAt = new Date();
    await userRepository.save(user);
  }
}

export const authService = new AuthService();
