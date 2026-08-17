import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { pool } from './pool.js';

const here = dirname(fileURLToPath(import.meta.url));

const sql = await readFile(join(here, 'schema.sql'), 'utf8');
await pool.query(sql);
console.log('Schema applied.');
await pool.end();
