import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = fs.readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");

// 与线上 D1 一致：undefined 直接报错，布尔值存成 0/1
function toSqlValue(v) {
  if (v === undefined) throw new TypeError("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
  return typeof v === "boolean" ? Number(v) : v;
}

/**
 * 用 node:sqlite 真实执行 SQL 的 D1 替身，表结构取自 migrations/0001_init.sql。
 * opts.onQuery(sql, args) 在每次查询前调用，opts.onBatch(n, stmts) 在每次 batch 前调用。
 */
export function createSqliteD1(opts = {}) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(SCHEMA);
  const schemaStatements = [];
  let batchCalls = 0;
  let inFlightBatch = 0;
  let maxConcurrentBatch = 0;

  function prepare(rawSql) {
    const sql = rawSql.replace(/\s+/g, " ").trim();
    let args = [];
    const stmt = {
      sql,
      bind(...params) {
        args = params.map(toSqlValue);
        return stmt;
      },
      async first() {
        return (await stmt.all()).results[0] ?? null;
      },
      async all() {
        if (opts.onQuery) await opts.onQuery(sql, args);
        return { results: raw.prepare(rawSql).all(...args).map((r) => ({ ...r })) };
      },
      async run() {
        if (/^CREATE /i.test(sql)) schemaStatements.push(sql);
        return { meta: { changes: Number(raw.prepare(rawSql).run(...args).changes) } };
      },
    };
    return stmt;
  }

  // 给测试直接读写某张表用：get / has / set（整行写入，缺的必填列自动补）/ patch（改部分列）
  function table(name, pk) {
    const cols = raw.prepare(`PRAGMA table_info(${name})`).all();
    return {
      get(id) {
        const row = raw.prepare(`SELECT * FROM ${name} WHERE ${pk} = ?`).get(id);
        return row ? { ...row } : undefined;
      },
      has(id) {
        return this.get(id) !== undefined;
      },
      set(id, row) {
        const full = { ...row, [pk]: id };
        for (const c of cols) {
          if (c.notnull && c.dflt_value === null && full[c.name] == null) {
            full[c.name] = c.name.endsWith("_at") ? new Date().toISOString() : "";
          }
        }
        const keys = cols.map((c) => c.name).filter((k) => full[k] !== undefined);
        raw
          .prepare(`INSERT OR REPLACE INTO ${name} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
          .run(...keys.map((k) => toSqlValue(full[k])));
      },
      patch(id, changes) {
        const keys = Object.keys(changes);
        raw
          .prepare(`UPDATE ${name} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE ${pk} = ?`)
          .run(...keys.map((k) => toSqlValue(changes[k])), id);
      },
    };
  }

  return {
    raw,
    prepare,
    async batch(stmts) {
      batchCalls++;
      inFlightBatch++;
      if (inFlightBatch > maxConcurrentBatch) maxConcurrentBatch = inFlightBatch;
      try {
        if (opts.onBatch) await opts.onBatch(batchCalls, stmts);
        const out = [];
        for (const s of stmts) out.push(await s.run());
        return out;
      } finally {
        inFlightBatch--;
      }
    },
    schemaStatements,
    get batchCalls() {
      return batchCalls;
    },
    get maxConcurrentBatch() {
      return maxConcurrentBatch;
    },
    sysCfg: table("sys_cfg", "key"),
    ociCfg: table("oci_cfg", "id"),
    tasks: table("task", "id"),
    relays: table("nlb_relay", "id"),
  };
}
