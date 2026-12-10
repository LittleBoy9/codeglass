export interface User {
  id: string;
  email: string;
  passwordHash: string;
  salt: string;
  failedAttempts: number;
  lastLoginAt?: Date;
}

const users = new Map<string, User>();

export const userRepository = {
  async findByEmail(email: string): Promise<User | undefined> {
    return [...users.values()].find((u) => u.email === email.toLowerCase());
  },
  async findById(id: string): Promise<User | undefined> {
    return users.get(id);
  },
  async save(user: User): Promise<void> {
    users.set(user.id, user);
  },
};
