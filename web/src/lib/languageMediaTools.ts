/**
 * Pure client/Node media utilities for Foreign Language Studio:
 * - #4/#5: Audio silence trimming + universal 16-bit PCM WAV encoding
 * - #6: Pure zero-dependency multi-image JPEG -> PDF 1.4 generator
 * - #7/#14: Handwritten photo contrast enhancement + smart JPEG compression
 * - #8: Speech transcript vs script similarity scorer
 * - #9: Toggle Romaji / IPA pronunciation hints in script
 * - #15: Teacher-compliant filename formatter ({student}_{session}_{bai})
 */

export interface JpegPageInput {
  bytes: Uint8Array;
  width: number;
  height: number;
}

/**
 * #15: Format student filename cleanly from template, e.g. "{student}_{session}_{bai}"
 */
export function formatStudentFileName(params: {
  template: string;
  studentName?: string;
  courseName?: string;
  sessionTag: string;
  homeworkTag: string;
  ext: string;
}): string {
  const toSlug = (raw: string, fallback: string) => {
    const clean = (raw || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 32);
    return clean || fallback;
  };
  const student = toSlug(params.studentName || "", "SinhVien");
  const course = toSlug(params.courseName || "", "NgoaiNgu");
  const session = toSlug(params.sessionTag, "S01");
  const bai = toSlug(params.homeworkTag, "Bai1");
  const cleanExt = params.ext.replace(/^\.+/, "").toLowerCase() || "wav";
  const tpl = (params.template || "{student}_{session}_{bai}").trim();
  const base = tpl
    .replace(/\{student\}/gi, student)
    .replace(/\{course\}/gi, course)
    .replace(/\{session\}/gi, session)
    .replace(/\{bai\}/gi, bai)
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${base || `${student}_${session}_${bai}`}.${cleanExt}`;
}

/**
 * #9: Strip or show parenthetical Romaji / IPA hints in script for natural reading practice
 */
export function formatScriptForReading(script: string, hideHints: boolean): string {
  if (!hideHints) return script;
  return script
    // Remove IPA like /həˈloʊ/
    .replace(/\/[^/\n]{2,40}\//g, "")
    // Remove parenthetical Latin/Romaji hints like (watashi wa...) or [konnichiwa]
    .replace(/\([A-Za-z0-9\s,'’\-~:.!?]{3,80}\)/g, "")
    .replace(/\[[A-Za-z0-9\s,'’\-~:.!?]{3,80}\]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * #8: Compare spoken transcript (Web Speech API) against target script -> 0..100% match score
 */
export function computeSpeechMatchScore(
  targetScript: string,
  spokenTranscript: string
): { scorePct: number; matchedUnits: number; totalUnits: number } {
  const normalize = (s: string) =>
    (s || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();

  const normTarget = normalize(targetScript);
  const normSpoken = normalize(spokenTranscript);
  if (!normTarget || !normSpoken) {
    return { scorePct: 0, matchedUnits: 0, totalUnits: 0 };
  }

  // For Japanese/Chinese (no spaces between words), use character bigrams; for space-delimited languages, use word tokens
  const isCjk = /[\u3040-\u30FF\u4E00-\u9FFF]/.test(normTarget);
  const toUnits = (txt: string): string[] => {
    if (isCjk) {
      const compact = txt.replace(/\s+/g, "");
      if (compact.length <= 2) return compact ? [compact] : [];
      const grams: string[] = [];
      for (let i = 0; i < compact.length - 1; i += 1) {
        grams.push(compact.slice(i, i + 2));
      }
      return grams;
    }
    return txt.split(" ").filter((w) => w.length > 0);
  };

  const targetUnits = toUnits(normTarget);
  const spokenSet = new Set(toUnits(normSpoken));
  if (targetUnits.length === 0) {
    return { scorePct: 0, matchedUnits: 0, totalUnits: 0 };
  }
  let matched = 0;
  for (const u of targetUnits) {
    if (spokenSet.has(u)) matched += 1;
  }
  const scorePct = Math.min(100, Math.round((matched / targetUnits.length) * 100));
  return { scorePct, matchedUnits: matched, totalUnits: targetUnits.length };
}

/**
 * #4 & #5: Trim leading/trailing silence from Float32 PCM samples and encode to standard 16-bit mono WAV
 */
export function encodePcmToWavBytes(
  samples: Float32Array,
  sampleRate: number,
  options?: { trimSilence?: boolean; silenceThreshold?: number; padMs?: number }
): { wavBytes: Uint8Array; originalDurationSec: number; trimmedDurationSec: number } {
  const originalDurationSec = sampleRate > 0 ? samples.length / sampleRate : 0;
  let start = 0;
  let end = samples.length;

  if (options?.trimSilence !== false && samples.length > 0) {
    const threshold = options?.silenceThreshold ?? 0.015;
    const padSamples = Math.round(((options?.padMs ?? 120) / 1000) * sampleRate);
    let firstLoud = -1;
    let lastLoud = -1;
    for (let i = 0; i < samples.length; i += 1) {
      if (Math.abs(samples[i]) >= threshold) {
        if (firstLoud === -1) firstLoud = i;
        lastLoud = i;
      }
    }
    if (firstLoud !== -1 && lastLoud > firstLoud) {
      start = Math.max(0, firstLoud - padSamples);
      end = Math.min(samples.length, lastLoud + padSamples);
    }
  }

  const sliced = samples.subarray(start, end);
  const dataLength = sliced.length * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < sliced.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, sliced[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return {
    wavBytes: new Uint8Array(buffer),
    originalDurationSec,
    trimmedDurationSec: sampleRate > 0 ? sliced.length / sampleRate : 0,
  };
}

/**
 * Browser helper: Decode any recorded WebM/MP4/OGG audio Blob, trim silence, and return universal .wav Blob
 */
export async function trimAndConvertAudioBlobToWav(
  audioBlob: Blob,
  trimSilence = true
): Promise<{ blob: Blob; originalDurationSec: number; trimmedDurationSec: number }> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const arrayBuf = await audioBlob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrayBuf);
    const ch0 = decoded.getChannelData(0);
    // Mix down stereo to mono cleanly if needed
    let mono = ch0;
    if (decoded.numberOfChannels > 1) {
      const ch1 = decoded.getChannelData(1);
      mono = new Float32Array(ch0.length);
      for (let i = 0; i < ch0.length; i += 1) {
        mono[i] = (ch0[i] + ch1[i]) * 0.5;
      }
    }
    const { wavBytes, originalDurationSec, trimmedDurationSec } = encodePcmToWavBytes(
      mono,
      decoded.sampleRate,
      { trimSilence }
    );
    return {
      blob: new Blob([wavBytes.buffer as ArrayBuffer], { type: "audio/wav" }),
      originalDurationSec,
      trimmedDurationSec,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * #7 & #14: Resize large notebook photos (max 1920px), optionally boost handwriting contrast/brightness,
 * and compress cleanly to JPEG 85%.
 */
export async function enhanceAndCompressImageBlob(
  imageBlob: Blob,
  options?: { enhanceHandwriting?: boolean; maxDim?: number; quality?: number }
): Promise<{ blob: Blob; width: number; height: number; bytes: Uint8Array }> {
  const maxDim = options?.maxDim ?? 1920;
  const quality = options?.quality ?? 0.85;
  const bitmap = await createImageBitmap(imageBlob);
  try {
    let targetW = bitmap.width;
    let targetH = bitmap.height;
    if (targetW > maxDim || targetH > maxDim) {
      const scale = Math.min(maxDim / targetW, maxDim / targetH);
      targetW = Math.max(1, Math.round(targetW * scale));
      targetH = Math.max(1, Math.round(targetH * scale));
    }

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D không khả dụng.");

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, targetW, targetH);
    if (options?.enhanceHandwriting) {
      ctx.filter = "contrast(1.22) brightness(1.06) saturate(0.92)";
    }
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);

    const outBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("Không nén được ảnh JPEG."))),
        "image/jpeg",
        quality
      );
    });
    const bytes = new Uint8Array(await outBlob.arrayBuffer());
    return { blob: outBlob, width: targetW, height: targetH, bytes };
  } finally {
    bitmap.close();
  }
}

/**
 * #6: Pure zero-dependency PDF 1.4 builder that merges multiple JPEG notebook photos into 1 clean A4-fit PDF!
 */
export function buildPdfFromJpegImages(pages: JpegPageInput[]): Uint8Array {
  if (!pages || pages.length === 0) {
    throw new Error("Cần ít nhất 1 ảnh để gộp thành PDF.");
  }
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0]; // obj 0 is free
  let byteLen = 0;

  const pushBytes = (b: Uint8Array) => {
    chunks.push(b);
    byteLen += b.length;
  };
  const pushStr = (s: string) => pushBytes(enc.encode(s));

  pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

  // Object numbering:
  // 1 = Catalog, 2 = Pages
  // For each page i (0..n-1):
  //   pageObj = 3 + i*3
  //   imgObj  = 4 + i*3
  //   cntObj  = 5 + i*3
  const pageObjIds: number[] = [];
  for (let i = 0; i < pages.length; i += 1) {
    pageObjIds.push(3 + i * 3);
  }

  // Obj 1: Catalog
  offsets[1] = byteLen;
  pushStr("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  // Obj 2: Pages
  offsets[2] = byteLen;
  pushStr(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>\nendobj\n`
  );

  const A4_W = 595.28;
  const A4_H = 841.89;
  const MARGIN = 20;

  for (let i = 0; i < pages.length; i += 1) {
    const p = pages[i];
    const pageId = 3 + i * 3;
    const imgId = 4 + i * 3;
    const cntId = 5 + i * 3;

    const maxW = A4_W - MARGIN * 2;
    const maxH = A4_H - MARGIN * 2;
    const scale = Math.min(maxW / Math.max(1, p.width), maxH / Math.max(1, p.height));
    const drawW = +(p.width * scale).toFixed(2);
    const drawH = +(p.height * scale).toFixed(2);
    const dx = +((A4_W - drawW) / 2).toFixed(2);
    const dy = +((A4_H - drawH) / 2).toFixed(2);

    // Page obj
    offsets[pageId] = byteLen;
    pushStr(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_W} ${A4_H}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${cntId} 0 R >>\nendobj\n`
    );

    // Image XObject (DCTDecode raw JPEG)
    offsets[imgId] = byteLen;
    pushStr(
      `${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.bytes.length} >>\nstream\n`
    );
    pushBytes(p.bytes);
    pushStr("\nendstream\nendobj\n");

    // Content stream
    const streamCmd = `q\n${drawW} 0 0 ${drawH} ${dx} ${dy} cm\n/Im0 Do\nQ\n`;
    offsets[cntId] = byteLen;
    pushStr(
      `${cntId} 0 obj\n<< /Length ${streamCmd.length} >>\nstream\n${streamCmd}endstream\nendobj\n`
    );
  }

  const xrefOffset = byteLen;
  const totalObjs = 3 + pages.length * 3;
  pushStr(`xref\n0 ${totalObjs}\n`);
  pushStr("0000000000 65535 f \n");
  for (let id = 1; id < totalObjs; id += 1) {
    pushStr(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  }
  pushStr(
    `trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );

  const out = new Uint8Array(byteLen);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}
