// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartnerListingCard } from "./PartnerListingCard";
import { ApiError } from "../api/client";

// Review of 2026-12-13: the card filled its fields once, when it opened, and
// always saved all four. Onboarding runs in the background after a partner is
// created and then writes the tagline (server/src/services/
// partner-onboarding.ts, step 7), so "open the CRM tab, wait, tick Show,
// Save" wiped the tagline to null. The logo below stands for any other
// writer (another tab, a script).
// The card must refill untouched fields when the partner row changes, and
// send only the fields the person changed.

const { updateMock, pushToastMock } = vi.hoisted(() => ({
  updateMock: vi.fn(async () => ({ partner: {} })),
  pushToastMock: vi.fn(),
}));
vi.mock("../api/partners", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/partners")>();
  return { ...actual, partnersApi: { ...actual.partnersApi, update: updateMock } };
});
vi.mock("../context/ToastContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../context/ToastContext")>();
  return {
    ...actual,
    useToast: () => ({ pushToast: pushToastMock, toasts: [], dismissToast: vi.fn(), clearToasts: vi.fn() }),
  };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

type Row = { slug: string; featured: boolean; featuredOrder: number | null; tagline: string | null; logoUrl: string | null };
const FRESH: Row = { slug: "acme", featured: false, featuredOrder: null, tagline: null, logoUrl: null };
const AFTER_ONBOARDING: Row = { ...FRESH, tagline: "Calm rooms", logoUrl: "https://a.test/l.png" };

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(partner: Row) {
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PartnerListingCard partner={partner} />
      </QueryClientProvider>,
    ),
  );
}

const input = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;

function typeInto(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function tickShow() {
  act(() => container.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
}

async function save() {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Save listing"))!;
  await act(async () => {
    button.click();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("PartnerListingCard saves only what the person changed", () => {
  it("keeps a tagline and logo that onboarding wrote after the card opened", async () => {
    render(FRESH);
    render(AFTER_ONBOARDING); // the detail query refetched under the open card
    expect(input("listing-tagline").value).toBe("Calm rooms");
    expect(input("listing-logo").value).toBe("https://a.test/l.png");

    tickShow();
    await save();

    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledWith("acme", { featured: true });
  });

  it("keeps the person's own edit when the row changes under it, and refills the rest", async () => {
    render(FRESH);
    typeInto(input("listing-tagline"), "Mine");
    render(AFTER_ONBOARDING);
    expect(input("listing-tagline").value).toBe("Mine");
    expect(input("listing-logo").value).toBe("https://a.test/l.png");

    await save();

    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledWith("acme", { tagline: "Mine" });
  });

  it("does not call the server when nothing changed", async () => {
    render(AFTER_ONBOARDING);
    await save();
    expect(updateMock).not.toHaveBeenCalled();
    expect(pushToastMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Nothing to save" }));
  });
});

// Review of 2026-12-13, nit 4: a save the server refused (400) showed the
// card's own "Try again", never the server's reason. Trying again cannot help
// a refusal, so the card shows the server's message. A server or network
// failure still shows the general message.
describe("PartnerListingCard when the server refuses a save", () => {
  const REFUSAL = "Featured order must be a whole number from 1 to 2147483647, or null to clear it.";

  it("shows the server's 400 message", async () => {
    updateMock.mockRejectedValueOnce(new ApiError(REFUSAL, 400, { error: REFUSAL }));
    render(AFTER_ONBOARDING);
    typeInto(input("listing-tagline"), "Mine");
    await save();
    expect(pushToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not save the listing", body: REFUSAL, tone: "error" }),
    );
  });

  it("keeps the general message for a server error (control)", async () => {
    updateMock.mockRejectedValueOnce(new ApiError("Failed to update partner", 500, { error: "Failed to update partner" }));
    render(AFTER_ONBOARDING);
    typeInto(input("listing-tagline"), "Mine");
    await save();
    expect(pushToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not save the listing", body: "Nothing was changed. Try again." }),
    );
  });
});
