import { api } from "./client.js";

export interface IntelCompany {
  slug: string;
  name: string;
  category: string;
  description?: string;
  website?: string;
  directory: string;
  dataSources?: string[];
  lastUpdated?: string;
}

export interface IntelIngestionHealth {
  last_ingested: string;
  count_last_24h: number;
}

export interface IntelDirectoryStat {
  companies: number;
  reports: number;
  fresh_companies: number;
}

export interface IntelStats {
  total_reports: number;
  reports_last_24h: number;
  by_type: Record<string, number>;
  last_ingested: Record<string, string>;
  top_companies: { slug: string; name: string; count: number }[];
  coverage: {
    total_companies: number;
    companies_with_data: number;
    sources: {
      twitter: number;
      github: number;
      reddit: number;
      rss: number;
      coingecko: number;
    };
  };
  reports_by_window: {
    last_hour: number;
    last_24h: number;
    last_7d: number;
    last_30d: number;
  };
  storage_estimate: {
    total_characters: number;
    approx_mb: number;
  };
  freshness: {
    companies_with_recent_data: number;
    total_companies: number;
    freshness_pct: number;
  };
  ingestion_health: Record<string, IntelIngestionHealth>;
  directories: Record<string, IntelDirectoryStat>;
  generated_at: string;
}

export type IntelDiscoveryDirectory = "crypto" | "ai-ml" | "devtools";

/** A project the discovery job suggested, waiting for an admin's decision. */
export interface IntelDiscovery {
  id: number;
  slug: string;
  name: string;
  directory: string;
  category: string;
  description: string | null;
  website: string | null;
  score: number;
  sources: string[];
  coingeckoId: string | null;
  githubOrg: string | null;
  firstSeen: string;
  lastSeen: string;
  timesSeen: number;
}

export interface IntelDiscoveryList {
  discoveries: IntelDiscovery[];
  total: number;
}

/** A refused approval comes back as HTTP 200 with `success: false`. */
export type IntelDiscoveryApproval =
  | { success: true; slug: string }
  | { success: false; error: string };

export interface IntelDiscoveryFilters {
  directory?: IntelDiscoveryDirectory;
  q?: string;
  limit?: number;
  offset?: number;
}

export const intelApi = {
  listDiscoveries: ({ directory, q, limit, offset }: IntelDiscoveryFilters = {}) => {
    const params = new URLSearchParams();
    if (directory) params.set("directory", directory);
    if (q) params.set("q", q);
    if (limit !== undefined) params.set("limit", String(limit));
    if (offset !== undefined) params.set("offset", String(offset));
    const query = params.toString();
    return api.get<IntelDiscoveryList>(`/intel/discoveries${query ? `?${query}` : ""}`);
  },
  approveDiscovery: (id: number) =>
    api.post<IntelDiscoveryApproval>(`/intel/discoveries/${id}/approve`, {}),
  rejectDiscovery: (id: number) =>
    api.post<{ success: true; slug: string }>(`/intel/discoveries/${id}/reject`, {}),
  rejectDiscoveries: (ids: number[]) =>
    api.post<{ success: true; rejected: number }>(`/intel/discoveries/reject-bulk`, { ids }),
  listCompanies: (directory?: string) => {
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : "";
    return api.get<IntelCompany[]>(`/intel/companies${query}`);
  },
  getStats: () => api.get<IntelStats>(`/intel/stats`),
  getCompany: (slug: string) =>
    api.get<IntelCompany>(`/intel/company/${encodeURIComponent(slug)}`),
};
