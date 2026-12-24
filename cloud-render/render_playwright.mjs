import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

function parseArgs(argv) {
  const args = {
    html: 'cloud-render/scene.html',
    width: 1080,
    height: 1920,
    fps: 60,
    duration: 0,
    audio: '',
    srt: '',
    burnSrt: false,
    out: 'output_60fps.mp4',
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--html' && v) { args.html = v; i++; }
    else if (k === '--width' && v) { args.width = parseInt(v, 10) || 1080; i++; }
    else if (k === '--height' && v) { args.height = parseInt(v, 10) || 1920; i++; }
    else if (k === '--fps' && v) { args.fps = parseInt(v, 10) || 60; i++; }
    else if (k === '--duration' && v) { args.duration = parseFloat(v) || 0; i++; }
    else if (k === '--audio' && v) { args.audio = v; i++; }
    else if (k === '--srt' && v) { args.srt = v; i++; }
    else if (k === '--burn-srt' && v) { args.burnSrt = v === 'true' || v === '1'; i++; }
    else if (k === '--out' && v) { args.out = v; i++; }
  }
  return args;
}

function probeDurationSec(filePath) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ], { encoding: 'utf8' }).trim();
    const val = parseFloat(out);
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

function escapeFilterPath(p) {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

async function main() {
  const args = parseArgs(process.argv);
  const htmlPath = path.resolve(args.html);
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`HTML scene file not found: ${htmlPath}`);
  }

  const hasAudio = args.audio && fs.existsSync(args.audio);
  const hasSrt = args.burnSrt && args.srt && fs.existsSync(args.srt) && fs.readFileSync(args.srt, 'utf8').trim().length > 0;

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu-sandbox',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: args.width, height: args.height },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();

  const fileUrl = pathToFileURL(htmlPath).href;
  await page.goto(fileUrl, { waitUntil: 'networkidle' }).catch(async () => {
    await page.goto(fileUrl, { waitUntil: 'load' });
  });
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready;
    }
  });
  await page.waitForTimeout(200);

  const pageMeta = await page.evaluate(() => ({
    hasSetFrame: typeof window.setFrame === 'function',
    hasSeekTo: typeof window.seekTo === 'function',
    hasRenderFrame: typeof window.renderFrame === 'function',
    totalDurationSec: Number(window.TOTAL_DURATION_SEC || window.DURATION_SEC || 0) || 0,
  }));

  const audioDurationSec = hasAudio ? probeDurationSec(args.audio) : 0;
  let durationSec = args.duration > 0
    ? args.duration
    : (pageMeta.totalDurationSec > 0 ? pageMeta.totalDurationSec : (audioDurationSec > 0 ? audioDurationSec : 10));
  durationSec = Math.max(1, Math.min(durationSec, 600));

  const totalFrames = Math.ceil(durationSec * args.fps);

  const ffmpegArgs = [
    '-y',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-framerate', String(args.fps),
    '-i', '-',
  ];
  if (hasAudio) {
    ffmpegArgs.push('-i', path.resolve(args.audio));
  }
  if (hasSrt) {
    const escapedSrt = escapeFilterPath(path.resolve(args.srt));
    const style = 'FontName=Noto Sans Bengali,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Alignment=2,MarginV=120';
    ffmpegArgs.push('-vf', `subtitles='${escapedSrt}':force_style='${style}'`);
  }
  ffmpegArgs.push(
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    '-r', String(args.fps),
    '-movflags', '+faststart',
  );
  if (hasAudio) {
    ffmpegArgs.push('-c:a', 'aac', '-b:a', '192k', '-shortest');
  }
  ffmpegArgs.push(path.resolve(args.out));

  const ffmpeg = spawn('ffmpeg', ffmpegArgs, { stdio: ['pipe', 'inherit', 'inherit'] });
  const ffmpegExit = new Promise((resolve, reject) => {
    ffmpeg.on('error', reject);
    ffmpeg.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited with code ${code}`));
    });
  });

  const cdp = await context.newCDPSession(page);
  const isDeterministic = pageMeta.hasSetFrame || pageMeta.hasSeekTo || pageMeta.hasRenderFrame;
  if (!isDeterministic) {
    await page.evaluate(() => {
      document.querySelectorAll('audio, video').forEach((el) => {
        try { el.muted = true; } catch {}
      });
      const candidates = Array.from(document.querySelectorAll('button, [role="button"]'));
      const playBtn = candidates.find((el) => {
        const text = `${el.id || ''} ${el.className || ''} ${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`.toLowerCase();
        return text.includes('play') || text.includes('▶') || text.includes('►') || text.includes('শুরু');
      });
      if (playBtn) playBtn.click();
    });
    await page.waitForTimeout(100);
  }
  const startWall = Date.now();

  for (let frame = 0; frame < totalFrames; frame++) {
    const t = frame / args.fps;
    if (pageMeta.hasSetFrame) {
      await page.evaluate(({ f, fps }) => window.setFrame(f, fps), { f: frame, fps: args.fps });
    } else if (pageMeta.hasSeekTo) {
      await page.evaluate((timeSec) => window.seekTo(timeSec), t);
    } else if (pageMeta.hasRenderFrame) {
      await page.evaluate((timeSec) => window.renderFrame(timeSec), t);
    } else if (frame > 0) {
      const waitMs = startWall + t * 1000 - Date.now();
      if (waitMs > 1) await page.waitForTimeout(waitMs);
    }

    const { data } = await cdp.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 92,
      fromSurface: true,
    });
    const buf = Buffer.from(data, 'base64');
    if (!ffmpeg.stdin.write(buf)) {
      await new Promise((res) => ffmpeg.stdin.once('drain', res));
    }
  }

  ffmpeg.stdin.end();
  await ffmpegExit;
  await browser.close();
  console.log(`Done! Saved ${args.out}`);
}

main().catch((err) => {
  console.error('Render failed:', err);
  process.exit(1);
});