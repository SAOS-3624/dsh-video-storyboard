---
name: video-storyboard
description: >-
  Analyze local videos or supported online video links using shot-aware
  storyboards, high-detail zoom, transcript/quote location, burned-in subtitle
  strips, and Bilibili sprite index / danmaku lookup via the video_* MCP tools.
---

# Video Storyboard Workflow

Use the bundled `video-storyboard` MCP server tools instead of guessing video
contents or extracting dozens of individual frames by hand.

## Tool Selection

| Goal | Tool | Notes |
|---|---|---|
| Check duration, resolution, subtitles, chapters | `video_probe` | Fast, text-only, no image tokens |
| Overview a video or time window | `video_storyboard` | Returns numbered contact sheet(s) + timestamped index |
| Inspect a specific cell or short window in detail | `video_zoom` | Pass `cellId` or `from`/`to` for larger frames |
| Find where a spoken phrase appears | `video_locate` | Text-only search across subtitles/ASR |
| Read hardcoded/burned-in on-screen subtitles | `video_subtitles` | Crops and stacks the subtitle band |
| Quick Bilibili overview without downloading video | `video_index` | Uses public Bilibili sprite sheets (no ffmpeg needed) |
| Read Bilibili viewer reactions / timestamps | `video_danmaku` | Text-only public danmaku density & samples |
| Look up advanced options / pricing | `video_help` | Free text manual (`topic`: `cost`, `strategy`, `tiers`, etc.) |

## Best Practices

1. **Start cheap on unknown videos**: call `video_probe` first, or pass `dryRun: true` to `video_storyboard` to inspect cut count and sheet count before rendering images.
2. **Watch long videos in segments**: for films, episodes, or long talks (>10 min), pass `from` and `segment` (for example `from: 0, segment: 300`) instead of cramming the whole video into one overview.
3. **Keep default `strategy` (`auto`)**: omit `strategy` unless the user explicitly asks for denser or larger cells.
4. **Cite and zoom**: refer to moments by burned-in cell number (`cell 7`) and timestamp; when text, faces, or UI details are too small, follow up with `video_zoom({ input, cellId: 7 })`.
5. **Paginate long transcripts**: if `video_storyboard` truncates the text index at a cell boundary, continue with `cellRange: [start, end]` and `textOnly: true` (no extra image tokens).
6. **Prerequisites**: local video decoding requires `ffmpeg` on `PATH`; online video links require `yt-dlp` (and `cookies` / `DSH_VIDEO_COOKIES` when high resolution requires login). Configuration continues to respect `~/.dsh/video.json` (or `DSH_HOME`).
