import path, { join, parse } from "node:path";
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";

import fs from "fs-extra";
import ffmpeg from "@renmu/fluent-ffmpeg";
import { sumBy } from "lodash-es";

import { container } from "../index.js";
import { appConfig } from "../config.js";
import {
  escaped,
  genFfmpegParams,
  pathExists,
  deleteFile,
  trashItem,
  uuid,
  executeCommand,
  getHardwareAcceleration,
  timemarkToSeconds,
  readLines,
  getTempPath,
  parseSavePath,
  getUnusedFileName,
  replaceExtName,
  calculateFileQuickHash,
  RGB2BGR,
} from "../utils/index.js";
import log from "../utils/log.js";
import { taskQueue, FFmpegTask, AbstractTask } from "./task.js";
import { isEmptyDanmu, convertXml2Ass, genHotProgress } from "./danmu.js";
import { recordHistoryService } from "../db/index.js";

import type {
  FfmpegOptions,
  VideoMergeOptions,
  DanmuConfig,
  HotProgressOptions,
  SubtitleOptions,
} from "@biliLive-tools/types";
import type Ffmpeg from "@biliLive-tools/types/ffmpeg.js";

export const getBinPath = () => {
  const config = appConfig.getAll();
  let ffmpegPath = config.ffmpegPath;
  let ffprobePath = config.ffprobePath;
  let danmuFactoryPath = config.danmuFactoryPath;
  let mesioPath = config.mesioPath;
  let bililiveRecorderPath = config.bililiveRecorderPath;
  let audiowaveformPath = config.audiowaveformPath;

  if (!config.customExecPath) {
    const globalConfig = container.resolve("globalConfig");
    ffmpegPath = globalConfig.defaultFfmpegPath;
    ffprobePath = globalConfig.defaultFfprobePath;
    mesioPath = globalConfig.defaultMesioPath;
    bililiveRecorderPath = globalConfig.defaultBililiveRecorderPath;
    audiowaveformPath = globalConfig.defaultAudioWaveformPath;
    danmuFactoryPath = globalConfig.defaultDanmakuFactoryPath;
  }
  return {
    ffmpegPath,
    ffprobePath,
    mesioPath,
    bililiveRecorderPath,
    audiowaveformPath,
    danmuFactoryPath,
  };
};

export const setFfmpegPath = async () => {
  const { ffmpegPath, ffprobePath } = getBinPath();

  ffmpeg.setFfmpegPath(ffmpegPath);
  ffmpeg.setFfprobePath(ffprobePath);
};

export const readVideoMeta = async (
  input: string,
  options: {
    json?: boolean;
  } = {},
): Promise<Ffmpeg.FfprobeData> => {
  await setFfmpegPath();
  return new Promise((resolve, reject) => {
    const lastOptions = Object.assign({ json: false }, options);
    // @ts-ignore
    ffmpeg.ffprobe(input, lastOptions, function (err, metadata) {
      if (err) {
        reject(err);
      } else {
        resolve(metadata);
      }
    });
  });
};

export const readNbFrames = async (input: string): Promise<number> => {
  const config = appConfig.getAll();
  const command = `${config.ffprobePath} -v error -count_packets -select_streams v:0 -show_entries stream=nb_read_packets -of csv=p=0 "${input}"`;
  const nbFrames = await executeCommand(command);
  return Number(nbFrames) || 0;
};

export const getAvailableEncoders = async () => {
  await setFfmpegPath();
  return new Promise((resolve, reject) => {
    ffmpeg.getAvailableEncoders(function (err, codecs) {
      if (err) {
        reject(err);
      } else {
        resolve(codecs);
      }
    });
  });
};

interface Resolution {
  width: number;
  height: number;
}

/**
 * 分析视频分辨率变化
 * @param filePath 视频文件路径
 * @returns 分辨率变化
 */
export async function analyzeResolutionChanges(filePath: string): Promise<Resolution[]> {
  const { ffprobePath } = getBinPath();
  const command = `${ffprobePath}`;
  const args = [
    "-v",
    "error",
    "-skip_frame",
    "nokey",
    "-select_streams",
    "v:0",
    "-show_entries",
    "frame=width,height",
    "-of",
    "csv=p=0",
    filePath,
  ];

  const ffprobe = spawn(command, args, { windowsHide: true });

  const resolutions: Resolution[] = [];

  ffprobe.stdout.on("data", (data) => {
    const lines = data.toString().trim().split("\n");
    lines.forEach((line: string) => {
      const [width, height] = line.split(",");
      if (!width || !height) {
        return;
      }

      // 不要添加重复的分辨率
      const resolution = {
        width: parseInt(width, 10),
        height: parseInt(height, 10),
      };
      if (
        !resolutions.some((r) => r.width === resolution.width && r.height === resolution.height)
      ) {
        resolutions.push(resolution);
      }
    });
  });

  ffprobe.stderr.on("data", (data) => {
    console.error(`Stderr: ${data}`);
  });

  return new Promise((resolve, reject) => {
    ffprobe.on("close", (code) => {
      if (code !== 0) {
        reject(`ffprobe process exited with code ${code}`);
      } else {
        resolve(resolutions);
      }
    });
  });
}

// ============ 语音直播间识别与自动分辨率修正 ============
// 语音直播间（语音电台）的录制产物画面只是一张电台封面，原始分辨率极小（默认 256x256）。
// 直接压制会让画面连同叠加的弹幕/字幕同比放大糊成一团，因此识别到后统一放大到目标分辨率：
// 压制时在叠字幕之前插入缩放滤镜，字幕按放大后的分辨率渲染，比例才正确。

/** 语音直播间判定分辨率：视频宽高等于该值时认定为语音直播间 */
export const VOICE_ROOM_VIDEO_WIDTH = 256;
export const VOICE_ROOM_VIDEO_HEIGHT = 256;
/** 语音直播间压制/换算使用的目标分辨率（改这里即可同时影响压制滤镜与弹幕换算） */
export const VOICE_ROOM_TARGET_WIDTH = 750;
export const VOICE_ROOM_TARGET_HEIGHT = 750;

export interface VoiceRoomResolution {
  /** ffprobe 探测到的原始分辨率，如 "256x256" */
  raw: string;
  /** 是否为语音直播间录制产物 */
  isVoiceRoom: boolean;
  /** 压制应使用的宽（语音直播间为放大后的目标值，否则保持原始值） */
  width: number;
  /** 压制应使用的高 */
  height: number;
  /** `${width}x${height}` */
  resolution: string;
  /** ffprobe 探测到的源像素格式（如 yuv420p/yuv420p10le），供 hwdownload 下载格式决策 */
  pixFmt?: string;
}

/** 硬件解码显存帧下载回内存时的目标像素格式 */
export type HwDownloadFormat = "nv12" | "p010le";

/**
 * hwdownload 下载格式的决策：10bit 源（yuv420p10le/p010le）用 p010le 保住位深，其余用 nv12。
 * 8bit 源行为与旧版一致；探测失败（未知）时 nv12 与旧版一致。
 * 8bit-only 编码器（如 h264_nvenc）消费 p010le 时，ffmpeg 会在滤镜与编码器之间自动转换，
 * 无需按编码器特判
 */
export const selectHwDownloadFormat = (pixFmt?: string): HwDownloadFormat => {
  return pixFmt === "yuv420p10le" || pixFmt === "yuv420p10be" || pixFmt === "p010le"
    ? "p010le"
    : "nv12";
};

/** 是否为语音直播间的录制分辨率 */
export const isVoiceRoomResolution = (width: unknown, height: unknown): boolean =>
  width === VOICE_ROOM_VIDEO_WIDTH && height === VOICE_ROOM_VIDEO_HEIGHT;

/** 由原始宽高推导压制分辨率：语音直播间放大到目标分辨率，其余保持原样 */
export const resolveVoiceRoomResolution = (
  width: number,
  height: number,
  pixFmt?: string,
): VoiceRoomResolution => {
  const isVoiceRoom = isVoiceRoomResolution(width, height);
  const targetWidth = isVoiceRoom ? VOICE_ROOM_TARGET_WIDTH : width;
  const targetHeight = isVoiceRoom ? VOICE_ROOM_TARGET_HEIGHT : height;
  return {
    raw: `${width}x${height}`,
    isVoiceRoom,
    width: targetWidth,
    height: targetHeight,
    resolution: `${targetWidth}x${targetHeight}`,
    pixFmt,
  };
};

/** 读取视频首条视频流的分辨率与像素格式（csv 输出形如 "1920,1080,yuv420p"） */
export const readVideoStreamInfo = async (
  input: string,
): Promise<{ width: number; height: number; pixFmt?: string }> => {
  const { ffprobePath } = getBinPath();
  const { stdout } = await executeCommand(
    `${ffprobePath} -v error -select_streams v:0 -show_entries stream=width,height,pix_fmt -of csv=p=0 "${input}"`,
  );
  const [width, height, pixFmt] = String(stdout)
    .trim()
    .split(",")
    .map((s) => s.trim());
  if (!Number.isFinite(Number(width)) || !Number.isFinite(Number(height))) {
    throw new Error(`无法解析视频分辨率: ${stdout}`);
  }
  return { width: Number(width), height: Number(height), pixFmt: pixFmt || undefined };
};

/**
 * 探测源视频流信息（分辨率 + 像素格式），失败返回 null。
 * 供语音直播间识别与 hwdownload 下载格式决策共用
 */
export const probeVideoStream = async (
  input: string,
): Promise<{ width: number; height: number; pixFmt?: string } | null> => {
  try {
    if (!input || !(await pathExists(input))) return null;
    return await readVideoStreamInfo(input);
  } catch (error: any) {
    log.warn("视频流信息探测失败", input, error?.message ?? error);
    return null;
  }
};

/**
 * 探测视频是否需要做语音直播间分辨率修正
 * 探测失败（文件不存在、ffprobe 缺失或异常）一律返回 null，调用方按原始分辨率继续处理
 */
export const resolveVideoResolution = async (
  input: string,
): Promise<VoiceRoomResolution | null> => {
  try {
    if (!input) return null;
    if (!(await pathExists(input))) {
      log.warn("视频文件不存在，跳过语音直播间识别", input);
      return null;
    }
    const { width, height, pixFmt } = await readVideoStreamInfo(input);
    return resolveVoiceRoomResolution(width, height, pixFmt);
  } catch (error: any) {
    log.warn("视频分辨率探测失败，跳过语音直播间识别", input, error?.message ?? error);
    return null;
  }
};

export const convertImage2Video = async (
  inputDir: string,
  output: string,
  options: {
    removeOrigin: boolean;
    interval?: number;
  },
) => {
  await setFfmpegPath();
  const command = ffmpeg(join(inputDir, "%4d.png"))
    .inputOption("-r", `1/${options.interval || 30}`)
    .output(output);
  const task = new FFmpegTask(
    command,
    {
      output,
      name: `高能进度条: ${output}`,
    },
    {
      onProgress(progress) {
        if (progress.percent) {
          progress.percentage = progress.percent;
        }
        return progress;
      },
      onEnd: async () => {
        if (options.removeOrigin && (await pathExists(inputDir))) {
          log.info("convertImage2Video, remove origin file", inputDir);
          fs.rm(inputDir, { recursive: true, force: true });
        }
      },
    },
  );

  taskQueue.addTask(task, true);
  return task;
};

/**
 * 判断是否需要缩放以及缩放方式
 */
export const selectScaleMethod = (
  ffmpegOptions: FfmpegOptions,
): "none" | "auto" | "before" | "after" => {
  if (!ffmpegOptions.resetResolution) {
    return "none";
  }
  if (
    ffmpegOptions.resetResolution &&
    ffmpegOptions.resolutionWidth &&
    ffmpegOptions.resolutionHeight
  ) {
    return ffmpegOptions.scaleMethod || "auto";
  } else {
    return "none";
  }
};

/**
 * 压制字体的兜底 family 名（思源黑体 Normal，与 bin/SourceHanSansSC-Normal.otf 内部 family 一致）：
 * 指定字体文件解析不出 family 时回退使用
 */
export const burnFontFamily = "Source Han Sans SC Normal";

/**
 * 解析 sfnt 容器字体（ttf/otf）name 表中的 family 名（nameID=1）。
 * force_style 的 FontName 必须与字体文件内部 family 一致才能命中，
 * 用户可指定任意字体文件，故从文件内部读取而非硬编码。
 * 解析失败返回 undefined（调用方回退到默认压制字体名）
 */
export const readFontFamily = (fontPath: string): string | undefined => {
  try {
    const buf = fs.readFileSync(fontPath);
    if (buf.length < 12) return undefined;
    const numTables = buf.readUInt16BE(4);
    // 表目录从 12 开始，每项 16 字节（tag/checksum/offset/length）
    for (let i = 0; i < numTables; i++) {
      const recordOffset = 12 + i * 16;
      if (recordOffset + 16 > buf.length) return undefined;
      if (buf.toString("latin1", recordOffset, recordOffset + 4) !== "name") continue;
      const tableOffset = buf.readUInt32BE(recordOffset + 8);
      if (tableOffset + 6 > buf.length) return undefined;
      // name 表头：format(2) count(2) stringOffset(2)，之后每条记录 12 字节
      const count = buf.readUInt16BE(tableOffset + 2);
      const stringOffset = tableOffset + buf.readUInt16BE(tableOffset + 4);
      let macFamily: string | undefined;
      for (let j = 0; j < count; j++) {
        const record = tableOffset + 6 + j * 12;
        if (record + 12 > buf.length) return undefined;
        const platformID = buf.readUInt16BE(record);
        const nameID = buf.readUInt16BE(record + 6);
        const length = buf.readUInt16BE(record + 8);
        const offset = buf.readUInt16BE(record + 10);
        if (nameID !== 1) continue;
        const start = stringOffset + offset;
        if (length % 2 !== 0 || start + length > buf.length) continue;
        if (platformID === 3) {
          // Windows 平台：UTF-16BE，字节序交换后按 utf16le 解码
          const str = Buffer.from(buf.subarray(start, start + length));
          str.swap16();
          const family = str.toString("utf16le").trim();
          if (family) return family;
        } else if (platformID === 1 && !macFamily) {
          // Mac 平台：MacRoman，latin1 近似解码
          macFamily = buf.toString("latin1", start, start + length).trim();
        }
      }
      return macFamily;
    }
    return undefined;
  } catch (error: any) {
    log.warn("压制字体 family 解析失败", fontPath, error?.message ?? error);
    return undefined;
  }
};

/**
 * 解析压制字体文件：仅使用显式配置的 ffmpegOptions.fontFile（ffmpeg 配置页面的「压制字体」）。
 * 未配置或文件不存在时不注入字体，弹幕/字幕按 ass 样式名走系统字体匹配。
 * 想脱离系统字体（如打包环境无字体）时显式指定，例如程序 ffmpeg 目录自带的
 * SourceHanSansSC-Normal.otf（思源黑体，OFL 开源授权）
 */
export const resolveBurnFontFile = (fontFile?: string): string | undefined => {
  const file = fontFile?.trim();
  if (!file) return undefined;
  if (!fs.existsSync(file)) {
    log.warn(`压制字体文件不存在，跳过字体注入: ${file}`);
    return undefined;
  }
  return file;
};

/** 显存内缩放滤镜（帧不出显存）：下载/上传判断共用的名单 */
const HW_SCALE_FILTERS: readonly string[] = [
  "hwupload_cuda,scale_cuda",
  "scale_cuda",
  "hwupload,scale_qsv",
  "scale_qsv",
];

/** 显存⇄内存传输滤镜对的长度（hwdownload + format） */
const HW_TRANSFER_PAIR_LENGTH = 2;

export class ComplexFilter {
  private filters: {
    filter: string;
    options?: string;
    inputs?: string | string[];
    outputs?: string;
  }[] = [];
  private streamIndex: number = 0;
  private latestOutputStream: string;

  constructor(initialInputStream: string = "0:v") {
    this.latestOutputStream = initialInputStream;
  }

  private getNextStream(): string {
    return `${this.streamIndex++}:video`;
  }

  addFilter(filter: string, options: string, inputs?: string[], outputs?: string) {
    const inputStream = inputs || [this.latestOutputStream];
    const outputStream = outputs || this.getNextStream();
    this.filters.push({
      filter,
      options,
      inputs: inputStream,
      outputs: outputStream,
    });
    this.latestOutputStream = outputStream;
    return outputStream;
  }

  addScaleFilter({
    resolutionWidth,
    resolutionHeight,
    swsFlags,
    encoder,
    useHardware,
    forceOriginalAspectRatio,
  }: {
    resolutionWidth: number;
    resolutionHeight: number;
    swsFlags: string;
    encoder: FfmpegOptions["encoder"];
    useHardware: boolean;
    forceOriginalAspectRatio: "auto" | "decrease" | "increase";
  }) {
    let scaleFilter = `${resolutionWidth}:${resolutionHeight}`;

    const hardware = getHardwareAcceleration(encoder);
    if (useHardware) {
      if (hardware === "nvenc") {
        if (swsFlags && swsFlags !== "auto" && swsFlags !== "neighbor") {
          scaleFilter += `:interp_algo=${swsFlags}:passthrough=1`;
        }
        return this.addFilter("hwupload_cuda,scale_cuda", scaleFilter);
      } else if (hardware === "qsv") {
        return this.addFilter("hwupload,scale_qsv", scaleFilter);
      }
      // else if (hardware === "amf") {
      //   if (resolutionHeight === -1) {
      //     scaleFilter = `${resolutionWidth}:-2`;
      //   }
      //   if (resolutionWidth === -1) {
      //     scaleFilter = `-2:${resolutionHeight}`;
      //   }
      //   if (["bilinear", "bicubic"].includes(swsFlags)) {
      //     scaleFilter += `:scale_type=${swsFlags}`;
      //   }
      //   return this.addFilter("vpp_amf", scaleFilter);
      // }
    }
    if (swsFlags && swsFlags !== "auto") {
      scaleFilter += `:flags=${swsFlags}`;
    }
    if (forceOriginalAspectRatio && forceOriginalAspectRatio !== "auto") {
      scaleFilter += `:force_original_aspect_ratio=${forceOriginalAspectRatio}`;
    }
    return this.addFilter("scale", scaleFilter);
  }

  addSubtitleFilter(
    assFile: string,
    options?: SubtitleOptions,
    fontOptions?: { fontsdir: string; family: string },
  ) {
    let filter = `${escaped(assFile)}`;
    const forceStyle: string[] = [];
    // 指定字体文件时强制思源黑体（libass 从 fontsdir 加载，不依赖系统字体）；
    // 用户显式指定的 fontName 追加在后面，覆盖强制值
    if (fontOptions) {
      forceStyle.push(`FontName=${fontOptions.family}`);
    }
    if (options) {
      if (options.fontName) {
        forceStyle.push(`FontName=${options.fontName}`);
      }
      if (options.fontSize) {
        forceStyle.push(`FontSize=${options.fontSize}`);
      }
      if (options.primaryColour) {
        forceStyle.push(`PrimaryColour=&H${RGB2BGR(options.primaryColour).replace("#", "")}`);
      }
      if (options.outlineColour) {
        forceStyle.push(`OutlineColour=&H${RGB2BGR(options.outlineColour).replace("#", "")}`);
      }
      if (options.backColour) {
        forceStyle.push(`BackColour=&H${RGB2BGR(options.backColour).replace("#", "")}`);
      }
      if (options.bold !== undefined) {
        forceStyle.push(`Bold=${options.bold}`);
      }
      if (options.italic !== undefined) {
        forceStyle.push(`Italic=${options.italic}`);
      }
      if (options.underline !== undefined) {
        forceStyle.push(`Underline=${options.underline}`);
      }
      if (options.outline) {
        forceStyle.push(`Outline=${options.outline}`);
      }
      if (options.shadow) {
        forceStyle.push(`Shadow=${options.shadow}`);
      }
      if (options.alignment) {
        forceStyle.push(`Alignment=${options.alignment}`);
      }
      if (options.marginL) {
        forceStyle.push(`MarginL=${options.marginL}`);
      }
      if (options.marginR) {
        forceStyle.push(`MarginR=${options.marginR}`);
      }
      if (options.marginV) {
        forceStyle.push(`MarginV=${options.marginV}`);
      }
    }
    if (forceStyle.length > 0) {
      filter += `:force_style='${forceStyle.join(",")}'`;
    }
    // fontsdir 让 libass 从字体文件所在目录加载，不依赖系统字体。
    // 注意 filtergraph 有两级转义（graph 级 + 选项级）：不加引号时 escaped() 的双反斜杠写法
    // 与上面的字幕路径约定一致；加引号则引号内是字面量，会破坏转义
    if (fontOptions) {
      filter += `:fontsdir=${escaped(fontOptions.fontsdir)}`;
    }
    return this.addFilter("subtitles", filter);
  }

  addColorkeyFilter(inputs?: string[]) {
    return this.addFilter("colorkey", "black:0.1:0.1", inputs);
  }

  addOverlayFilter(inputs: string[]) {
    return this.addFilter("overlay", "W-w-0:H-h-0", inputs);
  }

  addFpsFilter(fps: number) {
    return this.addFilter("fps", `${fps}`);
  }

  addDrawtextFilter({
    startTimestamp,
    fontColor,
    fontSize,
    x,
    y,
    font,
    format,
    extraOptions,
    fontFile,
  }: {
    startTimestamp: number;
    fontColor: string;
    fontSize: number;
    x: number;
    y: number;
    font?: string;
    format?: string;
    extraOptions?: string;
    /** 字体文件路径，优先于 font 名称查找（不依赖系统字体） */
    fontFile?: string;
  }) {
    if (!format) {
      // 默认不用 %T：部分 ffmpeg 构建的 strftime 不支持 %T（整段文字不渲染），
      // %H:%M:%S 与 %T 语义等价且在所有构建上可用
      format = "%Y-%m-%d %H:%M:%S";
    }
    // 格式串中的冒号需要三级转义（graph 引号字面量 → 选项级 → 函数级），否则 text 会在选项解析时被切断
    const escapedFormat = format.replaceAll(":", "\\\\\\:");
    let options = `text='%{pts\\:localtime\\:${startTimestamp}\\:${escapedFormat}}':fontcolor=${fontColor}:fontsize=${fontSize}:x=${x}:y=${y}`;
    if (fontFile) {
      // 不加引号，与 escaped() 的双反斜杠转义配合（见 addSubtitleFilter 的说明）
      options += `:fontfile=${escaped(fontFile)}`;
    } else if (font) {
      options += `:font=${font}`;
    }
    if (extraOptions) {
      options += `:${extraOptions}`;
    }

    return this.addFilter("drawtext", options);
  }

  // ============ 硬件解码显式链路 ============
  // 硬件解码后帧常驻显存，而弹幕/字幕/时间戳等 CPU 滤镜（libass/drawtext 只能跑 CPU）
  // 必须在内存帧上运行。以下方法在 CPU/显存边界自动补传输滤镜：
  //   显存→内存：hwdownload + format（nv12 或 p010le，由源像素格式决定是否保 10bit）
  //   内存→显存：不再补 hwupload，直接把内存帧交给硬件编码器（原因见下方说明）

  /** 在指定滤镜之后插入显存帧下载对（hwdownload + format），并改写后续滤镜的输入流 */
  private insertPairAfter(index: number, downloadFormat: HwDownloadFormat = "nv12") {
    const target = this.filters[index];
    const scaleOut = target.outputs!;
    // 先取插入点之后滤镜的引用再 splice：插入后对象身份不变，无需索引运算
    const next = this.filters[index + 1];
    const s1 = this.getNextStream();
    const s2 = this.getNextStream();
    this.filters.splice(
      index + 1,
      0,
      { filter: "hwdownload", options: "", inputs: [scaleOut], outputs: s1 },
      { filter: "format", options: downloadFormat, inputs: [s1], outputs: s2 },
    );
    if (next) {
      // 只替换引用了缩放输出流的输入，保留其他输入（如 overlay 的第二路输入）
      next.inputs = (next.inputs as string[]).map((s) => (s === scaleOut ? s2 : s));
    } else {
      this.latestOutputStream = s2;
    }
  }

  /** 链首插入显存帧下载对：硬件解码后第一个滤镜若为 CPU 滤镜，需先把显存帧拉回内存 */
  prependHwDownload(downloadFormat: HwDownloadFormat = "nv12") {
    const first = this.filters[0];
    if (!first) return;
    const source = ((first.inputs as string[]) ?? ["0:v"])[0] ?? "0:v";
    const s1 = this.getNextStream();
    const s2 = this.getNextStream();
    this.filters.unshift(
      { filter: "hwdownload", options: "", inputs: [source], outputs: s1 },
      { filter: "format", options: downloadFormat, inputs: [s1], outputs: s2 },
    );
    first.inputs = [s2];
  }

  /**
   * 显存内滤镜（hwupload+scale / scale_cuda / scale_qsv，输出显存帧）之后若还有 CPU 滤镜，
   * 自动在其后补显存帧下载对。链尾的显存内滤镜不处理（直接交硬件编码器）
   */
  insertHwDownloadAfterHwScales(downloadFormat: HwDownloadFormat = "nv12") {
    for (let i = 0; i < this.filters.length; i++) {
      if (!HW_SCALE_FILTERS.includes(this.filters[i].filter)) continue;
      const next = this.filters[i + 1];
      if (!next) break; // 链尾输出显存帧，直接编码
      if (next.filter === "hwdownload") continue; // 已有下载
      this.insertPairAfter(i, downloadFormat);
      i += HW_TRANSFER_PAIR_LENGTH;
    }
  }

  // 注意：这里刻意**不在链尾补 hwupload 把帧传回显存**。
  // 一旦 hwupload_cuda/hwupload 成为滤镜链最后一个滤镜，源视频中途改变分辨率
  // （直播推流换分辨率、断点续录拼接都很常见）时 ffmpeg 会重建滤镜图，
  // 并在「GPU 上传之后」插入 CPU 缩放：
  //   auto-inserting filter 'auto_scale_0' between the filter 'Parsed_hwupload_cuda_4' and the filter 'scaler_out_0_0'
  //   Impossible to convert between the formats supported by the filter 'Parsed_hwupload_cuda_4' and the filter 'auto_scale_0'
  // 显存帧无法喂给仅支持内存的 scale，滤镜图重建失败，整条压制中止。
  // 让滤镜链直接输出内存帧，由硬件编码器内部的上传环节接管，
  // 规避了这条必现的失败路径，且实测输出与「显式 hwupload」逐像素一致（PSNR=inf）、耗时略低。

  getFilters() {
    return this.filters;
  }

  getLatestOutputStream() {
    return this.latestOutputStream;
  }
}

/**
 * 弹幕元数据开始时间匹配
 * @param {string} str 需要匹配的字符串
 */
export const matchDanmaTimestamp = (str: string): number | null => {
  const bililiveRecorderRegex = /start_time="(.+?)"/;
  const blrecRegex = /<record_start_time>(.+?)<\/record_start_time>/;
  const douyuRegex = /<video_start_time>(.+?)<\/video_start_time>/;
  const bililiveRecorderVideoRegex = /录制时间: (.+)/;
  const oneLiveRecVideoRegex = /start_time: (.+)/;

  const regexes = [
    bililiveRecorderRegex,
    blrecRegex,
    douyuRegex,
    bililiveRecorderVideoRegex,
    oneLiveRecVideoRegex,
  ];
  for (const regex of regexes) {
    const timestamp = matchTimestamp(str, regex);
    if (timestamp) {
      return timestamp;
    }
  }
  return null;
};

/**
 * 元数据房间号匹配
 * @param {string} str 需要匹配的字符串
 */
export const matchRoomId = (str: string): string | null => {
  const bililiveRecorderRegex = /roomid="(.+?)"/;
  // douyu的和blrec的参数一致
  const blrecRegex = /<room_id>(.+?)<\/room_id>/;
  const oneLiveRecRegex = /channel: (.+)/;

  const regexes = [bililiveRecorderRegex, blrecRegex, oneLiveRecRegex];
  for (const regex of regexes) {
    const match = str.match(regex);
    if (match) {
      return match[1] || null;
    }
  }
  return null;
};

/**
 * 元数据标题匹配
 * @param {string} str 需要匹配的字符串
 */
export const matchTitle = (str: string): string | null => {
  const bililiveRecorderRegex = /title="(.+?)"/;
  // douyu的和blrec的参数一致
  const blrecRegex = /<room_title>(.+?)<\/room_title>/;
  const bililiveRecorderVideoRegex = /直播标题: (.+)/;
  const oneLiveRecVideoRegex = /title: (.+)/;

  const regexes = [
    bililiveRecorderRegex,
    blrecRegex,
    bililiveRecorderVideoRegex,
    oneLiveRecVideoRegex,
  ];
  for (const regex of regexes) {
    const match = str.match(regex);
    if (match) {
      return match[1];
    }
  }
  return null;
};

/**
 * 元数据用户名匹配
 * @param {string} str 需要匹配的字符串
 */
export const matchUser = (str: string): string | null => {
  const bililiveRecorderRegex = /name="(.+?)"/;
  // douyu的和blrec的参数一致
  const blrecRegex = /<user_name>(.+?)<\/user_name>/;
  const bililiveRecorderVideoRegex = /主播名: (.+)/;
  const oneLiveRecVideoRegex = /user_name: (.+)/;

  const regexes = [
    blrecRegex,
    bililiveRecorderRegex,
    bililiveRecorderVideoRegex,
    oneLiveRecVideoRegex,
  ];
  for (const regex of regexes) {
    const match = str.match(regex);
    if (match) {
      return match[1];
    }
  }
  return null;
};

/**
 * 元数据平台匹配
 * @param {string} str 需要匹配的字符串
 */
export const matchPlatform = (str: string): string | null => {
  // 录播姬参数
  if (str.includes("<BililiveRecorderRecordInfo")) {
    return "Bilibili";
  }
  // biliLive-tools
  const match = str.match(/<platform>(.+?)<\/platform>/);
  if (match) {
    return (match[1] || "").toLowerCase();
  }
  return "unknown";
};

/**
 * 使用正则匹配时间戳
 * param {string} str 需要匹配的字符串
 * param {RegExp} regex 匹配的正则，捕获组为时间
 */
export function matchTimestamp(str: string, regex: RegExp): number | null {
  const match = str.match(regex);
  if (match) {
    const time = match[1];
    // 检查是否是纯数字（支持毫秒时间戳）
    if (/^\d+$/.test(time)) {
      return Math.floor(parseInt(time, 10) / 1000);
    }
    // 尝试解析日期字符串
    const timestamp = Math.floor(new Date(time).getTime() / 1000);
    return timestamp || null;
  }

  return null;
}

/**
 * 读取xml文件中的时间戳
 * start_time="2024-08-20T09:48:07.7164935+08:00";
 * <record_start_time>2024-07-23T18:26:30+08:00</record_start_time>
 * <video_start_time>2024-11-06T15:14:02.000Z</video_start_time>
 */
export async function readXmlTimestamp(filePath: string, timeout = 10000): Promise<number | 0> {
  try {
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("读取xml时间戳超时")), timeout),
    );

    const result = await Promise.race([
      (async () => {
        if (!(await pathExists(filePath))) {
          return 0;
        }
        const content = await readLines(filePath, 0, 30);
        const timestamp = matchDanmaTimestamp(content.join("\n"));
        return timestamp ? timestamp : 0;
      })(),
      timeoutPromise,
    ]);

    return result as number;
  } catch (error) {
    log.error("readXmlTimestamp error", error);
    return 0;
  }
}

/**
 * 解析获取视频元数据
 * @link https://github.com/renmu123/biliLive-tools/issues/339
 * @param files
 * @param files.videoFilePath 视频文件路径
 * @param files.danmaFilePath 弹幕文件路径
 */
export async function pasrseMetadata(files: { videoFilePath: string; danmaFilePath?: string }) {
  const videoFile = files.videoFilePath;
  let danmaFile: string | undefined = files.danmaFilePath;
  const data: {
    // 秒级时间戳
    startTimestamp: number | null;
    roomId: string | null;
    title: string | null;
    username: string | null;
    platform?: string | null;
  } = {
    startTimestamp: null,
    roomId: null,
    title: null,
    username: null,
    platform: null,
  };

  if (!(await pathExists(files.videoFilePath))) {
    throw new Error("视频文件不存在");
  }
  if (!danmaFile || !(await pathExists(danmaFile))) {
    danmaFile = replaceExtName(videoFile, ".xml");
    if (!(await pathExists(danmaFile))) {
      danmaFile = undefined;
    }
  }
  // 优先计算视频哈希来从数据查找
  const videoHash = await calculateFileQuickHash(videoFile);
  let recordItem = recordHistoryService.query({
    quick_hash: videoHash,
    include: { streamer: true },
  });
  if (recordItem) {
    data.title = recordItem.title;
    data.startTimestamp = Math.floor(recordItem.record_start_time / 1000);
    data.roomId = recordItem?.streamer?.room_id ?? null;
    data.username = recordItem?.streamer?.name ?? null;
    data.platform = recordItem?.streamer?.platform?.toLowerCase() ?? null;
    if (data.title && data.startTimestamp && data.roomId && data.platform && data.username) {
      return data;
    }
  }
  // 接下来尝试从recordHistory的filename以及video_duration来匹配，这个匹配可能并不完全精准，但够用了
  let videoDuration = 0;
  let content = "";
  try {
    const meta = await readVideoMeta(videoFile, { json: true });
    videoDuration = parseInt(String(Number(meta?.format?.duration) || 0));
    content += String(meta?.format?.tags?.comment) ?? "";
  } catch (e) {
    log.error("pasrseMetadata, read video meta error", e);
  }

  recordItem = recordHistoryService.query({
    video_filename: parse(videoFile).name,
    video_duration: videoDuration,
    include: { streamer: true },
  });
  if (!recordItem) {
    // 移除掉-弹幕版等后缀再匹配一次
    const filenameWithoutSuffix = parse(videoFile).name.replace("-弹幕版", "");
    recordItem = recordHistoryService.query({
      video_filename: filenameWithoutSuffix,
      video_duration: videoDuration,
      include: { streamer: true },
    });
  }
  if (recordItem) {
    if (!data.title) data.title = recordItem.title;
    if (!data.startTimestamp) data.startTimestamp = Math.floor(recordItem.record_start_time / 1000);
    if (!data.roomId) data.roomId = recordItem?.streamer?.room_id ?? null;
    if (!data.username) data.username = recordItem?.streamer?.name ?? null;
    if (!data.platform) data.platform = recordItem?.streamer?.platform?.toLowerCase() ?? null;

    if (data.title && data.startTimestamp && data.roomId && data.platform && data.username) {
      return data;
    }
  }

  // 最后尝试从文件中读取
  if (danmaFile) {
    try {
      content += (await readLines(danmaFile, 0, 30)).join("\n");
    } catch (e) {
      log.error("pasrseMetadata, read danma file error", e);
    }
  }
  if (!content) return data;

  if (!data.title) data.title = matchTitle(content);
  if (!data.startTimestamp) data.startTimestamp = matchDanmaTimestamp(content);
  if (!data.roomId) data.roomId = matchRoomId(content);
  if (!data.username) data.username = matchUser(content);
  if (!data.platform) data.platform = matchPlatform(content);

  return data;
}

/**
 * 解析元数据
 * @param files
 * @param files.videoFilePath 视频文件路径
 * @param files.assFilePath 弹幕文件路径
 */
export async function parseMeta(files: { videoFilePath?: string; danmaFilePath?: string }) {
  const data: {
    // 秒级时间戳
    startTimestamp: number | null;
    roomId: string | null;
    title: string | null;
    username: string | null;
    duration: number;
    platform?: string | null;
  } = {
    startTimestamp: null,
    roomId: null,
    title: null,
    username: null,
    duration: 0,
  };
  let content = "";
  if (files.danmaFilePath && (await fs.pathExists(files.danmaFilePath))) {
    content += (await readLines(files.danmaFilePath, 0, 30)).join("\n");
  }

  if (files.videoFilePath && (await fs.pathExists(files.videoFilePath))) {
    try {
      const meta = await readVideoMeta(files.videoFilePath, {
        json: true,
      });
      content += String(meta?.format?.tags?.comment) ?? "";
      data.duration = parseInt(String(Number(meta?.format?.duration) || 0));
    } catch (e) {
      log.error("parseMeta, read video file error", e);
    }
  }
  if (!content) {
    return data;
  }
  data.startTimestamp = matchDanmaTimestamp(content);
  data.roomId = matchRoomId(content);
  data.title = matchTitle(content);
  data.username = matchUser(content);
  data.platform = matchPlatform(content);

  return data;
}

/**
 * 生成弹幕压制相关的ffmpeg命令
 * @param {object} files 文件相关
 * @param {string} files.videoFilePath 视频文件路径
 * @param {string} files.assFilePath 弹幕文件路径，不能有空格
 * @param {string} files.outputPath 输出文件路径
 * @param {object} ffmpegOptions ffmpeg参数
 */
export const genMergeAssMp4Command = async (
  files: {
    videoFilePath: string;
    assFilePath: string | undefined;
    outputPath: string;
    hotProgressFilePath: string | undefined;
    subtitlePath?: string;
  },
  ffmpegOptions: FfmpegOptions = {
    encoder: "libx264",
    audioCodec: "copy",
  },
  options: {
    startTimestamp?: number;
    timestampFont?: string;
    /** 调用方已探测到的源视频宽高，传入后不再额外跑一次 ffprobe */
    videoWidth?: number;
    videoHeight?: number;
    /** 调用方已探测到的源视频像素格式（如 burn 已通过 readVideoMeta 读取），用于 hwdownload 格式决策 */
    videoPixFmt?: string;
  } = {
    // 视频录制开始的秒时间戳
    startTimestamp: 0,
    timestampFont: undefined,
  },
) => {
  const command = ffmpeg(files.videoFilePath).output(files.outputPath);
  const assFile = files.assFilePath;
  const subtitleFile = files.subtitlePath;
  const complexFilter = new ComplexFilter();

  // 获取添加drawtext的参数，为空就是不支持添加
  // 优先从视频元数据读取（如录播姬注释），如果是webhook，那么优先从webhook中读取
  async function getDrawtextParams(): Promise<number | null> {
    if (!ffmpegOptions.addTimestamp) return null;
    // webhook传递过来的参数
    if (options.startTimestamp) return options.startTimestamp;

    // 视频元数据读取（如录播姬注释）
    const data = await readVideoMeta(files.videoFilePath, {
      json: true,
    });
    const comment = String(data?.format?.tags?.comment) ?? "";
    const commentTimestamp = matchTimestamp(comment, /录制时间: (.+)/);
    return commentTimestamp;
  }

  // 源流探测缓存：语音直播间识别与 hwdownload 下载格式决策共用，
  // 自定义 vf 中每出现一次 $origin 都会重建一遍默认滤镜，整个命令构建只跑一次 ffprobe
  let sourceStream: { width: number; height: number; pixFmt?: string } | null | undefined;
  const probeSourceStream = async () => {
    if (sourceStream !== undefined) return sourceStream;
    if (options.videoWidth && options.videoHeight) {
      // burn 链路已经用 readVideoMeta 读过流信息，直接复用，省一次进程调用也避开路径解析差异
      sourceStream = {
        width: options.videoWidth,
        height: options.videoHeight,
        pixFmt: options.videoPixFmt,
      };
    } else {
      sourceStream = await probeVideoStream(files.videoFilePath);
    }
    return sourceStream;
  };

  // 语音直播间：录制画面只有封面大小（默认 256x256），识别到后压制时自动放大
  let voiceRoomInfo: VoiceRoomResolution | null | undefined;
  const getVoiceRoomInfo = async (): Promise<VoiceRoomResolution | null> => {
    if (voiceRoomInfo !== undefined) return voiceRoomInfo;
    // 与 webhook 的 config.danmu 语义保持一致：只有「弹幕压制」链路才会检测并自动放大，
    // 纯转码/转封装（transcode，含手动转码页面不选弹幕文件的情况）一律按原始分辨率处理。
    // 注意：视频剪辑 cut 传入的 subtitleFile 不属于弹幕压制，不在此范围内。
    // 不介入的情况：
    // 1. 非弹幕压制场景：没有弹幕文件；
    // 2. 编码器为 copy 的纯转封装：scale 滤镜与 -c:v copy 在 ffmpeg 层面直接冲突（会报错），
    //    强行放大等于整条转重编码，代价远超 copy 本身的轻量语义；
    // 3. 用户已显式指定目标分辨率（预设勾选了重置分辨率并填了宽高）；
    // 4. 用户在 ffmpeg 配置中关闭了「语音直播间自动放大」。
    if (
      !assFile ||
      ffmpegOptions.encoder === "copy" ||
      selectScaleMethod(ffmpegOptions) !== "none" ||
      ffmpegOptions.voiceRoomAutoScale === false
    ) {
      voiceRoomInfo = null;
      return voiceRoomInfo;
    }
    const stream = await probeSourceStream();
    voiceRoomInfo = stream
      ? resolveVoiceRoomResolution(stream.width, stream.height, stream.pixFmt)
      : null;
    if (voiceRoomInfo?.isVoiceRoom) {
      log.info(
        "识别到语音直播间，自动修正压制分辨率",
        files.videoFilePath,
        `${voiceRoomInfo.raw} -> ${voiceRoomInfo.resolution}`,
      );
    }
    return voiceRoomInfo;
  };

  // hwdownload 下载格式决策：源是 10bit 时保位深（p010le），透传值优先于 ffprobe
  const getSourcePixFmt = async (): Promise<string | undefined> => {
    if (options.videoPixFmt) return options.videoPixFmt;
    return (await probeSourceStream())?.pixFmt;
  };

  async function addDefaultComplexFilter(scaleHardware: boolean = false) {
    if (ffmpegOptions.pkOptimize) {
      ffmpegOptions.forceOriginalAspectRatio = "decrease";
    }
    const scaleMethod = selectScaleMethod(ffmpegOptions);
    const startTimestamp = await getDrawtextParams();
    // 压制字体：仅显式配置 fontFile 时注入，未配置不干预（按 ass 样式名走系统字体）
    const burnFontFile = resolveBurnFontFile(ffmpegOptions.fontFile);
    const fontOptions = burnFontFile
      ? {
          fontsdir: path.dirname(burnFontFile),
          // FontName 必须与字体文件内部 family 一致才能命中 fontsdir 里的字体，
          // 从文件内解析（用户可指定任意字体），解析失败回退默认压制字体名
          family: readFontFamily(burnFontFile) ?? burnFontFamily,
        }
      : undefined;

    // 语音直播间：先把画面放大到目标分辨率，再叠加弹幕/字幕（字幕按放大后的分辨率渲染才不会被拉糊）
    const voiceRoom = await getVoiceRoomInfo();
    if (voiceRoom?.isVoiceRoom) {
      complexFilter.addScaleFilter({
        resolutionWidth: voiceRoom.width,
        resolutionHeight: voiceRoom.height,
        swsFlags: ffmpegOptions.swsFlags ?? "",
        encoder: ffmpegOptions.encoder,
        useHardware: ffmpegOptions.hardwareScaleFilter ? scaleHardware : false,
        forceOriginalAspectRatio: ffmpegOptions.forceOriginalAspectRatio ?? "auto",
      });
    }

    // 先缩放后渲染
    if (
      scaleMethod === "before" &&
      ffmpegOptions.resolutionWidth &&
      ffmpegOptions.resolutionHeight
    ) {
      // 显式链路（命令组装层自动补 hwdownload/hwupload）下，显存内缩放可与 CPU 滤镜（弹幕/时间戳）共存
      let uesHardwareScale = scaleHardware;
      complexFilter.addScaleFilter({
        resolutionWidth: ffmpegOptions.resolutionWidth,
        resolutionHeight: ffmpegOptions.resolutionHeight,
        swsFlags: ffmpegOptions.swsFlags ?? "",
        encoder: ffmpegOptions.encoder,
        useHardware: ffmpegOptions.hardwareScaleFilter ? uesHardwareScale : false,
        forceOriginalAspectRatio: ffmpegOptions.forceOriginalAspectRatio ?? "auto",
      });
    }

    if (ffmpegOptions.fps) {
      complexFilter.addFpsFilter(ffmpegOptions.fps);
    }

    // 弹幕文件
    if (assFile) {
      if (files.hotProgressFilePath) {
        const subtitleStream = complexFilter.addSubtitleFilter(assFile, undefined, fontOptions);
        const colorkeyStream = complexFilter.addColorkeyFilter(["1"]);
        complexFilter.addOverlayFilter([subtitleStream, colorkeyStream]);
      } else {
        complexFilter.addSubtitleFilter(assFile, undefined, fontOptions);
      }
    }
    // 字幕文件
    if (subtitleFile) {
      complexFilter.addSubtitleFilter(subtitleFile, ffmpegOptions.subtitleOptions, fontOptions);
    }

    // 先渲染后缩放
    if (
      (scaleMethod === "auto" || scaleMethod === "after") &&
      ffmpegOptions.resolutionWidth &&
      ffmpegOptions.resolutionHeight
    ) {
      let uesHardwareScale = false;
      if (scaleHardware) {
        uesHardwareScale = !startTimestamp;
      }

      complexFilter.addScaleFilter({
        resolutionWidth: ffmpegOptions.resolutionWidth,
        resolutionHeight: ffmpegOptions.resolutionHeight,
        swsFlags: ffmpegOptions.swsFlags ?? "",
        encoder: ffmpegOptions.encoder,
        useHardware: ffmpegOptions.hardwareScaleFilter ? uesHardwareScale : false,
        forceOriginalAspectRatio: ffmpegOptions.forceOriginalAspectRatio ?? "auto",
      });
    }

    // 如果设置了添加时间戳
    if (startTimestamp) {
      complexFilter.addDrawtextFilter({
        startTimestamp: startTimestamp,
        fontColor: ffmpegOptions.timestampFontColor ?? "white",
        fontSize: ffmpegOptions.timestampFontSize ?? 24,
        x: ffmpegOptions.timestampX ?? 10,
        y: ffmpegOptions.timestampY ?? 10,
        // 指定字体文件时直接用 fontfile（不依赖系统字体），否则按名称跟随弹幕字体
        font: burnFontFile ? undefined : options.timestampFont,
        format: ffmpegOptions.timestampFormat,
        extraOptions: ffmpegOptions.timestampExtra,
        fontFile: burnFontFile,
      });
    }
    // pk优化
    if (ffmpegOptions.pkOptimize) {
      complexFilter.addFilter(
        "pad",
        `${ffmpegOptions.resolutionWidth}:${ffmpegOptions.resolutionHeight}:(ow-iw)/2:(oh-ih)/2`,
      );
    }
  }

  if (ffmpegOptions.vf) {
    const vfArray = ffmpegOptions.vf.split(";").filter((vf) => vf);
    for (const vf of vfArray) {
      if (vf === "$origin") {
        await addDefaultComplexFilter();
      } else {
        const vfOptions = vf.split("=");
        complexFilter.addFilter(vfOptions[0], vfOptions.slice(1).join("="));
      }
    }
  } else {
    // 添加默认滤镜
    await addDefaultComplexFilter(true);
  }

  // 输入参数
  // 注意：高能进度条是第二个输入，必须等下面所有 inputOptions 都加完再注册。
  // fluent-ffmpeg 的 inputOptions 只会挂到「最后注册的那个输入」上，若先注册进度条，
  // -hwaccel/-ss/-to 会全部落到进度条输入：主视频走软解却被 prepend 了 hwdownload
  // （报 auto_scale_0 无法转换），进度条反被硬件解码成显存帧喂给 colorkey
  // （报 Failed to inject frame into filter network）
  // 切片
  if (ffmpegOptions.ss) {
    command.inputOptions(`-ss ${ffmpegOptions.ss}`);
    if (ffmpegOptions.encoder !== "copy") {
      command.inputOptions("-copyts");
    }
  }
  if (ffmpegOptions.to) {
    command.inputOptions(`-to ${ffmpegOptions.to}`);
  }

  // ============ 硬件解码与显式链路 ============
  // 原有零拷贝行为保留：无滤镜、或链上仅有显存内缩放时帧全程显存。
  // 新增：开启解码加速（ffmpegOptions.decode）时，存在 CPU 滤镜（弹幕/字幕/时间戳，
  // libass/drawtext 只能跑 CPU）不再移除硬件解码，改为显式链路——解码帧常驻显存，
  // 在 CPU/显存边界自动补传输滤镜：hwdownload + format 回内存跑 CPU 滤镜（10bit 源保位深）。
  // 走完 CPU 滤镜后链尾保持内存帧，由硬件编码器内部的上传环节接管，
  // 不再显式补 hwupload（原因见 ComplexFilter 中的说明：中途变分辨率会导致滤镜图重建失败）
  // 此时仍有硬件参与：解码走 NVDEC/QSV，编码走 NVENC/QSV，只是省掉了最后一次显式上传
  const filters = complexFilter.getFilters();
  if (filters.length) {
    const first = filters[0];
    if (first.filter === "hwupload_cuda,scale_cuda") {
      // nvenc 显存内缩放在链首：滤镜已假定显存输入，硬件解码直通（原有行为）
      command.inputOptions("-hwaccel cuda");
      command.inputOptions("-hwaccel_output_format cuda");
      first.filter = "scale_cuda";
      if (filters.length > 1) {
        // 缩放后还有滤镜：缩放输出回内存跑 CPU 滤镜，链尾不再传回显存
        // （见 ComplexFilter 中关于不在链尾补 hwupload 的说明）
        const downloadFormat = selectHwDownloadFormat(await getSourcePixFmt());
        complexFilter.insertHwDownloadAfterHwScales(downloadFormat);
      }
    } else if (first.filter === "hwupload,scale_qsv") {
      if (ffmpegOptions.decode) {
        // 开启解码加速：QSV 解码输出显存帧，去掉链首冗余的 hwupload
        command.inputOptions("-hwaccel qsv");
        command.inputOptions("-hwaccel_output_format qsv");
        first.filter = "scale_qsv";
      } else {
        // 软解：hwupload 从内存帧上传（原有行为）
        command.inputOptions("-init_hw_device qsv=hw");
        command.inputOptions("-filter_hw_device hw");
      }
      if (filters.length > 1) {
        // 缩放后还有滤镜：缩放输出回内存跑 CPU 滤镜，链尾不再传回显存
        // （见 ComplexFilter 中关于不在链尾补 hwupload 的说明）
        const downloadFormat = selectHwDownloadFormat(await getSourcePixFmt());
        complexFilter.insertHwDownloadAfterHwScales(downloadFormat);
      }
    } else if (first.filter === "vpp_amf") {
      command.inputOptions("-hwaccel amf");
      command.inputOptions("-init_hw_device amf=amf");
      command.inputOptions("-filter_hw_device amf");
    } else if (first.filter === "scale_qsv") {
      // 上游行为保留：自定义 vf 的 scale_qsv 首滤镜
      command.inputOptions("-hwaccel qsv");
    } else if (ffmpegOptions.decode) {
      // CPU 滤镜链 + 硬件解码：显式链路包装
      const hardware = getHardwareAcceleration(ffmpegOptions.encoder);
      if (hardware === "nvenc") {
        command.inputOptions("-hwaccel cuda");
        command.inputOptions("-hwaccel_output_format cuda");
        const downloadFormat = selectHwDownloadFormat(await getSourcePixFmt());
        complexFilter.prependHwDownload(downloadFormat);
        complexFilter.insertHwDownloadAfterHwScales(downloadFormat);
      } else if (hardware === "qsv") {
        command.inputOptions("-hwaccel qsv");
        command.inputOptions("-hwaccel_output_format qsv");
        const downloadFormat = selectHwDownloadFormat(await getSourcePixFmt());
        complexFilter.prependHwDownload(downloadFormat);
        complexFilter.insertHwDownloadAfterHwScales(downloadFormat);
      }
      // amf/videotoolbox 暂不支持滤镜链下的硬件解码，维持软解
    }
  } else if (ffmpegOptions.decode) {
    // 无滤镜：零拷贝全程显存（原有行为；qsv 修正为真正的硬件解码参数）
    const hardware = getHardwareAcceleration(ffmpegOptions.encoder);
    if (hardware === "nvenc") {
      command.inputOptions("-hwaccel cuda");
      command.inputOptions("-hwaccel_output_format cuda");
    } else if (hardware === "qsv") {
      command.inputOptions("-hwaccel qsv");
      command.inputOptions("-hwaccel_output_format qsv");
    }
  }

  // 高能进度条作为第二个输入，放在所有 inputOptions 之后注册，保证上面的输入选项都在主视频上
  if (assFile && files.hotProgressFilePath) {
    command.input(files.hotProgressFilePath);
  }

  // 构建最后的输出内容
  if (complexFilter.getFilters().length) {
    command.complexFilter(complexFilter.getFilters(), complexFilter.getLatestOutputStream());
    command.outputOptions("-map 0:a");
  }
  const ffmpegParams = genFfmpegParams(ffmpegOptions);
  ffmpegParams.forEach((param) => {
    command.outputOptions(param);
  });

  // 编码线程数
  if (ffmpegOptions.encoderThreads && ffmpegOptions.encoderThreads > 0) {
    command.outputOptions(`-threads ${ffmpegOptions.encoderThreads}`);
  }

  return command;
};

/**
 * 弹幕压制
 * @param {object} files 文件相关
 * @param {string} files.videoFilePath 视频文件路径
 * @param {string} files.assFilePath 弹幕文件路径，不能有空格
 * @param {string} files.outputPath 输出文件路径
 * @param {string} files.hotProgressFilePath 高能进度条文件路径
 * @param {string} files.subtitlePath 字幕文件路径
 * @param {string} files.sourceXmlPath 用于生成临时 ASS 的原始弹幕 XML 路径
 * @param {object} options
 * @param {boolean} options.removeOrigin 是否删除原始文件
 * @param {number} options.startTimestamp 视频录制开始的秒时间戳，默认为0
 * @param {object} ffmpegOptions ffmpeg参数
 */
export const mergeAssMp4 = async (
  files: {
    videoFilePath: string;
    assFilePath: string | undefined;
    sourceXmlPath?: string;
    outputPath: string;
    hotProgressFilePath: string | undefined;
    subtitlePath?: string;
  },
  options: {
    removeOrigin: boolean;
    startTimestamp?: number;
    override?: boolean;
    timestampFont?: string;
    limitTime?: [] | [string, string];
    autoRun?: boolean;
    removeSubtitle?: boolean;
    /** 调用方已探测到的源视频宽高（如 burn 已通过 readVideoMeta 读取），用于语音直播间识别 */
    videoWidth?: number;
    videoHeight?: number;
    /** 调用方已探测到的源视频像素格式（如 burn 已通过 readVideoMeta 读取），用于 hwdownload 格式决策 */
    videoPixFmt?: string;
  } = {
    removeOrigin: false,
    startTimestamp: 0,
    override: true,
    autoRun: false,
  },
  ffmpegOptions: FfmpegOptions = {
    encoder: "libx264",
    audioCodec: "copy",
  },
) => {
  const defaultOptions = {
    removeOrigin: false,
    startTimestamp: 0,
    override: true,
    autoRun: false,
  };
  options = { ...defaultOptions, ...options };
  const videoInput = files.videoFilePath;
  const output = files.outputPath;

  if (!(await pathExists(videoInput))) {
    log.error("mergrAssMp4, file not exist", videoInput);
    throw new Error("输入文件不存在");
  }
  if (!options.override && (await pathExists(output))) {
    log.error("mergrAssMp4, 文件已存在，跳过", output);
    throw new Error(`${output}文件已存在`);
  }

  const assFile = files.assFilePath;
  const startTimestamp = options.startTimestamp || 0;
  log.debug("genMergeAssMp4Command start", startTimestamp);
  const command = await genMergeAssMp4Command(files, ffmpegOptions, {
    startTimestamp: startTimestamp,
    timestampFont: options.timestampFont,
    videoWidth: options.videoWidth,
    videoHeight: options.videoHeight,
    videoPixFmt: options.videoPixFmt,
  });
  log.debug("mergrAssMp4, command");

  await setFfmpegPath();
  const task = new FFmpegTask(
    command,
    {
      output,
      name: `压制任务:${parse(output).name}`,
      limitTime: options.limitTime,
    },
    {
      onProgress(progress) {
        if (ffmpegOptions.ss) {
          // 单独计算进度条，根据timemark
          const currentTime = timemarkToSeconds(progress.timemark);
          const duration = ffmpegOptions.to
            ? Number(ffmpegOptions.to) - Number(ffmpegOptions.ss)
            : 0;
          return { ...progress, percentage: Math.round((currentTime / duration) * 100) };
        }
        return progress;
      },
      onEnd: async () => {
        // XML 转换出的 ASS 仅供本次压制使用，清理时不受移除源文件开关影响。
        if (files.sourceXmlPath && assFile) {
          await deleteFile(assFile);
        }
        if (options.removeOrigin) {
          await trashItem(videoInput);
          const sourceDanmu = files.sourceXmlPath ?? assFile;
          if (sourceDanmu) {
            await trashItem(sourceDanmu);
          }
        }
        if (files.hotProgressFilePath) {
          log.info("mergrAssMp4, remove hot progress origin file", assFile);
          await fs.unlink(files.hotProgressFilePath);
        }
        if (files.subtitlePath && options.removeSubtitle) {
          log.info("mergrAssMp4, remove subtitle origin file", files.subtitlePath);
          await fs.unlink(files.subtitlePath);
        }
      },
      onError: async () => {
        if (files.hotProgressFilePath) {
          log.info("mergrAssMp4, remove hot progress origin file", assFile);
          await fs.unlink(files.hotProgressFilePath);
        }
      },
    },
  );
  log.debug("mergeAssMp4 start task", task.taskId);
  taskQueue.addTask(task, options.autoRun ?? false);

  return task;
};

/**
 * 切割视频
 */
export const cut = async (
  files: { videoFilePath: string; assFilePath?: string; subtitlePath?: string },
  output: string,
  ffmpegOptions: FfmpegOptions,
  option: {
    override?: boolean;
    /** 支持绝对路径和相对路径 */
    savePath?: string;
    /** 1: 保存到原始文件夹，2：保存到特定文件夹 */
    saveType: 1 | 2;
    /** 是否删除字幕文件 */
    removeSubtitle?: boolean;
  },
) => {
  const options = Object.assign(
    {
      override: false,
      removeOrigin: false,
      saveType: 1,
      savePath: "",
    },
    option,
  );
  let outputFile = output;
  if (!path.isAbsolute(output)) {
    let savePath = await parseSavePath(files.videoFilePath, {
      saveType: options.saveType,
      savePath: options.savePath,
    });
    outputFile = path.join(savePath, output);
  }
  log.debug("Cut function call", outputFile);

  return mergeAssMp4(
    {
      videoFilePath: files.videoFilePath,
      assFilePath: files.assFilePath,
      outputPath: outputFile,
      hotProgressFilePath: undefined,
      subtitlePath: files.subtitlePath,
    },
    {
      removeOrigin: false,
      override: options.override,
      removeSubtitle: options.removeSubtitle,
    },
    ffmpegOptions,
  );
};

/**
 * 转码
 */
export const transcode = async (
  input: string,
  /** 文件名非绝对路径，包含后缀 */
  outputName: string,
  ffmpegOptions: FfmpegOptions,
  option: {
    override?: boolean;
    removeOrigin?: boolean;
    /** 支持绝对路径和相对路径 */
    savePath?: string;
    /** 1: 保存到原始文件夹，2：保存到特定文件夹 */
    saveType: 1 | 2;
    /** 限制处理时间 */
    limitTime?: [string, string];
    /** 自动运行 */
    autoRun?: boolean;
  },
) => {
  const options = Object.assign(
    {
      override: false,
      removeOrigin: false,
      saveType: 1,
      savePath: "",
    },
    option,
  );
  let savePath = await parseSavePath(input, options);
  const output = path.join(savePath, outputName);
  return mergeAssMp4(
    {
      videoFilePath: input,
      assFilePath: undefined,
      outputPath: output,
      hotProgressFilePath: undefined,
    },
    {
      removeOrigin: options.removeOrigin,
      override: options.override,
      limitTime: options.limitTime,
      autoRun: options.autoRun ?? false,
    },
    ffmpegOptions,
  );
};

/**
 * 检查无损合并视频文件是否符合要求
 * @param inputFiles 输入文件
 * @returns 检查结果
 */
export const checkMergeVideos = async (
  inputFiles: string[],
): Promise<{
  warnings: string[];
  errors: string[];
}> => {
  if (inputFiles.length < 2) {
    return { warnings: [], errors: [] };
  }
  const videoMetas = await Promise.all(inputFiles.map((file) => readVideoMeta(file)));
  const errors: string[] = [];
  const warnings: string[] = [];

  const videoStream0 = videoMetas[0].streams.find((stream) => stream.codec_type === "video");
  const audioStream0 = videoMetas[0].streams.find((stream) => stream.codec_type === "audio");
  for (const meta of videoMetas) {
    if (meta.format.format_name !== videoMetas[0].format.format_name) {
      errors.push("输入视频容器不一致");
    }
    const videoStream = meta.streams.find((stream) => stream.codec_type === "video");
    const audioStream = meta.streams.find((stream) => stream.codec_type === "audio");

    if (videoStream?.codec_name !== videoStream0?.codec_name) {
      errors.push("输入视频编码器不一致");
    }
    if (audioStream?.codec_name !== audioStream0?.codec_name) {
      errors.push("输入视频音频编码器不一致");
    }
    if (videoStream?.width !== videoStream0?.width) {
      errors.push("输入视频分辨率宽不一致");
    }
    if (videoStream?.height !== videoStream0?.height) {
      errors.push("输入视频分辨率高不一致");
    }
    if (audioStream?.sample_rate !== audioStream0?.sample_rate) {
      errors.push("输入视频音频采样率不一致");
    }
    if (videoStream?.r_frame_rate !== videoStream0?.r_frame_rate) {
      warnings.push("输入视频帧率不一致");
    }
  }

  return {
    warnings,
    errors,
  };
};

export const buildConcatFileList = (inputFiles: string[]) => {
  // concat 列表中，单引号需要先结束引用，在引号外转义后再恢复引用。
  return inputFiles.map((file) => `file '${file.replaceAll("'", "'\\''")}'`).join("\n");
};

export class VideoMergeOutputConflictError extends Error {
  constructor() {
    super("合并输出不能与输入视频指向同一文件，请选择其他输出文件");
  }
}

async function checkMergeOutput(inputFiles: string[], outputFile: string) {
  // FFmpeg 也接受带 file: 前缀的本地路径。
  const outputPath = outputFile.replace(/^file:/, "");
  const inputPaths = inputFiles.map((file) => file.replace(/^file:/, ""));
  if (inputPaths.some((input) => path.relative(input, outputPath) === "")) {
    throw new VideoMergeOutputConflictError();
  }

  // stat 会跟随符号链接，通过设备号和文件编号也能识别不同路径的硬链接。
  const output = await stat(outputPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!output) return;

  for (const file of inputPaths) {
    const input = await stat(file, { bigint: true });
    if (input.dev === output.dev && input.ino === output.ino) {
      throw new VideoMergeOutputConflictError();
    }
  }
}

/**
 * 合并视频
 * @param inputFiles 输入文件
 * @param options 选项
 */
export const mergeVideos = async (
  inputFiles: string[],
  options: VideoMergeOptions = {
    removeOrigin: false,
    saveOriginPath: false,
    keepFirstVideoMeta: false,
  },
) => {
  if (!inputFiles || inputFiles.length < 2) {
    throw new Error("inputVideos length must be greater than 1");
  }

  let outputFile: string | undefined = undefined;
  if (options.saveOriginPath) {
    const { dir, name } = path.parse(inputFiles[0]);
    const filePath = path.join(dir, `${name}-合并.mp4`);

    outputFile = await getUnusedFileName(filePath);
  } else {
    outputFile = options.output;
  }
  if (!outputFile) {
    throw new Error("output is required or saveOriginPath should be true");
  }
  await checkMergeOutput(inputFiles, outputFile);
  await setFfmpegPath();

  const fileTxtPath = join(getTempPath(), `${uuid()}.txt`);
  await fs.writeFile(fileTxtPath, buildConcatFileList(inputFiles));

  const command = ffmpeg(fileTxtPath).inputOptions("-f concat").inputOptions("-safe 0");
  if (options.keepFirstVideoMeta) {
    command.input(inputFiles[0]).outputOptions("-map 0").outputOptions(`-map_metadata 1`);
  }
  command.outputOptions("-c copy").output(outputFile);

  let duration = 1;
  let videoMetas: Awaited<ReturnType<typeof readVideoMeta>>[] = [];
  try {
    videoMetas = await Promise.all(inputFiles.map((file) => readVideoMeta(file)));
    duration = sumBy(videoMetas, (meta) => Number(meta?.format?.duration ?? 0));
  } catch (error) {
    log.error("mergeVideos, read video meta error", error);
  }
  // 时长仅用来计算进度，优先保持任务进行
  if (!duration) {
    log.error("mergeVideos, read video meta duration error", videoMetas);
    duration = 1;
  }

  const task = new FFmpegTask(
    command,
    {
      output: outputFile,
      name: `合并视频任务: ${path.dirname(inputFiles[0])}等文件`,
    },
    {
      onProgress(progress) {
        const currentTime = timemarkToSeconds(progress.timemark);

        return { ...progress, percentage: Math.round((currentTime / duration) * 100) };
      },
      onEnd: async () => {
        fs.remove(fileTxtPath);
        if (options.removeOrigin) {
          await Promise.all(inputFiles.map((videoInput) => trashItem(videoInput)));
        }
      },
      onError: async () => {
        fs.remove(fileTxtPath);
      },
    },
  );

  taskQueue.addTask(task, false);
  return {
    status: "success",
    text: "添加到任务队列",
    taskId: task.taskId,
  };
};

export const promiseTask = async (task: AbstractTask) => {
  return new Promise((resolve, reject) => {
    task.on("task-end", () => {
      resolve(task.output);
    });
    task.on("task-error", ({ error }) => {
      reject(new Error(error));
    });
    task.on("task-cancel", () => {
      reject(new Error("任务取消"));
    });
  });
};

/**
 * 烧录字幕到视频
 */
export const burn = async (
  files: { videoFilePath: string; subtitleFilePath: string },
  output: string,
  options: {
    danmaOptions: DanmuConfig;
    ffmpegOptions: FfmpegOptions;
    hotProgressOptions: Omit<HotProgressOptions, "videoPath">;
    hasHotProgress: boolean;
    /** 跳过弹幕转换、渲染和高能进度条，仍读取 XML 时间戳 */
    ignoreDanmu?: boolean;
    override?: boolean;
    removeOrigin?: boolean;
    /** 支持绝对路径和相对路径 */
    savePath?: string;
    /** 1: 保存到原始文件夹，2：保存到特定文件夹 */
    saveType?: 1 | 2;
    limitTime?: [string, string];
  },
) => {
  if (options.ffmpegOptions.encoder === "copy") {
    throw new Error("视频编码不能为copy");
  }

  const { videoFilePath, subtitleFilePath } = files;
  let assFilePath: string | undefined = options.ignoreDanmu ? undefined : subtitleFilePath;
  let sourceXmlPath: string | undefined;
  let hotProgressInput: string | undefined = undefined;
  let startTimestamp = 0;
  let timestampFont: string | undefined = undefined;

  const hasHotProgress = options.hasHotProgress || false;
  const override = options.override || false;
  const removeOrigin = options.removeOrigin || false;

  const videoMeta = await readVideoMeta(videoFilePath);
  const videoStream = videoMeta.streams.find((stream) => stream.codec_type === "video");
  const { width, height } = videoStream || {};
  const duration = videoMeta.format.duration;

  // 语音直播间：压制时会自动把画面放大到目标分辨率（见 getVoiceRoomInfo），
  // 弹幕与高能进度条必须按放大后的尺寸生成，否则叠到放大后的画面上只有原尺寸那么一小块。
  // 判定条件与压制侧保持一致：用户显式重置分辨率时不放大，按原始尺寸处理
  const voiceRoom =
    selectScaleMethod(options.ffmpegOptions) === "none"
      ? resolveVoiceRoomResolution(width ?? 0, height ?? 0)
      : null;
  const burnWidth = voiceRoom?.isVoiceRoom ? voiceRoom.width : width;
  const burnHeight = voiceRoom?.isVoiceRoom ? voiceRoom.height : height;
  // 弹幕转换
  if (subtitleFilePath.endsWith(".xml")) {
    if (!options.ignoreDanmu) {
      if (await isEmptyDanmu(subtitleFilePath)) {
        throw new Error("弹幕文件为空，无需压制");
      }
      const name = uuid();
      const danmaOptions = options.danmaOptions;
      // 开启跟随视频分辨率（语音直播间按放大后的目标分辨率，见上方 voiceRoom 计算）
      if (danmaOptions.resolutionResponsive && burnWidth && burnHeight) {
        danmaOptions.resolution[0] = burnWidth;
        danmaOptions.resolution[1] = burnHeight;
      }
      const task = await convertXml2Ass(
        {
          input: subtitleFilePath,
          output: name,
        },
        options.danmaOptions,
        {
          saveRadio: 2,
          savePath: getTempPath(),
          // 时间戳和高能进度条仍需读取 XML，等视频压制成功后再清理。
          removeOrigin: false,
        },
      );
      log.debug("convertXml2Ass task start", task.taskId);
      await promiseTask(task);
      log.debug("convertXml2Ass task end", task.taskId);
      assFilePath = task.output!;
      sourceXmlPath = subtitleFilePath;
    }
    if (options.ffmpegOptions.addTimestamp) {
      startTimestamp = await readXmlTimestamp(subtitleFilePath);
      log.debug("readXmlTimestamp end", startTimestamp);
    }
    if (options.ffmpegOptions.timestampFollowDanmu) {
      timestampFont = options.danmaOptions.fontname;
    }
  }
  // 高能进度条转换
  if (hasHotProgress && !options.ignoreDanmu) {
    const hotProgressOptions = options.hotProgressOptions;
    const task = await genHotProgress(subtitleFilePath, {
      ...hotProgressOptions,
      width: burnWidth,
      duration,
    });
    await promiseTask(task);
    hotProgressInput = task.output;
  }

  // 烧录
  let outputFile = output;
  if (!path.isAbsolute(output)) {
    let savePath = await parseSavePath(videoFilePath, {
      saveType: options.saveType,
      savePath: options.savePath,
    });
    outputFile = path.join(savePath, output);
  }
  log.debug("burn function call", outputFile);
  const task = await mergeAssMp4(
    {
      videoFilePath,
      assFilePath,
      sourceXmlPath,
      outputPath: outputFile,
      hotProgressFilePath: hotProgressInput,
    },
    {
      removeOrigin: removeOrigin,
      override: override,
      startTimestamp,
      timestampFont,
      limitTime: options.limitTime,
      // 复用上面 readVideoMeta 已读到的流信息，供语音直播间识别与 hwdownload 格式决策
      videoWidth: width,
      videoHeight: height,
      videoPixFmt: videoStream?.pix_fmt,
    },
    options.ffmpegOptions,
  );

  return task;
};

/**
 * 提取视频
 */
export const addExtractAudioTask = async (
  videoFilePath: string,
  outputFilePath: string,
  options: {
    override?: boolean;
    /** 支持绝对路径和相对路径 */
    savePath?: string;
    /** 1: 保存到原始文件夹，2：保存到特定文件夹 */
    saveType: 1 | 2;
    limitTime?: [string, string];
    autoRun?: boolean;
    addQueue?: boolean;
    // 单位：秒
    startTime?: number;
    // 单位：秒
    endTime?: number;
    format?: "pcm_s16le" | "libmp3lame";
    audioBitrate?: number | string;
    sampleRate?: number;
    /** 音频滤镜 */
    audioFilter?: string;
  },
) => {
  const opts = Object.assign(
    {
      override: false,
      removeOrigin: false,
      saveType: 1,
      savePath: "",
      format: "pcm_s16le",
    },
    options,
  );
  let savePath = await parseSavePath(videoFilePath, opts);
  const output = path.join(savePath, outputFilePath);
  const command = ffmpeg(videoFilePath)
    .outputOptions("-vn")
    .outputOptions(`-acodec ${opts.format}`)
    .outputOptions("-ac 1")
    .output(output);
  if (opts.audioBitrate) {
    command.outputOptions(`-ab ${opts.audioBitrate}`);
  }
  if (opts.sampleRate) {
    command.outputOptions(`-ar ${opts.sampleRate}`);
  }
  if (opts.startTime) {
    command.inputOptions(`-ss ${opts.startTime}`);
  }
  if (opts.endTime) {
    command.inputOptions(`-to ${opts.endTime}`);
  }
  if (opts.audioFilter) {
    command.audioFilters(opts.audioFilter);
  }

  const task = new FFmpegTask(
    command,
    {
      output,
      name: `提取音频任务: ${path.basename(videoFilePath)}`,
    },
    {},
  );
  if (opts.addQueue ?? true) {
    taskQueue.addTask(task, opts.autoRun ?? false);
  } else {
    task.exec();
  }
  return task;
};
