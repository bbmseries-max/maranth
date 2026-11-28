import { Injectable, signal } from '@angular/core';

export interface FhmBridgePreset {
  label: string;
  url: string;
}

export interface FhmReceiptItemPayload {
  name: string;
  quantity: number;
  price: number;
  vatRate: number; // 1 = 6%, 2 = 13%, 3 = 24%, 4 = 0%
}

export interface FhmIssueRequest {
  paymentMethod: 'CASH' | 'CARD';
  totalAmount: number;
  items: FhmReceiptItemPayload[];
}

export interface FhmIssueResult {
  ok: boolean;
  signature?: string;
  error?: string;
}

@Injectable({
  providedIn: 'root'
})
export class FhmBridgeService {
  private readonly STORAGE_KEY = 'maranth_fhm_bridge_url';

  public readonly presets: FhmBridgePreset[] = [
    { label: 'Default (127.0.0.1:18080)', url: 'http://127.0.0.1:18080' },
    { label: 'Localhost (localhost:18080)', url: 'http://localhost:18080' },
    { label: 'Alt Port (127.0.0.1:8080)', url: 'http://127.0.0.1:8080' },
    { label: 'Vendor Port (127.0.0.1:9000)', url: 'http://127.0.0.1:9000' },
    { label: 'LAN Main Till (192.168.1.200:18080)', url: 'http://192.168.1.200:18080' }
  ];

  public bridgeUrl = signal<string>(
    (typeof localStorage !== 'undefined' && localStorage.getItem(this.STORAGE_KEY)) ||
      'http://127.0.0.1:18080'
  );

  public status = signal<'checking' | 'online' | 'offline'>('checking');
  private monitorTimer: ReturnType<typeof setInterval> | null = null;

  public setBridgeUrl(rawUrl: string): void {
    const cleaned = rawUrl.trim().replace(/\/+$/, '') || 'http://127.0.0.1:18080';
    this.bridgeUrl.set(cleaned);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(this.STORAGE_KEY, cleaned);
    }
    this.checkHealth();
  }

  public async checkHealth(timeoutMs = 2500): Promise<boolean> {
    this.status.set('checking');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(`${this.bridgeUrl()}/health`, {
        method: 'GET',
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const isOnline = data?.status === 'online' || data?.ok === true;
      this.status.set(isOnline ? 'online' : 'offline');
      return isOnline;
    } catch {
      this.status.set('offline');
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  public startHealthMonitor(isFiscalActive: () => boolean, intervalMs = 30000): void {
    this.stopHealthMonitor();
    if (isFiscalActive()) {
      this.checkHealth();
    }
    this.monitorTimer = setInterval(() => {
      if (isFiscalActive()) {
        this.checkHealth();
      }
    }, intervalMs);
  }

  public stopHealthMonitor(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
  }

  public async issueReceipt(payload: FhmIssueRequest): Promise<FhmIssueResult> {
    try {
      const res = await fetch(`${this.bridgeUrl()}/fhm/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!data?.success) {
        return { ok: false, error: data?.errorMessage || 'eXS II rejected receipt' };
      }
      this.status.set('online');
      return { ok: true, signature: data.signature };
    } catch (err: any) {
      this.status.set('offline');
      return { ok: false, error: err?.message || String(err) };
    }
  }
}