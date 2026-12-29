/**
 * offload.js — 把会话历史里较早的**插件自己出的图**"省略"掉，让它们不再被发出去。
 *
 * **和 `dsh-see-now/src/offload.js` 是同一份逻辑**（2026-11-06 起两边都有这张图）。
 * 两个包独立发版、不能互相 import，所以只能各存一份；改这里时**记得同步另一边**，
 * 尤其是 surface 重放的规则、`image/offload` 的校验口径、以及「只省自己的图」的判定。
 *
 * ## 为什么需要它
 *
 * 分镜图进了会话历史就跟着每一轮请求走，直到会话结束。宿主不回收 ——
 * **但宿主有一个正规机制叫 `image/offload`**：往会话日志里追加一条事件，
 * 声明"这几张图以后换成一段占位文本"，之后 `projectOffloadedImages` 会把它们
 * 替换成 `offloadedImageText`，图就不再进请求、也不会被读盘。
 *
 * 于是图文件可以安全删掉（磁盘下来），会话还能继续聊（占位文本顶上）。
 *
 * ## 为什么不用"把文件换成一张小图"
 *
 * `dsh-attachment-local` 读盘时三重校验（内容 sha256、bytes、width/height），
 * 换内容直接 `ATTACHMENT_CORRUPT` —— 比删掉更糟（删掉是 `ATTACHMENT_NOT_FOUND`，
 * 至少能看出是"文件没了"）。
 *
 * ## 代价
 *
 * 追加事件会改历史 → 前缀缓存从第一条被省略的消息起失效 → **一次性全量重算**。
 * 所以别频繁调；攒够一批再一次做完。
 */

/** 能承载图片的 surface 事件类型（宿主 `image/offload` 校验就认这两种）。 */
const IMAGE_CARRYING = new Set(['user/message', 'tool/result']);

/**
 * 本插件自己出的图的显示名。
 *
 * 会话历史里只能从 `attachment.name` / `attachmentId` 认出"是不是我们出的"——
 * 宿主没有给附件留自定义元数据。所以所有出图入口的 `name` 都要落在这些形状里：
 *   - `storyboard-<sheet>.png`（video_storyboard / video_zoom）
 *   - `subtitle-strip.jpg`（video_subtitles）
 *   - `index-<bvid>-p<page>-<n>.jpg`（video_index）
 * 改命名规则时这里必须一起改；更稳的一层是同进程交付时记下的 `attachmentId`
 * （`rememberOwnedImages`），重启后靠名字认。
 */
const OWN_IMAGE_NAME = /^(?:storyboard-\d+\.png|subtitle-strip\.jpg|index-[^/\\]+\.jpg)$/i;

/** 同进程里由本插件提交过、确认属于本插件的附件 id（重启后靠名字兜底）。 */
const ownedIds = new Set();

/**
 * 记住本插件刚提交的附件引用（`saveImage()` 返回的 `{attachmentId, name, ...}`）。
 * 去重、忽略坏数据，永不做 IO。
 */
export function rememberOwnedImages(images) {
  const list = Array.isArray(images) ? images : [images];
  for (const ref of list) {
    const id = ref?.attachmentId ?? ref?.attachment?.attachmentId;
    if (typeof id === 'string' && id) ownedIds.add(id);
  }
}

/** 一个图片块是不是本插件出的（供 `planOffload` 与单测用）。 */
export function isOwnedImage(block) {
  const attachment = block?.attachment;
  if (!attachment || typeof attachment !== 'object') return false;
  if (typeof attachment.attachmentId === 'string' && ownedIds.has(attachment.attachmentId)) return true;
  return typeof attachment.name === 'string' && OWN_IMAGE_NAME.test(attachment.name);
}

/**
 * 「刚交出去图」的回调。`attachSheetImages` 是模块级函数，够不到插件作用域里的
 * 配置和会话 id，所以走这条钩子：`apply` 时挂上，交付后触发自动省略。
 */
let afterDelivery = null;

/** 挂上交付后的钩子（插件加载时调一次）。 */
export function setDeliveryHook(fn) {
  afterDelivery = typeof fn === 'function' ? fn : null;
}

/**
 * 交付完图之后调一下：先记下这几张是本插件出的，再通知自动省略。
 * **任何异常都不能影响这张图的交付**。
 */
export function notifyDelivery(images = null) {
  try {
    if (images) rememberOwnedImages(images);
    afterDelivery?.(images);
  } catch { /* 省略绝不能影响这一轮的结果 */ }
}

/**
 * 把一条消息里的图按 depth-first 顺序摊平（宿主就是这么编号的）。
 *
 * 顺带取 `bytes` —— 那是**附件原始字节**，和 `objects/<hash>` 里的文件大小逐字节一致
 * （2026-11-06 对 70 张图核过，70/70 相同）。所以体积门槛可以用它精确算。
 *
 * `onlyOwned` 时**仍按全部图片编号**，只是不是本插件出的块不返回 ——
 * 宿主 `imageIndexes` 数的是消息里的所有图片（含用户手传的截图），跳着数会把索引全算错。
 * @param {unknown} content - 消息的 content 数组
 * @param {boolean} onlyOwned - 是否只返回本插件的图
 * @returns {Array<{index:number, bytes:number}>}
 */
function imagesIn(content, onlyOwned = true) {
  const out = [];
  let seen = 0;
  if (!Array.isArray(content)) return out;
  const visit = (blocks) => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'image') {
        const index = seen;
        seen += 1;
        if (onlyOwned && !isOwnedImage(block)) continue;
        const b = block?.attachment?.bytes;
        out.push({ index, bytes: Number.isFinite(b) && b > 0 ? b : 0 });
      } else if (Array.isArray(block.content)) {
        visit(block.content);
      }
    }
  };
  visit(content);
  return out;
}

/**
 * 重放 surface，得到"当前还在模型可见历史里"的节点，按出现顺序。
 *
 * 和 `attachments-gc.mjs` 用的是同一套规则：`append` 追加，
 * `{op:'replace',startSeq,endSeq}` 遮蔽区间后把自己追加进来。
 * @param {Array} events - 会话事件（按 seq 升序）
 * @returns {Array<{seq:number, event:object}>}
 */
function replaySurface(events) {
  const nodes = [];
  for (const e of events) {
    const op = e?.surfaceOp;
    if (op === undefined) continue;
    if (op === 'append') {
      nodes.push({ seq: e.seq, event: e });
      continue;
    }
    if (op && op.op === 'replace') {
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (nodes[i].seq >= op.startSeq && nodes[i].seq <= op.endSeq) nodes.splice(i, 1);
      }
      nodes.push({ seq: e.seq, event: e });
    }
  }
  return nodes;
}

/**
 * 已经被省略过的 (seq, index)，避免重复标记 —— 宿主会拒绝重复 target。
 * @param {Array} events
 * @returns {Set<string>} `"seq:index"`
 */
function alreadyOffloaded(events) {
  const done = new Set();
  for (const e of events) {
    if (e?.type !== 'image/offload') continue;
    const targets = e?.data?.targets;
    if (!Array.isArray(targets)) continue;
    for (const t of targets) {
      if (!t || !Array.isArray(t.imageIndexes)) continue;
      for (const i of t.imageIndexes) done.add(`${t.seq}:${i}`);
    }
  }
  return done;
}

/**
 * 算出该省略哪些图：只看**本插件出的图**（`onlyOwned`，默认 true），
 * **保留最新的 `keep` 张且总字节不超过 `keepBytes`，更早的全部标记**。
 *
 * 用户自己贴的截图（附件名不在本插件命名空间里）**永远不动**：
 * 它们是用户给这一轮的文字上下文，不能因为插件攒图就被换成占位文本。
 *
 * `keep` 是**省完之后停在哪**，不是"一到就省" —— 什么时候动手由
 * `planOffloadWithTrigger()` 决定（那边有独立的触发阈值）。
 *
 * 字节和张数是"与"的关系：两个上限都要满足；按张数保留了 `keep` 张，如果它们的总字节
 * 仍超过 `keepBytes`，就从最老的开始再砍，但**永远保留最新的 1 张**（刚交给模型看的那张
 * 不能被自己浇掉）。`keep === 0` 表示全省（手动卸载时的"一张不留"）。
 *
 * @param {Array} events - `session.snapshotEvents()` 的结果
 * @param {{keep?:number, keepBytes?:number, onlyOwned?:boolean}} limits
 *   - `keep`: 保留多少张（0 = 全不留）
 *   - `keepBytes`: 保留部分的总字节上限（0 = 这一维不限）
 *   - `onlyOwned`: 是否只看本插件出的图（默认 true；测试/特殊调用可传 false）
 * @returns {{targets: Array<{seq:number,imageIndexes:number[]}>, total:number, offloading:number,
 *            kept:number, keptBytes:number, offloadingBytes:number, totalBytes:number}}
 */
export function planOffload(events, limits = {}) {
  const keep = Math.max(0, Math.floor(Number(limits?.keep) || 0));
  const keepBytes = Math.max(0, Math.floor(Number(limits?.keepBytes) || 0));
  const onlyOwned = limits?.onlyOwned !== false;

  const done = alreadyOffloaded(events);
  const nodes = replaySurface(events);

  // 按模型可见顺序把 (seq, index, bytes) 拉平（只包含自己出的图，除非 onlyOwned:false）
  const occurrences = [];
  let totalBytes = 0;
  for (const node of nodes) {
    if (!IMAGE_CARRYING.has(node.event?.type)) continue;
    const content = node.event?.data?.message?.content ?? node.event?.data?.content;
    for (const img of imagesIn(content, onlyOwned)) {
      if (done.has(`${node.seq}:${img.index}`)) continue;
      occurrences.push({ seq: node.seq, index: img.index, bytes: img.bytes });
      totalBytes += img.bytes;
    }
  }

  const total = occurrences.length;
  // 先按张数定出保留段的起点
  let keepStart = Math.max(0, total - keep);

  // 再按字节收紧保留段：从最新的一张往回数，超过 keepBytes 就停；至少保留最新 1 张
  if (keep > 0 && keepBytes > 0 && total > 0) {
    let acc = 0;
    let keptByBytes = 0;
    for (let i = total - 1; i >= 0; i -= 1) {
      const b = occurrences[i].bytes;
      if (keptByBytes === 0 || acc + b <= keepBytes) {
        acc += b;
        keptByBytes += 1;
      } else {
        break;
      }
    }
    keepStart = Math.max(keepStart, total - keptByBytes);
  }

  const picked = occurrences.slice(0, keepStart);
  const kept = occurrences.slice(keepStart);
  const offloadingBytes = picked.reduce((a, o) => a + o.bytes, 0);
  const keptBytes = kept.reduce((a, o) => a + o.bytes, 0);

  // 按 seq 分组（宿主要求同一 seq 的 index 严格递增、且每个 seq 只出现一次）
  const bySeq = new Map();
  for (const { seq, index } of picked) {
    if (!bySeq.has(seq)) bySeq.set(seq, []);
    bySeq.get(seq).push(index);
  }
  const targets = [...bySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seq, imageIndexes]) => ({ seq, imageIndexes: imageIndexes.sort((a, b) => a - b) }));

  return { targets, total, offloading: picked.length, kept: kept.length, keptBytes, offloadingBytes, totalBytes };
}

/**
 * 带「触发阈值」的计划：**涨到 `trigger` 张（或总字节到 `triggerBytes`）才动手，
 * 一次省到只留 `keep` 张 / `keepBytes` 字节**。
 *
 * ## 为什么要分成两个数
 *
 * 只用 `keep`（一超就省）的话：留 200 张，第 201 张进来省 1 张、第 202 张再省 1 张 ——
 * **每出一张图就改一次历史，前缀缓存每轮全量失效**。省下的那点命中 token
 * 远不够付重算的钱，比不省还贵（2026-11-06 用户指出）。
 *
 * 所以拆成「触发线」和「留底」：涨到触发线才动，一次省到留底。
 *
 * ## 0 语义
 *
 * - `trigger = 0` 且 `triggerBytes = 0`：整个功能关掉。
 * - 任一触发线为 0：这一维不触发（另一维照常）。
 * - `keep = 0`：省完一张不留；`keepBytes = 0`：字节维不限（只按张数留底）。
 *
 * @param {Array} events - `session.snapshotEvents()` 的结果
 * @param {{trigger?:number, keep?:number, triggerBytes?:number, keepBytes?:number, onlyOwned?:boolean}} limits
 * @returns {{triggered:boolean, plan:object, byCount:boolean, byBytes:boolean}}
 */
export function planOffloadWithTrigger(events, limits = {}) {
  const trigger = Math.max(0, Math.floor(Number(limits?.trigger) || 0));
  const keep = Math.max(0, Math.floor(Number(limits?.keep) || 0));
  const triggerBytes = Math.max(0, Math.floor(Number(limits?.triggerBytes) || 0));
  const keepBytes = Math.max(0, Math.floor(Number(limits?.keepBytes) || 0));
  const onlyOwned = limits?.onlyOwned !== false;

  const plan = planOffload(events, { keep, keepBytes, onlyOwned });
  // trigger=0 是这一维"关掉"；keep >= trigger 的配置在写入时就被夹住了，这里再兜一次。
  // 字节维用 `keepBytes < triggerBytes`（keepBytes=0 表示字节维不限，算有效配置）。
  const countArmed = trigger > 0 && trigger > keep;
  const bytesArmed = triggerBytes > 0 && (keepBytes === 0 || keepBytes < triggerBytes);
  const byCount = countArmed && plan.total >= trigger;
  const byBytes = bytesArmed && plan.totalBytes >= triggerBytes;
  const triggered = (byCount || byBytes) && plan.offloading > 0;
  return { triggered, plan, byCount, byBytes };
}

/**
 * 把计划写进会话，并确认落盘。
 *
 * `session.append` 的校验很严（seq 必须是当前 surface 节点、index 严格递增、
 * 不能重复省略），所以**算完立刻写**，中间别 await 别的事情 —— 否则 surface 变了会被拒。
 *
 * @param {object} session - `agent.session`
 * @param {Array<{seq:number,imageIndexes:number[]}>} targets
 * @param {object|null} sessions - 用来 flush 的 sessions 服务（可空）
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
export async function applyOffload(session, targets, sessions = null) {
  if (!session?.append) return { ok: false, reason: 'no-session' };
  if (!Array.isArray(targets) || targets.length === 0) return { ok: true, reason: 'nothing-to-do' };
  try {
    session.append('image/offload', { targets });
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 200) };
  }
  try {
    if (sessions?.flush) await sessions.flush(session);
  } catch {
    /* flush 失败不算失败：事件已经 append 进内存，下一次落盘会带上 */
  }
  return { ok: true };
}
