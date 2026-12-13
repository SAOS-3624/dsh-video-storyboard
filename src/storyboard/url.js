/**
 * url.js — 链接的判别、白名单与归一化。**零依赖叶子**，谁都能用。
 *
 * 从 fetch.js 拆出来的：`direct-url.js` 和 `fetch.js` 都要用，放在任何一边都会成环。
 * 三个函数看起来琐碎，但每一条规则都有事故背景（见各自的注释），所以它们值得单独一个文件
 * —— 改这里的规则等于改"什么算同一条视频"，不该埋在取流代码中间。
 */

/** 是不是 http(s) 链接。其它一切（含 file://、裸路径）都按本地文件处理。 */
export function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  if (!/^https?:\/\//i.test(value.trim())) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 内网/保留网段：v4 用 [基址, 前缀长度]，v6 单独判（见 `v6IsPrivate`）。 */
const V4_BLOCKS = [
  [0x00000000, 8],    // 0.0.0.0/8      "本网络"
  [0x0a000000, 8],    // 10.0.0.0/8
  [0x64400000, 10],   // 100.64.0.0/10  CGNAT
  [0x7f000000, 8],    // 127.0.0.0/8
  [0xa9fe0000, 16],   // 169.254.0.0/16 链路本地 + 云元数据
  [0xac100000, 12],   // 172.16.0.0/12
  [0xc0000000, 24],   // 192.0.0.0/24
  [0xc0000200, 24],   // 192.0.2.0/24   TEST-NET-1
  [0xc0586300, 24],   // 192.88.99.0/24 6to4 中继
  [0xc0a80000, 16],   // 192.168.0.0/16
  [0xc6120000, 15],   // 198.18.0.0/15  基准测试网段
  [0xc6336400, 24],   // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24],   // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 4],    // 224.0.0.0/4    组播
  [0xf0000000, 4],    // 240.0.0.0/4    保留 + 广播
];

/** 单标签主机名（`nas`、`router`、`intranet`）只可能解析到内网 —— 公网没有这种名字。 */
const PRIVATE_NAME = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /\.home\.arpa$/i,
];

/**
 * 归一化主机名：去方括号、去**尾随点**（`localhost.` 是合法写法，也是绕过点）。
 * 归到小写后再判，否则 `LOCALHOST` 又是一条漏网的。
 */
export function normalizeHost(hostname) {
  return String(hostname).trim().toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function v4IsPrivate(ip) {
  const n = ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
  return V4_BLOCKS.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));
}

/**
 * 把 `::ffff:7f00:1` 这类展开成 8 个 16 位组；带点分尾（`::ffff:127.0.0.1`）也吃。
 *
 * ⚠️ 点分尾永远落在**最后两组**。`[::ffff:127.0.0.1]` 走 URL 会被 WHATWG 归一成
 * `[::ffff:7f00:1]`，所以走链接这条路不暴露这个顺序问题；但 `dns.lookup()` 回来的
 * AAAA 原文就是带点的（`family:6, address:'::ffff:127.0.0.1'`），那是**解析层**
 * —— 恰是这层要拦的地方，所以顺序必须对。
 */
function expandV6(raw) {
  let ip = String(raw).replace(/^\[|\]$/g, '');
  const tail = ip.match(/(\d+\.\d+\.\d+\.\d+)$/);
  let tailGroups = [];
  if (tail) {
    const oct = tail[1].split('.').map(Number);
    if (!oct.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return null;
    tailGroups = [(oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3]];
    // 去掉点分那一段后只剩一个尾随冒号，它属于 `::`，不是分隔符
    ip = ip.slice(0, -tail[1].length).replace(/:$/, '');
  }
  const parts = ip.split('::');
  if (parts.length > 2) return null; // 两个以上 `::` 是非法写法
  const [head, rest] = parts;
  const toGroups = (s) => s.split(':').filter(Boolean)
    .map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
  const left = head ? toGroups(head) : [];
  const right = rest === undefined ? [] : toGroups(rest);
  if ([...left, ...right].some((n) => Number.isNaN(n))) return null;
  if (rest === undefined) {
    // 没有 `::`：组数必须正好凑满 8（点分尾算两组）
    return left.length + tailGroups.length === 8 ? [...left, ...tailGroups] : null;
  }
  const fill = 8 - left.length - right.length - tailGroups.length;
  if (fill < 0) return null;
  return [...left, ...Array(fill).fill(0), ...right, ...tailGroups];
}

/**
 * v6 私有判据：`::`、`::1`、fe80::/10、fc00::/7，以及**IPv4 映射/兼容地址**。
 * 最后一条是本轮事故的主角：`http://[::ffff:127.0.0.1]/` 的 hostname 是 `[::ffff:7f00:1]`，
 * 正则白名单看它就是个普通 v6，于是回环被放过去了（AploSec 2026-12-03 报告）。
 */
function v6IsPrivate(raw) {
  const g = expandV6(raw);
  if (!g) return false;
  if (g.every((x) => x === 0)) return true;                       // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if ((g[0] & 0xffc0) === 0xfe80) return true;                    // fe80::/10 链路本地
  if ((g[0] & 0xfe00) === 0xfc00) return true;                    // fc00::/7 ULA
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    // ::ffff:a.b.c.d（映射）与 ::a.b.c.d（兼容）
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return v4IsPrivate(v4);
  }
  // 64:ff9b::/96（NAT64）与 2002::/16（6to4）：地址里嵌着一段 v4，内嵌的 v4 是内网就一起拒
  if (g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return v4IsPrivate(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`);
  }
  if (g[0] === 0x2002) {
    return v4IsPrivate(`${g[1] >> 8}.${g[1] & 0xff}.${g[2] >> 8}.${g[2] & 0xff}`);
  }
  return false;
}

/** 一个字面地址是不是内网（v4 / v6 都吃，非 IP 一律 false）。 */
export function isPrivateAddress(raw) {
  const host = normalizeHost(raw);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return v4IsPrivate(host);
  if (/:/.test(host)) return v6IsPrivate(host);
  return false;
}

function hostIsPrivateLiteral(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (isPrivateAddress(host)) return true;
  if (PRIVATE_NAME.some((re) => re.test(host))) return true;
  // 没有点、又不是 IP ⇒ 单标签内网名
  if (!host.includes('.') && !/:/.test(host)) return true;
  return false;
}

/**
 * 允许的链接：只放 http(s)，且**拒绝内网地址**。
 * 理由不是洁癖 —— yt-dlp 会把链接交给 ffmpeg，一个 169.254.169.254 就能把云元数据读出来。
 *
 * 这里只判**字面量**（同步、无 IO）。域名解析出来是内网的（`nas.example.com → 10.0.0.5`）
 * 得用 `assertFetchableUrlResolved`，异步那版才是给真正要发请求的地方用的。
 */
export function assertFetchableUrl(raw) {
  const value = String(raw).trim();
  if (!isHttpUrl(value)) {
    throw new Error('only http(s) links are fetched; for a local file pass the path directly');
  }
  const { hostname } = new URL(value);
  if (hostIsPrivateLiteral(hostname)) {
    throw new Error(`refusing to fetch a private/loopback host: ${hostname}`);
  }
  return value;
}

/**
 * 同上，但**把域名解析出来再判一遍**。
 *
 * 为什么必须有这一版：字面量检查挡不住 `http://evil.example/`（A 记录指向 127.0.0.1）。
 * 发给 yt-dlp 之前必须走这里 —— 否则"守卫生效"只是错觉。
 *
 * 残留风险（已写进 SECURITY.md）：DNS rebinding（解析时公网、连接时内网）和 yt-dlp
 * 自己跟随的 30x 跳转，本层看不到。要彻底堵得在连接层过滤，成本远大于收益。
 */
export async function assertFetchableUrlResolved(raw, { lookup, env = process.env } = {}) {
  const value = assertFetchableUrl(raw);
  /**
   * Clash/Mihomo/Surge/sing-box 的 fake-ip 默认段是 198.18.0.0/15；`dns.lookup()`
   * 对任意公网域名都返回这个假地址，解析层守卫会把所有链接误判成内网。
   * 字面量检查仍然保留；这个开关只跳过“解析结果”那一层，默认关闭。
   */
  if (env.DSH_VIDEO_ALLOW_PRIVATE_HOSTS === '1') return value;
  const { hostname } = new URL(value);
  const host = normalizeHost(hostname);
  if (isPrivateAddress(host)) return value;

  const resolve = lookup ?? (await import('node:dns')).promises.lookup;
  let addrs;
  try {
    addrs = await resolve(host, { all: true, verbatim: true });
  } catch {
    return value; // 解析不了 ⇒ 握手也失败，交给 yt-dlp 报原始错误，别在这里编个假错
  }
  for (const a of Array.isArray(addrs) ? addrs : [addrs]) {
    if (a?.address && isPrivateAddress(a.address)) {
      throw new Error(`refusing to fetch ${host}: it resolves to a private host (${a.address})`);
    }
  }
  return value;
}

/**
 * 归一化链接，用来做缓存键。
 * 去掉站外跟踪参数（B 站会带一长串 spm_id_from），但**保留 `p`**（分P），否则不同 P 会撞同一个键。
 */
export function normalizeUrl(raw) {
  try {
    const url = new URL(String(raw).trim());
    url.hash = '';
    const drop = [];
    for (const key of url.searchParams.keys()) {
      if (/^(spm_id_from|vd_source|share_source|share_medium|share_plat|share_tag|timestamp|unique_k|from_source|from_spmid|bbid|ts)$/i.test(key)) {
        drop.push(key);
      }
    }
    for (const key of drop) url.searchParams.delete(key);
    url.hostname = url.hostname.toLowerCase();
    return url.toString();
  } catch {
    return String(raw).trim();
  }
}
