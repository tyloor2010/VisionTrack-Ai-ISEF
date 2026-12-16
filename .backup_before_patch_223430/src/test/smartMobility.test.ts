import { describe, expect, it } from "vitest";
import { MAX_TRAFFIC_VIDEO_BYTES, validateTrafficVideoFile } from "@/lib/smartMobility";

describe("Smart Mobility upload validation", () => {
  it("accepts the supported video extensions and MIME types", () => {
    const file = new File([new Uint8Array(512)], "traffic-sample.mp4", { type: "video/mp4" });
    expect(validateTrafficVideoFile(file)).toBeNull();
  });

  it("rejects unsupported extensions and mismatched MIME types", () => {
    const unsupportedExtension = new File([new Uint8Array(512)], "traffic-sample.mkv", { type: "video/mp4" });
    const unsupportedMime = new File([new Uint8Array(512)], "traffic-sample.mp4", { type: "video/mpeg" });
    expect(validateTrafficVideoFile(unsupportedExtension)).toContain("MP4, MOV, WebM, or AVI");
    expect(validateTrafficVideoFile(unsupportedMime)).toContain("file type is not supported");
  });

  it("rejects clips beyond the upload limit and unreadably small files", () => {
    const tooLarge = { name: "large.mp4", type: "video/mp4", size: MAX_TRAFFIC_VIDEO_BYTES + 1 } as File;
    const tooSmall = new File([new Uint8Array(511)], "small.mp4", { type: "video/mp4" });
    expect(validateTrafficVideoFile(tooLarge)).toContain("50 MB");
    expect(validateTrafficVideoFile(tooSmall)).toContain("too small to decode");
  });
});
