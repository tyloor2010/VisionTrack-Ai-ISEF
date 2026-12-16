function isPrivateIpv4(value: string): boolean {
  const parts = value.trim().split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
    return false;
  }

  const [first, second] = parts.map(Number);
  return first === 10
    || (first === 172 && second! >= 16 && second! <= 31)
    || (first === 192 && second === 168);
}

export function parseVisionBoxStreamAddress(value: string): string | null {
  const address = value.trim();
  if (isPrivateIpv4(address)) return address;

  try {
    const url = new URL(address);
    if (
      url.protocol !== "http:"
      || url.port !== "81"
      || url.pathname !== "/stream"
      || url.search
      || url.hash
      || url.username
      || url.password
      || !isPrivateIpv4(url.hostname)
    ) return null;
    return url.hostname;
  } catch {
    return null;
  }
}
