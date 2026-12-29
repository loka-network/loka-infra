import { createDb, migrate } from '../db/db.ts';

if (!process.env.DATABASE_URL) throw new Error('请设置 DATABASE_URL');
const db = createDb(process.env.DATABASE_URL);
const applied = await migrate(db);
console.log(applied.length ? `已执行：${applied.join(', ')}` : '数据库已是最新');
await db.end();
