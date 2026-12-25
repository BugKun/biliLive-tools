import { getRoomInfo, selectRandomAPI } from "./douyin_api.js";
import { globalLoadBalancer } from "./loadBalancer/loadBalancer.js";

import type { Recorder } from "@bililive-tools/manager";
import type { APIType, RealAPIType } from "./types.js";

export async function getInfo(
  channelId: string,
  opts?: {
    auth?: string;
    api?: APIType;
    uid?: string | number;
  },
): Promise<{
  living: boolean;
  // 是否为直播电台
  isLiveRadio: boolean;
  owner: string;
  title: string;
  roomId: string;
  avatar: string;
  cover: string;
  liveId: string;
  uid: string;
  api: RealAPIType;
  liveStartTime: Date;
  recordStartTime: Date;
  area: string;
}> {
  let info;

  // 如果使用 balance 模式，使用负载均衡器
  if (opts?.api === "balance") {
    info = await globalLoadBalancer.callWithLoadBalance(channelId, {
      auth: opts.auth,
      uid: opts.uid,
    });
  } else {
    info = await getRoomInfo(channelId, opts ?? {});
  }
  const startTime = new Date();
  return {
    living: info.living,
    isLiveRadio: info.isLiveRadio,
    owner: info.owner,
    title: info.title,
    roomId: info.roomId,
    avatar: info.avatar,
    cover: info.cover,
    liveId: info.liveId,
    uid: info.uid,
    api: info.api,
    liveStartTime: startTime,
    recordStartTime: startTime,
    area: info.area ?? "",
  };
}

/**
 * 电台直播获取流时的接口尝试顺序。
 * 电台的流只有 mobile / userHTML 会返回，web / webHTML 固定返回空数组。
 * 用户显式配置了 mobile / userHTML 时，以其为第一优先，另一个接口兜底；
 * random 随机打乱；其余情况（web / webHTML / balance / 未配置）默认 userHTML 优先：
 * 大部分电台直播间 userHTML 都能返回数据，而 mobile 接口风控最严格，能少调就少调。
 */
function getRadioApiOrder(api: APIType | undefined): RealAPIType[] {
  if (api === "userHTML") return ["userHTML", "mobile"];
  if (api === "mobile") return ["mobile", "userHTML"];
  if (api === "random") {
    return Math.random() < 0.5 ? ["mobile", "userHTML"] : ["userHTML", "mobile"];
  }
  return ["userHTML", "mobile"];
}

export async function getStream(
  opts: Pick<Recorder, "channelId" | "quality" | "streamPriorities" | "sourcePriorities"> & {
    rejectCache?: boolean;
    strictQuality?: boolean;
    auth?: string;
    formatPriorities?: Array<"flv" | "hls">;
    doubleScreen?: boolean;
    /** 校验接口返回的流画质，不符合的流将被丢弃 */
    validateQuality?: boolean;
    api?: APIType;
    uid?: string | number;
    // 是否为电台直播
    isLiveRadio?: boolean;
    /** 优先尝试用户格式优先级中的备用格式 */
    preferAlternativeStream?: boolean;
  },
) {
  let api = opts.api ?? "web";
  if (api === "userHTML" || api === "webHTML") {
    // userHTML 接口只能用于状态检测
    api = "web";
  } else if (api === "random") {
    api = selectRandomAPI(["userHTML", "webHTML"]);
  }
  const roomInfoOpts = {
    doubleScreen: opts.doubleScreen ?? true,
    auth: opts.auth,
    uid: opts.uid,
  };

  let info: Awaited<ReturnType<typeof getRoomInfo>> | undefined;
  if (!opts.isLiveRadio) {
    info = await getRoomInfo(opts.channelId, { ...roomInfoOpts, api });
  } else {
    // 电台的流只有 mobile / userHTML 会给，web / webHTML 对电台固定返回空数组。
    // 按用户配置的顺序依次尝试，全部失败时聚合所有失败原因抛出：
    // 之前只记录第一个接口（userHTML）的错误，mobile 的真实失败原因会被吞掉，
    // 出现"配了 mobile 却报 userHTML 的错"这种误导性报错
    const apis = getRadioApiOrder(opts.api);
    const errors: string[] = [];
    for (const a of apis) {
      try {
        const res = await getRoomInfo(opts.channelId, { ...roomInfoOpts, api: a });
        if (res.living && res.sources?.[0]) {
          info = res;
          break;
        }
        // res.api 是真实执行的接口：uid 缺失时会被降级为 web，
        // 用请求的 a 会张冠李戴，用 res.api 才能反映真实原因
        errors.push(`[DouYin-${res.api}] 未返回可用的流`);
      } catch (e) {
        errors.push(`[DouYin-${a}] ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!info) {
      throw new Error(`未找到对应的流：${errors.join("; ")}`);
    }
  }

  if (!info.living) {
    throw new Error("It must be called getStream when living");
  }

  // 抖音为自动cdn，所以指定选择第一个
  const sources = info.sources?.[0];
  if (!sources) {
    // 之前直接取 info.sources[0]，接口没给流时会抛
    // TypeError: Cannot read properties of undefined (reading 'streams')，看不出真实原因
    throw new Error("未找到对应的流：接口没有返回任何流信息");
  }
  const formatPriorities = getFormatPriorities(
    opts.formatPriorities || ["flv", "hls"],
    opts.preferAlternativeStream,
  );

  // 画质校验：接口返回的流地址实际档位与 quality 不符时（如 web 接口把 origin 降级为 hd），
  // 将流从候选列表中删除，后续仍按原有的画质匹配/重试逻辑处理
  if (opts.validateQuality) {
    const removedQualities = new Set<string>();
    const validStreams = sources.streams.filter((stream) => {
      const streamUrl = formatPriorities.map((format) => stream[format]).find(Boolean);
      const valid = isStreamQualityValid(stream.quality, streamUrl);
      if (valid === false) {
        removedQualities.add(stream.quality);
        console.warn(
          `[DouYin] 画质校验：丢弃 ${stream.quality} 流（流地址为 ${getStreamQualityTag(streamUrl)} 档）`,
        );
        return false;
      }
      return true;
    });
    if (removedQualities.size > 0) {
      sources.streams = validStreams;
      info.streams = info.streams.filter((stream) => !removedQualities.has(stream.key));
    }
  }

  // 查找指定质量的流
  let targetStream = sources.streams.find((s) => s.quality === opts.quality);
  let qualityName = targetStream?.name ?? "未知";

  if (!targetStream && opts.strictQuality) {
    throw new Error("Can not get expect quality because of strictQuality");
  }

  // 如果找不到指定质量的流，按照流顺序选择第一个可用的流
  if (!targetStream) {
    targetStream = sources.streams.find((stream) => stream.flv || stream.hls);
    if (targetStream) {
      qualityName = targetStream.name;
    }
  }
  if (!targetStream) {
    throw new Error("未找到对应的流");
  }

  // 根据格式优先级选择 URL
  let url: string | undefined;
  for (const format of formatPriorities) {
    url = targetStream[format];
    if (url) break;
  }

  if (!url) {
    throw new Error("未找到对应的流");
  }

  let onlyAudio = false;
  try {
    const urlObj = new URL(url);
    if (urlObj.searchParams.get("only_audio") == "1") {
      onlyAudio = true;
    }
  } catch (error) {
    console.warn("解析流 URL 失败", error);
  }

  return {
    ...info,
    currentStream: {
      name: qualityName,
      source: "自动",
      url: url,
      onlyAudio,
    },
  };
}

export function getFormatPriorities(
  formatPriorities: Array<"flv" | "hls">,
  preferAlternativeStream = false,
): Array<"flv" | "hls"> {
  if (!preferAlternativeStream || formatPriorities.length < 2) {
    return [...formatPriorities];
  }

  return [formatPriorities[1], formatPriorities[0]];
}

/** 抖音各画质档位在流地址中的标识（ao、real_origin 无法从地址中区分，不参与校验） */
const qualityUrlTags: Record<string, string> = {
  origin: "or4",
  uhd: "uhd",
  hd: "hd",
  sd: "sd",
  ld: "ld",
  md: "md",
};

/**
 * 从流地址中提取画质档位标识，如 _or4.flv、_hd/index.m3u8
 * 无法识别时返回 null
 */
export function getStreamQualityTag(url: string | undefined): string | null {
  if (!url) return null;
  const path = url.split("?")[0].split("#")[0];
  const match = path.match(/_(or4|uhd|hd|sd|ld|md)(?=\.|\/)/i);
  return match ? match[1].toLowerCase() : null;
}

/**
 * 校验流地址是否符合该画质档位
 * @returns true 匹配，false 不匹配，null 无法判断（不删除该流）
 */
export function isStreamQualityValid(quality: string, url: string | undefined): boolean | null {
  const expectedTag = qualityUrlTags[quality];
  if (!expectedTag) return null;
  const actualTag = getStreamQualityTag(url);
  if (!actualTag) return null;
  return actualTag === expectedTag;
}
