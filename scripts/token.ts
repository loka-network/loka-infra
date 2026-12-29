import { APPS, type App } from '../src/core/types.ts';
import { issueToken } from '../src/http/app.ts';

const [user, app] = process.argv.slice(2);
if (!user || !APPS.includes(app as App)) {
  console.error('Usage: npm run token -- <user id> <lokachat|lokaword|exchange>');
  process.exit(1);
}
console.log(await issueToken(process.env.AUTH_JWT_SECRET || 'loka-dev-only-secret-do-not-use-in-production', user, app as App, 86400));
