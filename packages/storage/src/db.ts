/* Storage: подключение, миграции, repositories. Зависимости: pg. */

import pg from 'pg';
export { pg };
export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;
