import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Globe, Loader2, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { partnersApi, type Partner } from "../api/partners";
import { ApiError } from "../api/client";
import { useToast } from "../context/ToastContext";
import {
  listingFormFromPartner,
  listingUpdateFromForm,
  refillListingForm,
  sameListingForm,
  type PartnerListingFields,
  type PartnerListingFormState,
} from "../lib/partner-listing";

// Edits how a partner appears on the public partners site: shown or not,
// its place in the list, tagline and logo. Saves through the existing
// PUT /api/partners/:slug (board sign-in), sending only the listing fields
// the person changed, so a value written after the card opened (onboarding
// writes the tagline) is never wiped.
export function PartnerListingCard({ partner }: { partner: PartnerListingFields & Pick<Partner, "slug"> }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const stored = listingFormFromPartner(partner);
  const [base, setBase] = useState<PartnerListingFormState>(stored);
  const [form, setForm] = useState<PartnerListingFormState>(stored);
  const [invalid, setInvalid] = useState<{ field: keyof PartnerListingFormState; error: string } | null>(null);

  // The partner row changed (a save landed, onboarding finished): refill the
  // fields the person has not changed. Adjusting state while rendering, as
  // React recommends over an effect, so the stale values never paint.
  if (!sameListingForm(base, stored)) {
    setForm((prev) => refillListingForm(prev, base, stored));
    setBase(stored);
  }

  const saveMutation = useMutation({
    mutationFn: (update: Partial<PartnerListingFields>) => partnersApi.update(partner.slug, update as Partial<Partner>),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["partners"] });
      pushToast({ title: "Listing saved", tone: "success" });
    },
    onError: (err) => {
      // A refusal (4xx) carries the server's reason, which trying again cannot
      // fix; a server or network failure gets the general message.
      const refused = err instanceof ApiError && err.status >= 400 && err.status < 500;
      pushToast({
        title: "Could not save the listing",
        body: refused ? err.message : "Nothing was changed. Try again.",
        tone: "error",
      });
    },
  });

  function set<K extends keyof PartnerListingFormState>(key: K, value: PartnerListingFormState[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (invalid?.field === key) setInvalid(null);
  }

  function save() {
    const result = listingUpdateFromForm(form, base);
    if (!result.ok) {
      setInvalid({ field: result.field, error: result.error });
      return;
    }
    setInvalid(null);
    if (Object.keys(result.update).length === 0) {
      pushToast({ title: "Nothing to save", body: "No listing field was changed.", tone: "info" });
      return;
    }
    saveMutation.mutate(result.update);
  }

  const fieldError = (field: keyof PartnerListingFormState) =>
    invalid?.field === field ? <p className="text-xs text-destructive">{invalid.error}</p> : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm font-medium flex items-center gap-2">
          <Globe className="h-4 w-4 text-primary" />
          Public listing
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          How this partner appears on the partners site. It shows only when the box below is ticked and the
          partner is active or on trial.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center gap-2">
          <Checkbox
            id="listing-featured"
            checked={form.featured}
            onCheckedChange={(next) => set("featured", next === true)}
          />
          <Label htmlFor="listing-featured">Show on the partners site</Label>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="listing-order">Featured order</Label>
            <Input
              id="listing-order"
              inputMode="numeric"
              value={form.featuredOrder}
              onChange={(e) => set("featuredOrder", e.target.value)}
              aria-invalid={invalid?.field === "featuredOrder" || undefined}
            />
            {fieldError("featuredOrder") ?? (
              <p className="text-xs text-muted-foreground">1 shows first. Empty sorts after the numbered ones.</p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="listing-logo">Logo address</Label>
            <Input
              id="listing-logo"
              value={form.logoUrl}
              onChange={(e) => set("logoUrl", e.target.value)}
              placeholder="https://"
              aria-invalid={invalid?.field === "logoUrl" || undefined}
            />
            {fieldError("logoUrl")}
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="listing-tagline">Tagline</Label>
            <Input id="listing-tagline" value={form.tagline} onChange={(e) => set("tagline", e.target.value)} />
            <p className="text-xs text-muted-foreground">
              One short line, under 80 characters, with no full stop at the end (the profile page adds one).
            </p>
          </div>
        </div>
        <Button size="sm" variant="outline" onClick={save} disabled={saveMutation.isPending}>
          {saveMutation.isPending ? (
            <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5 mr-1.5" />
          )}
          Save listing
        </Button>
      </CardContent>
    </Card>
  );
}
