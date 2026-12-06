/**
 * @mekong/raas-sdk — TypeScript client for Mekong Cloud RaaS API.
 * Provides MekongClient used by @mekongcli/cli-core to call gateway API.
 */

export interface MekongClientConfig {
  baseUrl: string;
  jwt?: string;
  apiKey?: string;
}

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  status: number;
}

export type MissionStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';

export type Complexity = 'simple' | 'standard' | 'complex';

export interface Mission {
  id: string;
  mission_id?: string;
  goal?: string;
  status: MissionStatus;
  complexity: Complexity;
  result?: string | null;
  outputs?: string | null;
  credits_cost?: number;
  credits_used?: number;
  retries?: number;
  created_at?: string;
  completed_at?: string;
}

export interface SignupResponse {
  ok: boolean;
  userId?: string;
  email?: string;
  token?: string;
  credits?: number;
  tenant?: {
    id: string;
    email: string;
  } | null;
  error?: string;
}

export interface TenantProfile {
  id: string;
  name: string;
  email: string;
  tier: string;
  credits: number;
}

export interface TenantsClient {
  getProfile(): Promise<TenantProfile>;
}

export interface MissionResult {
  id: string;
  goal: string;
  status: MissionStatus;
  complexity: Complexity;
  result?: string | null;
  credits_cost?: number;
  credits_used?: number;
  retries?: number;
  created_at?: string;
  completed_at?: string;
}

export interface MissionListResponse {
  data: MissionResult[];
  total: number;
}

export interface MissionSubmitResponse {
  id: string;
  status: MissionStatus;
  credits_cost?: number;
}

export interface MissionPollResponse {
  id: string;
  status: MissionStatus;
}

export interface MissionCancelResponse {
  success: boolean;
  refunded?: number;
}

export interface BillingTier {
  tier: string;
  price_usd: number;
  credits_per_month: number;
  features: string[];
}

export interface CreditsBalance {
  balance: number;
  total_spent: number;
  currency: string;
}

export interface CreditPack {
  id: string;
  label: string;
  credits: number;
  price_usd: number;
}

export interface CheckoutResult {
  checkout_url: string;
}

export interface CreditPackResponse {
  data: CreditPack[];
}

export class MekongClient {
  private readonly baseUrl: string;
  private readonly jwt?: string;
  private readonly apiKey?: string;

  public readonly missions: MekongMissionClient;
  public readonly billing: MekongBillingClient;
  public readonly credits: MekongCreditsClient;
  public readonly tenants: MekongTenantsClient;

  constructor(config: MekongClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.jwt = config.jwt;
    this.apiKey = config.apiKey;
    this.missions = new MekongMissionClient(this);
    this.billing = new MekongBillingClient(this);
    this.credits = new MekongCreditsClient(this);
    this.tenants = new MekongTenantsClient(this);
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.jwt) headers['Authorization'] = `Bearer ${this.jwt}`;
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;
    return headers;
  }

  async request<T = unknown>(
    path: string,
    { method = 'GET', body }: { method?: string; body?: unknown } = {}
  ): Promise<ApiResponse<T>> {
    const url = `${this.baseUrl}${path}`;
    const opts: RequestInit = {
      method,
      headers: this.headers(),
    };
    if (body && method !== 'GET') {
      opts.body = JSON.stringify(body);
    }

    try {
      const res = await fetch(url, opts);
      let data: unknown;
      try {
        data = await res.json();
      } catch {
        data = await res.text();
      }
      return {
        ok: res.ok,
        status: res.status,
        data: data as T,
        error: res.ok ? undefined : String(data),
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async get<T = unknown>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>(path, { method: 'GET' });
  }

  async post<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>(path, { method: 'POST', body });
  }

  async put<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>(path, { method: 'PUT', body });
  }

  async delete<T = unknown>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>(path, { method: 'DELETE' });
  }
}

/**
 * Mission sub-client.
 */
class MekongMissionClient {
  private readonly client: MekongClient;
  constructor(client: MekongClient) {
    this.client = client;
  }
  async submit(body: { goal: string; complexity: Complexity }): Promise<MissionSubmitResponse> {
    const res = await this.client.post<MissionSubmitResponse>('/api/v1/missions', body);
    return res.data ?? { id: '', status: 'failed' };
  }
  async poll(id: string): Promise<MissionPollResponse> {
    const res = await this.client.get<MissionPollResponse>(`/api/v1/missions/${id}`);
    return res.data ?? { id, status: 'failed' };
  }
  async get(id: string): Promise<MissionResult> {
    const res = await this.client.get<MissionResult>(`/api/v1/missions/${id}`);
    return res.data ?? {
      id,
      goal: '',
      status: 'failed' as MissionStatus,
      complexity: 'simple' as Complexity,
    };
  }
  async list(opts?: { limit?: number; status?: MissionStatus }): Promise<MissionListResponse> {
    const res = await this.client.get<MissionListResponse>('/api/v1/missions');
    return res.data ?? { data: [], total: 0 };
  }
  async cancel(id: string): Promise<MissionCancelResponse> {
    const res = await this.client.post<MissionCancelResponse>(`/api/v1/missions/${id}/cancel`);
    return res.data ?? { success: false };
  }
}

/**
 * Billing sub-client.
 */
class MekongBillingClient {
  private readonly client: MekongClient;
  constructor(client: MekongClient) {
    this.client = client;
  }
  async getPricing(): Promise<BillingTier[]> {
    const res = await this.client.get<BillingTier[]>('/api/v1/billing/tiers');
    return res.data ?? [];
  }
  async getCreditPacks(): Promise<CreditPack[]> {
    const res = await this.client.get<CreditPackResponse>('/api/v1/billing/packs');
    return res.data?.data ?? [];
  }
  async createCheckout(body: { pack_id: string; success_url: string; cancel_url: string }): Promise<CheckoutResult> {
    const res = await this.client.post<CheckoutResult>('/api/v1/billing/checkout', body);
    return res.data ?? { checkout_url: '' };
  }
}

/**
 * Credits sub-client.
 */
class MekongCreditsClient {
  private readonly client: MekongClient;
  constructor(client: MekongClient) {
    this.client = client;
  }
  async getBalance(): Promise<CreditsBalance> {
    const res = await this.client.get<CreditsBalance>('/api/v1/credits');
    return res.data ?? { balance: 0, total_spent: 0, currency: 'MCU' };
  }
}

/**
 * Tenants sub-client.
 */
class MekongTenantsClient {
  private readonly client: MekongClient;
  constructor(client: MekongClient) {
    this.client = client;
  }
  async getProfile(): Promise<TenantProfile> {
    const res = await this.client.get<TenantProfile>('/api/v1/tenants/profile');
    return res.data ?? { id: '', name: '', email: '', tier: '', credits: 0 };
  }
}
