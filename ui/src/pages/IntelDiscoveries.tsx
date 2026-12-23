import { useEffect, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Inbox } from "lucide-react";
import {
  intelApi,
  type IntelDiscovery,
  type IntelDiscoveryDirectory,
  type IntelDiscoveryList,
} from "../api/intel";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { formatDate } from "../lib/utils";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";

const PAGE_SIZE = 25;
const SEARCH_DEBOUNCE_MS = 300;

const DIRECTORY_FILTERS: { value: IntelDiscoveryDirectory | undefined; label: string }[] = [
  { value: undefined, label: "All" },
  { value: "crypto", label: "Crypto" },
  { value: "ai-ml", label: "AI & ML" },
  { value: "devtools", label: "Dev tools" },
];

function directoryLabel(directory: string): string {
  return DIRECTORY_FILTERS.find((f) => f.value === directory)?.label ?? directory;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Request failed";
}

/**
 * Everything approval publishes besides the name and description, so the
 * reviewer sees it before saying yes. The GitHub owner is flagged when the
 * website is not that owner's GitHub page.
 */
function Identity({ entry }: { entry: IntelDiscovery }) {
  const owner = entry.githubOrg;
  const ownerMismatch =
    !!owner &&
    !(entry.website ?? "").toLowerCase().startsWith(`https://github.com/${owner.toLowerCase()}/`) &&
    (entry.website ?? "").toLowerCase() !== `https://github.com/${owner.toLowerCase()}`;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-xs text-muted-foreground">
      <dt>Short name</dt>
      <dd className="break-all">{entry.slug}</dd>
      <dt>Category</dt>
      <dd className="break-all">{entry.category || "none"}</dd>
      {owner && (
        <>
          <dt>GitHub owner</dt>
          <dd className="break-all">
            <a
              href={`https://github.com/${encodeURIComponent(owner)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-4"
            >
              github.com/{owner}
            </a>
            {ownerMismatch && (
              <span className="text-destructive"> · not the same as the website: check before approving</span>
            )}
          </dd>
        </>
      )}
      {entry.coingeckoId && (
        <>
          <dt>CoinGecko id</dt>
          <dd className="break-all">{entry.coingeckoId}</dd>
        </>
      )}
    </dl>
  );
}

/** The address comes from a stranger: link it only when it is plain http(s). */
function Website({ url }: { url: string }) {
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      return (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="block break-all text-sm underline underline-offset-4"
        >
          {parsed.host + parsed.pathname.replace(/\/$/, "")}
        </a>
      );
    } catch {
      // Not parseable: fall through to plain text.
    }
  }
  return <p className="break-all text-sm text-muted-foreground">{url}</p>;
}

export function IntelDiscoveries() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();
  const queryClient = useQueryClient();

  const [directory, setDirectory] = useState<IntelDiscoveryDirectory | undefined>(undefined);
  const [searchInput, setSearchInput] = useState("");
  const [q, setQ] = useState("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState<ReadonlySet<number>>(new Set());
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});

  useEffect(() => {
    setBreadcrumbs([{ label: "Intel", href: "/intel" }, { label: "Suggested entries" }]);
  }, [setBreadcrumbs]);

  // A selection never outlives the rows it was made on, so a bulk reject can
  // only hit entries that are on screen.
  function showPage(nextOffset: number) {
    setOffset(nextOffset);
    setSelected(new Set());
  }

  useEffect(() => {
    const next = searchInput.trim();
    if (next === q) return;
    const timer = setTimeout(() => {
      setQ(next);
      showPage(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput, q]);

  const filters = { directory, q: q || undefined, limit: PAGE_SIZE, offset };
  const list = useQuery({
    queryKey: queryKeys.intel.discoveryList(filters),
    queryFn: () => intelApi.listDiscoveries(filters),
    placeholderData: keepPreviousData,
  });
  const count = useQuery({
    queryKey: queryKeys.intel.discoveryCount,
    queryFn: () => intelApi.listDiscoveries({ limit: 1 }),
  });

  const { data, isPlaceholderData } = list;
  const rows = data?.discoveries ?? [];
  const total = data?.total ?? 0;

  // Rejecting the whole last page leaves the offset past the end: step back.
  useEffect(() => {
    if (!data || isPlaceholderData || data.discoveries.length > 0) return;
    if (offset > 0 && offset >= data.total) {
      showPage(Math.max(0, Math.floor((data.total - 1) / PAGE_SIZE) * PAGE_SIZE));
    }
  }, [data, isPlaceholderData, offset]);

  function setRowsBusy(ids: number[], isBusy: boolean) {
    setBusy((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (isBusy) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  function startRequest(ids: number[]) {
    setRowsBusy(ids, true);
    setRowErrors((prev) => {
      const next = { ...prev };
      for (const id of ids) delete next[id];
      return next;
    });
  }

  function removeRows(ids: number[]) {
    queryClient.setQueriesData<IntelDiscoveryList>(
      { queryKey: queryKeys.intel.discoveries },
      (old) => {
        if (!old) return old;
        const discoveries = old.discoveries.filter((d) => !ids.includes(d.id));
        return { discoveries, total: old.total - (old.discoveries.length - discoveries.length) };
      },
    );
    setSelected((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
  }

  function fail(title: string, message: string, rowId?: number) {
    pushToast({ title, body: message, tone: "error" });
    if (rowId !== undefined) {
      setRowErrors((prev) => ({ ...prev, [rowId]: `${title}: ${message}` }));
    }
  }

  const approve = useMutation({
    mutationFn: (entry: IntelDiscovery) => intelApi.approveDiscovery(entry.id),
    onMutate: (entry) => startRequest([entry.id]),
    onSuccess: (result, entry) => {
      if (!result.success) {
        fail(`Could not approve ${entry.name}`, result.error, entry.id);
        return;
      }
      removeRows([entry.id]);
      pushToast({
        title: `Approved ${entry.name}`,
        body: "It is now in the public directory.",
        tone: "success",
      });
    },
    onError: (error, entry) =>
      fail(`Could not approve ${entry.name}`, errorMessage(error), entry.id),
    onSettled: (_result, _error, entry) => {
      setRowsBusy([entry.id], false);
      // Approval also changes the company lists and stats, so refresh all of intel.
      void queryClient.invalidateQueries({ queryKey: ["intel"] });
    },
  });

  const reject = useMutation({
    mutationFn: (entry: IntelDiscovery) => intelApi.rejectDiscovery(entry.id),
    onMutate: (entry) => startRequest([entry.id]),
    onSuccess: (_result, entry) => {
      removeRows([entry.id]);
      pushToast({ title: `Rejected ${entry.name}`, tone: "success" });
    },
    onError: (error, entry) => fail(`Could not reject ${entry.name}`, errorMessage(error), entry.id),
    onSettled: (_result, _error, entry) => {
      setRowsBusy([entry.id], false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.intel.discoveries });
    },
  });

  const rejectBulk = useMutation({
    mutationFn: (ids: number[]) => intelApi.rejectDiscoveries(ids),
    onMutate: (ids) => startRequest(ids),
    onSuccess: (result, ids) => {
      removeRows(ids);
      pushToast({
        title: `Rejected ${result.rejected} ${result.rejected === 1 ? "entry" : "entries"}`,
        tone: "success",
      });
    },
    onError: (error) => fail("Could not reject the selected entries", errorMessage(error)),
    onSettled: (_result, _error, ids) => {
      setRowsBusy(ids, false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.intel.discoveries });
    },
  });

  const selectedIds = rows.filter((r) => selected.has(r.id) && !busy.has(r.id)).map((r) => r.id);
  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const waiting = count.data?.total;

  function toggle(id: number, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function retry() {
    void list.refetch();
    void count.refetch();
  }

  const loadError = (
    <div role="alert" className="space-y-3 border border-border p-4">
      <p className="break-words text-sm text-destructive">
        Could not load the suggested entries{list.error ? `: ${errorMessage(list.error)}` : "."}
      </p>
      <Button variant="outline" className="h-11 sm:h-9" onClick={retry}>
        Retry
      </Button>
    </div>
  );

  let body;
  if (!data) {
    body = list.isError ? loadError : <PageSkeleton variant="list" />;
  } else if (total === 0) {
    body = (
      <EmptyState
        icon={Inbox}
        message={q || directory ? "No waiting entries match." : "Nothing is waiting for review"}
      />
    );
  } else if (rows.length === 0) {
    body = list.isFetching ? <PageSkeleton variant="list" /> : loadError;
  } else {
    body = (
      <>
        {list.isError && loadError}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex min-h-11 items-center gap-3 px-3 text-sm sm:min-h-9">
            <Checkbox
              checked={allSelected}
              disabled={isPlaceholderData}
              onCheckedChange={(checked) =>
                setSelected(new Set(checked === true ? rows.map((r) => r.id) : []))
              }
            />
            Select all on this page
          </label>

          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button
                variant="outline"
                className="h-11 sm:h-9"
                disabled={selectedIds.length === 0 || rejectBulk.isPending || isPlaceholderData}
              >
                {rejectBulk.isPending ? "Rejecting…" : `Reject selected (${selectedIds.length})`}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Reject {selectedIds.length} {selectedIds.length === 1 ? "entry" : "entries"}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  They are removed from the review list and not added to the public directory.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  className={buttonVariants({ variant: "destructive" })}
                  onClick={() => rejectBulk.mutate(selectedIds)}
                >
                  Reject {selectedIds.length}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>

        <ul
          className="divide-y divide-border border border-border"
          aria-busy={isPlaceholderData}
        >
          {rows.map((entry) => {
            const isBusy = busy.has(entry.id);
            const disabled = isBusy || isPlaceholderData;
            return (
              <li key={entry.id} className="flex flex-col gap-3 p-3 sm:flex-row sm:items-start">
                <div className="flex min-w-0 flex-1 items-start gap-1">
                  <label className="flex size-11 shrink-0 items-center justify-center">
                    <Checkbox
                      aria-label={`Select ${entry.name}`}
                      checked={selected.has(entry.id)}
                      disabled={disabled}
                      onCheckedChange={(checked) => toggle(entry.id, checked === true)}
                    />
                  </label>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="min-w-0 break-words text-sm font-medium">{entry.name}</h2>
                      <Badge variant="outline">{directoryLabel(entry.directory)}</Badge>
                    </div>
                    {entry.description && (
                      <p className="line-clamp-3 break-words text-sm text-muted-foreground">
                        {entry.description}
                      </p>
                    )}
                    {entry.website && <Website url={entry.website} />}
                    <Identity entry={entry} />
                    <p className="break-words text-xs text-muted-foreground">
                      Sources: {entry.sources.join(", ") || "none"} · Score {entry.score} · seen{" "}
                      {entry.timesSeen} {entry.timesSeen === 1 ? "time" : "times"}, last{" "}
                      {formatDate(entry.lastSeen)}
                    </p>
                    {rowErrors[entry.id] && (
                      <p role="alert" className="break-words text-sm text-destructive">
                        {rowErrors[entry.id]}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 justify-end gap-2">
                  <Button
                    variant="ghost"
                    className="h-11 sm:h-9"
                    disabled={disabled}
                    onClick={() => reject.mutate(entry)}
                  >
                    Reject
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button variant="outline" className="h-11 sm:h-9" disabled={disabled}>
                        Approve
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader className="min-w-0">
                        <AlertDialogTitle className="break-all">
                          Approve {entry.name}?
                        </AlertDialogTitle>
                        <AlertDialogDescription className="break-all">
                          {entry.name} will appear on the public directory.
                        </AlertDialogDescription>
                        <div className="space-y-1 text-left">
                          {entry.website && <Website url={entry.website} />}
                          <Identity entry={entry} />
                        </div>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction onClick={() => approve.mutate(entry)}>
                          Approve and publish
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </div>
              </li>
            );
          })}
        </ul>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            Showing {(offset + 1).toLocaleString()}-{(offset + rows.length).toLocaleString()} of{" "}
            {total.toLocaleString()}
          </p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              className="h-11 sm:h-9"
              disabled={offset === 0 || isPlaceholderData}
              onClick={() => showPage(Math.max(0, offset - PAGE_SIZE))}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              className="h-11 sm:h-9"
              disabled={offset + rows.length >= total || isPlaceholderData}
              onClick={() => showPage(offset + PAGE_SIZE)}
            >
              Next
            </Button>
          </div>
        </div>
      </>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-bold">Suggested entries</h1>
        <p className="text-sm text-muted-foreground">
          {waiting !== undefined && `${waiting.toLocaleString()} waiting. `}
          Nothing reaches the public directory until you approve it.
        </p>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div role="group" aria-label="Directory" className="flex flex-wrap gap-1">
          {DIRECTORY_FILTERS.map((filter) => (
            <Button
              key={filter.label}
              variant={directory === filter.value ? "secondary" : "ghost"}
              className="h-11 sm:h-9"
              aria-pressed={directory === filter.value}
              onClick={() => {
                setDirectory(filter.value);
                showPage(0);
              }}
            >
              {filter.label}
            </Button>
          ))}
        </div>
        <Input
          type="search"
          aria-label="Search suggested entries"
          placeholder="Search suggestions..."
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          className="h-11 sm:h-9 sm:max-w-xs"
        />
      </div>

      {body}
    </div>
  );
}
