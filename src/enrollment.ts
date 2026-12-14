import { DurableObject } from "cloudflare:workers";

// Serialize the first token exchange, even when two callbacks race across regions.
export class Enrollment extends DurableObject {
  async open(): Promise<boolean> {
    return !this.ctx.storage.kv.get("used");
  }

  async claim(): Promise<boolean> {
    if (this.ctx.storage.kv.get("used")) return false;
    this.ctx.storage.kv.put("used", true);
    return true;
  }
}

export function enrollment(env: Env) {
  const hash = env.OWNER_TOKEN_SHA256;
  return /^[a-f0-9]{64}$/.test(hash ?? "") ? env.ENROLLMENT.getByName(hash) : undefined;
}

export async function validOwner(env: Env, token: string) {
  if (!token || !env.OWNER_TOKEN_SHA256) return false;
  const actual = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const expected = Uint8Array.from(env.OWNER_TOKEN_SHA256.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  return expected.length === actual.byteLength && crypto.subtle.timingSafeEqual(actual, expected);
}
