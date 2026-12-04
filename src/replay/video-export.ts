import { mountVideoPreview, VIDEO_FPS, type VideoCapture } from "./video-preview";

export interface VideoSize { width: number; height: number }
export interface ClipRange { start: number; end: number; speed: number; size: VideoSize; captions: boolean }

function resolutionOptions(canvas: VideoSize) {
  const scale = Math.min(1, 1920 / Math.max(canvas.width, canvas.height));
  const even = (px: number) => Math.max(2, 2 * Math.round(px * scale / 2));
  return [
    { label: "自动（当前画面）", width: even(canvas.width), height: even(canvas.height) },
    { label: "720p", width: 1280, height: 720 },
    { label: "1080p", width: 1920, height: 1080 },
    { label: "1440p", width: 2560, height: 1440 },
    { label: "4K（2160p）", width: 3840, height: 2160 },
  ];
}

function clipTime(seconds: number) {
  const ms = Math.round(seconds * 1000);
  const minutes = Math.floor(ms / 60000);
  const whole = String(Math.floor(ms / 1000) % 60).padStart(2, "0");
  const fraction = String(ms % 1000).padStart(3, "0").replace(/0+$/, "");
  return `${minutes}:${whole}${fraction ? "." + fraction : ""}`;
}

function parseClipTime(text: string) {
  const value = text.trim();
  if (/^\d+(?:\.\d{1,3})?$/.test(value)) return Number(value);
  const parts = /^(\d+):([0-5]\d(?:\.\d{1,3})?)$/.exec(value);
  return parts ? Number(parts[1]) * 60 + Number(parts[2]) : NaN;
}

interface ExportOptions {
  host: HTMLElement;
  match: number;
  time: number;
  duration: number;
  speed: number;
  speeds: readonly number[];
  canvasSize: VideoSize;
  captions: boolean;
  capture: (size: VideoSize) => VideoCapture;
  onClose: () => void;
}

export function openVideoExport(options: ExportOptions) {
  const dialog = document.createElement("dialog");
  dialog.className = "rv-export-dialog";
  dialog.setAttribute("aria-label", "导出回放视频");
  dialog.innerHTML = `<form>
    <h3>导出回放视频</h3>
    <p>使用当前镜头、投影与图层。时间可填分:秒或秒数。</p>
    <fieldset>
      <label>开始时间<input name="start" type="text" autocomplete="off" required></label>
      <label>结束时间<input name="end" type="text" autocomplete="off" required></label>
      <label>导出倍速<select name="speed"></select></label>
      <label>分辨率<select name="resolution"></select></label>
      <label class="rv-caption-switch"><input type="checkbox" name="captions">击毁报幕</label>
    </fieldset>
    <fieldset class="rv-video-preview" aria-label="视频预览">
      <canvas aria-label="视频预览画面"></canvas>
      <div class="rv-preview-transport">
        <button type="button" aria-label="播放预览"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 2.8a.65.65 0 0 1 .98-.56l8.2 5.2a.65.65 0 0 1 0 1.12l-8.2 5.2a.65.65 0 0 1-.98-.56V2.8Z"/></svg></button>
        <input type="range" step="any" aria-label="预览进度">
        <time></time>
      </div>
    </fieldset>
    <p class="rv-export-status" role="status"></p>
    <progress max="1" value="0" aria-label="视频导出进度" hidden></progress>
    <div class="rv-export-actions">
      <button type="button">关闭</button><button type="submit">生成视频</button><a hidden>保存 MP4</a>
    </div>
  </form>`;
  const form = dialog.querySelector("form")!;
  const fields = form.querySelector("fieldset")!;
  const start = form.elements.namedItem("start") as HTMLInputElement;
  const end = form.elements.namedItem("end") as HTMLInputElement;
  const speed = form.elements.namedItem("speed") as HTMLSelectElement;
  const resolution = form.elements.namedItem("resolution") as HTMLSelectElement;
  const captions = form.elements.namedItem("captions") as HTMLInputElement;
  captions.checked = options.captions;
  const previewFields = form.querySelector<HTMLFieldSetElement>(".rv-video-preview")!;
  const preview = mountVideoPreview(previewFields, options.capture);
  const sizes = resolutionOptions(options.canvasSize);
  for (const [index, size] of sizes.entries()) resolution.add(new Option(size.label, index === 0 ? "auto" : String(size.height)));
  const status = form.querySelector<HTMLElement>('[role="status"]')!;
  const progress = form.querySelector("progress")!;
  const closeButton = form.querySelector<HTMLButtonElement>('.rv-export-actions [type="button"]')!;
  const generate = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
  const save = form.querySelector("a")!;
  // 输入精确到毫秒，最后一个可选时间须落在真实回放范围内。
  const limit = Math.floor(options.duration * 1000) / 1000;
  const current = Math.round(options.time * 1000) / 1000;
  const from = current >= limit ? Math.max(0, limit - 30) : current;
  start.value = clipTime(from);
  end.value = clipTime(Math.min(limit, from + 30));
  for (const rate of options.speeds) speed.add(new Option(`${rate}×`, String(rate)));
  speed.value = String(options.speed);
  let job: AbortController | null = null;
  let objectUrl = "";
  let range: ClipRange | null = null;
  const clearFile = () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = "";
    save.removeAttribute("href");
    save.hidden = true;
  };
  function update() {
    clearFile();
    const a = parseClipTime(start.value), b = parseClipTime(end.value);
    const valid = Number.isFinite(a) && b > a && b <= limit;
    generate.disabled = !valid;
    generate.hidden = false;
    const size = sizes[resolution.selectedIndex], rate = Number(speed.value);
    range = valid ? { start: a, end: b, speed: rate, size, captions: captions.checked } : null;
    preview.update(range);
    status.textContent = valid ? `成片 ${clipTime((b - a) / rate)} · ${size.width} × ${size.height} · ${VIDEO_FPS} fps · MP4`
      : `请在 0:00 至 ${clipTime(limit)} 之间选择时间，结束须晚于开始。`;
  }
  function close() {
    if (!dialog.isConnected) return;
    job?.abort();
    preview.pause();
    clearFile();
    dialog.close();
    dialog.remove();
    options.onClose();
  }
  fields.oninput = update;
  form.onsubmit = async event => {
    event.preventDefault();
    if (job || objectUrl || generate.disabled || !range) return;
    const clip = range, size = clip.size;
    preview.pause();
    const controller = job = new AbortController();
    previewFields.disabled = fields.disabled = generate.disabled = true;
    closeButton.textContent = "取消导出";
    progress.value = 0;
    progress.hidden = false;
    status.textContent = "正在准备视频编码…";
    try {
      const { encodeClip } = await import("./video-encoder");
      controller.signal.throwIfAborted();
      const capture = options.capture(size);
      controller.signal.addEventListener("abort", capture.end, { once: true });
      let blob: Blob;
      try {
        blob = await encodeClip(clip, controller.signal, (ctx, time) => capture.draw(ctx, time, clip.captions, (time - clip.start) / clip.speed), fraction => {
          if (controller.signal.aborted) return;
          progress.value = fraction;
          status.textContent = `正在导出 ${Math.floor(fraction * 100)}%`;
        });
      } finally {
        controller.signal.removeEventListener("abort", capture.end);
        if (!controller.signal.aborted) capture.end();
      }
      controller.signal.throwIfAborted();
      objectUrl = URL.createObjectURL(blob);
      save.href = objectUrl;
      save.download = `replay-${options.match}_${clip.start}-${clip.end}_${clip.speed}x_${size.width}x${size.height}.mp4`;
      save.hidden = false;
      generate.hidden = true;
      status.textContent = `视频已就绪 · ${size.width} × ${size.height} · ${clipTime((clip.end - clip.start) / clip.speed)}`;
      save.focus();
    } catch (err) {
      if (!controller.signal.aborted) status.textContent = `导出失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      job = null;
      previewFields.disabled = fields.disabled = generate.disabled = false;
      progress.hidden = true;
      closeButton.textContent = "关闭";
    }
  };
  closeButton.onclick = close;
  dialog.oncancel = e => { e.preventDefault(); close(); };
  options.host.append(dialog);
  dialog.showModal();
  update();
  return close;
}
