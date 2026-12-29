/**
 * tools/unload.js — `video_unload` 的 execute（#114 的手动卸载入口）。
 *
 * 看完几段视频、准备转去纯文本任务时，自动省略可能还没到触发线（默认 20 张 / 16 MiB），
 * 或者用户就是想把旧分镜一次性收掉。这里复用同一份 `planOffload` / `applyOffload`：
 *   - 只动**本插件出的图**（storyboard / zoom / subtitles / index），用户截图永不碰；
 *   - 走宿主正规的 `image/offload` 事件，文字、时间点、清单全部保留，占位文本里带只读路径；
 *   - `keep` 默认 0（全部卸载）；想留最近几张就传数字。
 *
 * 会话从工具执行上下文 `exec.agent.session` 拿（宿主在 `execute(args, exec)` 里给的），
 * 不靠 `session/event` 猜"最近一次会话"—— 多开时猜错会把别人的历史改了。
 */

import { applyOffload, planOffload } from '../storyboard/offload.js';
import { serviceOf } from './shared.js';

export async function execute(ctx, args, exec) {
  const rawKeep = args.keep ?? 0;
  const keep = Number(rawKeep);
  if (!Number.isInteger(keep) || keep < 0 || keep > 100) {
    throw new Error(`invalid arguments: keep must be an integer 0-100 (got ${JSON.stringify(args.keep)})`);
  }

  const session = exec?.agent?.session;
  if (!session || typeof session.snapshotEvents !== 'function' || typeof session.append !== 'function') {
    return {
      text: 'No active session is attached to this call, so there is nothing to unload from. '
        + 'Call video_unload from inside a conversation (not from a dry run or an offline CLI).',
    };
  }

  let events;
  try {
    events = session.snapshotEvents();
  } catch (e) {
    return { text: `Could not read this session's event log: ${String(e?.message ?? e).slice(0, 200)}` };
  }
  if (!Array.isArray(events)) {
    return { text: 'This host build does not expose the session event log (snapshotEvents), so images cannot be unloaded here.' };
  }

  const plan = planOffload(events, { keep, onlyOwned: true });
  if (plan.total === 0) {
    return { text: 'No storyboard images from this plugin are currently attached in this session. Nothing to unload.' };
  }
  if (plan.offloading === 0) {
    return { text: `Nothing to unload: this session holds ${plan.total} plugin image(s) and keep=${keep} already retains all of them.` };
  }

  const r = await applyOffload(session, plan.targets, serviceOf(ctx, 'sessions'));
  if (!r.ok) {
    return { text: `Could not unload images: ${r.reason ?? 'unknown error'}. Nothing was changed.` };
  }

  return {
    text: `Unloaded ${plan.offloading} older storyboard image(s); kept the newest ${plan.kept} `
      + `(${plan.total} plugin image(s) before, ${Math.round(plan.offloadingBytes / 1024)} KB replaced by placeholders).\n`
      + '- Each unloaded image is now a short placeholder naming its attachment and read-only path; '
      + 'manifests, timestamps and your conversation text are untouched.\n'
      + '- Later text-only requests no longer resend those images. This rewrites history once, so the '
      + 'prompt cache will be recomputed once; call it again only if you need to.\n'
      + '- User-uploaded screenshots were not touched.',
  };
}
