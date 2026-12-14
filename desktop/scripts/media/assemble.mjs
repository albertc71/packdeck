// Builds the release media from capture.mjs's output with ffmpeg and ImageMagick: the narrated intro video and its
// poster, the teaser GIF, and the images the README and the repository's link preview use.
// Usage, from the desktop folder:
//   node scripts/media/assemble.mjs <capture folder> <narration.wav> <music.wav or -> <video output folder>
// The video and poster go to the video output folder, kept out of Git; the images go to docs/media.
// Each spec below is checked after the build, and a file that breaks one stops the run with an error.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const media = path.join(desktop, "..", "docs", "media");
const [capture, narration, music, videoOut] = process.argv.slice(2).map((arg) => (arg === "-" ? undefined : arg && path.resolve(arg)));
if (!capture || !narration || !videoOut) throw new Error("Usage: node scripts/media/assemble.mjs <capture folder> <narration.wav> <music.wav or -> <video output folder>");
const timing = JSON.parse(fs.readFileSync(path.join(media, "timing.json"), "utf8"));
const fps = 30;
// Intermediate clips go to a fresh folder of the script's own, never into a folder the caller named.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-media-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
fs.mkdirSync(videoOut, { recursive: true });

const ffmpeg = (...args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
const probe = (file) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file], { encoding: "utf8" }));
const size = (file) => execFileSync("magick", ["identify", "-format", "%wx%h", `${file}[0]`], { encoding: "utf8" });
function check(condition, message) { if (!condition) throw new Error(`Spec not met: ${message}`); }

// Scenes are cut on whole frames counted from the start, so cuts never drift from the narration.
const clips = [];
for (const item of timing.scenes) {
  const frames = Math.round(item.end * fps) - Math.round(item.start * fps);
  const clip = path.join(work, `${String(item.index).padStart(2, "0")}-${item.id}.mp4`);
  ffmpeg("-f", "concat", "-safe", "0", "-i", path.join(capture, "scenes", item.id, "frames.ffconcat"),
    "-vf", `fps=${fps},scale=1920:1080:flags=lanczos:out_range=tv,setsar=1,tpad=stop_mode=clone:stop_duration=10,trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "8", "-an", clip);
  clips.push(clip);
}
const list = path.join(work, "scenes.txt");
fs.writeFileSync(list, clips.map((clip) => `file '${clip.replace(/\\/g, "/")}'`).join("\n"));

// The music bed is mastered about 10 LU under the narration (music.targetLufs in timing.json), so both mix at full level under a limiter.
const video = path.join(videoOut, "packdeck-intro.mp4");
const audioInputs = music ? ["-i", narration, "-i", music] : ["-i", narration];
// The original restore sentence promises to undo every setting; restore now preserves later edits it cannot own.
const narrationFilter = "volume=volume=0:enable='between(t,58.5,64.7)',aresample=48000,aformat=channel_layouts=stereo";
const audioFilter = music
  ? `[1:a]${narrationFilter}[n];[2:a]aresample=48000,aformat=channel_layouts=stereo[m];[n][m]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.9[a]`
  : `[1:a]${narrationFilter},alimiter=limit=0.9[a]`;
for (const crf of [20, 23, 26, 29]) {
  ffmpeg("-f", "concat", "-safe", "0", "-i", list, ...audioInputs, "-filter_complex", audioFilter,
    "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-preset", "slow", "-crf", String(crf), "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", String(fps),
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-t", String(timing.totalDurationSec), "-movflags", "+faststart", video);
  if (fs.statSync(video).size < 19.5 * 1024 * 1024) break;
}
const poster = path.join(videoOut, "packdeck-intro-poster.png");
ffmpeg("-ss", String(timing.scenes[0].end - 0.4), "-i", video, "-frames:v", "1", poster);

// Teaser: the hub, a stacked profile and the palette, silent, looping for the README.
const teaser = path.join(media, "teaser.gif");
ffmpeg("-f", "concat", "-safe", "0", "-i", path.join(capture, "scenes", "teaser", "frames.ffconcat"),
  "-vf", "fps=12,scale=960:600:flags=lanczos,trim=duration=12,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle",
  "-loop", "0", "-an", teaser);

const images = {
  "banner.png": ["banner.png", "1280x400"],
  "link-image.png": ["link-image.png", "1280x640"],
  "screenshot-skills-hub.png": ["skills-hub.png", "1280x800"],
  "screenshot-profiles.png": ["profiles.png", "1280x800"],
  "screenshot-inspector.png": ["inspector.png", "1280x800"],
  "screenshot-command-palette.png": ["command-palette.png", "1280x800"],
  "screenshot-skills-hub-dark.png": ["skills-hub-dark.png", "1280x800"],
};
for (const [name, [still, expected]] of Object.entries(images)) {
  const target = path.join(media, name);
  execFileSync("magick", [path.join(capture, "stills", still), "-strip", "-define", "png:compression-level=9", target]);
  check(size(target) === expected, `${name} is ${expected}, not ${size(target)}`);
}

const info = probe(video);
const v = info.streams.find((stream) => stream.codec_type === "video");
const a = info.streams.find((stream) => stream.codec_type === "audio");
// Top-level MP4 boxes in file order; faststart puts moov before mdat so playback can begin while downloading.
function topBoxes(file) {
  const bytes = fs.readFileSync(file);
  const names = [];
  for (let offset = 0; offset + 8 <= bytes.length;) {
    let length = bytes.readUInt32BE(offset);
    if (length === 1) length = Number(bytes.readBigUInt64BE(offset + 8));
    if (length === 0) length = bytes.length - offset;
    names.push(bytes.toString("latin1", offset + 4, offset + 8));
    offset += length;
  }
  return names;
}
const boxes = topBoxes(video);
check(v.codec_name === "h264" && v.width === 1920 && v.height === 1080, "video is H.264 1920x1080");
check(v.r_frame_rate === "30/1" && v.pix_fmt === "yuv420p", "video is 30 fps yuv420p");
check(a?.codec_name === "aac", "audio is AAC");
check(boxes.includes("moov") && boxes.indexOf("moov") < boxes.indexOf("mdat"), "video is faststart (moov before mdat)");
check(Number(info.format.size) < 20 * 1024 * 1024, "video is under 20 MB");
check(Math.abs(Number(info.format.duration) - timing.totalDurationSec) < 0.1, `video lasts ${timing.totalDurationSec} s`);
check(size(poster) === "1920x1080", "poster is 1920x1080");
const gif = probe(teaser);
check(size(teaser) === "960x600", "teaser is 960x600");
check(Number(gif.format.duration) <= 12.05, "teaser lasts at most 12 s");
check(fs.statSync(teaser).size <= 5 * 1024 * 1024, "teaser is at most 5 MB");
check(!gif.streams.some((stream) => stream.codec_type === "audio"), "teaser is silent");
console.log(JSON.stringify({
  video: { file: video, bytes: Number(info.format.size), duration: Number(info.format.duration), codec: v.codec_name, size: `${v.width}x${v.height}`, fps: v.r_frame_rate, pix: v.pix_fmt, audio: `${a.codec_name} ${a.sample_rate} Hz ${a.channels} ch` },
  poster,
  teaser: { bytes: fs.statSync(teaser).size, duration: Number(gif.format.duration) },
  images: Object.keys(images),
}, null, 2));
