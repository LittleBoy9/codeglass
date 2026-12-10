import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

@Injectable()
export class UserCreatedListener {
  /** Records sign-ups for analytics. */
  @OnEvent('user.created')
  handleUserCreated(payload: { id: string; email: string }) {
    trackSignup(payload.id);
  }
}

function trackSignup(id: string) {
  console.log('signup', id);
}
