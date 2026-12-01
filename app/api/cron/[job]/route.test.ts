import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

afterEach(() => vi.unstubAllEnvs());

describe("cron QA isolation", () => {
  it("rejects requests without an instance-bound proof before the cron job runs", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("QA_ISOLATION_ENABLED", "true");
    vi.stubEnv("QA_EXPECTED_ENVIRONMENT_ID", "7a4d1977-5aef-4f6a-90bb-8ad06b59d1a2");
    vi.stubEnv("QA_APP_INSTANCE_ID", "361d0a8b-94f5-43bd-8d04-77a43a9b4bce");
    vi.stubEnv("QA_ATTESTATION_KEY", "server-side-qa-isolation-key-with-at-least-32-bytes");
    vi.stubEnv("CRON_SECRET", "cron-secret-for-test");

    const response = await GET(new Request("http://localhost/api/cron/reminders"), {
      params: Promise.resolve({ job: "reminders" }),
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "qa_isolation" } });
  });

  it("keeps ordinary non-QA requests on the existing cron authorization path", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("QA_ISOLATION_ENABLED", "false");
    vi.stubEnv("QA_EXPECTED_ENVIRONMENT_ID", "");
    vi.stubEnv("QA_APP_INSTANCE_ID", "");
    vi.stubEnv("QA_ATTESTATION_KEY", "");
    vi.stubEnv("CRON_SECRET", "");

    const response = await GET(new Request("http://localhost/api/cron/reminders"), {
      params: Promise.resolve({ job: "reminders" }),
    });

    expect(response.status).toBe(401);
  });
});
