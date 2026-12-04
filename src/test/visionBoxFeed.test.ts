import { describe, expect, it } from "vitest";
import { parseVisionBoxStreamAddress } from "@/lib/visionBoxStream";

describe("parseVisionBoxStreamAddress", () => {
  it("accepts a private camera IP", () => {
    expect(parseVisionBoxStreamAddress("192.168.1.17")).toBe("192.168.1.17");
  });

  it("extracts the IP from the ESP32-CAM MJPEG URL", () => {
    expect(parseVisionBoxStreamAddress("http://192.168.1.17:81/stream")).toBe("192.168.1.17");
  });

  it("rejects public hosts and unexpected stream URLs", () => {
    expect(parseVisionBoxStreamAddress("http://example.com:81/stream")).toBeNull();
    expect(parseVisionBoxStreamAddress("http://192.168.1.17:80/stream")).toBeNull();
    expect(parseVisionBoxStreamAddress("https://192.168.1.17:81/stream")).toBeNull();
    expect(parseVisionBoxStreamAddress("http://192.168.1.17:81/")).toBeNull();
  });
});
