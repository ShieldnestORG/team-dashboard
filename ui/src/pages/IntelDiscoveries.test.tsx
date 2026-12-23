// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntelDiscovery } from "../api/intel";
import { IntelDiscoveries } from "./IntelDiscoveries";

// The real intelApi and api client run; only fetch is replaced, so these tests
// pin the URLs, methods and bodies the server contract expects.

const { pushToastMock } = vi.hoisted(() => ({ pushToastMock: vi.fn() }));
vi.mock("../context/ToastContext", () => ({
  useToast: () => ({ pushToast: pushToastMock }),
}));
vi.mock("../context/BreadcrumbContext", () => {
  const setBreadcrumbs = vi.fn();
  return { useBreadcrumbs: () => ({ setBreadcrumbs }) };
});

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function entry(id: number, over: Partial<IntelDiscovery>): IntelDiscovery {
  return {
    id,
    slug: `p${id}`,
    name: `Project ${id}`,
    directory: "ai-ml",
    category: "tooling",
    description: "A project",
    website: "https://example.test/docs/",
    score: 3,
    sources: ["github"],
    coingeckoId: null,
    githubOrg: "example",
    firstSeen: "2026-12-01T00:00:00Z",
    lastSeen: "2026-12-20T12:00:00Z",
    timesSeen: 2,
    ...over,
  };
}

let rows: IntelDiscovery[];
let approveResult: unknown;
let calls: { url: string; method: string; body: unknown }[];
let container: HTMLDivElement;
let root: Root;

function json(value: unknown) {
  return new Response(JSON.stringify(value), { status: 200 });
}

beforeEach(() => {
  vi.clearAllMocks();
  rows = [
    entry(7, { name: "Alpha" }),
    entry(8, { name: "Beta", website: "javascript:alert(1)", description: "<img src=x>" }),
  ];
  approveResult = { success: true, slug: "p7" };
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body as string) : undefined });
    if (method === "GET") return json({ discoveries: rows, total: rows.length });
    if (url.endsWith("/approve")) {
      if ((approveResult as { success: boolean }).success) rows = rows.filter((r) => r.id !== 7);
      return json(approveResult);
    }
    const rejected = rows.length;
    rows = [];
    return json({ success: true, rejected });
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function render() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntelDiscoveries />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

// Dialogs portal to <body>, so buttons are looked up in the whole document.
function button(label: string) {
  const found = [...document.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!found) throw new Error(`No button "${label}"`);
  return found;
}

async function click(el: HTMLElement) {
  act(() => el.click());
  await settle();
}

const posts = () => calls.filter((c) => c.method === "POST");

describe("IntelDiscoveries", () => {
  it("renders the waiting rows as text", async () => {
    await render();

    expect(calls.map((c) => c.url)).toContain("/api/intel/discoveries?limit=25&offset=0");
    expect(container.textContent).toContain("2 waiting.");
    expect(container.textContent).toContain("Alpha");
    expect(container.textContent).toContain("Beta");
    expect(container.textContent).toContain("Showing 1-2 of 2");
    expect(container.textContent).toContain("seen 2 times");
    expect(container.textContent).toContain("<img src=x>");
    expect(container.querySelector("img")).toBeNull();
  });

  it("links only an http(s) website", async () => {
    await render();

    const links = [...container.querySelectorAll("a")].filter(
      (l) => !l.getAttribute("href")!.startsWith("https://github.com/"),
    );
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("https://example.test/docs/");
    expect(links[0]!.textContent).toBe("example.test/docs");
    expect(links[0]!.getAttribute("target")).toBe("_blank");
    expect(links[0]!.getAttribute("rel")).toBe("noopener noreferrer");
    expect(container.textContent).toContain("javascript:alert(1)");
  });

  it("shows what approval publishes, in the row and in the dialog, and flags a GitHub owner that is not the website", async () => {
    await render();

    for (const text of ["Short name", "Category", "github.com/example", "not the same as the website"]) {
      expect(container.textContent, text).toContain(text);
    }
    const owner = [...container.querySelectorAll("a")].find((l) => l.textContent === "github.com/example")!;
    expect(owner.getAttribute("href")).toBe("https://github.com/example");
    expect(owner.getAttribute("rel")).toBe("noopener noreferrer");

    await click(button("Approve"));
    const dialog = document.body.querySelector('[role="alertdialog"]')!;
    for (const text of ["Short name", "Category", "github.com/example"]) {
      expect(dialog.textContent, text).toContain(text);
    }
  });

  it("approves only after the confirmation", async () => {
    await render();

    await click(button("Approve"));
    expect(document.body.textContent).toContain("Alpha will appear on the public directory.");
    expect(posts()).toHaveLength(0);

    await click(button("Approve and publish"));
    expect(posts()).toEqual([{ url: "/api/intel/discoveries/7/approve", method: "POST", body: {} }]);
    expect(container.textContent).not.toContain("Alpha");
    expect(pushToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Approved Alpha", tone: "success" }),
    );
  });

  it("shows the server's reason when an approval is refused", async () => {
    approveResult = { success: false, error: "Slug already listed" };
    await render();

    await click(button("Approve"));
    await click(button("Approve and publish"));

    expect(container.textContent).toContain("Could not approve Alpha: Slug already listed");
    expect(pushToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Slug already listed", tone: "error" }),
    );
    expect(button("Approve").disabled).toBe(false);
  });

  it("bulk rejects the selected ids after confirming the count", async () => {
    await render();
    expect(button("Reject selected (0)").disabled).toBe(true);

    await click(container.querySelector<HTMLButtonElement>('[aria-label="Select Alpha"]')!);
    await click(container.querySelector<HTMLButtonElement>('[aria-label="Select Beta"]')!);
    await click(button("Reject selected (2)"));
    expect(document.body.textContent).toContain("Reject 2 entries?");
    expect(posts()).toHaveLength(0);

    await click(button("Reject 2"));
    expect(posts()).toEqual([
      { url: "/api/intel/discoveries/reject-bulk", method: "POST", body: { ids: [7, 8] } },
    ]);
    expect(container.textContent).toContain("Nothing is waiting for review");
  });
});
