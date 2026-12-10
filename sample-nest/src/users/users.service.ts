import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { USER_REPOSITORY, type User, type UserRepository } from './user.repository';

@Injectable()
export class UsersService {
  constructor(
    @Inject(USER_REPOSITORY) private readonly repo: UserRepository,
    private readonly events: EventEmitter2,
    @InjectQueue('email') private readonly emailQueue: Queue,
  ) {}

  findByEmail(email: string) {
    return this.repo.findByEmail(email);
  }

  async checkPassword(user: User, password: string) {
    return user.passwordHash === hash(password);
  }

  /** Creates the user, then announces it and queues a welcome email. */
  async create(email: string, password: string) {
    const user = await this.repo.save({ id: crypto.randomUUID(), email, passwordHash: hash(password) });
    this.events.emit('user.created', { id: user.id, email });
    await this.emailQueue.add('welcome', { to: email });
    return { id: user.id, email };
  }
}

function hash(password: string) {
  return `hashed:${password}`;
}
