/**
 * Deposit -> mock provider callback -> completed.
 *
 * Needs the app running against a disposable test database:
 *   E2E_BASE_URL=http://localhost:3000 npx playwright test tests/e2e/depositFlow.spec.ts
 *
 * There is no deposit form in the app yet, so the deposit is created through
 * the SEP-24 API and the pages are checked in the browser.
 */
import { test, expect } from "@playwright/test";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { createMockServerApp } from "../../src/mocks/providerMockServer";

const ACCOUNT = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN";

// artifacts are only kept when something fails
test.use({ screenshot: "only-on-failure", trace: "retain-on-failure" });

test.describe("Deposit flow with mock provider callback", () => {
  let mock: Server;
  let mockUrl: string;
  const open = new Set<string>();

  test.beforeAll(async () => {
    await new Promise<void>((resolve) => {
      mock = createMockServerApp().listen(0, "127.0.0.1", () => resolve());
    });
    mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
  });

  test.afterAll(async () => {
    await new Promise((resolve) => mock.close(resolve));
  });

  // a failed run must not leave deposits counting against the account limit
  test.afterEach(async ({ request }) => {
    for (const id of open) {
      await request.put(`/sep24/transaction/${id}`, {
        data: { status: "failed", message: "e2e cleanup" },
      });
    }
    open.clear();
  });

  test("reaches completed after the provider callback", async ({ page }) => {
    const created = await page.request.post("/sep24/deposit", {
      data: { asset_code: "XLM", amount: "500", account: ACCOUNT },
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const { id } = await created.json();
    open.add(id);

    await page.goto(`/sep24/interactive/deposit?transaction_id=${id}`);
    await expect(
      page.getByRole("heading", { name: "Interactive Deposit & Withdrawal" }),
    ).toBeVisible();

    const provider = await page.request.post(`${mockUrl}/mock/orange/callback`, {
      data: { reference: id },
    });
    expect((await provider.json()).transactionStatus).toBe("SUCCESSFUL");

    const callback = await page.request.post(`/sep24/callback/${id}`, {
      data: { status: "completed" },
    });
    expect(callback.ok()).toBeTruthy();
    open.delete(id);

    const status = await page.request.get(`/sep24/transaction?id=${id}`);
    expect((await status.json()).transaction.status).toBe("completed");

    await page.goto(`/sep24/success?id=${id}`);
    await expect(page.locator("body")).toContainText('"message":"Completed"');
  });
});
