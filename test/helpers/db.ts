// 宿主测试共享台架：临时库 + 迁移 + Repo，统一清理（EPERM best-effort）。
// 只服务主仓集成测试；连接器包测试用 @qsense/connector-testkit 的内存宿主。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, runMigrations, type DB } from "../../src/store/db";
import { migrations } from "../../src/store/migrations";
import { Repo } from "../../src/store/repo";

export interface TestDb {
  dir: string;
  db: DB;
  repo: Repo;
  close(): void;
}

/** 建临时库并跑完全部迁移；close() 幂等（重复调用安全） */
export function makeTestDb(prefix = "qsense-test-"): TestDb {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const db = openDatabase(dir);
  runMigrations(db, migrations);
  let closed = false;
  return {
    dir,
    db,
    repo: new Repo(db),
    close: () => {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch {
        /* 已关闭 */
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        /* best-effort：EPERM 不得顶掉断言错误 */
      }
    },
  };
}