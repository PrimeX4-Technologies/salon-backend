import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const values = new Map<string, unknown>();
  return {
    values,
    redis: {
      get: vi.fn(<T>(key: string): Promise<T | null> =>
        Promise.resolve((values.get(key) as T | undefined) ?? null)),
      set: vi.fn(<T>(key: string, value: T): Promise<void> => {
        values.set(key, value);
        return Promise.resolve();
      }),
      getAndDelete: vi.fn(<T>(key: string): Promise<T | null> => {
        const value = (values.get(key) as T | undefined) ?? null;
        values.delete(key);
        return Promise.resolve(value);
      }),
      addToSortedSet: vi.fn(() => Promise.resolve()),
      removeFromSortedSet: vi.fn(() => Promise.resolve()),
    },
  };
});

vi.mock("./redis.service.js", () => ({ redisService: state.redis }));

const { TokenService } = await import("./token.service.js");

describe("refresh-token rotation", () => {
  beforeEach(() => state.values.clear());

  it("reports a recoverable conflict when a concurrent refresh already consumed the token", async () => {
    const service = new TokenService();
    const user = { id: "employee-1", role: "employee" as const, tokenVersion: 0 };
    const issued = await service.issue(user);

    await expect(service.consumeRefreshToken(issued.refreshToken)).resolves.toMatchObject({
      userId: user.id,
    });
    await expect(service.consumeRefreshToken(issued.refreshToken)).rejects.toMatchObject({
      statusCode: 409,
      code: "REFRESH_ALREADY_ROTATED",
    });
  });

  it("keeps the normal rotated-token flow working", async () => {
    const service = new TokenService();
    const user = { id: "employee-2", role: "employee" as const, tokenVersion: 0 };
    const first = await service.issue(user);
    const consumed = await service.consumeRefreshToken(first.refreshToken);
    const second = await service.issue(user, {}, consumed.familyId);

    await expect(service.consumeRefreshToken(second.refreshToken)).resolves.toMatchObject({
      userId: user.id,
      familyId: consumed.familyId,
    });
  });
});
