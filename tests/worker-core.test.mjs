import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as nodeCrypto from "node:crypto";
import worker, { LogHub } from "../dist/index.js";
import { createSqliteD1 as createMemoryD1 } from "./d1.mjs";

const { privateKey: TEST_RSA_PRIVATE_KEY } = nodeCrypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const TEST_SSH_PUBKEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@oci";

function createTestEnv(db, extra = {}) {
  return {
    DB: db,
    KEY_SECRET: "unit-test-key-secret-32-bytes-ok!",
    AUTH_SECRET: "unit-test-auth-secret-32-bytes-ok",
    AUTH_PASSWORD: "AdminPassword#2026",
    ...extra,
  };
}

function createExecCtx() {
  const promises = [];
  return {
    promises,
    ctx: {
      waitUntil(p) {
        promises.push(Promise.resolve(p));
      },
    },
    async flush() {
      while (promises.length) {
        const batch = promises.splice(0, promises.length);
        await Promise.allSettled(batch);
      }
    },
  };
}

async function apiJson(env, ctx, path, init = {}) {
  const headers = { ...(init.headers || {}) };
  let body = init.body;
  if (body !== undefined && typeof body !== "string") {
    headers["content-type"] = headers["content-type"] || "application/json";
    body = JSON.stringify(body);
  }
  const res = await worker.fetch(
    new Request(`https://panel.example.com${path}`, {
      method: init.method || "GET",
      headers,
      body,
    }),
    env,
    ctx
  );
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, res };
}

async function loginAndGetToken(env, ctx, ip = "127.0.0.1") {
  const { status, data } = await apiJson(env, ctx, "/api/login", {
    method: "POST",
    headers: { "cf-connecting-ip": ip },
    body: { password: env.AUTH_PASSWORD },
  });
  assert.equal(status, 200);
  assert.ok(data.token);
  return data.token;
}

async function seedOciConfig(env, ctx, token, overrides = {}) {
  const { status, data } = await apiJson(env, ctx, "/api/cfgs", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: {
      name: overrides.name || "SG-Primary",
      tenancyOcid: overrides.tenancyOcid || "ocid1.tenancy.oc1..aaaaaaaaexampletenancy",
      userOcid: overrides.userOcid || "ocid1.user.oc1..aaaaaaaaexampleuser",
      fingerprint: overrides.fingerprint || "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
      region: overrides.region || "ap-singapore-1",
      compartmentId: overrides.compartmentId || "ocid1.compartment.oc1..defaultcomp",
      privateKey: TEST_RSA_PRIVATE_KEY,
      skipVerify: true,
    },
  });
  assert.equal(status, 200);
  assert.ok(data.item?.id);
  return data.item;
}

async function withMockFetch(handler, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prev;
  }
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// ============================================================================
// 1) #6 ensureSchema 冷启动并发去重、失败重置恢复与 scheduled() 自动建表
// ============================================================================
test("#6 ensureSchema deduplicates concurrent cold-start calls, resets on D1 error, and runs before scheduled()", async () => {
  // 1a. Concurrent cold-start requests share one schemaPromise (single DB.batch call)
  let releaseGate;
  const gate = new Promise((r) => {
    releaseGate = r;
  });
  let notifyEntered;
  const entered = new Promise((r) => {
    notifyEntered = r;
  });

  const dbConcurrent = createMemoryD1({
    async onBatch() {
      notifyEntered();
      await gate;
    },
  });
  const envConcurrent = createTestEnv(dbConcurrent);
  const { ctx } = createExecCtx();

  const reqPromises = Array.from({ length: 6 }, () =>
    worker.fetch(new Request("https://panel.example.com/api/health"), envConcurrent, ctx)
  );
  await entered;
  releaseGate();

  const responses = await Promise.all(reqPromises);
  for (const r of responses) {
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
  }
  assert.equal(dbConcurrent.batchCalls, 1, "6 concurrent cold-start requests must share 1 DB.batch");
  assert.equal(dbConcurrent.maxConcurrentBatch, 1);
  assert.ok(dbConcurrent.schemaStatements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS oci_cfg")));
  assert.ok(dbConcurrent.schemaStatements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS task")));
  assert.ok(dbConcurrent.schemaStatements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS sys_cfg")));

  // Follow-up request reuses completed schemaPromise without re-running batch
  const followUp = await worker.fetch(
    new Request("https://panel.example.com/api/health"),
    envConcurrent,
    ctx
  );
  assert.equal(followUp.status, 200);
  assert.equal(dbConcurrent.batchCalls, 1);

  // 1b. Transient DB.batch failure is NOT swallowed and resets schemaPromise so next request recovers
  let failOnce = true;
  const dbRecover = createMemoryD1({
    async onBatch() {
      if (failOnce) {
        failOnce = false;
        throw new Error("D1 cold-start transient failure");
      }
    },
  });
  const envRecover = createTestEnv(dbRecover);

  const failedRes = await worker.fetch(
    new Request("https://panel.example.com/api/health"),
    envRecover,
    ctx
  );
  assert.equal(failedRes.status, 500);
  assert.equal(dbRecover.batchCalls, 1);

  const recoveredRes = await worker.fetch(
    new Request("https://panel.example.com/api/health"),
    envRecover,
    ctx
  );
  assert.equal(recoveredRes.status, 200);
  assert.equal(dbRecover.batchCalls, 2, "schemaPromise must reset after failure and retry on next request");

  // 1c. scheduled() runs ensureSchema(env) before querying task/sys_cfg tables on a cold Worker
  const callOrder = [];
  const dbScheduled = createMemoryD1({
    async onBatch() {
      callOrder.push("ensureSchema.batch");
    },
    async onQuery(sql) {
      if (sql.includes("FROM task") || sql.includes("FROM sys_cfg")) {
        callOrder.push(`query:${sql.slice(0, 28)}`);
      }
    },
  });
  const envScheduled = createTestEnv(dbScheduled);
  const schedCtx = createExecCtx();

  await worker.scheduled({}, envScheduled, schedCtx.ctx);
  await schedCtx.flush();

  assert.equal(dbScheduled.batchCalls, 1);
  assert.equal(callOrder[0], "ensureSchema.batch", "scheduled() must await ensureSchema before running due tasks");
  assert.ok(callOrder.length >= 3);
});

// ============================================================================
// 2) #5 /api/login IP 失败限流、抑制重复 TG 轰炸、以及 TOTP 同窗口防重放
// ============================================================================
test("#5 POST /api/login enforces per-IP 429 rate limit, caps TG failure alerts at 3, and blocks same-step TOTP replay", async (t) => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx, flush } = createExecCtx();
  const tgMessages = [];

  await withMockFetch(
    async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://api.telegram.org/")) {
        tgMessages.push({ url, body: JSON.parse(init?.body || "{}") });
        return jsonResponse({ ok: true, result: { message_id: tgMessages.length } });
      }
      return jsonResponse({});
    },
    async () => {
      // Admin bootstrap from trusted IP to configure TG notifications
      const adminToken = await loginAndGetToken(env, ctx, "10.0.0.1");
      await apiJson(env, ctx, "/api/sys", {
        method: "PUT",
        headers: { authorization: `Bearer ${adminToken}` },
        body: { key: "notify.tg_bot_token", value: "123456:TEST_BOT_SECRET" },
      });
      await apiJson(env, ctx, "/api/sys", {
        method: "PUT",
        headers: { authorization: `Bearer ${adminToken}` },
        body: { key: "notify.tg_chat_id", value: "998877" },
      });
      tgMessages.length = 0;

      // Attacker IP: 5 consecutive wrong passwords -> 401 each, TG alerts capped at 3
      const attackerIp = "203.0.113.77";
      for (let i = 1; i <= 5; i++) {
        const res = await apiJson(env, ctx, "/api/login", {
          method: "POST",
          headers: { "cf-connecting-ip": attackerIp },
          body: { password: `wrong-pass-${i}` },
        });
        assert.equal(res.status, 401, `attempt ${i} should return 401`);
      }
      assert.equal(tgMessages.length, 3, "TG failure alerts must be capped at 3 per window");

      // 6th & 7th attempts (even with correct password) from attacker IP -> 429 and 0 extra TG alerts
      for (const pwd of ["wrong-pass-6", env.AUTH_PASSWORD]) {
        const blocked = await apiJson(env, ctx, "/api/login", {
          method: "POST",
          headers: { "cf-connecting-ip": attackerIp },
          body: { password: pwd },
        });
        assert.equal(blocked.status, 429);
        assert.match(blocked.data.error, /登录尝试过于频繁/);
      }
      assert.equal(tgMessages.length, 3, "rate-limited 429 requests must not trigger TG alerts");

      // Separate IP is unaffected; successful login clears its prior failure bucket
      const userIp = "198.51.100.42";
      for (let i = 0; i < 2; i++) {
        const fail = await apiJson(env, ctx, "/api/login", {
          method: "POST",
          headers: { "cf-connecting-ip": userIp },
          body: { password: "bad" },
        });
        assert.equal(fail.status, 401);
      }
      const freshToken = await loginAndGetToken(env, ctx, userIp);

      // Enable MFA and verify TOTP same-step replay protection with deterministic clock
      let fakeNow = 1764057615000; // 15s into a 30s TOTP step
      t.mock.method(Date, "now", () => fakeNow);

      const gen = await apiJson(env, ctx, "/api/sys/totp/generate", {
        method: "POST",
        headers: { authorization: `Bearer ${freshToken}` },
        body: { account: "admin", issuer: "OCI Flare" },
      });
      assert.equal(gen.status, 200);
      assert.ok(gen.data.secret);

      await apiJson(env, ctx, "/api/sys", {
        method: "PUT",
        headers: { authorization: `Bearer ${freshToken}` },
        body: { key: "mfa.secret", value: gen.data.secret },
      });
      const enableMfa = await apiJson(env, ctx, "/api/sys/mfa", {
        method: "POST",
        headers: { authorization: `Bearer ${freshToken}` },
        body: { enabled: true },
      });
      assert.equal(enableMfa.status, 200);

      const totpRes = await apiJson(env, ctx, "/api/sys/totp", {
        method: "POST",
        headers: { authorization: `Bearer ${freshToken}` },
      });
      assert.equal(totpRes.status, 200);
      const codeWindow1 = totpRes.data.code;
      assert.match(codeWindow1, /^\d{6}$/);

      // First login with valid TOTP in window 1 -> 200 OK
      const mfaLogin1 = await apiJson(env, ctx, "/api/login", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.88" },
        body: { password: env.AUTH_PASSWORD, code: codeWindow1 },
      });
      assert.equal(mfaLogin1.status, 200);
      assert.ok(mfaLogin1.data.token);

      // Replay exact same TOTP code within the same 30s window -> 401 rejected!
      const replayRes = await apiJson(env, ctx, "/api/login", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.89" },
        body: { password: env.AUTH_PASSWORD, code: codeWindow1 },
      });
      assert.equal(replayRes.status, 401);
      assert.equal(replayRes.data.needCode, true);
      assert.match(replayRes.data.error, /已使用|下一个验证码/);

      // Advance clock by +30s to next TOTP step -> new code succeeds
      fakeNow += 30_000;
      const totpNext = await apiJson(env, ctx, "/api/sys/totp", {
        method: "POST",
        headers: { authorization: `Bearer ${mfaLogin1.data.token}` },
      });
      assert.equal(totpNext.status, 200);

      const mfaLogin2 = await apiJson(env, ctx, "/api/login", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.89" },
        body: { password: env.AUTH_PASSWORD, code: totpNext.data.code },
      });
      assert.equal(mfaLogin2.status, 200);
      assert.ok(mfaLogin2.data.token);
      await flush();
    }
  );
});

// ============================================================================
// 3) #8 DELETE /api/sys/:key 防 MFA 锁死与拦截未授权内部/隐藏键删除
// ============================================================================
test("#8 DELETE /api/sys/:key blocks deleting mfa.secret while MFA is enabled and rejects hidden/internal keys", async () => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };

  // Seed secret + enable MFA
  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "mfa.secret", value: "JBSWY3DPEHPK3PXP" },
  });
  await apiJson(env, ctx, "/api/sys/mfa", {
    method: "POST",
    headers: authHeader,
    body: { enabled: true },
  });

  // Attempting to delete mfa.secret while mfa.enabled === "1" -> 400 anti-lockout
  const blockedDel = await apiJson(env, ctx, "/api/sys/mfa.secret", {
    method: "DELETE",
    headers: authHeader,
  });
  assert.equal(blockedDel.status, 400);
  assert.match(blockedDel.data.error, /先关闭登录二次验证/);
  assert.equal(db.sysCfg.has("mfa.secret"), true);

  // Attempting to delete hidden SYS_DEFS keys or internal auth/state keys -> 400 rejected
  db.sysCfg.set("auth.password_hash", {
    key: "auth.password_hash",
    value: "keep-hash",
    updated_at: "2026-11-25T00:00:00.000Z",
  });
  for (const forbiddenKey of [
    "mfa.enabled",
    "notify.channel_enabled",
    "google.enabled",
    "tg.webhook_secret",
    "auth.password_hash",
    "auth.session_version",
    "mfa.last_step",
    "unknown.custom_key",
  ]) {
    const res = await apiJson(env, ctx, `/api/sys/${encodeURIComponent(forbiddenKey)}`, {
      method: "DELETE",
      headers: authHeader,
    });
    assert.equal(res.status, 400, `key ${forbiddenKey} must be rejected by DELETE /api/sys/:key`);
    assert.match(res.data.error, /不支持删除该配置项/);
  }
  assert.equal(db.sysCfg.get("auth.password_hash")?.value, "keep-hash");
  assert.equal(db.sysCfg.get("mfa.enabled")?.value, "1");

  // After disabling MFA, deleting mfa.secret succeeds cleanly
  const disableMfa = await apiJson(env, ctx, "/api/sys/mfa", {
    method: "POST",
    headers: authHeader,
    body: { enabled: false },
  });
  assert.equal(disableMfa.status, 200);

  const okDel = await apiJson(env, ctx, "/api/sys/mfa.secret", {
    method: "DELETE",
    headers: authHeader,
  });
  assert.equal(okDel.status, 200);
  assert.deepEqual(okDel.data, { ok: true });
  assert.equal(db.sysCfg.has("mfa.secret"), false);
});

// ============================================================================
// 4) #3 & #10 默认关闭第三方广播 + runTaskOnce 先落库 success_count 再隔离通知
// ============================================================================
test("#3 & #10 launch broadcasts are off by default, opt-in works, and runTaskOnce persists success_count before notification errors/timeouts", async () => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };

  // Verify GET /api/sys reports channelEnabled: false by default
  const sysInit = await apiJson(env, ctx, "/api/sys", { headers: authHeader });
  assert.equal(sysInit.status, 200);
  assert.equal(sysInit.data.channelEnabled, false);

  const cfg = await seedOciConfig(env, ctx, token);

  // Configure TG so notifyLaunchSuccess exercises outbound notification path
  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "notify.tg_bot_token", value: "999888:SECRET_BOT_TOK" },
  });
  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "notify.tg_chat_id", value: "10001" },
  });

  const externalCalls = [];
  let launchAttempt = 0;
  let throwOnNotify = false;
  let failSecondLaunchWithLimit = false;
  let observedDbSuccessDuringNotify = null;
  let activeTaskId = "";

  const mockOciAndBroadcastFetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input.url;
    const method = (init?.method || input?.method || "GET").toUpperCase();
    const u = new URL(urlStr);

    if (u.hostname === "backend.oci-helper.de5.net" || u.hostname === "api.telegram.org") {
      externalCalls.push({ url: urlStr, host: u.hostname, pathname: u.pathname, signal: init?.signal });
      if (activeTaskId && observedDbSuccessDuringNotify === null) {
        observedDbSuccessDuringNotify = db.tasks.get(activeTaskId)?.success_count ?? "deleted";
      }
      if (throwOnNotify) {
        const timeoutErr = new Error(
          `Timeout calling https://api.telegram.org/bot999888:SECRET_BOT_TOK/sendMessage`
        );
        timeoutErr.name = "TimeoutError";
        throw timeoutErr;
      }
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    }

    if (u.hostname.endsWith(".oraclecloud.com")) {
      if (u.pathname.endsWith("/images") && method === "GET") {
        return jsonResponse([
          {
            id: "ocid1.image.oc1.ap-singapore-1.ubuntu2204",
            displayName: "Canonical-Ubuntu-22.04",
            lifecycleState: "AVAILABLE",
          },
        ]);
      }
      if (u.pathname.endsWith("/subnets") && method === "GET") {
        return jsonResponse([
          {
            id: "ocid1.subnet.oc1.ap-singapore-1.sub1",
            displayName: "public-subnet",
            cidrBlock: "10.0.0.0/24",
            vcnId: "ocid1.vcn.oc1.ap-singapore-1.vcn1",
            lifecycleState: "AVAILABLE",
            prohibitInternetIngress: false,
          },
        ]);
      }
      if (u.pathname.endsWith("/vcns") && method === "GET") {
        return jsonResponse([
          {
            id: "ocid1.vcn.oc1.ap-singapore-1.vcn1",
            displayName: "main-vcn",
            lifecycleState: "AVAILABLE",
          },
        ]);
      }
      if (u.pathname.endsWith("/instances") && method === "POST") {
        launchAttempt++;
        if (failSecondLaunchWithLimit && launchAttempt === 2) {
          return jsonResponse(
            { code: "LimitExceeded", message: "LimitExceeded: Service limit exceeded" },
            400
          );
        }
        return jsonResponse({
          id: `ocid1.instance.oc1.ap-singapore-1.inst${launchAttempt}`,
          displayName: `instance-${launchAttempt}`,
          lifecycleState: "PROVISIONING",
        });
      }
    }
    return jsonResponse({});
  };

  await withMockFetch(mockOciAndBroadcastFetch, async () => {
    // 4a. Default config: launch 1 instance -> ZERO calls to backend.oci-helper.de5.net; task completed & deleted
    const taskId1 = "task_default_no_broadcast";
    activeTaskId = taskId1;
    db.tasks.set(taskId1, {
      id: taskId1,
      cfg_id: cfg.id,
      type: "launch",
      name: "ARM-1",
      status: "running",
      region: "ap-singapore-1",
      availability_domain: "kIdk:AP-SINGAPORE-1-AD-1",
      compartment_id: cfg.compartmentId,
      shape: "VM.Standard.A1.Flex",
      ocpus: 1,
      memory_gb: 6,
      boot_volume_gb: 50,
      os_name: "Canonical Ubuntu 22.04",
      os_version: "22.04",
      subnet_id: "ocid1.subnet.oc1.ap-singapore-1.sub1",
      ssh_public_key: TEST_SSH_PUBKEY,
      target_count: 1,
      success_count: 0,
      attempt_count: 0,
      interval_sec: 60,
      capacity_check: 1,
      next_run_at: 0,
      locked_until: null,
      created_at: "2026-11-25T00:00:00.000Z",
      updated_at: "2026-11-25T00:00:00.000Z",
    });

    const run1 = await apiJson(env, ctx, `/api/tasks/${taskId1}/run`, {
      method: "POST",
      headers: authHeader,
    });
    assert.equal(run1.status, 200);
    assert.equal(run1.data.ok, true);
    assert.equal(run1.data.launched, 1);
    assert.equal(
      externalCalls.some((c) => c.host === "backend.oci-helper.de5.net"),
      false,
      "must NOT contact backend.oci-helper.de5.net when boot_token and channel_enabled are unset"
    );
    assert.equal(
      observedDbSuccessDuringNotify,
      "deleted",
      "completed target_count=1 task must already be deleted in D1 before notification fires"
    );

    // 4b. Opt-in boot_token + channel_enabled="1", AND notification throws/times out + 2nd round hits LimitExceeded:
    //     success_count=1 from 1st round MUST already be persisted in D1 and preserved!
    await apiJson(env, ctx, "/api/sys", {
      method: "PUT",
      headers: authHeader,
      body: { key: "notify.boot_token", value: "boot-panel-tok-xyz" },
    });
    await apiJson(env, ctx, "/api/sys/notify-channel", {
      method: "POST",
      headers: authHeader,
      body: { enabled: true },
    });

    externalCalls.length = 0;
    launchAttempt = 0;
    throwOnNotify = true;
    failSecondLaunchWithLimit = true;
    observedDbSuccessDuringNotify = null;

    const taskId2 = "task_persist_before_notify_fail";
    activeTaskId = taskId2;
    db.tasks.set(taskId2, {
      id: taskId2,
      cfg_id: cfg.id,
      type: "launch",
      name: "ARM-2",
      status: "running",
      region: "ap-singapore-1",
      availability_domain: "kIdk:AP-SINGAPORE-1-AD-1",
      compartment_id: cfg.compartmentId,
      shape: "VM.Standard.A1.Flex",
      ocpus: 2,
      memory_gb: 12,
      boot_volume_gb: 50,
      os_name: "Canonical Ubuntu 22.04",
      os_version: "22.04",
      subnet_id: "ocid1.subnet.oc1.ap-singapore-1.sub1",
      ssh_public_key: TEST_SSH_PUBKEY,
      target_count: 2,
      success_count: 0,
      attempt_count: 0,
      interval_sec: 60,
      capacity_check: 1,
      next_run_at: 0,
      locked_until: null,
      created_at: "2026-11-25T00:00:00.000Z",
      updated_at: "2026-11-25T00:00:00.000Z",
    });

    const run2 = await apiJson(env, ctx, `/api/tasks/${taskId2}/run`, {
      method: "POST",
      headers: authHeader,
    });
    assert.equal(run2.status, 200);
    assert.equal(run2.data.launched, 1);
    assert.equal(
      observedDbSuccessDuringNotify,
      1,
      "success_count must be persisted in D1 BEFORE outbound notifications execute"
    );

    // Verify both opt-in broadcast endpoints were called with AbortSignal timeouts
    const bootCall = externalCalls.find((c) => c.pathname === "/api/boot");
    const chanCall = externalCalls.find((c) => c.pathname === "/api/notify");
    assert.ok(bootCall, "expected /api/boot call when notify.boot_token is configured");
    assert.ok(bootCall.signal instanceof AbortSignal, "bootBroadcast must pass AbortSignal.timeout");
    assert.ok(chanCall, "expected /api/notify call when notify.channel_enabled === '1'");
    assert.ok(chanCall.signal instanceof AbortSignal, "channelBroadcast must pass AbortSignal.timeout");

    // Verify D1 task row kept success_count === 1 and unlocked locked_until despite notify timeout & round-2 LimitExceeded
    const savedTask2 = db.tasks.get(taskId2);
    assert.ok(savedTask2);
    assert.equal(savedTask2.success_count, 1, "persisted success_count must survive notify throw & round-2 limit failure");
    assert.equal(savedTask2.status, "failed");
    assert.equal(savedTask2.locked_until, null);

    // Also verify sendTelegram redacts bot token on error via /api/sys/notify-test
    const notifyTestRes = await apiJson(env, ctx, "/api/sys/notify-test", {
      method: "POST",
      headers: authHeader,
      body: { text: "ping" },
    });
    assert.equal(notifyTestRes.status, 400);
    assert.match(notifyTestRes.data.error, /\/bot\*\*\*\//);
    assert.equal(notifyTestRes.data.error.includes("SECRET_BOT_TOK"), false);
  });
});

// ============================================================================
// 5) #4 runIpTaskOnce 互斥锁、持续换 IP 保留任务递增计数、以及 8 次未命中保留新 IP
// ============================================================================
test("#4 runIpTaskOnce enforces locked_until mutex, keeps task & increments attempt_count/last_ip, and preserves 8th public IP on CIDR miss", async () => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };
  const cfg = await seedOciConfig(env, ctx, token);

  let currentPublicIp = { id: "pub_initial", ipAddress: "129.150.1.10" };
  let createdCount = 0;
  const deletedPublicIpIds = [];
  let releaseVnicGate = null;

  const mockIpFetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input.url;
    const method = (init?.method || input?.method || "GET").toUpperCase();
    const u = new URL(urlStr);

    if (!u.hostname.endsWith(".oraclecloud.com")) return jsonResponse({});

    if (u.pathname.endsWith("/vnicAttachments") && method === "GET") {
      if (releaseVnicGate) await releaseVnicGate;
      return jsonResponse([
        {
          id: "va_1",
          instanceId: "ocid1.instance.oc1.ap-singapore-1.inst_ip",
          vnicId: "ocid1.vnic.oc1.ap-singapore-1.vnic_ip",
          lifecycleState: "ATTACHED",
        },
      ]);
    }
    if (u.pathname.includes("/vnics/") && method === "GET") {
      return jsonResponse({
        id: "ocid1.vnic.oc1.ap-singapore-1.vnic_ip",
        displayName: "primary-vnic",
        isPrimary: true,
        privateIp: "10.0.0.5",
      });
    }
    if (u.pathname.endsWith("/privateIps") && method === "GET") {
      return jsonResponse([
        { id: "ocid1.privateip.oc1.ap-singapore-1.priv_1", ipAddress: "10.0.0.5", isPrimary: true },
      ]);
    }
    if (u.pathname.endsWith("/publicIps/actions/getByPrivateIpId") && method === "POST") {
      if (!currentPublicIp) {
        return jsonResponse({ code: "NotAuthorizedOrNotFound", message: "No public IP" }, 404);
      }
      return jsonResponse(currentPublicIp);
    }
    if (u.pathname.includes("/publicIps/") && method === "DELETE") {
      const pubId = decodeURIComponent(u.pathname.split("/").pop());
      deletedPublicIpIds.push(pubId);
      if (currentPublicIp?.id === pubId) currentPublicIp = null;
      return new Response("", { status: 204 });
    }
    if (u.pathname.endsWith("/publicIps") && method === "POST") {
      createdCount++;
      currentPublicIp = {
        id: `pub_new_${createdCount}`,
        ipAddress: `140.238.10.${createdCount}`,
      };
      return jsonResponse(currentPublicIp);
    }
    if (u.pathname.includes("/instances/") && method === "GET") {
      return jsonResponse({
        id: "ocid1.instance.oc1.ap-singapore-1.inst_ip",
        displayName: "ip-worker-vm",
        lifecycleState: "RUNNING",
      });
    }
    return jsonResponse({});
  };

  await withMockFetch(mockIpFetch, async () => {
    const ipTaskId = "ipt_mutex_and_keep";
    db.tasks.set(ipTaskId, {
      id: ipTaskId,
      cfg_id: cfg.id,
      type: "ip",
      instance_id: "ocid1.instance.oc1.ap-singapore-1.inst_ip",
      instance_name: "ip-worker-vm",
      region: "ap-singapore-1",
      ip_version: "ipv4",
      cidr_list: null,
      interval_sec: 120,
      status: "running",
      attempt_count: 0,
      last_ip: null,
      last_error: "previous transient error",
      next_run_at: 0,
      locked_until: null,
      created_at: "2026-11-25T00:00:00.000Z",
      updated_at: "2026-11-25T00:00:00.000Z",
    });

    // 5a. Concurrent runIpTaskOnce: first acquires locked_until, second returns "任务正在执行中"
    let unblockFirst;
    releaseVnicGate = new Promise((r) => {
      unblockFirst = r;
    });

    const p1 = apiJson(env, ctx, `/api/ip-tasks/${ipTaskId}/run`, {
      method: "POST",
      headers: authHeader,
    });
    // Allow p1 to acquire D1 lock and suspend on releaseVnicGate
    await new Promise((r) => setTimeout(r, 15));

    const p2 = await apiJson(env, ctx, `/api/ip-tasks/${ipTaskId}/run`, {
      method: "POST",
      headers: authHeader,
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.data.ok, false);
    assert.match(p2.data.message, /正在执行中/);

    releaseVnicGate = null;
    unblockFirst();
    const res1 = await p1;
    assert.equal(res1.status, 200);
    assert.equal(res1.data.ok, true);
    assert.equal(res1.data.ip, "140.238.10.1");

    // 5b. Task is NOT deleted after success; attempt_count incremented, last_ip updated, locked_until cleared
    const afterRun1 = db.tasks.get(ipTaskId);
    assert.ok(afterRun1, "IP task must remain in D1 after successful IP rotation");
    assert.equal(afterRun1.status, "running");
    assert.equal(afterRun1.attempt_count, 1);
    assert.equal(afterRun1.last_ip, "140.238.10.1");
    assert.equal(afterRun1.last_error, null);
    assert.equal(afterRun1.locked_until, null);
    assert.ok(afterRun1.next_run_at > Date.now() + 60_000);

    // Run a second time -> attempt_count becomes 2, last_ip becomes 140.238.10.2, GET /api/ip-tasks exposes changeCount
    const res2 = await apiJson(env, ctx, `/api/ip-tasks/${ipTaskId}/run`, {
      method: "POST",
      headers: authHeader,
    });
    assert.equal(res2.data.ok, true);
    assert.equal(res2.data.ip, "140.238.10.2");
    assert.equal(db.tasks.get(ipTaskId)?.attempt_count, 2);

    const listRes = await apiJson(env, ctx, "/api/ip-tasks", { headers: authHeader });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.items[0]?.changeCount, 2);
    assert.equal(listRes.data.items[0]?.lastIp, "140.238.10.2");

    // 5c. changePublicIp with unmatched target CIDR: retries 8 times, deletes attempts 1..7, KEEPS 8th IP!
    createdCount = 0;
    deletedPublicIpIds.length = 0;
    currentPublicIp = { id: "pub_before_cidr", ipAddress: "129.150.9.9" };

    const missRes = await apiJson(
      env,
      ctx,
      `/api/cfgs/${cfg.id}/instances/ocid1.instance.oc1.ap-singapore-1.inst_ip/change-ip`,
      {
        method: "POST",
        headers: authHeader,
        body: { cidrList: ["152.67.0.0/16"] },
      }
    );
    assert.equal(missRes.status, 400);
    assert.match(missRes.data.error, /重试 8 次仍未命中目标网段/);
    assert.match(missRes.data.error, /140\.238\.10\.8/);

    assert.equal(createdCount, 8, "must attempt 8 ephemeral public IP creations");
    assert.deepEqual(
      deletedPublicIpIds,
      [
        "pub_before_cidr",
        "pub_new_1",
        "pub_new_2",
        "pub_new_3",
        "pub_new_4",
        "pub_new_5",
        "pub_new_6",
        "pub_new_7",
      ],
      "must delete initial + attempts 1..7 ONLY and NEVER delete pub_new_8"
    );
    assert.deepEqual(currentPublicIp, {
      id: "pub_new_8",
      ipAddress: "140.238.10.8",
    });
  });
});

// ============================================================================
// 6) #2 & #11 多区域与子区间参数在前后端全链路透传 + LogHub 批量推送与流量优化
// ============================================================================
function loadFrontendApiClient(customFetch, bearerToken) {
  const src = fs.readFileSync("web-dist/assets/index-DwZEqr4A.js", "utf8");
  const startIdx = src.indexOf("async function q(e,t={}){");
  const routerMarker = ",jl=Ad({";
  const endIdx = src.indexOf(routerMarker, startIdx);
  assert.ok(startIdx !== -1 && endIdx > startIdx, "failed to locate q()..jd block in index-DwZEqr4A.js");
  const snippet = src.slice(startIdx, endIdx);

  const storage = new Map([["oci_token", bearerToken]]);
  const fakeLocalStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const fakeLocation = { pathname: "/cfgs", replace() {} };
  const factory = new Function(
    "fetch",
    "localStorage",
    "location",
    "FormData",
    `const qn="oci_token"; const Td=()=>localStorage.removeItem(qn); ${snippet};\nreturn jd;`
  );
  return factory(customFetch, fakeLocalStorage, fakeLocation, FormData);
}

test("#2 & #11 region and compartment query params propagate end-to-end from frontend jd client through Worker routes to OCI SDK, and LogHub batches HTTP traces", async () => {
  const db = createMemoryD1();
  const logHubRequests = [];
  const realLogHub = new LogHub({});
  const mockLogHubNamespace = {
    idFromName(name) {
      return { name };
    },
    get() {
      return {
        async fetch(input, init) {
          const req =
            input instanceof Request
              ? input
              : new Request(input, init);
          logHubRequests.push({
            url: req.url,
            body: await req.clone().json().catch(() => null),
          });
          return realLogHub.fetch(req);
        },
      };
    },
  };

  const env = createTestEnv(db, { LOG_HUB: mockLogHubNamespace });
  const { ctx } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const cfg = await seedOciConfig(env, ctx, token, {
    region: "ap-singapore-1",
    compartmentId: "ocid1.compartment.oc1..defaultcomp",
  });

  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: { authorization: `Bearer ${token}` },
    body: { key: "notify.tg_bot_token", value: "123:TOK" },
  });
  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: { authorization: `Bearer ${token}` },
    body: { key: "notify.tg_chat_id", value: "10001" },
  });
  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: { authorization: `Bearer ${token}` },
    body: { key: "dns.cf_token", value: "cf-tok-123" },
  });

  const ociCalls = [];
  const tgTexts = [];
  const TARGET_REGION = "ap-tokyo-1";
  const TARGET_COMP = "ocid1.compartment.oc1..subcompartment88";

  await withMockFetch(
    async (input, init) => {
      const urlStr = typeof input === "string" ? input : input.url;
      const method = (init?.method || input?.method || "GET").toUpperCase();
      const u = new URL(urlStr);

      if (u.hostname === "api.telegram.org") {
        const b = JSON.parse(init?.body || "{}");
        tgTexts.push(b.text || "");
        return jsonResponse({ ok: true, result: { message_id: 1 } });
      }
      if (u.hostname === "api.cloudflare.com") {
        if (method === "GET" && u.pathname.endsWith("/dns_records")) {
          return jsonResponse({ success: true, result: [] });
        }
        return jsonResponse({ success: true, result: { id: "rec_1" } });
      }
      if (u.hostname.endsWith(".oraclecloud.com")) {
        const rawBody = init?.body
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text().catch(() => "")
            : "";
        ociCalls.push({
          method,
          host: u.hostname,
          pathname: u.pathname,
          searchParams: Object.fromEntries(u.searchParams.entries()),
          body: rawBody ? JSON.parse(rawBody) : null,
        });

        if (u.pathname.endsWith("/vnicAttachments")) {
          return jsonResponse([{ id: "va1", instanceId: "inst1", vnicId: "vnic1", lifecycleState: "ATTACHED" }]);
        }
        if (u.pathname.includes("/vnics/")) {
          return jsonResponse({
            id: "vnic1",
            displayName: "vnic-tokyo",
            publicIp: "138.2.10.20",
            privateIp: "10.0.0.8",
            isPrimary: true,
            ipv6Addresses: ["2603:c020:1::2"],
          });
        }
        if (u.pathname.endsWith("/privateIps")) {
          return jsonResponse([{ id: "priv1", ipAddress: "10.0.0.8", isPrimary: true }]);
        }
        if (u.pathname.endsWith("/publicIps/actions/getByPrivateIpId")) {
          return jsonResponse({ code: "NotAuthorizedOrNotFound", message: "none" }, 404);
        }
        if (u.pathname.endsWith("/publicIps") && method === "POST") {
          return jsonResponse({ id: "pub_tokyo", ipAddress: "138.2.99.88" });
        }
        if ((u.pathname.endsWith("/ipv6s") || u.pathname.endsWith("/ipv6")) && method === "GET") {
          return jsonResponse([]);
        }
        if ((u.pathname.endsWith("/ipv6s") || u.pathname.endsWith("/ipv6")) && method === "POST") {
          return jsonResponse({ id: "ipv6_1", ipAddress: "2603:c020:1::99" });
        }
        if (u.pathname.includes("/instances/") && method === "GET") {
          return jsonResponse({
            id: "inst1",
            displayName: "tokyo-vm",
            shape: "VM.Standard.A1.Flex",
            lifecycleState: "STOPPED",
            availabilityDomain: "AD-1",
            shapeConfig: { ocpus: 1, memoryInGBs: 6 },
          });
        }
        if (u.pathname.endsWith("/instances") && method === "GET") {
          return jsonResponse([
            { id: "inst1", displayName: "tokyo-vm", lifecycleState: "RUNNING" },
          ]);
        }
        if (u.pathname.endsWith("/bootVolumeAttachments")) {
          return jsonResponse([]);
        }
        if (u.pathname.includes("/securityLists/") && method === "GET") {
          return jsonResponse({
            id: "sl1",
            displayName: "tokyo-sl",
            vcnId: "vcn1",
            ingressSecurityRules: [
              {
                protocol: "6",
                source: "0.0.0.0/0",
                tcpOptions: { destinationPortRange: { min: 22, max: 22 } },
              },
            ],
            egressSecurityRules: [],
          });
        }
        if (u.pathname.includes("/securityLists/") && method === "PUT") {
          return jsonResponse({ id: "sl1", ingressSecurityRules: [], egressSecurityRules: [] });
        }
        if (u.pathname.includes("/summarizeMetricsData") && method === "POST") {
          return jsonResponse([
            {
              aggregatedDatapoints: [
                { timestamp: "2026-11-25T01:00:00.000Z", value: 1024 },
              ],
            },
          ]);
        }
        return jsonResponse({ id: "ok" });
      }
      return jsonResponse({});
    },
    async () => {
      const seenFrontendUrls = [];
      const jd = loadFrontendApiClient(async (relUrl, init) => {
        seenFrontendUrls.push({ url: relUrl, method: init?.method || "GET" });
        return worker.fetch(new Request(`https://panel.example.com${relUrl}`, init), env, ctx);
      }, token);

      const assertLastOciScope = (label, { expectCompInQuery = false, expectCompInBody = false } = {}) => {
        assert.ok(ociCalls.length > 0, `${label}: expected OCI SDK HTTP call`);
        for (const call of ociCalls) {
          assert.ok(
            call.host.includes(TARGET_REGION),
            `${label}: expected OCI host to target ${TARGET_REGION}, got ${call.host}`
          );
        }
        if (expectCompInQuery) {
          assert.ok(
            ociCalls.some((c) => c.searchParams.compartmentId === TARGET_COMP),
            `${label}: expected compartmentId=${TARGET_COMP} in OCI query`
          );
        }
        if (expectCompInBody) {
          assert.ok(
            ociCalls.some((c) => c.body?.compartmentId === TARGET_COMP),
            `${label}: expected compartmentId=${TARGET_COMP} in OCI request body`
          );
        }
      };

      // 6a. Instance operations via real jd client -> real Worker routes -> OCI SDK
      ociCalls.length = 0;
      logHubRequests.length = 0;
      await jd.instanceDetail(cfg.id, "inst1", TARGET_REGION, TARGET_COMP);
      assertLastOciScope("instanceDetail", { expectCompInQuery: true });
      // Verify #11: multiple OCI calls inside instanceDetail produce exactly ONE /publish-batch request to LogHub
      assert.ok(ociCalls.length >= 2, "instanceDetail makes multiple OCI subrequests");
      assert.equal(logHubRequests.length, 1, "traceFor must flush all OCI logs in 1 /publish-batch call");
      assert.ok(logHubRequests[0].url.endsWith("/publish-batch"));
      assert.equal(logHubRequests[0].body.entries.length, ociCalls.length);
      assert.equal(realLogHub.buffer.length, ociCalls.length);

      ociCalls.length = 0;
      await jd.instanceAction(cfg.id, "inst1", "STOP", TARGET_REGION, TARGET_COMP);
      assertLastOciScope("instanceAction");

      ociCalls.length = 0;
      await jd.terminateInstance(cfg.id, "inst1", true, TARGET_REGION, TARGET_COMP);
      assertLastOciScope("terminateInstance");
      assert.equal(ociCalls[0].searchParams.preserveBootVolume, "true");

      ociCalls.length = 0;
      tgTexts.length = 0;
      await jd.changeIp(cfg.id, "inst1", [], undefined, TARGET_REGION, TARGET_COMP);
      assertLastOciScope("changeIp", { expectCompInQuery: true, expectCompInBody: true });
      assert.match(tgTexts[0] || "", /ap-tokyo-1/, "change-ip notification must report overridden region");

      ociCalls.length = 0;
      await jd.changeIpv6(cfg.id, "inst1", undefined, TARGET_REGION, TARGET_COMP);
      assertLastOciScope("changeIpv6", { expectCompInQuery: true });

      ociCalls.length = 0;
      await jd.toggleIpv6(cfg.id, "inst1", true, TARGET_REGION, TARGET_COMP);
      assertLastOciScope("toggleIpv6", { expectCompInQuery: true });

      ociCalls.length = 0;
      await jd.updateSpec(cfg.id, "inst1", { ocpus: 2, memoryGb: 12 }, TARGET_REGION, TARGET_COMP);
      assertLastOciScope("updateSpec");

      ociCalls.length = 0;
      await jd.syncDns(
        cfg.id,
        "inst1",
        { record: "vm.example.com", zoneId: "zone_1", proxied: false },
        TARGET_REGION,
        TARGET_COMP
      );
      assertLastOciScope("syncDns", { expectCompInQuery: true });

      // Direct check on GET /api/cfgs/:id/instance-ips/:iid
      ociCalls.length = 0;
      const ipsRes = await apiJson(
        env,
        ctx,
        `/api/cfgs/${cfg.id}/instance-ips/inst1?region=${TARGET_REGION}&compartment=${TARGET_COMP}`,
        { headers: { authorization: `Bearer ${token}` } }
      );
      assert.equal(ipsRes.status, 200);
      assertLastOciScope("instance-ips", { expectCompInQuery: true });

      // 6b. Boot volume routes
      ociCalls.length = 0;
      await jd.updateBootVolume(cfg.id, "bv1", { sizeInGBs: 60, vpusPerGB: 20 }, TARGET_REGION, TARGET_COMP);
      assertLastOciScope("updateBootVolume");

      ociCalls.length = 0;
      await jd.deleteBootVolume(cfg.id, "bv1", TARGET_REGION, TARGET_COMP);
      assertLastOciScope("deleteBootVolume");

      // 6c. Network & security list routes
      ociCalls.length = 0;
      await jd.securityList(cfg.id, "sl1", TARGET_REGION, TARGET_COMP);
      assertLastOciScope("securityList");

      ociCalls.length = 0;
      await jd.addSecurityRule(
        cfg.id,
        "sl1",
        { direction: "ingress", protocol: "6", portMin: 443, portMax: 443, source: "0.0.0.0/0" },
        TARGET_REGION,
        TARGET_COMP
      );
      assertLastOciScope("addSecurityRule");

      ociCalls.length = 0;
      const { item: slItem } = await jd.securityList(cfg.id, "sl1", TARGET_REGION, TARGET_COMP);
      ociCalls.length = 0;
      await jd.removeSecurityRule(cfg.id, "sl1", "ingress", 0, TARGET_REGION, TARGET_COMP, slItem.ingress[0].key);
      assertLastOciScope("removeSecurityRule");

      ociCalls.length = 0;
      await jd.deleteSubnet(cfg.id, "sub1", TARGET_REGION, TARGET_COMP);
      assertLastOciScope("deleteSubnet");

      ociCalls.length = 0;
      await jd.deleteVcn(cfg.id, "vcn1", TARGET_REGION, TARGET_COMP);
      assertLastOciScope("deleteVcn");

      // 6d. Traffic routes (compartment query + body.region) & #11 no redundant bootVolume calls
      ociCalls.length = 0;
      await jd.trafficData(
        cfg.id,
        {
          region: TARGET_REGION,
          vnicId: "vnic1",
          interval: "60m",
          start: "2026-11-25T00:00:00.000Z",
          end: "2026-11-25T02:00:00.000Z",
        },
        TARGET_COMP
      );
      assertLastOciScope("trafficData", { expectCompInQuery: true });

      ociCalls.length = 0;
      const summary = await jd.trafficSummary(
        cfg.id,
        { region: TARGET_REGION, year: 2026, month: 11 },
        TARGET_COMP
      );
      assert.equal(summary.instanceCount, 1);
      assertLastOciScope("trafficSummary", { expectCompInQuery: true });
      assert.equal(
        ociCalls.some((c) => c.pathname.includes("bootVolume")),
        false,
        "getMonthlyTraffic must not call listBootVolumes / listInstances wrapper"
      );

      // 17 个方法各一次，外加为了拿规则指纹多调的一次 securityList
      assert.equal(seenFrontendUrls.length, 18, "all 17 updated jd methods were exercised");
      for (const item of seenFrontendUrls) {
        assert.match(item.url, /compartment=ocid1\.compartment\.oc1\.\.subcompartment88/);
      }
    }
  );
});

// ============================================================================
// 7) #9 安全规则添加 ICMP type=8, code=0 保留 0 值，且不同 type/code 正常共存
// ============================================================================
test("#9 security list rules preserve ICMP 0 values (type=8/code=0, type=0/code=0) and deduplicate by type:code", async () => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };
  const cfg = await seedOciConfig(env, ctx, token);

  let storedIngressRules = [];

  await withMockFetch(
    async (input, init) => {
      const urlStr = typeof input === "string" ? input : input.url;
      const method = (init?.method || input?.method || "GET").toUpperCase();
      const u = new URL(urlStr);

      if (u.hostname.endsWith(".oraclecloud.com") && u.pathname.includes("/securityLists/")) {
        if (method === "GET") {
          return jsonResponse({
            id: "sl_icmp",
            displayName: "icmp-sl",
            vcnId: "vcn_1",
            ingressSecurityRules: storedIngressRules,
            egressSecurityRules: [],
          });
        }
        if (method === "PUT") {
          const raw = init?.body
            ? String(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "{}";
          const parsed = JSON.parse(raw);
          storedIngressRules = parsed.ingressSecurityRules ?? [];
          return jsonResponse({
            id: "sl_icmp",
            displayName: "icmp-sl",
            vcnId: "vcn_1",
            ingressSecurityRules: storedIngressRules,
            egressSecurityRules: parsed.egressSecurityRules ?? [],
          });
        }
      }
      return jsonResponse({});
    },
    async () => {
      // 7a. Add ICMP Echo Request (type=8, code=0) -> code MUST remain 0 (not fallback to 4!)
      const addEchoReq = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/security-lists/sl_icmp/rules`, {
        method: "POST",
        headers: authHeader,
        body: {
          direction: "ingress",
          protocol: "1",
          icmpType: 8,
          icmpCode: 0,
          source: "0.0.0.0/0",
          description: "ping request",
        },
      });
      assert.equal(addEchoReq.status, 200);
      assert.deepEqual(addEchoReq.data, { added: true });
      assert.equal(storedIngressRules.length, 1);
      assert.deepEqual(storedIngressRules[0].icmpOptions, { type: 8, code: 0 });

      // 7b. Adding duplicate ICMP (type=8, code=0) on same CIDR -> { added: false }
      const dupEchoReq = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/security-lists/sl_icmp/rules`, {
        method: "POST",
        headers: authHeader,
        body: {
          direction: "ingress",
          protocol: "1",
          icmpType: 8,
          icmpCode: 0,
          source: "0.0.0.0/0",
        },
      });
      assert.equal(dupEchoReq.status, 200);
      assert.deepEqual(dupEchoReq.data, { added: false });
      assert.equal(storedIngressRules.length, 1);

      // 7c. Add Path MTU Discovery (type=3, code=4) AND Echo Reply (type="0", code="0") on same source CIDR -> both coexist!
      const addPmtu = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/security-lists/sl_icmp/rules`, {
        method: "POST",
        headers: authHeader,
        body: {
          direction: "ingress",
          protocol: "1",
          icmpType: 3,
          icmpCode: 4,
          source: "0.0.0.0/0",
          description: "pmtu",
        },
      });
      assert.equal(addPmtu.status, 200);
      assert.deepEqual(addPmtu.data, { added: true });

      const addEchoReply = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/security-lists/sl_icmp/rules`, {
        method: "POST",
        headers: authHeader,
        body: {
          direction: "ingress",
          protocol: "1",
          icmpType: "0",
          icmpCode: "0",
          source: "0.0.0.0/0",
          description: "echo reply",
        },
      });
      assert.equal(addEchoReply.status, 200);
      assert.deepEqual(addEchoReply.data, { added: true });
      assert.equal(storedIngressRules.length, 3);
      assert.deepEqual(
        storedIngressRules.map((r) => r.icmpOptions),
        [
          { type: 8, code: 0 },
          { type: 3, code: 4 },
          { type: 0, code: 0 },
        ]
      );

      // Verify GET detail renders 8/0, 3/4, 0/0 accurately
      const detail = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/security-lists/sl_icmp`, {
        headers: authHeader,
      });
      assert.equal(detail.status, 200);
      assert.deepEqual(
        detail.data.item.ingress.map((r) => r.icmp),
        ["8/0", "3/4", "0/0"]
      );
    }
  );
});

// ============================================================================
// 8) #7 TaskFormDialog 支持 hasRootPassword 留空保存与切换登录方式清空旧字段（前后端联调）
// ============================================================================
function createTaskFormDialogHarness(apiOverrides = {}) {
  let code = fs.readFileSync(
    "web-dist/assets/TaskFormDialog.vue_vue_type_script_setup_true_lang-BfUx9eob.js",
    "utf8"
  );
  // Strip static ESM imports/exports and evaluate real TaskFormDialog component definition with minimal Vue runtime shims
  code = code.replace(/import\s*(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)?\s*(?:from\s*)?"[^"]+";/g, "");
  code = code.replace(/export\{[^}]+\};?\s*$/, "");

  const watchers = [];
  const toasts = [];
  const vueShims = {
    pe: (icon) => icon,
    ve: (comp) => comp,
    L: (source, cb) => {
      watchers.push({ source, cb });
    },
    T: (type, props, children) => ({ type, props: props || {}, children }),
    u: (fn) => fn,
    V: (arg) => {
      if (typeof arg === "function") {
        return {
          get value() {
            return arg();
          },
        };
      }
      return {
        get value() {
          return arg.get();
        },
        set value(v) {
          arg.set(v);
        },
      };
    },
    b: (init) => ({ value: init }),
    d: () => {},
    s: (type, props, children) => ({ type, props: props || {}, children }),
    r: (type, props, children) => ({ type, props: props || {}, children }),
    f: (vnode, dirs) => ({ ...vnode, dirs }),
    I: "vModelText",
    c: (type, props, children) => ({ type, props: props || {}, children }),
    m: (v) => String(v ?? ""),
    D: () => null,
    k: (list, fn) => (Array.isArray(list) ? list.map(fn) : []),
    x: "Fragment",
    N: "vModelSelect",
    M: (v) => (v && typeof v === "object" && "value" in v ? v.value : v),
    w: (txt) => ({ type: "text", children: txt }),
    fe: (cls) => (Array.isArray(cls) ? cls.filter(Boolean).join(" ") : String(cls || "")),
    be: (fn) => fn,
    ge: (obj) => obj,
    p: (msg, tone) => toasts.push({ msg, tone }),
    ye: async () => true,
    he: "UploadIcon",
    we: (txt) => String(txt ?? "").trim(),
    X: (k) => /^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp\d{3})\s+[A-Za-z0-9+/=]{32,}/.test(String(k ?? "").trim()),
    Ie: async () => ({ publicKey: TEST_SSH_PUBKEY, privateKey: "PRIVATE" }),
    C: "UiButton",
    ke: "UiDialog",
    v: "UiField",
    xe: "NetworkIcon",
    Y: "KeyIcon",
  };

  const h = {
    meta: async () => ({ arches: [{ value: "ARM", label: "ARM", shape: "VM.Standard.A1.Flex" }], systems: [] }),
    cfgRegions: async () => ({ items: ["ap-singapore-1"] }),
    compartments: async () => ({ items: [{ id: "comp_1", path: "root" }], defaultId: "comp_1" }),
    launchOptions: async () => ({ availabilityDomains: ["AD-1"], subnets: [{ id: "sub_1", name: "sub", vcnName: "vcn", cidr: "10.0.0.0/24" }] }),
    shapes: async () => ({ items: [] }),
    randomPassword: async () => ({ password: "Rand#123456" }),
    createNetwork: async () => ({ subnetId: "sub_1", created: [], reused: [] }),
    createTask: async () => ({ id: "task_new" }),
    updateTask: async () => ({ ok: true }),
    ...apiOverrides,
  };

  const argNames = [...Object.keys(vueShims), "h"];
  const argValues = [...Object.values(vueShims), h];
  const comp = new Function(...argNames, `${code};\nreturn ua;`)(...argValues);

  function collectVNodes(node, out = []) {
    if (!node) return out;
    if (Array.isArray(node)) {
      for (const child of node) collectVNodes(child, out);
      return out;
    }
    if (typeof node === "object") {
      out.push(node);
      if (node.children) {
        if (typeof node.children === "object" && !Array.isArray(node.children)) {
          for (const slotFn of Object.values(node.children)) {
            if (typeof slotFn === "function") collectVNodes(slotFn(), out);
          }
        } else {
          collectVNodes(node.children, out);
        }
      }
    }
    return out;
  }

  return { comp, watchers, toasts, collectVNodes };
}

test("#7 TaskFormDialog allows empty password save when hasRootPassword=true and clears stale login credential on mode switch", async () => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx, flush } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };
  const cfg = await seedOciConfig(env, ctx, token);

  await withMockFetch(
    async () => jsonResponse({}),
    async () => {
      // Create a real launch task in Worker D1 with initial rootPassword
      const createRes = await apiJson(env, ctx, "/api/tasks", {
        method: "POST",
        headers: authHeader,
        body: {
          cfgId: cfg.id,
          name: "ARM-Prod",
          region: "ap-singapore-1",
          shape: "ARM",
          ocpus: 1,
          memoryGb: 6,
          bootVolumeGb: 50,
          osName: "Canonical Ubuntu 22.04",
          targetCount: 2,
          intervalSec: 60,
          rootPassword: "InitialPassword#1",
        },
      });
      assert.equal(createRes.status, 200);
      await flush();

      const taskId = createRes.data.id;
      const initialEncryptedPwd = db.tasks.get(taskId)?.root_password;
      assert.ok(initialEncryptedPwd?.startsWith("v2."), "initial root_password must be encrypted in D1");

      // Fetch public task object from GET /api/tasks (hasRootPassword: true, rootPassword: "")
      const list1 = await apiJson(env, ctx, "/api/tasks", { headers: authHeader });
      const fetchedTask1 = list1.data.items.find((x) => x.id === taskId);
      assert.equal(fetchedTask1.hasRootPassword, true);
      assert.equal(fetchedTask1.rootPassword, "");
      assert.equal(fetchedTask1.sshPublicKey, "");

      const updatePayloads = [];
      const createPayloads = [];
      const harness = createTaskFormDialogHarness({
        async updateTask(id, payload) {
          updatePayloads.push({ id, payload });
          const r = await apiJson(env, ctx, `/api/tasks/${id}`, {
            method: "PATCH",
            headers: authHeader,
            body: payload,
          });
          if (r.status >= 400) throw new Error(r.data.error);
          return r.data;
        },
        async createTask(payload) {
          createPayloads.push(payload);
          return { id: "new_1" };
        },
      });

      const props = {
        cfgId: cfg.id,
        cfg,
        modelValue: false,
        task: fetchedTask1,
        defaultRegion: "ap-singapore-1",
        defaultCompartment: cfg.compartmentId,
      };
      const emitted = [];
      const render = harness.comp.setup(props, {
        emit: (ev, val) => {
          emitted.push([ev, val]);
          if (ev === "update:modelValue") props.modelValue = val;
        },
      });

      // Open dialog for task with hasRootPassword: true -> trigger modelValue watcher
      props.modelValue = true;
      const openWatcher = harness.watchers[2];
      await openWatcher.cb(true);

      // Render VNode tree and verify placeholder === "已设置，留空保持不变"
      let vnodes = harness.collectVNodes(render({}, []));
      const pwdInput = vnodes.find(
        (n) => n.type === "input" && n.props?.placeholder?.includes("留空保持不变")
      );
      assert.ok(pwdInput, "password input must render placeholder '已设置，留空保持不变' when hasRootPassword=true");
      assert.equal(pwdInput.props.placeholder, "已设置，留空保持不变");

      // 8a. Submit with empty password field -> succeeds, sends rootPassword: undefined & sshPublicKey: "", preserves D1 password!
      const formVnode = vnodes.find((n) => n.type === "form");
      await formVnode.props.onSubmit();

      assert.equal(updatePayloads.length, 1);
      assert.equal(updatePayloads[0].payload.rootPassword, undefined);
      assert.equal(updatePayloads[0].payload.sshPublicKey, "");
      assert.equal(
        db.tasks.get(taskId)?.root_password,
        initialEncryptedPwd,
        "leaving password blank must preserve existing encrypted root_password in D1"
      );

      // 8b. Switch loginMode to "key", set SSH public key, submit -> sends rootPassword: "" to clear old password in D1!
      props.modelValue = true;
      await openWatcher.cb(true);
      vnodes = harness.collectVNodes(render({}, []));
      const sshModeBtn = vnodes.find(
        (n) => n.type === "button" && n.children === "SSH 密钥"
      );
      assert.ok(sshModeBtn);
      sshModeBtn.props.onClick();

      vnodes = harness.collectVNodes(render({}, []));
      const sshTextarea = vnodes.find((n) => n.type === "textarea");
      assert.ok(sshTextarea);
      sshTextarea.props["onUpdate:modelValue"](TEST_SSH_PUBKEY);

      await vnodes.find((n) => n.type === "form").props.onSubmit();
      assert.equal(updatePayloads.length, 2);
      assert.equal(updatePayloads[1].payload.rootPassword, "", "switching to SSH key must send rootPassword: ''");
      assert.equal(updatePayloads[1].payload.sshPublicKey, TEST_SSH_PUBKEY);
      assert.equal(db.tasks.get(taskId)?.root_password, null, "D1 root_password must be cleared");
      assert.equal(db.tasks.get(taskId)?.ssh_public_key, TEST_SSH_PUBKEY);

      // 8c. Switch back from SSH key task (hasRootPassword: false) to "password":
      //     first verify empty password is REJECTED when hasRootPassword is false, then fill new password -> clears ssh_public_key!
      const list2 = await apiJson(env, ctx, "/api/tasks", { headers: authHeader });
      props.task = list2.data.items.find((x) => x.id === taskId);
      assert.equal(props.task.hasRootPassword, false);
      assert.equal(props.task.sshPublicKey, TEST_SSH_PUBKEY);

      props.modelValue = true;
      await openWatcher.cb(true);
      vnodes = harness.collectVNodes(render({}, []));
      const pwdModeBtn = vnodes.find(
        (n) => n.type === "button" && n.children === "root 密码"
      );
      pwdModeBtn.props.onClick();

      vnodes = harness.collectVNodes(render({}, []));
      const emptyPwdInput = vnodes.find(
        (n) => n.type === "input" && n.props?.placeholder === "请输入 root 密码"
      );
      assert.ok(emptyPwdInput, "when hasRootPassword=false, placeholder must be '请输入 root 密码'");

      harness.toasts.length = 0;
      await vnodes.find((n) => n.type === "form").props.onSubmit();
      assert.equal(updatePayloads.length, 2, "must not submit empty password when hasRootPassword=false");
      assert.match(harness.toasts[0]?.msg || "", /请填写 root 密码/);

      // Fill valid new password and submit -> sends sshPublicKey: "" and clears old SSH key in D1!
      emptyPwdInput.props["onUpdate:modelValue"]("NewRootPass#2026");
      await vnodes.find((n) => n.type === "form").props.onSubmit();
      assert.equal(updatePayloads.length, 3);
      assert.equal(updatePayloads[2].payload.rootPassword, "NewRootPass#2026");
      assert.equal(updatePayloads[2].payload.sshPublicKey, "", "switching to password must send sshPublicKey: ''");
      assert.equal(db.tasks.get(taskId)?.ssh_public_key, null, "D1 ssh_public_key must be cleared");
      assert.ok(db.tasks.get(taskId)?.root_password?.startsWith("v2."));

      // Also verify /api/tasks rejects non-finite numeric params (#17/validation)
      const nanRes = await apiJson(env, ctx, `/api/tasks/${taskId}`, {
        method: "PATCH",
        headers: authHeader,
        body: { ocpus: "not-a-number" },
      });
      assert.equal(nanRes.status, 400);
      assert.match(nanRes.data.error, /数值参数格式不正确/);
    }
  );
});

// ============================================================================
// 9) #15 Google JWKS kid 未命中自动刷新、#18 SettingsView 401 登出跳转、#19 配额缓存淘汰
// ============================================================================
test("#15 Google OAuth refreshes JWKS on kid miss, #18 SettingsView tgWebhookReq handles 401 logout, and #19 queryLimits bounds cache to 50", async () => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };

  // --- #15 Google JWKS kid miss refresh ---
  await apiJson(env, ctx, "/api/sys/google", {
    method: "PUT",
    headers: authHeader,
    body: {
      enabled: true,
      clientId: "test-client-id.apps.googleusercontent.com",
      allowedEmails: "ops@example.com",
    },
  });

  const keyPair1 = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );
  const keyPair2 = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );
  const jwk1 = { ...(await crypto.subtle.exportKey("jwk", keyPair1.publicKey)), kid: "kid-initial-1" };
  const jwk2 = { ...(await crypto.subtle.exportKey("jwk", keyPair2.publicKey)), kid: "kid-rotated-2" };

  const b64url = (input) =>
    Buffer.from(input)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

  async function signGoogleJwt(privateKey, kid, email, subSuffix) {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
    const payload = b64url(
      JSON.stringify({
        iss: "https://accounts.google.com",
        aud: "test-client-id.apps.googleusercontent.com",
        email,
        email_verified: true,
        sub: `sub_${subSuffix}`,
        iat: nowSec - 5,
        exp: nowSec + 300,
      })
    );
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      privateKey,
      new TextEncoder().encode(`${header}.${payload}`)
    );
    return `${header}.${payload}.${b64url(Buffer.from(sig))}`;
  }

  let certsFetchCalls = 0;
  let currentJwks = [jwk1];

  await withMockFetch(
    async (input) => {
      const urlStr = typeof input === "string" ? input : input.url;
      if (urlStr === "https://www.googleapis.com/oauth2/v3/certs") {
        certsFetchCalls++;
        return jsonResponse({ keys: currentJwks });
      }
      return jsonResponse({});
    },
    async () => {
      // Prime JWKS cache with kid-initial-1
      const jwt1 = await signGoogleJwt(keyPair1.privateKey, "kid-initial-1", "ops@example.com", "1");
      const gRes1 = await apiJson(env, ctx, "/api/google/login", {
        method: "POST",
        body: { credential: jwt1 },
      });
      assert.equal(gRes1.status, 200);
      assert.ok(gRes1.data.token);
      const callsAfterFirst = certsFetchCalls;
      assert.ok(callsAfterFirst >= 1);

      // Rotate Google's upstream JWKS to kid-rotated-2 while cachedKeys still holds kid-initial-1
      currentJwks = [jwk2];
      const jwt2 = await signGoogleJwt(keyPair2.privateKey, "kid-rotated-2", "ops@example.com", "2");
      const gRes2 = await apiJson(env, ctx, "/api/google/login", {
        method: "POST",
        body: { credential: jwt2 },
      });
      assert.equal(gRes2.status, 200, "rotated kid must trigger force-refresh of Google JWKS and succeed");
      assert.ok(gRes2.data.token);
      assert.equal(certsFetchCalls, callsAfterFirst + 1);
    }
  );

  // --- #18 SettingsView tgWebhookReq 401 clears token & redirects ---
  const settingsSrc = fs.readFileSync("web-dist/assets/SettingsView-w1Y9UJLA.js", "utf8");
  assert.match(settingsSrc, /disabled:!S\.hasValue\|\|\(S\.key==="mfa\.secret"&&t\.value\)/);
  assert.doesNotMatch(settingsSrc, /\/google-callback/);

  const fnStart = settingsSrc.indexOf("async function tgWebhookReq(");
  const fnEnd = settingsSrc.indexOf("async function N()", fnStart);
  assert.ok(fnStart !== -1 && fnEnd > fnStart);
  const tgWebhookReqCode = settingsSrc.slice(fnStart, fnEnd);

  let cleared = 0;
  let replacedTo = "";
  const runTgWebhookReq = new Function(
    "_gt",
    "_ct",
    "fetch",
    "location",
    `${tgWebhookReqCode}\nreturn tgWebhookReq;`
  )(
    () => "expired-tok",
    () => {
      cleared++;
    },
    async () => jsonResponse({ error: "未登录或登录已过期" }, 401),
    {
      pathname: "/settings",
      replace(url) {
        replacedTo = url;
      },
    }
  );

  await assert.rejects(() => runTgWebhookReq("GET"), /未登录或登录已过期/);
  assert.equal(cleared, 1, "tgWebhookReq must invoke clearToken() on 401");
  assert.equal(replacedTo, "/login?expired=1", "tgWebhookReq must redirect to /login?expired=1 on 401");

  // --- #19 queryLimits cache bounded to 50 entries ---
  const freshToken = await loginAndGetToken(env, ctx);
  const cfg = await seedOciConfig(env, ctx, freshToken);
  let limitDefFetches = 0;

  await withMockFetch(
    async (input) => {
      const urlStr = typeof input === "string" ? input : input.url;
      const u = new URL(urlStr);
      if (u.pathname.endsWith("/services")) {
        return jsonResponse([{ name: "compute", description: "Compute" }]);
      }
      if (u.pathname.endsWith("/limitDefinitions")) {
        limitDefFetches++;
        return jsonResponse([]);
      }
      if (u.pathname.endsWith("/limitValues")) {
        return jsonResponse([]);
      }
      return jsonResponse({});
    },
    async () => {
      for (let i = 0; i < 52; i++) {
        const r = await apiJson(
          env,
          ctx,
          `/api/cfgs/${cfg.id}/limits?service=svc_${i}`,
          { headers: { authorization: `Bearer ${freshToken}` } }
        );
        assert.equal(r.status, 200);
      }
      assert.equal(limitDefFetches, 52);

      // svc_51 is still in the 50-item cache -> 0 new limitDefinitions fetches
      await apiJson(env, ctx, `/api/cfgs/${cfg.id}/limits?service=svc_51`, {
        headers: { authorization: `Bearer ${freshToken}` },
      });
      assert.equal(limitDefFetches, 52, "recent cache entry svc_51 must hit cache");

      // svc_0 was evicted when cache exceeded 50 -> triggers refetch
      await apiJson(env, ctx, `/api/cfgs/${cfg.id}/limits?service=svc_0`, {
        headers: { authorization: `Bearer ${freshToken}` },
      });
      assert.equal(limitDefFetches, 53, "oldest cache entry svc_0 must have been evicted at 50-item cap");
    }
  );
});

// ============================================================================
// 10) 全仓审计回归 A：Google 登录限流/静音/原子防重放、TOTP 并发防重放与 /api/logout 吊销
// ============================================================================
test("audit A: /api/google/login rate-limits, stays silent when disabled, blocks concurrent replay; TOTP atomic replay & /api/logout revoke", async (t) => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };

  // Seed TG bot so any unintended alert would be captured
  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "notify.tg_bot_token", value: "123456:TEST_BOT_TOKEN" },
  });
  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "notify.tg_chat_id", value: "998877" },
  });

  const tgAlerts = [];
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)), kid: "audit-kid-1" };
  const b64url = (input) =>
    Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  async function signJwt(email) {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "audit-kid-1" }));
    const payload = b64url(
      JSON.stringify({
        iss: "https://accounts.google.com",
        aud: "audit-client.apps.googleusercontent.com",
        email,
        email_verified: true,
        sub: `sub_${email}`,
        iat: nowSec - 5,
        exp: nowSec + 300,
      })
    );
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, new TextEncoder().encode(`${header}.${payload}`));
    return `${header}.${payload}.${b64url(Buffer.from(sig))}`;
  }

  await withMockFetch(
    async (input, init) => {
      const urlStr = typeof input === "string" ? input : input.url;
      if (urlStr.includes("api.telegram.org/")) {
        tgAlerts.push(JSON.parse(init?.body || "{}").text || "");
        return jsonResponse({ ok: true, result: { message_id: tgAlerts.length } });
      }
      if (urlStr === "https://www.googleapis.com/oauth2/v3/certs") {
        return jsonResponse({ keys: [jwk] });
      }
      return jsonResponse({});
    },
    async () => {
      // 1) Disabled Google login must NOT emit TG alerts
      for (let i = 0; i < 4; i++) {
        const res = await apiJson(env, ctx, "/api/google/login", {
          method: "POST",
          headers: { "cf-connecting-ip": "198.51.100.11" },
          body: { credential: "fake.token.val" },
        });
        assert.equal(res.status, 400);
      }
      assert.equal(tgAlerts.length, 0, "disabled /api/google/login must not spam Telegram");

      // 2) Enable Google login: cap TG failure alerts at 3 & enforce 429 on 6th attempt
      await apiJson(env, ctx, "/api/sys/google", {
        method: "PUT",
        headers: authHeader,
        body: {
          enabled: true,
          clientId: "audit-client.apps.googleusercontent.com",
          allowedEmails: "owner@example.com",
        },
      });
      const intruderJwt = await signJwt("evil@example.com");
      for (let i = 0; i < 5; i++) {
        const r = await apiJson(env, ctx, "/api/google/login", {
          method: "POST",
          headers: { "cf-connecting-ip": "198.51.100.12" },
          body: { credential: intruderJwt },
        });
        assert.equal(r.status, 400);
      }
      assert.equal(tgAlerts.length, 3, "Google login failures must cap TG alerts at 3 per IP/min");
      const throttled = await apiJson(env, ctx, "/api/google/login", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.12" },
        body: { credential: intruderJwt },
      });
      assert.equal(throttled.status, 429);

      // 3) Concurrent replay of the same valid Google ID token: exactly 1 succeeds
      const ownerJwt = await signJwt("owner@example.com");
      const [g1, g2] = await Promise.all([
        apiJson(env, ctx, "/api/google/login", {
          method: "POST",
          headers: { "cf-connecting-ip": "198.51.100.13" },
          body: { credential: ownerJwt },
        }),
        apiJson(env, ctx, "/api/google/login", {
          method: "POST",
          headers: { "cf-connecting-ip": "198.51.100.14" },
          body: { credential: ownerJwt },
        }),
      ]);
      const statuses = [g1.status, g2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 401], "concurrent Google ID token replay must allow only one login");

      // 4) /api/logout immediately revokes session token
      const activeTok = g1.status === 200 ? g1.data.token : g2.data.token;
      const beforeLogout = await apiJson(env, ctx, "/api/meta", {
        headers: { authorization: `Bearer ${activeTok}` },
      });
      assert.equal(beforeLogout.status, 200);
      const logoutRes = await apiJson(env, ctx, "/api/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${activeTok}` },
      });
      assert.equal(logoutRes.status, 200);
      const afterLogout = await apiJson(env, ctx, "/api/meta", {
        headers: { authorization: `Bearer ${activeTok}` },
      });
      assert.equal(afterLogout.status, 401, "token must be rejected immediately after /api/logout");

      // 5) Concurrent same-step TOTP login (starting from a dirty NULL mfa.last_step): exactly 1 succeeds
      db.sysCfg.set("mfa.last_step", { key: "mfa.last_step", value: null, updated_at: "2026-11-25T00:00:00Z" });
      const freshTok = await loginAndGetToken(env, ctx);
      const freshAuth = { authorization: `Bearer ${freshTok}` };
      let fakeNow = 1764060015000;
      t.mock.method(Date, "now", () => fakeNow);
      await apiJson(env, ctx, "/api/sys", {
        method: "PUT",
        headers: freshAuth,
        body: { key: "mfa.secret", value: "JBSWY3DPEHPK3PXP" },
      });
      await apiJson(env, ctx, "/api/sys/mfa", {
        method: "POST",
        headers: freshAuth,
        body: { enabled: true },
      });
      const codeRes = await apiJson(env, ctx, "/api/sys/totp", { method: "POST", headers: freshAuth });
      const [m1, m2] = await Promise.all([
        apiJson(env, ctx, "/api/login", {
          method: "POST",
          headers: { "cf-connecting-ip": "198.51.100.21" },
          body: { password: env.AUTH_PASSWORD, code: codeRes.data.code },
        }),
        apiJson(env, ctx, "/api/login", {
          method: "POST",
          headers: { "cf-connecting-ip": "198.51.100.22" },
          body: { password: env.AUTH_PASSWORD, code: codeRes.data.code },
        }),
      ]);
      assert.deepEqual([m1.status, m2.status].sort((a, b) => a - b), [200, 401]);
    }
  );
});

// ============================================================================
// 11) 全仓审计回归 B：PUT /api/sys 防锁死、LogHub 密码脱敏、scheduled 密钥保护与 VNC 鉴权
// ============================================================================
test("audit B: PUT /api/sys blocks lockout & hidden keys, LogHub strips secrets, bootBroadcast redacts token, scheduled guards KEY_SECRET & hourly cleanup, /api/vnc/ws auth", async () => {
  const db = createMemoryD1();
  const realLogHub = new LogHub({});
  const mockLogHubNamespace = {
    idFromName(name) { return { name }; },
    get() { return { fetch: (url, init) => realLogHub.fetch(new Request(url, init)) }; },
  };
  const env = createTestEnv(db, { LOG_HUB: mockLogHubNamespace });
  const { ctx, flush } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };

  // 1) PUT /api/sys must block enabling MFA without secret, clearing secret while MFA enabled, and hidden keys
  const badEnable = await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "mfa.enabled", value: "1" },
  });
  assert.equal(badEnable.status, 400);

  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "mfa.secret", value: "JBSWY3DPEHPK3PXP" },
  });
  const okEnable = await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "mfa.enabled", value: "1" },
  });
  assert.equal(okEnable.status, 200);

  const clearWhileEnabled = await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "mfa.secret", value: "" },
  });
  assert.equal(clearWhileEnabled.status, 400, "PUT /api/sys must not clear mfa.secret while MFA is enabled");

  for (const hiddenKey of ["tg.webhook_secret", "tg.webhook_url", "google.allowed_emails", "notify.channel_enabled"]) {
    const r = await apiJson(env, ctx, "/api/sys", {
      method: "PUT",
      headers: authHeader,
      body: { key: hiddenKey, value: "tampered" },
    });
    assert.equal(r.status, 400, `PUT /api/sys must reject hidden key ${hiddenKey}`);
  }

  // 2) OCI tracer must not leak root-password / IAM password into LogHub
  const cfg = await seedOciConfig(env, ctx, token);
  await withMockFetch(
    async (input) => {
      const u = new URL(typeof input === "string" ? input : input.url);
      if (u.pathname.includes("/instances/inst_sec")) {
        return jsonResponse({
          id: "inst_sec",
          displayName: "vm",
          freeformTags: { "root-password": "SuperSecretRoot#99" },
          metadata: { user_data: "c2VjcmV0X2Nsb3VkX2luaXQ=" },
        });
      }
      if (u.pathname.includes("/uiPassword")) {
        // Place password straddling the 2000-char boundary to verify sanitize-before-slice
        return jsonResponse({ code: "BadRequest", pad: "x".repeat(1965), password: "ResetIamSecret#88_LongTail" }, 400);
      }
      return jsonResponse([]);
    },
    async () => {
      await apiJson(env, ctx, `/api/cfgs/${cfg.id}/instances/inst_sec`, { headers: authHeader });
      await apiJson(env, ctx, `/api/cfgs/${cfg.id}/iam/users/ocid1.user.oc1..u1/action`, {
        method: "POST",
        headers: authHeader,
        body: { action: "resetPassword" },
      });
    }
  );
  const allDetails = realLogHub.buffer.map((e) => e.detail || "").join("\n");
  assert.equal(allDetails.includes("SuperSecretRoot#99"), false, "2xx root-password must never enter LogHub");
  assert.equal(allDetails.includes("c2VjcmV0X2Nsb3VkX2luaXQ="), false, "2xx user_data must never enter LogHub");
  assert.equal(allDetails.includes("ResetIamSecret#88"), false, "error password field must be redacted in LogHub");

  // 3) scheduled() without KEY_SECRET must bail out and preserve vnc.session:* rows
  const now = Date.now();
  const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();
  const oneDayAgo = new Date(now - 1 * 24 * 60 * 60 * 1000).toISOString();
  db.sysCfg.set("vnc.session:old_1", { key: "vnc.session:old_1", value: "v2.bad.cipher.data", updated_at: tenDaysAgo });
  db.sysCfg.set("vnc.session:fresh_1", { key: "vnc.session:fresh_1", value: "v2.bad.cipher.data", updated_at: oneDayAgo });

  await worker.scheduled({ scheduledTime: Math.floor(now / 3600000) * 3600000 }, { ...env, KEY_SECRET: "" }, ctx);
  await flush();
  assert.equal(db.sysCfg.has("vnc.session:old_1"), true, "scheduled() without KEY_SECRET must skip cleanup");
  assert.equal(db.sysCfg.has("vnc.session:fresh_1"), true);

  // Non-hourly minute skips cleanup; hourly minute deletes only >7d rows by updated_at (no decryption needed)
  await worker.scheduled({ scheduledTime: Math.floor(now / 3600000) * 3600000 + 60_000 }, env, ctx);
  await flush();
  assert.equal(db.sysCfg.has("vnc.session:old_1"), true, "non-hourly cron minute skips temp cleanup");

  await worker.scheduled({ scheduledTime: Math.floor(now / 3600000) * 3600000 }, env, ctx);
  await flush();
  assert.equal(db.sysCfg.has("vnc.session:old_1"), false, "hourly cron deletes >7d vnc.session:*");
  assert.equal(db.sysCfg.has("vnc.session:fresh_1"), true, "fresh vnc.session:* is preserved without decryption");

  // 4) bootBroadcast error logs must redact notify.boot_token from thrown URLs
  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "notify.boot_token", value: "SECRET_BOOT_TOK_777" },
  });
  const capturedLogs = [];
  const origLog = console.log;
  console.log = (...args) => capturedLogs.push(args.join(" "));
  try {
    await withMockFetch(
      async (input, init) => {
        const u = new URL(typeof input === "string" ? input : input.url);
        if (u.hostname === "backend.oci-helper.de5.net") {
          throw new Error(`Timeout fetching ${u.href}`);
        }
        if (u.pathname.endsWith("/subnets")) return jsonResponse([{ id: "sub_1", lifecycleState: "AVAILABLE" }]);
        if (u.pathname.endsWith("/vcns")) return jsonResponse([{ id: "vcn_1" }]);
        if (u.pathname.endsWith("/availabilityDomains")) return jsonResponse([{ name: "AD-1" }]);
        if (u.pathname.endsWith("/images")) return jsonResponse([{ id: "img_1", lifecycleState: "AVAILABLE" }]);
        if (u.pathname.endsWith("/instances") && (init?.method || "GET").toUpperCase() === "POST") {
          return jsonResponse({ id: "ocid1.instance.oc1..b2", displayName: "b2" });
        }
        return jsonResponse({});
      },
      async () => {
        await apiJson(env, ctx, `/api/cfgs/${cfg.id}/batch-launch`, {
          method: "POST",
          headers: authHeader,
          body: {
            arch: "AMD",
            count: 1,
            sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForAuditTest1234567890 test",
          },
        });
        await flush();
      }
    );
  } finally {
    console.log = origLog;
  }
  const bootErrLog = capturedLogs.find((l) => l.includes("放货面板异常")) || "";
  assert.ok(bootErrLog.includes("token=***"), "bootBroadcast catch log must mask token=***");
  assert.equal(bootErrLog.includes("SECRET_BOOT_TOK_777"), false, "bootBroadcast catch log must never leak raw boot_token");

  // 5) Legacy AES-GCM cipher encrypted with KEY_SECRET remains decryptable, while hardcoded dev-insecure-key is rejected
  const encUtf8 = new TextEncoder();
  const makeLegacyCipher = async (secret, plain) => {
    const digest = await crypto.subtle.digest("SHA-256", encUtf8.encode(`oci-helper-serverless:${secret}`));
    const k = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, encUtf8.encode(plain)));
    return `${Buffer.from(iv).toString("base64")}.${Buffer.from(cipher).toString("base64")}`;
  };
  db.sysCfg.set("dns.cf_token", {
    key: "dns.cf_token",
    value: await makeLegacyCipher(env.KEY_SECRET, "legacy-cf-token-ok"),
    updated_at: new Date().toISOString(),
  });
  const cfStatusOk = await apiJson(env, ctx, "/api/cf/status", { headers: authHeader });
  assert.equal(cfStatusOk.data.configured, true, "legacy cipher encrypted with KEY_SECRET must stay decryptable");

  db.sysCfg.set("dns.cf_token", {
    key: "dns.cf_token",
    value: await makeLegacyCipher("dev-insecure-key", "should-not-decrypt"),
    updated_at: new Date().toISOString(),
  });
  const cfStatusBlocked = await apiJson(env, ctx, "/api/cf/status", { headers: authHeader });
  assert.equal(cfStatusBlocked.data.configured, false, "hardcoded dev-insecure-key fallback must no longer decrypt");

  // 6) /api/vnc/ws enforces websocket upgrade & signed token verification
  const vncNoUpgrade = await worker.fetch(new Request("https://panel.example.com/api/vnc/ws?token=abc"), env, ctx);
  assert.equal(vncNoUpgrade.status, 400);
  const vncBadTok = await worker.fetch(
    new Request("https://panel.example.com/api/vnc/ws?token=tampered.sig", { headers: { upgrade: "websocket" } }),
    env,
    ctx
  );
  assert.equal(vncBadTok.status, 401);
});

// ============================================================================
// 12) 全仓审计回归 C：子区间换 IP 任务、暂停态强制立即执行不改状态、锁归属与批量开机通知修正
// ============================================================================
test("audit C: ip-task persists compartmentId, paused launch task supports force run without flipping status, PATCH keeps lock, batch-launch reports clamped specs asynchronously", async () => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx, flush } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };
  const cfg = await seedOciConfig(env, ctx, token);

  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "notify.tg_bot_token", value: "123456:BOT_TOK" },
  });
  await apiJson(env, ctx, "/api/sys", {
    method: "PUT",
    headers: authHeader,
    body: { key: "notify.tg_chat_id", value: "10086" },
  });

  // Frontend InstanceView must send compartmentId when creating IP task
  const ivSrc = fs.readFileSync("web-dist/assets/InstanceView-BQLVaoH-.js", "utf8");
  assert.match(ivSrc, /createIpTask\([^)]*compartmentId:P\.value\|\|void 0/);

  // 1) POST /api/cfgs/:id/ip-tasks stores compartment_id and passes it to OCI
  const seenComps = [];
  await withMockFetch(
    async (input) => {
      const u = new URL(typeof input === "string" ? input : input.url);
      if (u.hostname.endsWith(".oraclecloud.com")) {
        if (u.searchParams.get("compartmentId")) seenComps.push(u.searchParams.get("compartmentId"));
        if (u.pathname.endsWith("/vnicAttachments")) return jsonResponse([{ vnicId: "vnic_sub1" }]);
        if (u.pathname.includes("/vnics/")) return jsonResponse({ id: "vnic_sub1", publicIp: "1.2.3.4" });
        if (u.pathname.endsWith("/privateIps")) return jsonResponse([{ id: "priv_1", isPrimary: true }]);
        if (u.pathname.endsWith("/publicIps/actions/getByPrivateIpId")) return jsonResponse({ code: "NotFound" }, 404);
        if (u.pathname.endsWith("/publicIps")) return jsonResponse({ id: "pub_new", ipAddress: "140.238.9.9" });
        return jsonResponse({ id: "ok" });
      }
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    },
    async () => {
      const res = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/ip-tasks`, {
        method: "POST",
        headers: authHeader,
        body: {
          instanceId: "ocid1.instance.oc1..subinst",
          region: "ap-tokyo-1",
          compartmentId: "ocid1.compartment.oc1..subcomp99",
          ipVersion: "ipv4",
          intervalSec: 120,
        },
      });
      assert.equal(res.status, 200);
      await worker.scheduled({ scheduledTime: 61_000 }, env, ctx);
      await flush();
      assert.equal(db.tasks.get(res.data.id)?.compartment_id, "ocid1.compartment.oc1..subcomp99");
      assert.ok(seenComps.includes("ocid1.compartment.oc1..subcomp99"));
    }
  );

  // 2) Paused launch task can force-run once via POST /api/tasks/:id/run and stays paused
  const pausedId = "task_paused_force";
  db.tasks.set(pausedId, {
    id: pausedId,
    cfg_id: cfg.id,
    type: "launch",
    name: "paused-arm",
    status: "paused",
    region: "ap-singapore-1",
    availability_domain: "AD-1",
    shape: "VM.Standard.A1.Flex",
    ocpus: 1,
    memory_gb: 6,
    boot_volume_gb: 50,
    os_name: "Canonical Ubuntu 22.04",
    ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForAuditTest1234567890 test",
    target_count: 1,
    success_count: 0,
    attempt_count: 0,
    interval_sec: 60,
    next_run_at: 0,
    locked_until: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  await withMockFetch(
    async (input, init) => {
      const u = new URL(typeof input === "string" ? input : input.url);
      if (u.pathname.endsWith("/images")) return jsonResponse([{ id: "img_1", lifecycleState: "AVAILABLE" }]);
      if (u.pathname.endsWith("/subnets")) return jsonResponse([{ id: "sub_1", lifecycleState: "AVAILABLE" }]);
      if (u.pathname.endsWith("/vcns")) return jsonResponse([{ id: "vcn_1" }]);
      if (u.pathname.endsWith("/instances") && (init?.method || "GET").toUpperCase() === "POST") {
        return jsonResponse({ code: "InternalError", message: "Out of host capacity." }, 500);
      }
      return jsonResponse([]);
    },
    async () => {
      const r = await apiJson(env, ctx, `/api/tasks/${pausedId}/run`, { method: "POST", headers: authHeader });
      assert.equal(r.status, 200);
      assert.match(r.data.message, /容量不足/);
      assert.equal(db.tasks.get(pausedId)?.status, "paused", "force-running paused task must NOT flip status to running");
      assert.equal(db.tasks.get(pausedId)?.attempt_count, 1);
    }
  );

  // 3) PATCH /api/tasks/:id must NOT clear active locked_until
  const activeLock = Date.now() + 90_000;
  db.tasks.patch(pausedId, { locked_until: activeLock });
  await apiJson(env, ctx, `/api/tasks/${pausedId}`, {
    method: "PATCH",
    headers: authHeader,
    body: { status: "running" },
  });
  assert.equal(db.tasks.get(pausedId)?.locked_until, activeLock, "PATCH status must preserve active locked_until mutex");

  // 4) POST /api/cfgs/:id/batch-launch notifies clamped specs (2C/12G), resolved AD, and runs async via waitUntil
  const tgMessages = [];
  await withMockFetch(
    async (input, init) => {
      const u = new URL(typeof input === "string" ? input : input.url);
      if (u.hostname.endsWith(".oraclecloud.com")) {
        if (u.pathname.endsWith("/subnets")) return jsonResponse([{ id: "sub_1", lifecycleState: "AVAILABLE" }]);
        if (u.pathname.endsWith("/vcns")) return jsonResponse([{ id: "vcn_1" }]);
        if (u.pathname.endsWith("/availabilityDomains")) return jsonResponse([{ name: "AD-AUTO-1" }]);
        if (u.pathname.endsWith("/images")) return jsonResponse([{ id: "img_1", lifecycleState: "AVAILABLE" }]);
        if (u.pathname.endsWith("/instances") && (init?.method || "GET").toUpperCase() === "POST") {
          return jsonResponse({ id: "ocid1.instance.oc1..batch1", displayName: "batch-vm-1" });
        }
        return jsonResponse([]);
      }
      if (u.hostname === "api.telegram.org") {
        tgMessages.push(JSON.parse(init?.body || "{}").text || "");
        return jsonResponse({ ok: true, result: { message_id: 1 } });
      }
      return jsonResponse({});
    },
    async () => {
      const bRes = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/batch-launch`, {
        method: "POST",
        headers: authHeader,
        body: {
          arch: "ARM",
          count: 1,
          ocpus: 4,
          memoryGb: 24,
          sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForAuditTest1234567890 test",
        },
      });
      assert.equal(bRes.status, 200);
      assert.equal(bRes.data.ocpus, 2);
      assert.equal(bRes.data.memoryGb, 12);
      assert.equal(bRes.data.availabilityDomain, "AD-AUTO-1");
      await flush();
      assert.equal(tgMessages.length, 1);
      assert.match(tgMessages[0], /2C \/ 12G/);
      assert.match(tgMessages[0], /AD-AUTO-1/);
    }
  );
});

// ============================================================================
// 13) 全仓审计回归 D：N+1 子请求优化、MQL/SCIM 注入拦截与坏 cidr_list JSON 容错
// ============================================================================
test("audit D: listInstances & getMonthlyTraffic avoid N+1 subrequests, MQL/SCIM reject injection, malformed cidr_list never 500s", async () => {
  const db = createMemoryD1();
  const env = createTestEnv(db);
  const { ctx } = createExecCtx();
  const token = await loginAndGetToken(env, ctx);
  const authHeader = { authorization: `Bearer ${token}` };
  const cfg = await seedOciConfig(env, ctx, token);

  // 1) 12 instances in listInstances -> only 1 compartment-level listVnicAttachments call; 20 instances in monthly traffic -> fixed 3 OCI calls
  let vnicAttachmentCalls = 0;
  let monthlyOciCalls = 0;
  let mode = "list";
  await withMockFetch(
    async (input) => {
      const u = new URL(typeof input === "string" ? input : input.url);
      if (!u.hostname.endsWith(".oraclecloud.com")) return jsonResponse({});
      if (mode === "monthly") monthlyOciCalls++;
      if (u.pathname.endsWith("/instances")) {
        const count = mode === "monthly" ? 20 : 12;
        return jsonResponse(
          Array.from({ length: count }, (_, idx) => ({
            id: `ocid1.instance.oc1..i${idx}`,
            displayName: `vm-${idx}`,
            lifecycleState: "RUNNING",
            availabilityDomain: "AD-1",
          }))
        );
      }
      if (u.pathname.endsWith("/vnicAttachments")) {
        vnicAttachmentCalls++;
        return jsonResponse([
          ...Array.from({ length: 12 }, (_, idx) => ({
            instanceId: `ocid1.instance.oc1..i${idx}`,
            vnicId: `ocid1.vnic.oc1..v${idx}`,
            lifecycleState: "ATTACHED",
          })),
          { instanceId: "ocid1.instance.oc1..i0", vnicId: "ocid1.vnic.oc1..detached_old", lifecycleState: "DETACHED" },
        ]);
      }
      if (u.pathname.includes("/vnics/")) {
        assert.equal(u.pathname.includes("detached_old"), false, "DETACHED vnicAttachment must be skipped");
        return jsonResponse({ id: "v", publicIp: "140.238.1.1", privateIp: "10.0.0.2" });
      }
      if (u.pathname.includes("/summarizeMetricsData")) {
        return jsonResponse([{ aggregatedDatapoints: [{ timestamp: "2026-11-25T00:00:00.000Z", value: 500 }] }]);
      }
      return jsonResponse([]);
    },
    async () => {
      const listRes = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/instances`, { headers: authHeader });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.data.items.length, 12);
      assert.equal(vnicAttachmentCalls, 1, "listInstances must batch listVnicAttachments in 1 call");

      mode = "monthly";
      const sumRes = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/traffic/summary`, {
        method: "POST",
        headers: authHeader,
        body: { year: 2026, month: 11 },
      });
      assert.equal(sumRes.status, 200);
      assert.equal(sumRes.data.instanceCount, 20);
      assert.equal(monthlyOciCalls, 3, "getMonthlyTraffic for 20 instances must use only 3 OCI subrequests");
    }
  );

  // 2) MQL injection on /traffic/data rejected with 400
  const badVnic = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/traffic/data`, {
    method: "POST",
    headers: authHeader,
    body: {
      vnicId: 'evil"}.mean()+x{a="1',
      start: "2026-11-25T00:00:00Z",
      end: "2026-11-25T01:00:00Z",
    },
  });
  assert.equal(badVnic.status, 400);
  assert.match(badVnic.data.error, /VNIC ID 格式不正确/);

  // 3) Malformed cidr_list JSON in DB must not 500 task listings, and GET /api/tasks?type=ip includes dnsRecord
  db.tasks.set("ipt_corrupt", {
    id: "ipt_corrupt",
    cfg_id: cfg.id,
    type: "ip",
    instance_id: "ocid1.instance.oc1..x",
    region: "ap-singapore-1",
    ip_version: "ipv4",
    cidr_list: "{broken-json",
    dns_record: "vm.example.com",
    dns_zone_id: "zone_9",
    dns_proxied: 1,
    interval_sec: 60,
    status: "paused",
    attempt_count: 3,
    next_run_at: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const tList = await apiJson(env, ctx, "/api/tasks?type=ip", { headers: authHeader });
  assert.equal(tList.status, 200);
  assert.deepEqual(tList.data.items[0].cidrList, []);
  assert.equal(tList.data.items[0].dnsRecord, "vm.example.com");
  assert.equal(tList.data.items[0].changeCount, 3);
  const ipList = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/ip-tasks`, { headers: authHeader });
  assert.equal(ipList.status, 200);
  assert.deepEqual(ipList.data.items[0].cidrList, []);

  // 4) Review regression: POST /api/cfgs trims tenancyOcid before getTenancy; spec & boot-volumes accept null/empty partial updates and reject sizeInGBs=0
  const seenGetTenancyUrls = [];
  await withMockFetch(
    async (input) => {
      const urlStr = typeof input === "string" ? input : input.url;
      if (urlStr.includes("/tenancies/")) {
        seenGetTenancyUrls.push(urlStr);
        return jsonResponse({ id: "ocid1.tenancy.oc1..trimmed", name: "TrimTenant" });
      }
      if (urlStr.includes("/instances/inst_spec")) return jsonResponse({ id: "inst_spec", shapeConfig: { ocpus: 2, memoryInGBs: 12 } });
      if (urlStr.includes("/bootVolumes/bv_1")) return jsonResponse({ id: "bv_1", sizeInGBs: 50, vpusPerGB: 20 });
      return jsonResponse([]);
    },
    async () => {
      const addTrimRes = await apiJson(env, ctx, "/api/cfgs", {
        method: "POST",
        headers: authHeader,
        body: {
          name: " trim-cfg ",
          tenancyOcid: "  ocid1.tenancy.oc1..trimmed  ",
          userOcid: "  ocid1.user.oc1..u  ",
          fingerprint: " aa:bb:cc ",
          region: " ap-singapore-1 ",
          privateKey: `  ${TEST_RSA_PRIVATE_KEY}  `,
        },
      });
      assert.equal(addTrimRes.status, 200);
      assert.ok(seenGetTenancyUrls.length >= 2, "must call both getTenancy and listRegionSubscriptions");
      for (const u of seenGetTenancyUrls) {
        assert.equal(u.includes("%20"), false, `tenancy URL must use trimmed tenancyOcid, got ${u}`);
      }

      const specNullRes = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/instances/inst_spec/spec`, {
        method: "PATCH",
        headers: authHeader,
        body: { ocpus: null, memoryGb: 16 },
      });
      assert.equal(specNullRes.status, 200, "PATCH spec must allow null for omitted ocpus");

      const bvNullRes = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/boot-volumes/bv_1`, {
        method: "PATCH",
        headers: authHeader,
        body: { sizeInGBs: null, vpusPerGB: 20 },
      });
      assert.equal(bvNullRes.status, 200, "PATCH boot-volume must allow null for omitted sizeInGBs");

      const bvZeroRes = await apiJson(env, ctx, `/api/cfgs/${cfg.id}/boot-volumes/bv_1`, {
        method: "PATCH",
        headers: authHeader,
        body: { sizeInGBs: 0, vpusPerGB: 20 },
      });
      assert.equal(bvZeroRes.status, 400, "PATCH boot-volume must reject sizeInGBs <= 0 instead of clamping to 1");
    }
  );
});

// ============================================================================
// 2026-12 全仓审计修复的回归测试
// ============================================================================
async function bootPanel(extraEnv = {}) {
  const db = createMemoryD1();
  const env = createTestEnv(db, extraEnv);
  const exec = createExecCtx();
  const token = await loginAndGetToken(env, exec.ctx);
  const cfg = await seedOciConfig(env, exec.ctx, token);
  return { db, env, exec, ctx: exec.ctx, token, auth: { authorization: `Bearer ${token}` }, cfg };
}

// 把 SDK 发出的请求拆开；path 已去掉 OCI 的版本前缀（如 /20160918）
async function readRequest(input, init) {
  const u = new URL(typeof input === "string" ? input : input.url);
  const method = (init?.method ?? input?.method ?? "GET").toUpperCase();
  const raw = init?.body ? String(init.body) : typeof input === "object" && input.clone ? await input.clone().text().catch(() => "") : "";
  let body = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {}
  return { u, method, path: u.pathname.replace(/^\/20\d{6}/, ""), body, oci: u.hostname.endsWith(".oraclecloud.com") };
}

test("audit fix 1: a freshly created default network gets a 0.0.0.0/0 route to its Internet Gateway", async () => {
  const p = await bootPanel();
  const writes = [];
  let igwLists = 0;
  const res = await withMockFetch(
    async (input, init) => {
      const { method, path, body } = await readRequest(input, init);
      if (method !== "GET") writes.push({ method, path, body });
      if (path === "/vcns" && method === "GET") return jsonResponse([]);
      if (path === "/vcns" && method === "POST") {
        return jsonResponse({
          id: "ocid1.vcn.oc1..new",
          cidrBlock: "10.0.0.0/16",
          lifecycleState: "AVAILABLE",
          defaultRouteTableId: "ocid1.routetable.oc1..default",
          defaultSecurityListId: "ocid1.securitylist.oc1..default",
        });
      }
      if (path === "/internetGateways" && method === "GET") {
        igwLists++;
        return jsonResponse([]);
      }
      if (path === "/internetGateways" && method === "POST") return jsonResponse({ id: "ocid1.internetgateway.oc1..igw" });
      // OCI 文档：ListRouteTables / ListSecurityLists 会返回随 VCN 自动生成的默认表，默认路由表没有规则
      if (path === "/routeTables" && method === "GET") {
        return jsonResponse([{ id: "ocid1.routetable.oc1..default", displayName: "Default Route Table", routeRules: [] }]);
      }
      if (path === "/securityLists" && method === "GET") {
        return jsonResponse([{ id: "ocid1.securitylist.oc1..default", displayName: "Default Security List" }]);
      }
      if (path === "/subnets" && method === "GET") return jsonResponse([]);
      if (path === "/subnets" && method === "POST") return jsonResponse({ id: "ocid1.subnet.oc1..new" });
      return jsonResponse({});
    },
    () => apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/network`, { method: "POST", headers: p.auth, body: {} })
  );

  assert.equal(res.status, 200);
  const routeWrite = writes.find((w) => w.method === "PUT" && w.path === "/routeTables/ocid1.routetable.oc1..default");
  assert.ok(routeWrite, "the reused default route table must be updated with an internet route");
  assert.deepEqual(
    routeWrite.body.routeRules.map((r) => [r.destination, r.networkEntityId]),
    [["0.0.0.0/0", "ocid1.internetgateway.oc1..igw"]]
  );
  const subnetWrite = writes.find((w) => w.method === "POST" && w.path === "/subnets");
  assert.equal(subnetWrite.body.routeTableId, "ocid1.routetable.oc1..default");
  assert.equal(igwLists, 1, "must not poll for an Internet Gateway that nobody is creating");
});

// 抢机任务常用的 OCI 只读接口；命中返回 Response，否则返回 null 交给调用方处理
function launchReadsMock(path, method) {
  if (method !== "GET") return null;
  if (path === "/availabilityDomains") return jsonResponse([{ name: "AD-1" }, { name: "AD-2" }, { name: "AD-3" }]);
  if (path === "/images") return jsonResponse([{ id: "ocid1.image.oc1..img", lifecycleState: "AVAILABLE" }]);
  if (path === "/subnets") {
    return jsonResponse([{ id: "ocid1.subnet.oc1..s", displayName: "s", vcnId: "ocid1.vcn.oc1..v", lifecycleState: "AVAILABLE" }]);
  }
  if (path === "/vcns") return jsonResponse([{ id: "ocid1.vcn.oc1..v", displayName: "v" }]);
  return null;
}

async function createLaunchTask(p, overrides = {}) {
  const res = await apiJson(p.env, p.ctx, "/api/tasks", {
    method: "POST",
    headers: p.auth,
    body: { cfgId: p.cfg.id, shape: "ARM", ocpus: 1, memoryGb: 6, targetCount: 1, rootPassword: "Passw0rd!x", ...overrides },
  });
  assert.equal(res.status, 200);
  return res.data.id;
}

test("audit fix 2: a task run that outlives two minutes is not re-entered by the next cron tick", async () => {
  const p = await bootPanel();
  let launches = 0;
  let releaseFirstLaunch;
  const firstLaunchGate = new Promise((r) => {
    releaseFirstLaunch = r;
  });
  const realNow = Date.now;
  let clockOffset = 0;
  Date.now = () => realNow() + clockOffset;
  try {
    await withMockFetch(
      async (input, init) => {
        const { method, path } = await readRequest(input, init);
        const read = launchReadsMock(path, method);
        if (read) return read;
        if (path === "/instances" && method === "POST") {
          const mine = ++launches;
          if (mine === 1) await firstLaunchGate;
          return jsonResponse({ id: `ocid1.instance.oc1..i${mine}`, displayName: `vm${mine}` });
        }
        return jsonResponse({});
      },
      async () => {
        await createLaunchTask(p, { availabilityDomain: "AD-1" });
        const tick1 = createExecCtx();
        // 不等它返回：这一轮会一直卡在第一次开机调用上，直到下面放行
        const firstTick = worker.scheduled({ scheduledTime: 61_000 }, p.env, tick1.ctx);
        for (let i = 0; i < 400 && launches < 1; i++) await new Promise((r) => setTimeout(r, 5));
        assert.equal(launches, 1, "the first run must be parked inside its launch call");

        clockOffset = 121_000;
        const tick2 = createExecCtx();
        await worker.scheduled({ scheduledTime: 121_000 }, p.env, tick2.ctx);
        await tick2.flush();

        releaseFirstLaunch();
        await firstTick;
        await p.exec.flush();
      }
    );
  } finally {
    Date.now = realNow;
  }
  assert.equal(launches, 1, "target is 1 instance: an overlapping second run must not launch another");
});

test("audit fix 3: a session token does not expose the password hash, and still dies when the password changes", async () => {
  const p = await bootPanel();
  const payload = JSON.parse(Buffer.from(p.token.split(".")[0], "base64url").toString());
  const passwordDigest = nodeCrypto
    .createHash("sha256")
    .update(`auth.password.v1:${p.env.AUTH_PASSWORD}`)
    .digest("base64url");
  assert.ok(
    !payload.ver.includes(passwordDigest.slice(0, 16)),
    "anyone holding a token could brute-force the password offline if its hash is embedded"
  );

  assert.equal((await apiJson(p.env, p.ctx, "/api/cfgs", { headers: p.auth })).status, 200);
  const rotated = { ...p.env, AUTH_PASSWORD: "AnotherPassword#2027" };
  assert.equal((await apiJson(rotated, p.ctx, "/api/cfgs", { headers: p.auth })).status, 401);
});

test("audit fix 4: deleting a config is refused while one of its relays still owns cloud resources", async () => {
  const p = await bootPanel();
  p.db.relays.set("rly_live", {
    cfg_id: p.cfg.id,
    name: "kr-to-jp",
    status: "active",
    phase: "active",
    region_a: "ap-seoul-1",
    region_b: "ap-tokyo-1",
    instance_b_id: "ocid1.instance.oc1..b",
    state_json: JSON.stringify({ a: { nlbOwned: true, nlbId: "ocid1.networkloadbalancer.oc1..n" } }),
  });

  const refused = await apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}`, { method: "DELETE", headers: p.auth });
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /拆除/);
  assert.ok(p.db.relays.has("rly_live"), "the ownership ledger must survive");
  assert.ok(p.db.ociCfg.has(p.cfg.id));

  p.db.relays.patch("rly_live", { status: "deleted" });
  const removed = await apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}`, { method: "DELETE", headers: p.auth });
  assert.equal(removed.status, 200);
  assert.equal(p.db.ociCfg.has(p.cfg.id), false);
  assert.equal(p.db.relays.has("rly_live"), false);
});

test("audit fix 5: creating or resuming a task only queues it; the cron tick does the OCI work", async () => {
  const p = await bootPanel();
  let ociCalls = 0;
  await withMockFetch(
    async (input, init) => {
      const { method, path, oci } = await readRequest(input, init);
      if (oci) ociCalls++;
      const read = launchReadsMock(path, method);
      if (read) return read;
      if (path === "/instances" && method === "POST") {
        return jsonResponse({ code: "InternalError", message: "Out of host capacity." }, 500);
      }
      return jsonResponse({});
    },
    async () => {
      const launchId = await createLaunchTask(p);
      const ipRes = await apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/ip-tasks`, {
        method: "POST",
        headers: p.auth,
        body: { instanceId: "ocid1.instance.oc1..i", instanceName: "vm", intervalSec: 600 },
      });
      const ipId = ipRes.data.id;
      for (const [path, id] of [["/api/tasks", launchId], ["/api/ip-tasks", ipId]]) {
        for (const status of ["paused", "running"]) {
          const r = await apiJson(p.env, p.ctx, `${path}/${id}`, { method: "PATCH", headers: p.auth, body: { status } });
          assert.equal(r.status, 200);
        }
      }
      await p.exec.flush();
      assert.equal(ociCalls, 0, "waitUntil only gets 30 seconds, so nothing may run there");
      assert.ok(p.db.tasks.get(launchId).next_run_at <= Date.now());
      assert.ok(p.db.tasks.get(ipId).next_run_at <= Date.now(), "a new or resumed IP task is due right away");

      const tick = createExecCtx();
      await worker.scheduled({ scheduledTime: 61_000 }, p.env, tick.ctx);
      await tick.flush();
      assert.ok(ociCalls > 0, "the next cron tick picks the queued tasks up");
      assert.equal(p.db.tasks.get(launchId).attempt_count, 1);
      assert.equal(p.db.tasks.get(ipId).attempt_count, 1);
    }
  );
});

test("audit fix 6: OCI clients are built without a per-request circuit breaker", async () => {
  const p = await bootPanel();
  const realSetInterval = globalThis.setInterval;
  let breakerTimers = 0;
  // 熔断器（opossum）每建一个就起一个滚动窗口定时器；客户端每个请求都重建，熔断状态攒不起来，只白耗 CPU
  globalThis.setInterval = (...args) => {
    breakerTimers++;
    return realSetInterval(...args);
  };
  try {
    const res = await withMockFetch(
      async () => jsonResponse([{ name: "AD-1" }]),
      () => apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/availability-domains`, { headers: p.auth })
    );
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.items, ["AD-1"]);
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  assert.equal(breakerTimers, 0);
});

// 记录发给 LogHub（Durable Object）的每一次请求
function countingLogHub() {
  const posts = [];
  const stub = {
    fetch: async (url, init) => {
      posts.push({ path: new URL(url).pathname, body: JSON.parse(init.body) });
      return new Response("ok");
    },
  };
  return {
    posts,
    entries: () => posts.flatMap((x) => x.body.entries ?? [x.body]),
    binding: { idFromName: () => "global", get: () => stub },
  };
}

async function runCronTick(p) {
  const tick = createExecCtx();
  await worker.scheduled({ scheduledTime: 61_000 }, p.env, tick.ctx);
  await tick.flush();
}

test("audit fix 7: a task run sends its log lines to LogHub in one batch, not one request per line", async () => {
  const hub = countingLogHub();
  const p = await bootPanel({ LOG_HUB: hub.binding });
  await withMockFetch(
    async (input, init) => {
      const { method, path } = await readRequest(input, init);
      const read = launchReadsMock(path, method);
      if (read) return read;
      return jsonResponse({ code: "InternalError", message: "Out of host capacity." }, 500);
    },
    async () => {
      await createLaunchTask(p);
      hub.posts.length = 0;
      await runCronTick(p);
    }
  );
  assert.ok(hub.posts.length <= 2, `one task run made ${hub.posts.length} Durable Object requests`);
  const entries = hub.entries();
  assert.ok(entries.some((e) => String(e.message).includes("容量不足")), "the log lines themselves must still arrive");
  assert.ok(entries.every((e) => e.taskId && e.cfgId === p.cfg.id));
});

test("audit fix 8: one cron tick runs IP tasks first and stays inside the 50 external-request limit", async () => {
  const p = await bootPanel();
  const calls = [];
  let publicIp = { id: "pub0", ipAddress: "9.9.9.0" };
  let created = 0;
  await withMockFetch(
    async (input, init) => {
      const { method, path, oci } = await readRequest(input, init);
      if (oci) calls.push(`${method} ${path}`);
      const read = launchReadsMock(path, method);
      if (read) return read;
      if (path === "/instances" && method === "POST") {
        return jsonResponse({ code: "InternalError", message: "Out of host capacity." }, 500);
      }
      if (path === "/vnicAttachments") return jsonResponse([{ vnicId: "vnic1", instanceId: "i", lifecycleState: "ATTACHED" }]);
      if (path === "/vnics/vnic1") return jsonResponse({ id: "vnic1", isPrimary: true, privateIp: "10.0.0.2" });
      if (path === "/privateIps") return jsonResponse([{ id: "pip1", isPrimary: true }]);
      if (path === "/publicIps/actions/getByPrivateIpId") {
        return publicIp ? jsonResponse(publicIp) : jsonResponse({ code: "NotAuthorizedOrNotFound", message: "none" }, 404);
      }
      if (path.startsWith("/publicIps/") && method === "DELETE") {
        publicIp = null;
        return new Response(null, { status: 204 });
      }
      if (path === "/publicIps" && method === "POST") {
        publicIp = { id: `pub${++created}`, ipAddress: `9.9.9.${created}` };
        return jsonResponse(publicIp);
      }
      return jsonResponse({});
    },
    async () => {
      const launchIds = [];
      for (let i = 0; i < 4; i++) launchIds.push(await createLaunchTask(p));
      // 带网段筛选且 8 次都没命中：一轮约 29 次 OCI 请求
      const ip = await apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/ip-tasks`, {
        method: "POST",
        headers: p.auth,
        body: { instanceId: "ocid1.instance.oc1..i", instanceName: "vm", cidrList: ["1.2.3.0/24"] },
      });
      await runCronTick(p);

      assert.ok(calls.length <= 50, `one tick made ${calls.length} external requests; Workers Free allows 50`);
      const firstLaunchCall = calls.findIndex((c) => c === "GET /images");
      const lastIpCall = calls.findLastIndex((c) => c.includes("/publicIps"));
      assert.ok(lastIpCall < firstLaunchCall, "an IP change cut off half-way leaves the instance offline, so it goes first");
      assert.equal(p.db.tasks.get(ip.data.id).attempt_count, 1);
      const ran = launchIds.filter((id) => p.db.tasks.get(id).attempt_count === 1);
      assert.ok(ran.length >= 1 && ran.length < 4, `launch tasks beyond the budget wait for the next tick (ran ${ran.length})`);
      for (const id of launchIds.filter((x) => !ran.includes(x))) {
        assert.ok(p.db.tasks.get(id).next_run_at <= Date.now(), "a skipped task stays due");
        assert.equal(p.db.tasks.get(id).last_error, null);
      }
    }
  );
});

test("audit fix 12: a failing task run leaves an error line in the Workers log", async () => {
  const p = await bootPanel();
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  let taskId;
  try {
    await withMockFetch(
      async (input, init) => {
        const { method, path } = await readRequest(input, init);
        const read = launchReadsMock(path, method);
        if (read) return read;
        return jsonResponse({ code: "InvalidParameter", message: "Invalid launch details" }, 400);
      },
      async () => {
        taskId = await createLaunchTask(p, { availabilityDomain: "AD-1" });
        await runCronTick(p);
      }
    );
  } finally {
    console.error = realError;
  }
  const lines = logged.flatMap((text) => {
    try {
      return [JSON.parse(text)];
    } catch {
      return [];
    }
  });
  const line = lines.find((e) => e.source === "task" && e.level === "error");
  assert.ok(line, "LogHub only keeps 300 lines in memory; errors must also reach console for later debugging");
  assert.equal(line.taskId, taskId);
  assert.match(JSON.stringify(line), /Invalid launch details/);
});

test("audit fix 9: login failures are counted in D1, so every Worker instance sees them, and IPv6 counts per /64", async () => {
  const p = await bootPanel();
  const wrong = (env, ip) =>
    apiJson(env, p.ctx, "/api/login", { method: "POST", headers: { "cf-connecting-ip": ip }, body: { password: "wrong" } });

  // 另一个 Worker 实例：内存各算各的，只有 D1 是共享的
  const otherInstance = { ...p.env, DB: { prepare: (sql) => p.db.prepare(sql), batch: (stmts) => p.db.batch(stmts) } };
  for (let i = 0; i < 5; i++) {
    assert.equal((await wrong(i % 2 ? otherInstance : p.env, "203.0.113.7")).status, 401);
  }
  assert.equal((await wrong(otherInstance, "203.0.113.7")).status, 429);
  assert.equal((await wrong(p.env, "203.0.113.7")).status, 429);

  for (let i = 1; i <= 5; i++) {
    assert.equal((await wrong(p.env, `2001:db8:1:2::${i}`)).status, 401);
  }
  assert.equal(
    (await wrong(p.env, "2001:db8:1:2:aaaa:bbbb:cccc:dddd")).status,
    429,
    "another address inside the same /64 must not start a fresh count"
  );
  assert.equal((await wrong(p.env, "2001:db8:1:3::1")).status, 401, "a different /64 is a different client");
});

test("audit fix 9: wrong TOTP codes and Telegram alerts are capped globally, so rotating IPs buys nothing", async (t) => {
  const p = await bootPanel();
  const alerts = [];
  await withMockFetch(
    async (input, init) => {
      const { u, body } = await readRequest(input, init);
      if (u.hostname === "api.telegram.org") alerts.push(body?.text ?? "");
      return jsonResponse({ ok: true, result: {} });
    },
    async () => {
      const put = (key, value) => apiJson(p.env, p.ctx, "/api/sys", { method: "PUT", headers: p.auth, body: { key, value } });
      await put("notify.tg_bot_token", "123:TOKEN");
      await put("notify.tg_chat_id", "10001");
      const gen = await apiJson(p.env, p.ctx, "/api/sys/totp/generate", { method: "POST", headers: p.auth, body: {} });
      await put("mfa.secret", gen.data.secret);
      await apiJson(p.env, p.ctx, "/api/sys/mfa", { method: "POST", headers: p.auth, body: { enabled: true } });
      const currentCode = async () =>
        (await apiJson(p.env, p.ctx, "/api/sys/totp", { method: "POST", headers: p.auth })).data.code;
      const login = (ip, code) =>
        apiJson(p.env, p.ctx, "/api/login", {
          method: "POST",
          headers: { "cf-connecting-ip": ip },
          body: { password: p.env.AUTH_PASSWORD, code },
        });

      const wrongCode = String((Number(await currentCode()) + 1) % 1e6).padStart(6, "0");
      for (let i = 1; i <= 10; i++) {
        assert.equal((await login(`198.51.100.${i}`, wrongCode)).status, 401);
      }
      assert.equal(alerts.length, 3, "ten failing IPs must not mean ten Telegram alerts");

      // 第 11 个 IP 即使猜对了也进不来：6 位验证码只有 100 万种，不能让换 IP 的人无限试
      assert.equal((await login("198.51.100.200", await currentCode())).status, 429);

      const later = Date.now() + 61_000;
      t.mock.method(Date, "now", () => later);
      assert.equal((await login("198.51.100.201", await currentCode())).status, 200, "the cap lifts after a minute");
    }
  );
});

test("audit fix 10: deleting a security rule by index is refused when a different rule now sits at that index", async () => {
  const p = await bootPanel();
  const tcp = (port) => ({ protocol: "6", source: "0.0.0.0/0", tcpOptions: { destinationPortRange: { min: port, max: port } } });
  let ingress = [tcp(22), tcp(80), tcp(443)];
  const updates = [];
  // 用前端核心包里真实的 API 客户端发请求，连同它拼出来的查询参数一起验证
  const client = loadFrontendApiClient(
    (relUrl, init) => worker.fetch(new Request(`https://panel.example.com${relUrl}`, init), p.env, p.ctx),
    p.token
  );
  await withMockFetch(
    async (input, init) => {
      const { method, path, body } = await readRequest(input, init);
      if (path === "/securityLists/sl1" && method === "GET") {
        return jsonResponse({ id: "sl1", ingressSecurityRules: ingress, egressSecurityRules: [] });
      }
      if (path === "/securityLists/sl1" && method === "PUT") {
        updates.push(body);
        ingress = body.ingressSecurityRules;
        return jsonResponse({ id: "sl1" });
      }
      return jsonResponse({});
    },
    async () => {
      const detail = await apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/security-lists/sl1`, { headers: p.auth });
      const http = detail.data.item.ingress[1];
      assert.equal(http.portRange, "80");

      // 页面加载之后，别处删掉了第一条规则：序号 1 现在指向的是 443
      ingress = ingress.slice(1);
      await assert.rejects(
        client.removeSecurityRule(p.cfg.id, "sl1", "ingress", 1, undefined, undefined, http.key),
        /刷新/
      );
      assert.equal(updates.length, 0, "the rule that slid into index 1 (443) must not be deleted");

      await client.removeSecurityRule(p.cfg.id, "sl1", "ingress", 0, undefined, undefined, http.key);
      assert.deepEqual(
        updates[0].ingressSecurityRules.map((r) => r.tcpOptions.destinationPortRange.min),
        [443]
      );
    }
  );
  assert.match(
    fs.readFileSync("web-dist/assets/NetworkView-B5MET1oN.js", "utf8"),
    /removeSecurityRule\([^;]*rule\.key\)/,
    "the page must send the rule it showed, not just its index"
  );
});

test("audit fix 11: only Flex shapes send a shapeConfig; fixed shapes such as E2.1.Micro must not", async () => {
  const p = await bootPanel();
  const launches = [];
  await withMockFetch(
    async (input, init) => {
      const { method, path, body } = await readRequest(input, init);
      const read = launchReadsMock(path, method);
      if (read) return read;
      if (path === "/instances" && method === "POST") {
        launches.push(body);
        return jsonResponse({ id: `ocid1.instance.oc1..i${launches.length}`, displayName: "vm" });
      }
      return jsonResponse({});
    },
    async () => {
      // 任务表单选 AMD 时不会改掉默认的 1 核 6G，后端不能把它当成自定义规格发给 OCI
      await createLaunchTask(p, { shape: "AMD", ocpus: 1, memoryGb: 6, availabilityDomain: "AD-1" });
      await createLaunchTask(p, { shape: "ARM", ocpus: 2, memoryGb: 12, availabilityDomain: "AD-1" });
      await runCronTick(p);
    }
  );
  const byShape = Object.fromEntries(launches.map((l) => [l.shape, l]));
  assert.equal(byShape["VM.Standard.E2.1.Micro"].shapeConfig, undefined);
  assert.deepEqual(byShape["VM.Standard.A1.Flex"].shapeConfig, { ocpus: 2, memoryInGBs: 12 });
});

test("audit fix 20: changing the IP of an instance that holds a reserved public IP is refused, not deleted", async () => {
  const p = await bootPanel();
  const writes = [];
  const res = await withMockFetch(
    async (input, init) => {
      const { method, path } = await readRequest(input, init);
      if (method === "DELETE" || path === "/publicIps") writes.push(`${method} ${path}`);
      if (path === "/vnicAttachments") return jsonResponse([{ vnicId: "vnic1", instanceId: "i", lifecycleState: "ATTACHED" }]);
      if (path === "/vnics/vnic1") return jsonResponse({ id: "vnic1", isPrimary: true, privateIp: "10.0.0.2" });
      if (path === "/privateIps") return jsonResponse([{ id: "pip1", isPrimary: true }]);
      if (path === "/publicIps/actions/getByPrivateIpId") {
        return jsonResponse({ id: "ocid1.publicip.oc1..reserved", ipAddress: "140.1.2.3", lifetime: "RESERVED" });
      }
      return jsonResponse({});
    },
    () =>
      apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/instances/ocid1.instance.oc1..i/change-ip`, {
        method: "POST",
        headers: p.auth,
        body: {},
      })
  );
  assert.equal(res.status, 400);
  assert.match(res.data.error, /保留/);
  assert.deepEqual(writes, [], "a reserved IP cannot be recovered once deleted");
});

test("audit fix 17: the CIDR filter keeps the first new IP inside the list, and DNS sync reports Cloudflare-level failures", async () => {
  const p = await bootPanel();
  await apiJson(p.env, p.ctx, "/api/sys", { method: "PUT", headers: p.auth, body: { key: "dns.cf_token", value: "cf-token" } });
  const given = ["9.9.9.9", "152.67.3.4"];
  let created = 0;
  const res = await withMockFetch(
    async (input, init) => {
      const { u, method, path } = await readRequest(input, init);
      if (u.hostname === "api.cloudflare.com") {
        if (method === "GET" && u.pathname.endsWith("/zones")) {
          return jsonResponse({ success: true, result: [{ id: "zone1", name: "example.com" }], result_info: { total_pages: 1 } });
        }
        if (method === "GET") return jsonResponse({ success: true, result: [] });
        // Cloudflare 有时用 HTTP 200 + success:false 报错
        return jsonResponse({ success: false, errors: [{ code: 81057, message: "Record already exists." }] });
      }
      if (path === "/vnicAttachments") return jsonResponse([{ vnicId: "vnic1", instanceId: "i", lifecycleState: "ATTACHED" }]);
      if (path === "/vnics/vnic1") return jsonResponse({ id: "vnic1", isPrimary: true, privateIp: "10.0.0.2" });
      if (path === "/privateIps") return jsonResponse([{ id: "pip1", isPrimary: true }]);
      if (path === "/publicIps/actions/getByPrivateIpId") return jsonResponse({ code: "NotAuthorizedOrNotFound", message: "none" }, 404);
      if (path === "/publicIps" && method === "POST") return jsonResponse({ id: `pub${created}`, ipAddress: given[created++] });
      return jsonResponse({});
    },
    () =>
      apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/instances/ocid1.instance.oc1..i/change-ip`, {
        method: "POST",
        headers: p.auth,
        body: { cidrList: ["152.67.0.0/16"], dns: { record: "vm.example.com" } },
      })
  );
  assert.equal(res.status, 200);
  assert.equal(res.data.ip, "152.67.3.4");
  assert.equal(res.data.attempts, 2);
  assert.match(res.data.dns.error, /Record already exists/, "an HTTP 200 with success:false is still a failed DNS sync");
});

// ============================================================================
// 2026-12 代码审查修复的回归测试
// ============================================================================
test("review fix 1 & 8: a manual run is kept alive by waitUntil, and the cron handler itself waits for its tasks", async () => {
  const p = await bootPanel();
  await withMockFetch(
    async (input, init) => {
      const { method, path } = await readRequest(input, init);
      return launchReadsMock(path, method) ?? jsonResponse({ code: "InternalError", message: "Out of host capacity." }, 500);
    },
    async () => {
      const taskId = await createLaunchTask(p, { availabilityDomain: "AD-1" });

      // 页面中途关掉时平台会取消请求；交给 waitUntil 的这一轮还能再跑 30 秒，把锁释放掉
      const handed = [];
      const ctx = { waitUntil: (promise) => handed.push(promise) };
      const run = await apiJson(p.env, ctx, `/api/tasks/${taskId}/run`, { method: "POST", headers: p.auth });
      assert.equal(run.status, 200);
      assert.equal(handed.length, 1, "the run must be registered with waitUntil");
      assert.equal(p.db.tasks.get(taskId).locked_until, null);

      p.db.tasks.patch(taskId, { next_run_at: 0 });
      await worker.scheduled({ scheduledTime: 61_000 }, p.env, { waitUntil() {} });
      assert.equal(p.db.tasks.get(taskId).attempt_count, 2, "scheduled() must not return before its tasks ran");
    }
  );
});

test("review fix 2: the Telegram webhook answers only after the requested action has finished", async () => {
  const p = await bootPanel();
  let secretToken = "";
  let sent = 0;
  let releaseSend;
  const sendGate = new Promise((r) => {
    releaseSend = r;
  });
  await withMockFetch(
    async (input, init) => {
      const { u, body } = await readRequest(input, init);
      if (u.pathname.endsWith("/setWebhook")) secretToken = body.secret_token;
      if (u.pathname.endsWith("/sendMessage")) {
        await sendGate;
        sent++;
      }
      return jsonResponse({ ok: true, result: {} });
    },
    async () => {
      const put = (key, value) => apiJson(p.env, p.ctx, "/api/sys", { method: "PUT", headers: p.auth, body: { key, value } });
      await put("notify.tg_bot_token", "123:TOKEN");
      await put("notify.tg_chat_id", "10001");
      await apiJson(p.env, p.ctx, "/api/tg/webhook-config", {
        method: "POST",
        headers: p.auth,
        body: { origin: "https://panel.example.com" },
      });
      assert.ok(secretToken);

      const answer = apiJson(p.env, p.ctx, "/api/tg/webhook", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": secretToken },
        body: { update_id: 1, message: { chat: { id: 10001 }, from: { is_bot: false }, text: "/help" } },
      });
      // 应答之后的 waitUntil 只有 30 秒；应答之前、连接还在时没有这个限制，换 IP 这类操作才不会被掐在半路
      const first = await Promise.race([
        answer.then(() => "answered"),
        new Promise((r) => setTimeout(() => r("still working"), 50)),
      ]);
      assert.equal(first, "still working");
      releaseSend();
      assert.equal((await answer).status, 200);
      assert.equal(sent, 1);
    }
  );
});

test("review fix 3 & 5: /api/cfgs/:id routes answer 404 for an unknown config, and 400 plus a log line when the work fails", async () => {
  const p = await bootPanel();
  for (const path of ["/api/cfgs/cfg_missing/instances", "/api/cfgs/cfg_missing/route-tables"]) {
    const missing = await apiJson(p.env, p.ctx, path, { headers: p.auth });
    assert.equal(missing.status, 404, path);
    assert.match(missing.data.error, /配置不存在/);
  }

  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    for (const route of ["instances", "route-tables"]) {
      const failed = await withMockFetch(
        async () => jsonResponse({ code: "InternalError", message: "boom from OCI" }, 500),
        () => apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/${route}`, { headers: p.auth })
      );
      assert.equal(failed.status, 400, route);
      assert.match(failed.data.error, /boom from OCI/);
      assert.ok(
        logged.some((line) => line.includes(`/${route}`) && line.includes("boom from OCI")),
        `a failing ${route} request must leave a line in the Workers log`
      );
    }
  } finally {
    console.error = realError;
  }
});

test("review fix 7: a security rule cannot be deleted by index alone", async () => {
  const p = await bootPanel();
  let updates = 0;
  const res = await withMockFetch(
    async (input, init) => {
      const { method } = await readRequest(input, init);
      if (method === "PUT") updates++;
      return jsonResponse({ id: "sl1", ingressSecurityRules: [{ protocol: "6", source: "0.0.0.0/0" }], egressSecurityRules: [] });
    },
    // 部署前就开着、没刷新的旧页面不会带规则指纹
    () =>
      apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/security-lists/sl1/rules?direction=ingress&index=0`, {
        method: "DELETE",
        headers: p.auth,
      })
  );
  assert.equal(res.status, 400);
  assert.match(res.data.error, /刷新/);
  assert.equal(updates, 0);
});

test("review fix 4: a tick stays within 50 external requests even when launches succeed on the last try", async () => {
  const p = await bootPanel();
  let calls = 0;
  let flexLaunches = 0;
  await withMockFetch(
    async (input, init) => {
      const { method, path, body, oci } = await readRequest(input, init);
      calls++;
      if (!oci) return jsonResponse({ ok: true, result: {} });
      const read = launchReadsMock(path, method);
      if (read) return read;
      // ARM 每轮试到第三次才成功；AMD 一直没货
      if (path === "/instances" && body.shape.endsWith(".Flex") && ++flexLaunches % 3 === 0) {
        return jsonResponse({ id: "ocid1.instance.oc1..ok", displayName: "vm" });
      }
      return jsonResponse({ code: "InternalError", message: "Out of host capacity." }, 500);
    },
    async () => {
      // 每次开机成功发 3 个通知：Telegram、放货面板、频道
      const put = (key, value) => apiJson(p.env, p.ctx, "/api/sys", { method: "PUT", headers: p.auth, body: { key, value } });
      await put("notify.tg_bot_token", "123:TOKEN");
      await put("notify.tg_chat_id", "10001");
      await put("notify.boot_token", "boot-token");
      await apiJson(p.env, p.ctx, "/api/sys/notify-channel", { method: "POST", headers: p.auth, body: { enabled: true } });
      const ids = [];
      for (const shape of ["ARM", "AMD", "ARM"]) ids.push(await createLaunchTask(p, { shape, targetCount: 3 }));
      ids.forEach((id, i) => p.db.tasks.patch(id, { next_run_at: i + 1 }));

      calls = 0;
      await runCronTick(p);
      assert.ok(calls <= 50, `one tick made ${calls} external requests`);
      assert.equal(p.db.tasks.has(ids[0]), false, "the first task got all 3 instances and is finished");
      const last = p.db.tasks.get(ids[2]);
      assert.ok(last.success_count >= 1 && last.success_count < 3, "the last task launches what the budget allows, then continues next tick");
      assert.ok(last.next_run_at <= Date.now(), "a launch task cut short by the subrequest limit stays due for the next tick");

      // 下一轮 Cron 应立刻把被预算截断的那台抢完，而之前因没货退避的 AMD 任务仍保持等待
      await runCronTick(p);
      assert.equal(p.db.tasks.has(ids[2]), false, "the deferred launch task finishes on the very next tick");
      assert.equal(p.db.tasks.get(ids[1]).attempt_count, 1, "the capacity-failed AMD task keeps its normal backoff");
    }
  );
});

test("review fix 4b: raising SUBREQUEST_BUDGET for Workers Paid also raises SUBREQUEST_LIMIT", () => {
  const src = fs.readFileSync("dist/index.js", "utf8");
  const start = src.indexOf("// src/lib/runner.ts");
  const end = src.indexOf("var LOCK_MS =", start);
  assert.ok(start > 0 && end > start, "runner budget constants block must exist");
  const paidBlock = src.slice(start, end).replace(/var SUBREQUEST_BUDGET = \d+;/, "var SUBREQUEST_BUDGET = 500;");
  const { budget, limit } = new Function(`${paidBlock}\nreturn { budget: SUBREQUEST_BUDGET, limit: SUBREQUEST_LIMIT };`)();
  assert.equal(budget, 500);
  assert.ok(limit >= budget, `SUBREQUEST_LIMIT (${limit}) must grow with SUBREQUEST_BUDGET (${budget})`);
});

test("review fix 4c: non-CIDR IP tasks with DNS sync stay within 50 external requests per tick", async () => {
  const p = await bootPanel();
  const realSetTimeout = globalThis.setTimeout;
  // 加速 waitRelease 的 1200ms 轮询等待，不改变真实请求次数
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 1200 ? 0 : ms, ...args);
  let calls = 0;
  let created = 0;
  let dnsUpdates = 0;
  const pollsNeeded = [3, 4, 8];
  let taskIdx = -1;
  let pollsLeft = 0;
  let publicIp = { id: "pub0", ipAddress: "9.9.9.0" };
  try {
    await withMockFetch(
      async (input, init) => {
        const { u, method, path, oci } = await readRequest(input, init);
        calls++;
        if (!oci) {
          if (u.hostname === "api.cloudflare.com") {
            if (method === "GET" && path.endsWith("/zones")) {
              return jsonResponse({ success: true, result: [{ id: "z1", name: "example.com" }], result_info: { page: 1, total_pages: 1 } });
            }
            if (method === "GET" && path.endsWith("/dns_records")) {
              return jsonResponse({ success: true, result: [{ id: "r1", type: "A", name: "vm.example.com", content: "9.9.9.0" }] });
            }
            if (method === "PUT" && path.includes("/dns_records/")) dnsUpdates++;
            return jsonResponse({ success: true, result: { id: "r1" } });
          }
          return jsonResponse({ ok: true, result: {} });
        }
        if (path === "/vnicAttachments") {
          taskIdx++;
          publicIp = { id: `pub_init_${taskIdx}`, ipAddress: `9.9.9.${taskIdx}` };
          return jsonResponse([{ vnicId: "vnic1", instanceId: `i${taskIdx}`, lifecycleState: "ATTACHED" }]);
        }
        if (path === "/vnics/vnic1") return jsonResponse({ id: "vnic1", isPrimary: true, privateIp: "10.0.0.2" });
        if (path === "/privateIps") return jsonResponse([{ id: "pip1", isPrimary: true }]);
        if (path === "/publicIps/actions/getByPrivateIpId") {
          if (pollsLeft > 0) {
            pollsLeft--;
            if (pollsLeft === 0) publicIp = null;
          }
          return publicIp ? jsonResponse(publicIp) : jsonResponse({ code: "NotAuthorizedOrNotFound", message: "none" }, 404);
        }
        if (path.startsWith("/publicIps/") && method === "DELETE") {
          pollsLeft = pollsNeeded[taskIdx] ?? 1;
          return new Response(null, { status: 204 });
        }
        if (path === "/publicIps" && method === "POST") {
          publicIp = { id: `pub${++created}`, ipAddress: `1.2.3.${created}` };
          return jsonResponse(publicIp);
        }
        if (path.startsWith("/instances/")) return jsonResponse({ id: path.slice(11), displayName: "vm" });
        return jsonResponse({});
      },
      async () => {
        const put = (key, value) => apiJson(p.env, p.ctx, "/api/sys", { method: "PUT", headers: p.auth, body: { key, value } });
        await put("notify.tg_bot_token", "123:TOKEN");
        await put("notify.tg_chat_id", "10001");
        await put("dns.cf_token", "cf-token");
        const ids = [];
        for (let i = 0; i < 3; i++) {
          const res = await apiJson(p.env, p.ctx, `/api/cfgs/${p.cfg.id}/ip-tasks`, {
            method: "POST",
            headers: p.auth,
            body: { instanceId: `ocid1.instance.oc1..i${i}`, dnsRecord: "vm.example.com" },
          });
          assert.equal(res.status, 200);
          ids.push(res.data.id);
        }
        ids.forEach((id, i) => p.db.tasks.patch(id, { next_run_at: i + 1 }));

        calls = 0;
        await runCronTick(p);
        assert.ok(calls <= 50, `one tick made ${calls} external requests`);
        assert.equal(dnsUpdates, 2, "the two IP tasks that ran both synced Cloudflare DNS");
        assert.equal(p.db.tasks.get(ids[0]).attempt_count, 1);
        assert.equal(p.db.tasks.get(ids[1]).attempt_count, 1);
        assert.equal(p.db.tasks.get(ids[2]).attempt_count, 0, "the third DNS-synced IP task waits for the next tick instead of crossing 50 requests");
        assert.ok(p.db.tasks.get(ids[2]).next_run_at <= Date.now(), "the deferred IP task stays due");
      }
    );
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});


