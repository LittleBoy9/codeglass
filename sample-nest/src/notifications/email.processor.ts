import { Process, Processor } from '@nestjs/bull';
import { Job } from 'bull';

@Processor('email')
export class EmailProcessor {
  /** Sends the welcome email for a new account. */
  @Process('welcome')
  async sendWelcome(job: Job<{ to: string }>) {
    await sendMail(job.data.to, 'Welcome!');
  }
}

async function sendMail(to: string, subject: string) {
  console.log('mail', to, subject);
}
