import test from "node:test";
import assert from "node:assert/strict";
import {
  applyTokenToCookie, buildQuickCookies, cookieAppliesToHost, cookieUrl, createSnapshot,
  formatExpiration, jwtExpiration, parseImportInput, parseSnapshot, patchSnapshotCookies,
  planCookie, renameDetails, resolveSnapshotTokenTarget, summarizePlan
} from "../cookie-model.js";

const source = {
  name: "session",
  value: "abc",
  domain: ".dev.example.com",
  path: "/",
  hostOnly: false,
  secure: true,
  httpOnly: true,
  sameSite: "no_restriction",
  session: true
};

test("快照只包含可迁移数据并可解析", () => {
  const snapshot = createSnapshot([{ ...source, storeId: "0", size: 20 }], "https://dev.example.com/page", "调试登录态");
  assert.equal(snapshot.source, "dev.example.com");
  assert.equal(snapshot.cookies[0].storeId, undefined);
  assert.deepEqual(parseSnapshot(JSON.stringify(snapshot)).cookies, snapshot.cookies);
  assert.throws(() => parseSnapshot('{"cookies":[]}'), /Cookie Relay v1/);
});

test("主域 Cookie 可用于子域，hostOnly 仅限精确域名", () => {
  assert.equal(cookieAppliesToHost(source, "api.dev.example.com", "https:"), true);
  assert.equal(cookieAppliesToHost({ ...source, hostOnly: true }, "api.dev.example.com", "https:"), false);
  assert.equal(cookieAppliesToHost(source, "dev.example.com", "http:"), false);
});

test("导入 localhost 时显式转换 Secure 与 SameSite", () => {
  const item = planCookie(source, "http://localhost:3000/", "0");
  assert.equal(item.status, "ready");
  assert.equal(item.details.url, "http://localhost:3000/");
  assert.equal(item.details.domain, undefined);
  assert.equal(item.details.secure, false);
  assert.equal(item.details.sameSite, "lax");
  assert.deepEqual(item.changes, ["Secure → 关闭", "SameSite=None → Lax", "域名 → localhost"]);
});

test("HTTPS 目标上 SameSite=None 必须同时开启 Secure", () => {
  const item = planCookie({ ...source, secure: false }, "https://stage.example.com/", "0");
  assert.equal(item.details.secure, true);
  assert.ok(item.changes.includes("Secure → 开启"));
});

test("带安全前缀或分区属性的 Cookie 不会误写入", () => {
  assert.equal(planCookie({ ...source, name: "__Host-session" }, "http://localhost/", "0").status, "unsupported");
  assert.equal(planCookie({ ...source, partitionKey: { topLevelSite: "https://example.com" } }, "https://stage.example.com/", "0").status, "unsupported");
});

test("冲突策略同时处理目标站点和快照内部的同名条目", () => {
  const first = planCookie(source, "https://local.example.com/", "0");
  const second = planCookie({ ...source, domain: ".example.com", value: "other" }, "https://local.example.com/", "0");
  assert.deepEqual(summarizePlan([first, second], [], "skip").map((item) => item.action), ["write", "skip"]);
  assert.deepEqual(summarizePlan([first, second], [], "skip", new Set([1])).map((item) => item.action), ["write", "write"]);
  assert.deepEqual(summarizePlan([first], [{ name: "session", domain: "local.example.com", path: "/" }], "overwrite").map((item) => item.action), ["write"]);
  assert.deepEqual(summarizePlan([first], [{ name: "session", domain: "local.example.com", path: "/" }], "skip").map((item) => item.action), ["skip"]);
});

test("JWT 仅解析合法数字 exp，普通 Cookie 值不误判", () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1893456000 })).toString("base64url");
  const token = `eyJhbGciOiJIUzI1NiJ9.${payload}.signature`;
  assert.equal(jwtExpiration(token), 1893456000);
  assert.equal(jwtExpiration(encodeURIComponent(token)), 1893456000);
  assert.equal(jwtExpiration("ordinary-session-value"), null);
  const invalid = Buffer.from(JSON.stringify({ exp: "1893456000" })).toString("base64url");
  assert.equal(jwtExpiration(`header.${invalid}.signature`), null);
});

test("到期时间同时提供相对与本地日期", () => {
  const future = formatExpiration(1893456000, 1893452400000);
  assert.equal(future.relative, "剩余 1 小时");
  assert.match(future.absolute, /2030/);
  const past = formatExpiration(1893456000, 1893459600000);
  assert.equal(past.relative, "已过期 1 小时");
});

test("重命名保持原 Cookie 作用域与属性", () => {
  const cookie = { ...source, path: "/app", session: false, expirationDate: 1893456000 };
  const details = renameDetails(cookie, "new-session", "https://dev.example.com/", "0");
  assert.equal(cookieUrl(cookie, "https://dev.example.com/"), "https://dev.example.com/app");
  assert.equal(details.name, "new-session");
  assert.equal(details.domain, cookie.domain);
  assert.equal(details.expirationDate, cookie.expirationDate);
  assert.equal(details.httpOnly, true);
});

function makeJwt(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.sig_part`;
}

test("parseImportInput 自动识别快照 JSON、Cookie 键值对与裸 Token", () => {
  const snap = createSnapshot([source], "https://dev.example.com/", "t");
  assert.equal(parseImportInput(JSON.stringify(snap)).kind, "snapshot");

  const singlePair = parseImportInput("session=abc123");
  assert.equal(singlePair.kind, "pairs");
  assert.deepEqual(singlePair.pairs, [{ name: "session", value: "abc123" }]);

  const multiPair = parseImportInput("Cookie: a=1; b=2=3");
  assert.equal(multiPair.kind, "pairs");
  assert.deepEqual(multiPair.pairs, [{ name: "a", value: "1" }, { name: "b", value: "2=3" }]);

  const jwt = makeJwt({ exp: 1893456000 });
  const bare = parseImportInput(`  ${jwt}\n`);
  assert.equal(bare.kind, "token");
  assert.equal(bare.token, jwt);
  assert.equal(bare.jwtExp, 1893456000);

  const bearer = parseImportInput(`Bearer ${jwt}`);
  assert.equal(bearer.kind, "token");
  assert.equal(bearer.token, jwt);

  const base64 = parseImportInput("YWJjZGVm==");
  assert.equal(base64.kind, "token");
  assert.equal(base64.token, "YWJjZGVm==");

  assert.throws(() => parseImportInput("   "), /请输入或粘贴内容/);
  assert.throws(() => parseImportInput("not a valid token"), /无法识别的格式/);
});

test("applyTokenToCookie 同步 JWT 过期时间或清除已过期值", () => {
  const newExp = 1900000000;
  const jwt = makeJwt({ exp: newExp });
  const updated = applyTokenToCookie({ ...source, session: true }, jwt, 1700000000);
  assert.equal(updated.value, jwt);
  assert.equal(updated.session, false);
  assert.equal(updated.expirationDate, newExp);

  const expiredCookie = { ...source, session: false, expirationDate: 1600000000 };
  const cleared = applyTokenToCookie(expiredCookie, "opaque-token", 1700000000);
  assert.equal(cleared.value, "opaque-token");
  assert.equal(cleared.session, true);
  assert.equal(cleared.expirationDate, undefined);
});

test("resolveSnapshotTokenTarget 优先记忆名称，否则仅在唯一 JWT 时自动命中", () => {
  const jwt1 = makeJwt({ exp: 1900000000 });
  const jwt2 = makeJwt({ exp: 1600000000 });
  const snapOne = createSnapshot([source, { ...source, name: "auth", value: jwt1 }], "https://a.example.com/", "s1");
  assert.equal(resolveSnapshotTokenTarget({ snapshot: snapOne }).autoName, "auth");

  const snapTwo = createSnapshot([
    { ...source, name: "a", value: jwt1 },
    { ...source, name: "b", value: jwt2 }
  ], "https://a.example.com/", "s2");
  const multi = resolveSnapshotTokenTarget({ snapshot: snapTwo }, 1700000000);
  assert.equal(multi.autoName, null);
  assert.equal(multi.candidates[0].name, "b");

  const remembered = resolveSnapshotTokenTarget({ snapshot: snapTwo, tokenCookieName: "a" }, 1700000000);
  assert.equal(remembered.autoName, "a");

  const snapNone = createSnapshot([source], "https://a.example.com/", "s3");
  const none = resolveSnapshotTokenTarget({ snapshot: snapNone }, 1700000000);
  assert.equal(none.autoName, null);
  assert.equal(none.candidates[0].name, "session");
});

test("patchSnapshotCookies 支持替换单条 Token 与更新/追加键值对", () => {
  const jwt = makeJwt({ exp: 1900000000 });
  const snap = createSnapshot([source], "https://dev.example.com/", "s");
  const patched = patchSnapshotCookies(snap, { kind: "token", token: jwt, jwtExp: 1900000000 }, "session", 1700000000);
  assert.deepEqual(patched.updatedNames, ["session"]);
  assert.equal(patched.snapshot.cookies[0].value, jwt);
  assert.equal(patched.snapshot.cookies[0].expirationDate, 1900000000);

  const pairs = patchSnapshotCookies(snap, { kind: "pairs", pairs: [{ name: "session", value: "v2" }, { name: "extra", value: "1" }] }, null, 1700000000);
  assert.deepEqual(pairs.updatedNames, ["session", "extra"]);
  assert.equal(pairs.snapshot.cookies.length, 2);
  assert.equal(pairs.snapshot.cookies[1].name, "extra");

  assert.throws(() => patchSnapshotCookies(snap, { kind: "token", token: jwt, jwtExp: 1900000000 }, "missing"), /未找到 Cookie/);
});

test("buildQuickCookies 继承已有属性并为新 Cookie 提供默认值", () => {
  const jwt = makeJwt({ exp: 1900000000 });
  const existing = [{ ...source, name: "auth", path: "/api", storeId: "0" }];
  const built = buildQuickCookies([{ name: "auth", value: jwt }, { name: "fresh", value: "v" }], existing, "https://local.example.com/", 1700000000);
  assert.equal(built.cookies[0].path, "/api");
  assert.equal(built.cookies[0].httpOnly, true);
  assert.equal(built.cookies[0].expirationDate, 1900000000);
  assert.equal(built.cookies[0].storeId, undefined);
  assert.equal(built.cookies[1].domain, "local.example.com");
  assert.equal(built.cookies[1].hostOnly, true);
  assert.equal(built.cookies[1].session, true);
});
