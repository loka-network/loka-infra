import { createDb, migrate } from '../db/db.ts';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
const db = createDb(process.env.DATABASE_URL);
const applied = await migrate(db);
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
await db.end();
