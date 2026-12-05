import { Injectable, signal, computed, inject } from '@angular/core';
import {
  collection,
  doc,
  setDoc,
  onSnapshot,
  query,
  orderBy,
  limit
} from 'firebase/firestore';
import { BasketItem, CreditTab, TransactionRecord } from './pos-data.models';
import { SalesService } from './sales';

@Injectable({
  providedIn: 'root'
})
export class CreditTabService {
  private salesService = inject(SalesService);
  public creditTabs = signal<CreditTab[]>(this.loadLocal());

  private loadLocal(): CreditTab[] {
    if (typeof localStorage === 'undefined') return [];
    try {
      const raw = localStorage.getItem('maranth_credit_tabs');
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  private persistLocal(tabs: CreditTab[]): void {
    const trimmed = tabs.slice(0, 100);
    this.creditTabs.set(trimmed);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('maranth_credit_tabs', JSON.stringify(trimmed));
    }
  }

  public bindFirestore(db: any): void {
    if (!db) return;
    const q = query(
      collection(db, 'creditTabs'),
      orderBy('createdAt', 'desc'),
      limit(100)
    );

    onSnapshot(
      q,
      (snapshot) => {
        const docs = snapshot.docs.map((d) => ({ id: d.id, ...d.data() } as CreditTab));
        if (docs.length > 0) {
          docs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
          this.persistLocal(docs);
        }
      },
      (err) => console.warn('[CreditTabService] Listener paused:', err?.message || err)
    );
  }

  public openCreditTabs = computed(() =>
    this.creditTabs()
      .filter((t) => t.status === 'OPEN')
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  );

  public openCreditTotal = computed(() =>
    Math.round(this.openCreditTabs().reduce((sum, t) => sum + t.grandTotal, 0) * 100) / 100
  );

  public groupedOpenCreditTabs = computed(() => {
    const groups = new Map<
      string,
      {
        customerName: string;
        tabIds: string[];
        items: BasketItem[];
        totalItemsCount: number;
        grandTotal: number;
        latestCreatedAt: string;
      }
    >();

    for (const tab of this.openCreditTabs()) {
      const display = (tab.customerName || '').trim() || 'Πελάτης Μπλοκάκι';
      const key = display.toLowerCase();
      const safeItems: BasketItem[] = Array.isArray(tab.items)
        ? (JSON.parse(JSON.stringify(tab.items)) as BasketItem[])
        : [];

      if (!groups.has(key)) {
        groups.set(key, {
          customerName: display,
          tabIds: [tab.id],
          items: safeItems,
          totalItemsCount: safeItems.length,
          grandTotal: Number(tab.grandTotal) || 0,
          latestCreatedAt: tab.createdAt
        });
      } else {
        const g = groups.get(key)!;
        g.tabIds.push(tab.id);
        g.totalItemsCount += safeItems.length;
        g.grandTotal = Math.round((g.grandTotal + (Number(tab.grandTotal) || 0)) * 100) / 100;
        if (new Date(tab.createdAt).getTime() > new Date(g.latestCreatedAt).getTime()) {
          g.latestCreatedAt = tab.createdAt;
        }

        for (const item of safeItems) {
          const existing = g.items.find(
            (i) => String(i.product.id) === String(item.product.id) && !!i.isRefund === !!item.isRefund
          );
          if (existing) {
            existing.quantity = parseFloat((existing.quantity + item.quantity).toFixed(3));
          } else {
            g.items.push(item);
          }
        }
      }
    }

    return Array.from(groups.values()).sort(
      (a, b) => new Date(b.latestCreatedAt).getTime() - new Date(a.latestCreatedAt).getTime()
    );
  });

  public async createFromCurrentBasket(customerName: string): Promise<CreditTab | null> {
    const items = this.salesService.basket();
    if (!items || items.length === 0) return null;

    const cleanName = customerName.trim() || 'Πελάτης Μπλοκάκι';
    const clonedItems: BasketItem[] = JSON.parse(JSON.stringify(items));

    const newTab: CreditTab = {
      id: 'TAB-' + Math.random().toString(36).substring(2, 11).toUpperCase(),
      customerName: cleanName,
      items: clonedItems,
      subtotal: parseFloat(this.salesService.netSubtotal().toFixed(2)),
      taxAmount: parseFloat(this.salesService.taxAmount().toFixed(2)),
      grandTotal: parseFloat(this.salesService.grandTotal().toFixed(2)),
      status: 'OPEN',
      createdAt: new Date().toISOString(),
      createdBy: this.salesService.currentCashier() || 'Admin'
    };

    // 1. Deduct physical stock once
    clonedItems.forEach((item) => {
      const productIdStr = String(item.product.id);
      if (!productIdStr.startsWith('MISC-') && !item.product.excludeFromInventoryCount) {
        const change = item.isRefund ? item.quantity : -item.quantity;
        this.salesService.catalogService.adjustProductStock(productIdStr, change);
      }
    });

    // 2. Clear basket immediately & persist locally (newest at top, max 100)
    this.salesService.clearBasket();
    this.salesService.isRefundMode.set(false);
    this.persistLocal([newTab, ...this.creditTabs()]);

    // 3. Persist to Firestore without blocking UI
    if (this.salesService.db) {
      setDoc(doc(this.salesService.db, 'creditTabs', newTab.id), newTab).catch((err) =>
        console.error('[CreditTabService] Firestore write error:', err)
      );
    }

    return newTab;
  }

  public async settleCustomerTabs(
    tabIds: string[],
    paymentMethod: 'Cash' | 'Card'
  ): Promise<number> {
    const openTargets = this.creditTabs().filter(
      (t) => tabIds.includes(t.id) && t.status === 'OPEN'
    );
    if (openTargets.length === 0) return 0;

    const combinedItems = openTargets.flatMap((t) => t.items);
    const combinedSubtotal = Math.round(openTargets.reduce((s, t) => s + t.subtotal, 0) * 100) / 100;
    const combinedTax = Math.round(openTargets.reduce((s, t) => s + t.taxAmount, 0) * 100) / 100;
    const combinedGrandTotal = Math.round(openTargets.reduce((s, t) => s + t.grandTotal, 0) * 100) / 100;

    // Delegate fiscal receipt + transaction recording to SalesService
    const recorded = await this.salesService.recordSettledDebitTransaction({
      items: combinedItems,
      subtotal: combinedSubtotal,
      taxAmount: combinedTax,
      grandTotal: combinedGrandTotal,
      paymentMethod
    });

    if (!recorded) return 0;

    const now = new Date().toISOString();
    const settledSet = new Set(openTargets.map((t) => t.id));
    const updatedTabs = this.creditTabs().map((t) =>
      settledSet.has(t.id)
        ? {
            ...t,
            status: 'PAID' as const,
            paidAt: now,
            settledMethod: paymentMethod,
            settledTransactionId: recorded.id
          }
        : t
    );

    this.persistLocal(updatedTabs);

    if (this.salesService.db) {
      Promise.all(
        updatedTabs
          .filter((t) => settledSet.has(t.id))
          .map((t) => setDoc(doc(this.salesService.db, 'creditTabs', t.id), t, { merge: true }))
      ).catch((err) => console.error('[CreditTabService] Settle sync error:', err));
    }

    return openTargets.length;
  }
}