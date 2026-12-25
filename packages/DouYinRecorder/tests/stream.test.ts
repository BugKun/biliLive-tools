import { beforeEach, describe, expect, it, vi } from "vitest";

const { getRoomInfoMock } = vi.hoisted(() => ({
  getRoomInfoMock: vi.fn(),
}));

vi.mock("../src/douyin_api", () => ({
  getRoomInfo: getRoomInfoMock,
  selectRandomAPI: vi.fn(() => "web"),
}));

import {
  getFormatPriorities,
  getStream,
  getStreamQualityTag,
  isStreamQualityValid,
} from "../src/stream";

const getStreamOptions = {
  channelId: "123",
  quality: "origin" as const,
  streamPriorities: [],
  sourcePriorities: [],
  formatPriorities: ["flv", "hls"] as Array<"flv" | "hls">,
};

const mockRoomInfo = (stream: { flv?: string; hls?: string }) => {
  getRoomInfoMock.mockResolvedValue({
    living: true,
    roomId: "123",
    owner: "owner",
    title: "title",
    streams: [],
    sources: [
      {
        name: "自动",
        streamMap: {},
        streams: [{ quality: "origin", name: "原画", ...stream }],
      },
    ],
    avatar: "",
    cover: "",
    liveId: "live-1",
    uid: "uid-1",
    api: "web",
  });
};

beforeEach(() => {
  getRoomInfoMock.mockReset();
});

describe("getFormatPriorities", () => {
  it("默认 FLV 优先时切换为 HLS 优先并保留回退", () => {
    expect(getFormatPriorities(["flv", "hls"], true)).toEqual(["hls", "flv"]);
  });

  it("HLS 优先时切换为 FLV 优先并保留回退", () => {
    expect(getFormatPriorities(["hls", "flv"], true)).toEqual(["flv", "hls"]);
  });

  it("没有切流提示时保持原优先级", () => {
    expect(getFormatPriorities(["flv", "hls"])).toEqual(["flv", "hls"]);
  });

  it.each(["flv", "hls"] as const)("单格式配置 %s 不会被覆盖", (format) => {
    expect(getFormatPriorities([format], true)).toEqual([format]);
  });

  it("切流提示会让包含两种格式的流选择 HLS", async () => {
    mockRoomInfo({
      flv: "https://example.com/live.flv",
      hls: "https://example.com/live.m3u8",
    });

    const result = await getStream({
      ...getStreamOptions,
      preferAlternativeStream: true,
    });

    expect(result.currentStream.url).toBe("https://example.com/live.m3u8");
  });

  it("备用格式不可用时回退原格式", async () => {
    mockRoomInfo({ flv: "https://example.com/live.flv" });

    const result = await getStream({
      ...getStreamOptions,
      preferAlternativeStream: true,
    });

    expect(result.currentStream.url).toBe("https://example.com/live.flv");
  });
});

describe("画质校验", () => {
  type MockStream = { quality: string; name: string; flv?: string; hls?: string };

  const mockRoomInfoWithStreams = (
    streams: MockStream[],
    metaStreams: Array<{ desc: string; key: string; bitRate: number }> = [],
  ) => {
    getRoomInfoMock.mockResolvedValue({
      living: true,
      roomId: "123",
      owner: "owner",
      title: "title",
      streams: metaStreams,
      sources: [
        {
          name: "自动",
          streamMap: {},
          streams,
        },
      ],
      avatar: "",
      cover: "",
      liveId: "live-1",
      uid: "uid-1",
      api: "web",
    });
  };

  const origin = (flv: string, hls?: string): MockStream => ({
    quality: "origin",
    name: "原画",
    flv,
    hls,
  });
  const hd = (flv: string): MockStream => ({
    quality: "hd",
    name: "超清",
    flv,
  });

  beforeEach(() => {
    getRoomInfoMock.mockReset();
  });

  describe("getStreamQualityTag", () => {
    it.each([
      ["https://a.com/stream-1_or4.flv?sign=abc", "or4"],
      ["https://a.com/stream-1_uhd.flv", "uhd"],
      ["https://a.com/stream-1_hd.flv", "hd"],
      ["https://a.com/stream-1_sd.flv", "sd"],
      ["https://a.com/stream-1_ld.flv", "ld"],
      ["https://a.com/stream-1_md.flv", "md"],
      ["https://a.com/stream-1_or4/index.m3u8", "or4"],
      ["https://a.com/stream-1_hd/playlist.m3u8", "hd"],
    ])("%s -> %s", (url, tag) => {
      expect(getStreamQualityTag(url)).toBe(tag);
    });

    it.each([
      "https://a.com/stream-1.flv",
      "https://a.com/stream-1.flv?only_audio=1",
      "https://a.com/playlist.m3u8",
      "",
      undefined,
    ])("无法识别的地址 %s 返回 null", (url) => {
      expect(getStreamQualityTag(url)).toBeNull();
    });
  });

  describe("isStreamQualityValid", () => {
    it.each([
      ["origin", "or4"],
      ["uhd", "uhd"],
      ["hd", "hd"],
      ["sd", "sd"],
      ["ld", "ld"],
      ["md", "md"],
    ])("%s 档位期望地址标识为 %s", (quality, tag) => {
      expect(isStreamQualityValid(quality, `https://a.com/stream-1_${tag}.flv`)).toBe(true);
    });

    it("原画地址为 or4 时匹配", () => {
      expect(isStreamQualityValid("origin", "https://a.com/stream-1_or4.flv")).toBe(true);
    });

    it("原画地址降级为 hd 时不匹配", () => {
      expect(isStreamQualityValid("origin", "https://a.com/stream-1_hd.flv")).toBe(false);
    });

    it("hd 地址为 hd 时匹配", () => {
      expect(isStreamQualityValid("hd", "https://a.com/stream-1_hd.flv")).toBe(true);
    });

    it("无法识别地址时返回 null（保留）", () => {
      expect(isStreamQualityValid("origin", "https://a.com/stream-1.flv")).toBeNull();
    });

    it("ao、real_origin 不参与校验", () => {
      expect(isStreamQualityValid("ao", "https://a.com/stream-1.flv?only_audio=1")).toBeNull();
      expect(isStreamQualityValid("real_origin", "https://a.com/stream-1.flv")).toBeNull();
    });
  });

  describe("getStream 画质校验开关", () => {
    it("开启校验且开启严格模式时，降级的原画被丢弃并抛出严格匹配错误", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        mockRoomInfoWithStreams([
          origin("https://a.com/stream-1_hd.flv"),
          hd("https://a.com/stream-1_hd.flv"),
        ]);

        await expect(
          getStream({
            ...getStreamOptions,
            validateQuality: true,
            strictQuality: true,
          }),
        ).rejects.toThrow("Can not get expect quality because of strictQuality");
        expect(warnSpy).toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("开启校验且非严格模式时，删除降级原画后回退到其余可用流", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        mockRoomInfoWithStreams(
          [origin("https://a.com/stream-1_hd.flv"), hd("https://a.com/stream-1_hd.flv")],
          [
            { desc: "蓝光", key: "origin", bitRate: 4000000 },
            { desc: "超清", key: "hd", bitRate: 4000000 },
          ],
        );

        const result = await getStream({
          ...getStreamOptions,
          validateQuality: true,
          strictQuality: false,
        });

        expect(result.currentStream.name).toBe("超清");
        expect(result.streams.map((item) => item.key)).toEqual(["hd"]);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("关闭校验时保持原有行为，不删除降级原画", async () => {
      mockRoomInfoWithStreams([
        origin("https://a.com/stream-1_hd.flv"),
        hd("https://a.com/stream-1_hd.flv"),
      ]);

      const result = await getStream({
        ...getStreamOptions,
        validateQuality: false,
      });

      expect(result.currentStream.name).toBe("原画");
    });

    it("原画地址为 or4 时通过校验", async () => {
      mockRoomInfoWithStreams([origin("https://a.com/stream-1_or4.flv")]);

      const result = await getStream({
        ...getStreamOptions,
        validateQuality: true,
        strictQuality: true,
      });

      expect(result.currentStream.name).toBe("原画");
      expect(result.currentStream.url).toContain("_or4.flv");
    });

    it("无法识别档位的地址保留，不误删", async () => {
      mockRoomInfoWithStreams([origin("https://a.com/stream-1.flv")]);

      const result = await getStream({
        ...getStreamOptions,
        validateQuality: true,
        strictQuality: true,
      });

      expect(result.currentStream.url).toBe("https://a.com/stream-1.flv");
    });

    it("HLS 地址同样参与校验", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        mockRoomInfoWithStreams([
          origin("", "https://a.com/stream-1_hd/playlist.m3u8"),
          { quality: "hd", name: "超清", hls: "https://a.com/stream-1_hd/playlist.m3u8" },
        ]);

        const result = await getStream({
          ...getStreamOptions,
          formatPriorities: ["hls"],
          validateQuality: true,
          strictQuality: false,
        });

        expect(result.currentStream.name).toBe("超清");
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
