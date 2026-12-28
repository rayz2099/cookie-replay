export const FORMAT = "cookie-relay";
export const VERSION = 1;

const FIELDS = [
  "name", "value", "domain", "path", "secure", "httpOnly", "sameSite",
  "hostOnly", "session", "expirationDate", "partitionKey"
];

// 只保存迁移所需字段，避免把浏览器内部状态混入可复用快照。
export function createSnapshot(cookies, sourceUrl, name = "") {
  const url = new URL(sourceUrl);
  return {
    format: FORMAT,
    version: VERSION,
    name,
    source: url.hostname,
    createdAt: new Date().toISOString(),
    cookies: cookies.map((cookie) => Object.fromEntries(
      FIELDS.filter((field) => cookie[field] !== undefined)
        .map((field) => [field, cookie[field]])
    ))
  };
}

// 导入前检查结构，避免把任意 JSON 当作 Cookie 写入浏览器。
export function parseSnapshot(text) {
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch {
    throw new Error("JSON 格式无效");
  }
  if (snapshot?.format !== FORMAT || snapshot.version !== VERSION || !Array.isArray(snapshot.cookies)) {
    throw new Error("仅支持 Cookie Relay v1 快照");
  }
  if (snapshot.cookies.some((cookie) =>
    !cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string" ||
    typeof cookie.domain !== "string" || typeof cookie.path !== "string" || !cookie.path.startsWith("/")
  )) {
    throw new Error("快照包含无效 Cookie 字段");
  }
  return snapshot;
}

// 同一站点可能同时拥有主域和子域 Cookie，需按浏览器作用域筛选。
export function cookieAppliesToHost(cookie, host, protocol) {
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  const sameHost = host === domain;
  const domainMatch = !cookie.hostOnly && host.endsWith(`.${domain}`);
  return (sameHost || domainMatch) && !(protocol === "http:" && cookie.secure);
}

export function cookieKey(cookie) {
  return `${cookie.name}\u0000${cookie.domain.replace(/^\./, "").toLowerCase()}\u0000${cookie.path}`;
}

// 解析 JWT payload 仅用于识别与展示声明，不做签名校验。
function parseJwtPayload(value) {
  if (typeof value !== "string") return null;
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  const parts = decoded.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(normalized.length + ((4 - normalized.length % 4) % 4), "=");
    const payload = JSON.parse(atob(padded));
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

// JWT 只用于展示过期声明；payload 未经签名校验，不参与导入决策。
export function jwtExpiration(value) {
  const payload = parseJwtPayload(value);
  return payload && Number.isFinite(payload.exp) && payload.exp >= 0 ? payload.exp : null;
}

export function findJwtCookies(cookies) {
  return cookies.filter((cookie) => parseJwtPayload(cookie.value) !== null);
}

// 统一识别快照 JSON、Cookie 键值对串与裸 Token，减少手动切换导入方式。
export function parseImportInput(text) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) throw new Error("请输入或粘贴内容");
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return { kind: "snapshot", snapshot: parseSnapshot(trimmed) };
  }
  const stripped = trimmed.replace(/^\s*cookie\s*:\s*/i, "");
  const segments = stripped.split(/[;\r\n]+/).map((item) => item.trim()).filter(Boolean);
  const pairPattern = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)=(.+)$/;
  if (segments.length > 0 && segments.every((segment) => {
    const match = segment.match(pairPattern);
    if (!match || match[2].includes(";")) return false;
    // 单段时排除纯 = 填充，避免把 base64 Token 误判成 name=value。
    return !(segments.length === 1 && /^=+$/.test(match[2]));
  })) {
    const pairs = segments.map((segment) => {
      const idx = segment.indexOf("=");
      return { name: segment.slice(0, idx), value: segment.slice(idx + 1) };
    });
    return { kind: "pairs", pairs };
  }
  const token = trimmed.replace(/^\s*bearer\s+/i, "").trim();
  if (token && !/[\s;]/.test(token)) {
    return { kind: "token", token, jwtExp: jwtExpiration(token) };
  }
  throw new Error("无法识别的格式，请粘贴快照 JSON、Cookie 键值对或 Token");
}

// 替换值时同步过期时间，避免新 JWT 仍被旧 Cookie 过期时间拦下。
export function applyTokenToCookie(cookie, newValue, nowSec = Date.now() / 1000) {
  const next = { ...cookie, value: newValue };
  const exp = jwtExpiration(newValue);
  if (exp !== null) {
    next.session = false;
    next.expirationDate = exp;
  } else if (next.expirationDate !== undefined && next.expirationDate <= nowSec) {
    delete next.expirationDate;
    next.session = true;
  }
  return next;
}

function dedupeByName(cookies) {
  const seen = new Set();
  return cookies.filter((cookie) => {
    if (seen.has(cookie.name)) return false;
    seen.add(cookie.name);
    return true;
  });
}

function pickExistingCookie(existingCookies, name, host) {
  const matches = existingCookies.filter((cookie) => cookie.name === name);
  if (!matches.length) return null;
  return matches.sort((a, b) => {
    const aExact = a.domain.replace(/^\./, "").toLowerCase() === host ? 0 : 1;
    const bExact = b.domain.replace(/^\./, "").toLowerCase() === host ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    const aRoot = a.path === "/" ? 0 : 1;
    const bRoot = b.path === "/" ? 0 : 1;
    return aRoot - bRoot;
  })[0];
}

// 优先继承当前站点同名 Cookie 的作用域与安全属性，减少手动补字段。
export function buildQuickCookies(pairs, existingCookies, targetUrl, nowSec = Date.now() / 1000) {
  const url = new URL(targetUrl);
  const host = url.hostname.toLowerCase();
  const cookies = pairs.map(({ name, value }) => {
    const existing = pickExistingCookie(existingCookies, name, host);
    if (existing) {
      const base = Object.fromEntries(
        FIELDS.filter((field) => existing[field] !== undefined)
          .map((field) => [field, existing[field]])
      );
      return applyTokenToCookie(base, value, nowSec);
    }
    const created = {
      name,
      value,
      domain: url.hostname,
      path: "/",
      hostOnly: true,
      secure: url.protocol === "https:",
      httpOnly: false,
      sameSite: "lax"
    };
    const exp = jwtExpiration(value);
    if (exp !== null && exp > nowSec) {
      created.session = false;
      created.expirationDate = exp;
    } else {
      created.session = true;
    }
    return created;
  });
  return {
    format: FORMAT,
    version: VERSION,
    name: "快速导入",
    source: url.hostname,
    createdAt: new Date(nowSec * 1000).toISOString(),
    cookies
  };
}

// 记住上次替换的 Cookie 名，否则仅在快照含唯一 JWT 时自动命中。
export function resolveSnapshotTokenTarget(profile, nowSec = Date.now() / 1000) {
  const cookies = profile.snapshot?.cookies || [];
  if (profile.tokenCookieName) {
    const matched = cookies.find((cookie) => cookie.name === profile.tokenCookieName);
    if (matched) return { autoName: profile.tokenCookieName, candidates: [matched] };
  }
  const uniqueJwt = dedupeByName(findJwtCookies(cookies));
  if (uniqueJwt.length === 1) {
    return { autoName: uniqueJwt[0].name, candidates: uniqueJwt };
  }
  const sortedJwt = [...uniqueJwt].sort((a, b) => {
    const aExp = jwtExpiration(a.value);
    const bExp = jwtExpiration(b.value);
    const aExpired = aExp !== null && aExp <= nowSec ? 0 : 1;
    const bExpired = bExp !== null && bExp <= nowSec ? 0 : 1;
    return aExpired - bExpired;
  });
  const candidates = dedupeByName([...sortedJwt, ...cookies]);
  return { autoName: null, candidates };
}

export function patchSnapshotCookies(snapshot, parsed, targetCookieName = null, nowSec = Date.now() / 1000) {
  const cookies = snapshot.cookies.map((cookie) => ({ ...cookie }));
  const updatedNames = [];
  if (parsed.kind === "pairs") {
    for (const { name, value } of parsed.pairs) {
      let matched = false;
      for (let i = 0; i < cookies.length; i++) {
        if (cookies[i].name === name) {
          cookies[i] = applyTokenToCookie(cookies[i], value, nowSec);
          matched = true;
        }
      }
      if (!matched) {
        const added = {
          name,
          value,
          domain: snapshot.source,
          path: "/",
          hostOnly: true,
          secure: true,
          httpOnly: false,
          sameSite: "lax"
        };
        const exp = jwtExpiration(value);
        if (exp !== null && exp > nowSec) {
          added.session = false;
          added.expirationDate = exp;
        } else {
          added.session = true;
        }
        cookies.push(added);
      }
      if (!updatedNames.includes(name)) updatedNames.push(name);
    }
  } else if (parsed.kind === "token") {
    if (!targetCookieName) throw new Error("请指定要替换的 Cookie 名称");
    let matched = false;
    for (let i = 0; i < cookies.length; i++) {
      if (cookies[i].name === targetCookieName) {
        cookies[i] = applyTokenToCookie(cookies[i], parsed.token, nowSec);
        matched = true;
      }
    }
    if (!matched) throw new Error(`快照中未找到 Cookie：${targetCookieName}`);
    updatedNames.push(targetCookieName);
  } else {
    throw new Error("不支持的更新格式");
  }
  return {
    snapshot: { ...snapshot, createdAt: new Date(nowSec * 1000).toISOString(), cookies },
    updatedNames
  };
}

export function formatExpiration(seconds, now = Date.now()) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return null;
  const distance = Math.abs(date.getTime() - now) / 1000;
  const [amount, unit] = distance < 60 ? [Math.ceil(distance), "秒"]
    : distance < 3600 ? [Math.ceil(distance / 60), "分钟"]
      : distance < 86400 ? [Math.ceil(distance / 3600), "小时"]
        : [Math.ceil(distance / 86400), "天"];
  const relative = date.getTime() <= now ? `已过期 ${amount} ${unit}` : `剩余 ${amount} ${unit}`;
  const absolute = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false
  }).format(date);
  return { relative, absolute };
}

// 删除 API 通过 URL 定位作用域，使用 Cookie 自身域名和路径避免命中同名邻居。
export function cookieUrl(cookie, tabUrl) {
  const scheme = cookie.secure ? "https:" : new URL(tabUrl).protocol;
  const domain = cookie.domain.replace(/^\./, "");
  return `${scheme}//${domain}${cookie.path}`;
}

export function renameDetails(cookie, name, tabUrl, storeId) {
  const details = {
    url: cookieUrl(cookie, tabUrl), name, value: cookie.value, path: cookie.path,
    secure: cookie.secure, httpOnly: cookie.httpOnly, storeId
  };
  if (!cookie.hostOnly) details.domain = cookie.domain;
  if (cookie.sameSite && cookie.sameSite !== "unspecified") details.sameSite = cookie.sameSite;
  if (!cookie.session && Number.isFinite(cookie.expirationDate)) details.expirationDate = cookie.expirationDate;
  return details;
}

// HTTP 开发环境无法接收 Secure / SameSite=None；转换结果会在预览中明示。
export function planCookie(cookie, targetUrl, storeId) {
  const target = new URL(targetUrl);
  const host = target.hostname.toLowerCase();
  const changes = [];
  if (cookie.partitionKey) {
    return { status: "unsupported", reason: "分区 Cookie 暂不支持跨站迁移", cookie };
  }
  if (target.protocol === "http:" && (cookie.name.startsWith("__Secure-") || cookie.name.startsWith("__Host-"))) {
    return { status: "unsupported", reason: "此前缀要求 HTTPS，无法导入当前 HTTP 站点", cookie };
  }
  const sameSite = target.protocol === "http:" && cookie.sameSite === "no_restriction"
    ? "lax" : cookie.sameSite;
  const secure = target.protocol === "https:" &&
    (Boolean(cookie.secure) || sameSite === "no_restriction" || cookie.name.startsWith("__Secure-") || cookie.name.startsWith("__Host-"));
  if (cookie.secure && !secure) changes.push("Secure → 关闭");
  if (!cookie.secure && secure) changes.push("Secure → 开启");
  if (cookie.sameSite !== sameSite) changes.push("SameSite=None → Lax");
  if (cookie.domain.replace(/^\./, "") !== host) changes.push(`域名 → ${host}`);
  if (cookie.name.startsWith("__Host-") && (cookie.path !== "/" || !cookie.hostOnly)) {
    return { status: "unsupported", reason: "__Host- Cookie 必须为根路径且仅限当前主机", cookie };
  }

  const details = {
    url: `${target.protocol}//${target.host}/`,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path,
    secure,
    httpOnly: Boolean(cookie.httpOnly),
    storeId
  };
  if (!cookie.hostOnly && host !== "localhost" && !/^[\d.]+$/.test(host)) {
    details.domain = host;
  }
  if (sameSite && sameSite !== "unspecified") details.sameSite = sameSite;
  if (!cookie.session && Number.isFinite(cookie.expirationDate)) {
    if (cookie.expirationDate <= Date.now() / 1000) {
      return { status: "unsupported", reason: "Cookie 已过期", cookie };
    }
    details.expirationDate = cookie.expirationDate;
  }
  return {
    status: "ready",
    cookie,
    details,
    changes,
    identity: cookieKey({ name: cookie.name, domain: host, path: cookie.path })
  };
}

export function summarizePlan(plan, existing, policy, selected = new Set(plan.map((_, index) => index))) {
  const keys = new Set(existing.map(cookieKey));
  return plan.map((item, index) => {
    if (item.status !== "ready") return item;
    const conflict = keys.has(item.identity);
    const action = conflict && policy === "skip" ? "skip" : "write";
    if (selected.has(index) && action === "write") keys.add(item.identity);
    return { ...item, conflict, action };
  });
}
