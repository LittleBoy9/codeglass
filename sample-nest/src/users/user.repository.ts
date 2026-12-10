export const USER_REPOSITORY = Symbol('USER_REPOSITORY');

export interface User {
  id: string;
  email: string;
  passwordHash: string;
}

/** Storage for users. Injected by token, so callers only see this interface. */
export interface UserRepository {
  findByEmail(email: string): Promise<User | undefined>;
  save(user: User): Promise<User>;
}

export class InMemoryUserRepository implements UserRepository {
  private readonly users = new Map<string, User>();

  async findByEmail(email: string) {
    return [...this.users.values()].find((u) => u.email === email);
  }

  async save(user: User) {
    this.users.set(user.id, user);
    return user;
  }
}
