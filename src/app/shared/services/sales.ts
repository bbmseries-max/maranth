import { Injectable, signal, inject, computed, effect } from '@angular/core';
import { Product, BasketItem, 
  CreditTab,Category, Supplier, TransactionRecord, POSModal } from './pos-data.models';
import { BarcodeService } from './barcode.service';
import { AuthService, UserRole } from './auth.service';
import { CatalogService } from './catalog.service';
import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  getFirestore,
  query,
  orderBy,
  limit
} from 'firebase/firestore';
import { getAuth, signInAnonymously } from 'firebase/auth';
import { FhmBridgeService } from './fhm-bridge.service';

const firebaseConfig = {
  apiKey: "AIzaSyDVlkxyVZIPEgXSukJxPEWK3WLnjoujsjU",
  authDomain: "maranth-pos.firebaseapp.com",
  projectId: "maranth-pos",
  storageBucket: "maranth-pos.firebasestorage.app",
  messagingSenderId: "71739745426",
  appId: "1:71739745426:web:cf0dbdcfbdf29fe10ef24b"
};

@Injectable({
  providedIn: 'root'
})
export class SalesService {
  public db: any;
  public barcodeService = inject(BarcodeService);
  public authService = inject(AuthService);
  public catalogService = inject(CatalogService);
  private fhmBridge = inject(FhmBridgeService);

  // Sales-owned state
  public transactions = signal<TransactionRecord[]>([]);
  public cashLogs = signal<any[]>([]);
  public creditTabs = signal<CreditTab[]>([]);

  // Read-only signal aliases from AuthService & CatalogService (keeps all existing templates & components working untouched)
  public readonly registeredCashiers = this.authService.registeredCashiers;
  public readonly currentCashier = this.authService.currentCashier;
  public readonly currentRole = this.authService.currentRole;

  public readonly products = this.catalogService.products;
  public readonly categories = this.catalogService.categories;
  public readonly suppliers = this.catalogService.suppliers;
  public readonly spoilageLogs = this.catalogService.spoilageLogs;
  private isProcessingPayment = false;

  // POS Basket & UI state
  public basket = signal<BasketItem[]>(this.loadLocalData('maranth_basket', []));
  public suspendedBasket = signal<BasketItem[] | null>(this.loadLocalData('maranth_suspended', null));

  public isRefundMode = signal<boolean>(false);
  public fiscalMode = signal<'INTERNAL_ONLY' | 'FISCAL_EXS2'>(
  this.loadLocalData('maranth_fiscal_mode', 'INTERNAL_ONLY')
  );
  public newlyAddedProducts = signal<Product[]>(
  this.loadLocalData('maranth_new_products_queue', [])
  );
  public highlightedItemId = signal<string | null>(null);
  public activeModal = signal<POSModal | null>(null);
  public focusSearchTrigger = signal<number>(0);

  private saveNewProductsQueue(list: Product[]): void {
  this.newlyAddedProducts.set(list);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('maranth_new_products_queue', JSON.stringify(list));
  }
}

public dismissNewProduct(productId: string): void {
  this.saveNewProductsQueue(
    this.newlyAddedProducts().filter(p => String(p.id) !== String(productId))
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

  /**
   * 🏆 Computed signal to guarantee transactions are ALWAYS sorted newest-first (descending timestamp)
   */
  public sortedTransactions = computed(() => {
    return [...this.transactions()].sort((a, b) =>
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
  });

  constructor() {
    if (typeof window !== 'undefined') {
      const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
      try {
        this.db = initializeFirestore(app, {
          localCache: persistentLocalCache({
            tabManager: persistentMultipleTabManager()
          })
        });
      } catch {
        this.db = getFirestore(app);
      }

      const auth = getAuth(app);

      // Sign in anonymously first so Firestore rules (request.auth != null) succeed before listeners attach
      signInAnonymously(auth)
  .then((cred) => {
    console.log('[SalesService] Firebase Auth UID:', cred.user.uid);
    this.authService.bindFirestore(this.db);
    this.catalogService.bindFirestore(this.db);
    this.setupCloudSync('creditTabs', this.creditTabs, 'maranth_credit_tabs');
    this.setupCloudSync('transactions', this.transactions, 'maranth_transactions');
    this.setupCloudSync('cashLogs', this.cashLogs, 'maranth_cashLogs');
  })
  .catch((err) => {
    console.error('[SalesService] Firebase Auth failed:', err?.code, err?.message);
  });

      effect(() => {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('maranth_basket', JSON.stringify(this.basket()));
        }
      });

      effect(() => {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('maranth_suspended', JSON.stringify(this.suspendedBasket()));
        }
      });
    }
  }

  // --- AUTH FACADE DELEGATES ---

  public loginWithPin(username: string, pin: string) {
    return this.authService.loginWithPin(username, pin);
  }

  public registerNewCashier(username: string, pin: string, role: UserRole = 'cashier', autoApprove = false) {
    return this.authService.registerNewCashier(username, pin, role, autoApprove);
  }

  public toggleCashierApproval(username: string, isApproved: boolean) {
    return this.authService.toggleCashierApproval(username, isApproved);
  }

  public loginCashier(name: string): void {
    const user = this.authService.registeredCashiers().find(
      u => u.username.toLowerCase() === name.toLowerCase()
    );
    const role = user ? user.role : 'cashier';
    const finalName = user ? user.username : name;
    this.authService.setSession(finalName, role);
  }

  public logoutCashier(): void {
    this.authService.logoutCashier();
  }

  // --- CATALOG FACADE DELEGATES ---

  public getCategoryName(categoryId: string | undefined): string {
    return this.catalogService.getCategoryName(categoryId);
  }

  public isProductWeighted(product?: Product | null): boolean {
    return this.catalogService.isProductWeighted(product);
  }

  public logSpoilage(product: any, quantity: number, reason: string): void {
    this.catalogService.logSpoilage(product, quantity, reason);
  }

  public updateProductExpiry(productId: string, newDate: string): void {
    this.catalogService.updateProductExpiry(productId, newDate);
  }

  public saveProduct(productId: string, payload: Product): void {
    this.catalogService.saveProduct(productId, payload);
  }

  public saveCategory(payload: Category): void {
    this.catalogService.saveCategory(payload);
  }

  public saveSupplier(payload: Supplier): void {
    this.catalogService.saveSupplier(payload);
  }

  public async setupDailyProductCache(): Promise<void> {
    return Promise.resolve();
  }

  public triggerSearchFocus(): void {
    this.focusSearchTrigger.update(v => v + 1);
  }

  private loadLocalData(key: string, fallback: any): any {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return fallback;
    const saved = localStorage.getItem(key);
    return saved ? JSON.parse(saved) : fallback;
  }

  public async recordCashLog(entry: {
  id: string;
  type: 'IN' | 'OUT';
  amount: number;
  reason: string;
  timestamp: string;
}): Promise<void> {
  const updated = [entry, ...this.cashLogs()].slice(0, 50);
  this.cashLogs.set(updated);

  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('maranth_cashLogs', JSON.stringify(updated));
  }

  if (this.db) {
    try {
      await setDoc(doc(this.db, 'cashLogs', entry.id), entry);
    } catch (err: any) {
      console.error('[SalesService] Failed to save cashLog to Firestore:', err?.code, err?.message);
    }
  }
}

  private setupCloudSync(collectionName: string, targetSignal: any, storageKey: string, fallbackData: any[] = []) {
    // 1. Hydrate immediately from localStorage so UI renders with zero wait
    const cached = this.loadLocalData(storageKey, null);
    if (cached && Array.isArray(cached) && cached.length > 0) {
      targetSignal.set(cached);
    }

    const colRef = collection(this.db, collectionName);
    const q = collectionName === 'transactions'
      ? query(colRef, orderBy('timestamp', 'desc'), limit(100))
      : collectionName === 'cashLogs'
        ? query(colRef, orderBy('timestamp', 'desc'), limit(50))
        : query(colRef, limit(200));

    onSnapshot(
      q,
      (snapshot) => {
        const currentLocal: any[] = Array.isArray(targetSignal()) ? targetSignal() : [];

        if (snapshot.empty) {
          const seed = currentLocal.length > 0 ? currentLocal : fallbackData;
          if (seed.length > 0) {
            seed.forEach((item: any) => {
              const docId = String(item.id || item.username);
              setDoc(doc(this.db, collectionName, docId), item).catch(() => {});
            });
          }
          return;
        }

        const cloudDocs = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
        const cloudIds = new Set(cloudDocs.map((d: any) => String(d.id || d.username)));

        // Preserve any local-only records that haven't reached Firestore yet and re-queue their upload
        const unsyncedLocal = currentLocal.filter((item: any) => {
          const id = String(item.id || item.username);
          return id && !cloudIds.has(id);
        });

        unsyncedLocal.forEach((item: any) => {
          const docId = String(item.id || item.username);
          setDoc(doc(this.db, collectionName, docId), item).catch(() => {});
        });

        const merged = [...unsyncedLocal, ...cloudDocs];
        if (collectionName === 'transactions' || collectionName === 'cashLogs') {
          merged.sort((a: any, b: any) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        }

        targetSignal.set(merged);
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(storageKey, JSON.stringify(merged));
        }
      },
      (err) => {
        console.warn(`[SalesService] Listener paused for ${collectionName} (using local cache):`, err?.message || err);
      }
    );
  }

  // --- BASKET & VAT TOTALS ---

  public grandTotal = computed(() => {
    return this.basket().reduce((acc, item) => {
      const lineGross = item.product.price * item.quantity;
      return acc + (item.isRefund ? -lineGross : lineGross);
    }, 0);
  });

  private getTaxDivisor(taxRate?: number): number {
    if (taxRate === undefined || taxRate === null || isNaN(taxRate) || taxRate <= 0) {
      return 1.24;
    }
    if (taxRate > 10) {
      return 1 + (taxRate / 100);
    }
    if (taxRate < 1) {
      return 1 + taxRate;
    }
    return taxRate;
  }

  public netSubtotal = computed(() => {
    return this.basket().reduce((acc, item) => {
      const p = item.product as any;
      const rawRate = p.taxRate ?? p.vatRate ?? p.FPA ?? p.vat ?? p.fpa ?? p.tax
                   ?? p.vat_rate ?? p.tax_rate ?? p.vatPercent ?? p.taxPercent
                   ?? p.fpa_rate ?? p.fpaRate ?? p.vat_percent
                   ?? p.FPA_RATE ?? p.VAT ?? p.TAX;

      const taxDivisor = this.getTaxDivisor(rawRate);
      const lineGross = item.product.price * item.quantity;
      const lineNet = lineGross / taxDivisor;
      return acc + (item.isRefund ? -lineNet : lineNet);
    }, 0);
  });
  public subtotal = this.netSubtotal;

  public taxAmount = computed(() => this.grandTotal() - this.netSubtotal());
  public vatAmount = this.taxAmount;

  public totalItems = computed(() =>
    this.basket().reduce((acc, item) => acc + (item.product.isWeighted ? 1 : item.quantity), 0)
  );

  // --- BASKET OPERATIONS ---

  public addToBasket(product: Product, forceRefundState?: boolean, customQty?: number): void {
    const isRef = forceRefundState !== undefined ? forceRefundState : this.isRefundMode();

    // ⛔ 1. Hard Guard: Block Expired Products (except on Refunds/Returns)
    if (!isRef && this.catalogService.isProductExpired(product.expire)) {
      this.activeModal.set({
        type: 'warning',
        title: '⛔ ΛΗΓΜΕΝΟ ΠΡΟΪΟΝ (EXPIRED)',
        message: `Το προϊόν "${product.name}" έχει λήξει στις ${product.expire}!\nΑπαγορεύεται η πώληση.`,
        value: '',
        onConfirm: () => {
          this.closeModal();
          this.triggerSearchFocus();
        }
      });
      return;
    }

    this.highlightedItemId.set(product.id);
    setTimeout(() => this.highlightedItemId.set(null), 500);

    if (!isRef) {
      const liveProduct = this.products().find(p => String(p.id) === String(product.id)) || product;
      const currentQtyInBasket = this.basket().find(item => String(item.product.id) === String(product.id) && !item.isRefund)?.quantity || 0;

      let intendedQty = 0;
      if (currentQtyInBasket > 0) {
        const incrementStep = customQty !== undefined ? customQty : (product.isWeighted ? 0.100 : 1);
        intendedQty = parseFloat((currentQtyInBasket + incrementStep).toFixed(3));
      } else {
        intendedQty = customQty !== undefined ? customQty : (product.isWeighted ? 0.500 : 1);
      }

      const availableStock = parseFloat(liveProduct.stockQuantity as any) || 0;

      if (!String(product.id).startsWith('MISC-') && !liveProduct.excludeFromInventoryCount) {
        if (availableStock <= 0 || intendedQty > availableStock) {
          this.activeModal.set({
            type: 'warning',
            title: '⚠️ Insufficient Stock',
            message: `Cannot add ${liveProduct.name} to the basket.\n\nAvailable in Store: ${availableStock}\nRequested Amount: ${intendedQty}`,
            value: '',
            onConfirm: () => {
              this.closeModal();
              this.triggerSearchFocus();
            }
          });
          return;
        }
      }
    }

    this.basket.update((currentBasket) => {
      const existingIndex = currentBasket.findIndex(item => String(item.product.id) === String(product.id) && !!item.isRefund === !!isRef);
      const incrementStep = customQty !== undefined ? customQty : (product.isWeighted ? 0.100 : 1);

      if (existingIndex > -1) {
        const updatedBasket = [...currentBasket];
        const existingItem = updatedBasket[existingIndex];
        updatedBasket[existingIndex] = { ...existingItem, quantity: parseFloat((existingItem.quantity + incrementStep).toFixed(3)) };
        return updatedBasket;
      } else {
        const initialQuantity = customQty !== undefined ? customQty : (product.isWeighted ? 0.500 : 1);
        return [...currentBasket, { product, quantity: initialQuantity, isRefund: isRef }];
      }
    });
    this.triggerSearchFocus();
  }

  public removeFromBasket(product: Product, isRefund: boolean = false): void {
    this.basket.update((currentBasket) => {
      const existingIndex = currentBasket.findIndex(item => String(item.product.id) === String(product.id) && !!item.isRefund === !!isRefund);
      if (existingIndex === -1) return currentBasket;

      const updatedBasket = [...currentBasket];
      const existingItem = updatedBasket[existingIndex];
      const decrementStep = product.isWeighted ? 0.100 : 1;
      const newQuantity = parseFloat((existingItem.quantity - decrementStep).toFixed(3));

      if (newQuantity <= 0 || (product.isWeighted && newQuantity < 0.100)) {
        return updatedBasket.filter((_, idx) => idx !== existingIndex);
      } else {
        updatedBasket[existingIndex] = { ...existingItem, quantity: newQuantity };
        return updatedBasket;
      }
    });
    this.triggerSearchFocus();
  }

  public clearBasket(): void {
    this.basket.set([]);
    this.triggerSearchFocus();
  }

public toggleFiscalMode(): void {
  this.fiscalMode.update(m => (m === 'INTERNAL_ONLY' ? 'FISCAL_EXS2' : 'INTERNAL_ONLY'));
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('maranth_fiscal_mode', JSON.stringify(this.fiscalMode()));
  }
}

private getFislinkVatCode(product: any): 1 | 2 | 3 | 4 {
  const raw = Number(
    product.taxRate ?? product.vatRate ?? product.FPA ?? product.vat ?? product.fpa ?? 24
  );
  if (raw === 1 || raw === 6 || raw === 1.06) return 1;
  if (raw === 2 || raw === 13 || raw === 1.13) return 2;
  if (raw === 4 || raw === 0 || raw === 1) return 4;
  return 3; // Default 24%
}

public async processPayment(method: 'Cash' | 'Card' | 'Debit'): Promise<void> {
  const currentBasket = this.basket();
  if (currentBasket.length === 0) return;

  // 1. Intercept 'Debit' (Μπλοκάκι) -> prompt for customer name, deduct stock, and save an open CreditTab
  if (method === 'Debit') {
    let confirmedOnce = false; // Guard against Enter + Click double fire

    this.activeModal.set({
      type: 'prompt',
      inputType: 'text',
      title: '📒 Μπλοκάκι (Credit Tab)',
      message: `Σύνολο: €${this.grandTotal().toFixed(2)}\nΕισάγετε όνομα πελάτη:`,
      value: '',
      onConfirm: async (customerVal: string) => {
        if (confirmedOnce || this.isProcessingPayment) return;
        confirmedOnce = true;
        this.isProcessingPayment = true;

        try {
          const customerName = customerVal?.trim() || 'Πελάτης Μπλοκάκι';
          this.closeModal();

          const created = await this.createCreditTab(customerName);
          if (created) {
            this.activeModal.set({
              type: 'success',
              title: '📒 Αποθηκεύτηκε στο Μπλοκάκι',
              message: `${created.customerName} — €${created.grandTotal.toFixed(2)}\n(Η αποθήκη ενημερώθηκε)`,
              value: '',
              onConfirm: () => {
                this.closeModal();
                this.triggerSearchFocus();
              }
            });

            // Auto-close success modal after 1.5s (matching Cash/Card behavior)
            setTimeout(() => {
              if (this.activeModal()?.title?.includes('Μπλοκάκι')) {
                this.closeModal();
                this.triggerSearchFocus();
              }
            }, 1500);
          }
        } catch (err) {
          console.error('[SalesService] Debit creation error:', err);
          this.closeModal();
          this.triggerSearchFocus();
        } finally {
          this.isProcessingPayment = false;
        }
      }
    });
    return;
  }

  // 2. Normal Cash & Card checkout flow continues below
  const activeCashier = this.currentCashier() || 'Admin';
  const mode = this.fiscalMode();
  const grandTotal = parseFloat(this.grandTotal().toFixed(2));
  let fiscalSignature: string | undefined;

  if (mode === 'FISCAL_EXS2') {
    try {
      const res = await fetch('http://127.0.0.1:18080/fhm/issue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentMethod: method === 'Cash' ? 'CASH' : 'CARD',
          totalAmount: grandTotal,
          items: currentBasket.map(item => ({
            name: item.product.name,
            quantity: item.isRefund ? -item.quantity : item.quantity,
            price: item.product.price,
            vatRate: this.getFislinkVatCode(item.product)
          }))
        })
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.errorMessage || 'eXS II rejected receipt');
      }
      fiscalSignature = data.signature;
    } catch (err: any) {
      this.activeModal.set({
        type: 'warning',
        title: '⚠️ Σφάλμα Σύνδεσης eXS II',
        message: `Η απόδειξη ΔΕΝ εκδόθηκε:\n${err.message || err}\n\nΗ πώληση παρέμεινε ανοιχτή. Γυρίστε σε "Stock Only" ή ελέγξτε το Bridge.`,
        value: '',
        onConfirm: () => {
          this.closeModal();
          this.triggerSearchFocus();
        }
      });
      return;
    }
  }

  const receipt: TransactionRecord & { fiscalMode?: string; fiscalSignature?: string } = {
    id: 'TX-' + Math.random().toString(36).substring(2, 11).toUpperCase(),
    timestamp: new Date().toISOString(),
    items: [...currentBasket],
    subtotal: parseFloat(this.netSubtotal().toFixed(2)),
    taxAmount: parseFloat(this.taxAmount().toFixed(2)),
    grandTotal,
    paymentMethod: method,
    cashier: activeCashier,
    cashierId: activeCashier,
    fiscalMode: mode,
    ...(fiscalSignature ? { fiscalSignature } : {})
  };

  currentBasket.forEach(item => {
    const productIdStr = String(item.product.id);
    if (!productIdStr.startsWith('MISC-') && !item.product.excludeFromInventoryCount) {
      const change = item.isRefund ? item.quantity : -item.quantity;
      this.catalogService.adjustProductStock(productIdStr, change);
    }
  });

  // Also update local transactions signal & localStorage immediately so /reports updates with 0 reads
  const updatedTxList = [receipt, ...this.transactions()];
  this.transactions.set(updatedTxList);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('maranth_transactions', JSON.stringify(updatedTxList));
  }

  if (this.db) setDoc(doc(this.db, 'transactions', receipt.id), receipt);

  this.clearBasket();
  this.isRefundMode.set(false);

  this.activeModal.set({
    type: 'success',
    title: mode === 'FISCAL_EXS2' ? '🧾 Απόδειξη eXS II & Κλείσιμο' : '✅ Πώληση Αποθήκης (Stock Only)',
    message: `Ticket ${receipt.id} — €${receipt.grandTotal.toFixed(2)} (${method}).`,
    value: '',
    onConfirm: () => {
      this.closeModal();
      this.triggerSearchFocus();
    }
  });

  setTimeout(() => {
    if (this.activeModal()?.title?.includes('Ticket') || this.activeModal()?.title?.includes('Πώληση') || this.activeModal()?.title?.includes('Απόδειξη')) {
      this.closeModal();
      this.triggerSearchFocus();
    }
  }, 2000);
}

// 3. Add these 3 helpers for missing barcodes, one-off items, and inline basket edits:
public addQuickMiscItem(name: string, price: number, vatPercent: 13 | 24 = 24, qty = 1): void {
  const miscProduct: Product = {
    id: `MISC-${Date.now()}`,
    barcode: '',
    name: name.trim() || 'ΔΙΑΦΟΡΑ ΕΙΔΗ',
    price,
    taxRate: vatPercent,
    stockQuantity: 999,
    excludeFromInventoryCount: true,
    isWeighted: false
  } as Product;
  this.addToBasket(miscProduct, false, qty);
}

public quickCreateAndAdd(
  barcode: string,
  name: string,
  price: number,
  vatPercent: 13 | 24 = 24,
  initialStock = 10,
  expireDate?: string
): void {
  const cleanBarcode = barcode.trim();
  const newId = cleanBarcode || `PRD-${Date.now()}`;
  const newProduct: Product = {
    id: newId,
    barcode: cleanBarcode,
    name: name.trim(),
    price,
    taxRate: vatPercent,
    stockQuantity: initialStock,
    isWeighted: false,
    ...(expireDate ? { expire: expireDate } : {})
  } as Product;

  this.saveProduct(newId, newProduct);
  const existing = this.newlyAddedProducts().filter(p => String(p.id) !== String(newId));
  this.saveNewProductsQueue([newProduct, ...existing]);

  this.addToBasket(newProduct, false, 1);
}

public updateBasketLine(
  productId: string,
  isRefund: boolean,
  updates: { price?: number; quantity?: number; taxRate?: number; name?: string },
  saveToCatalog = false
): void {
  this.basket.update(items =>
    items.map(item => {
      if (String(item.product.id) !== String(productId) || !!item.isRefund !== !!isRefund) {
        return item;
      }
      const updatedProduct = {
        ...item.product,
        ...(updates.price !== undefined ? { price: updates.price } : {}),
        ...(updates.taxRate !== undefined ? { taxRate: updates.taxRate } : {}),
        ...(updates.name !== undefined ? { name: updates.name } : {})
      };
      if (saveToCatalog && !String(productId).startsWith('MISC-')) {
        this.saveProduct(String(productId), updatedProduct);
      }
      return {
        ...item,
        product: updatedProduct,
        quantity: updates.quantity !== undefined ? updates.quantity : item.quantity
      };
    })
  );
}

  public suspendOrder(): void {
    if (this.basket().length > 0) {
      this.suspendedBasket.set([...this.basket()]);
      this.clearBasket();
    }
  }

  public recallOrder(): void {
    const suspended = this.suspendedBasket();
    if (suspended && suspended.length > 0) {
      this.basket.set([...suspended]);
      this.suspendedBasket.set(null);
    }
  }

  // --- BARCODE DELEGATES ---

  public isQrCodePayload(raw: string): boolean {
    return this.barcodeService.isNonProductQrPayload(raw);
  }

  public scanBarcodeExact(rawInput: string): 'added' | 'qr_blocked' | 'not_found' {
    const result = this.barcodeService.resolveScan(rawInput, this.products());

    if (result.status === 'qr_blocked') return 'qr_blocked';
    if (result.status !== 'matched' || !result.product) return 'not_found';

    if (result.effectiveExpireDate) {
      const todayStr = new Date().toISOString().split('T')[0];
      if (result.effectiveExpireDate <= todayStr) {
        this.activeModal.set({
          type: 'warning',
          title: '⛔ ΛΗΓΜΕΝΟ ΠΡΟΪΟΝ (EXPIRED)',
          message: `Το προϊόν "${result.product.name}" έχει λήξει στις ${result.effectiveExpireDate}! Απαγορεύεται η πώληση.`,
          value: '',
          onConfirm: () => {
            this.closeModal();
            this.triggerSearchFocus();
          }
        });
        return 'added';
      }
    }

    this.addToBasket(result.product);
    return 'added';
  }

  // --- ANALYTICS & LEDGER ---

  public topSellingProducts = computed(() => {
    const itemsMap = new Map<string, { id: string, name: string, unitsSold: number, totalRevenue: number, stockQuantity: number }>();
    this.transactions().forEach(tx => {
      tx.items.forEach(item => {
        const pIdStr = String(item.product.id);
        if (!itemsMap.has(pIdStr)) {
          itemsMap.set(pIdStr, { id: pIdStr, name: item.product.name, unitsSold: 0, totalRevenue: 0, stockQuantity: item.product.stockQuantity || 0 });
        }
        const stats = itemsMap.get(pIdStr)!;
        const effectiveQuantity = item.isRefund ? -item.quantity : item.quantity;
        stats.unitsSold += effectiveQuantity;
        stats.totalRevenue += (item.product.price * effectiveQuantity);
      });
    });
    return Array.from(itemsMap.values()).sort((a, b) => b.unitsSold - a.unitsSold);
  });

  public hourlyHeatmapMetrics = computed(() => {
    const hours = Array.from({ length: 24 }, (_, i) => ({
      hour: i, hourLabel: `${i.toString().padStart(2, '0')}:00`, revenue: 0, ticketCount: 0, intensityPercentage: 0
    }));

    this.transactions().forEach(tx => {
      const hour = new Date(tx.timestamp).getHours();
      hours[hour].revenue += tx.grandTotal;
      hours[hour].ticketCount += 1;
    });

    const maxRev = Math.max(...hours.map(h => h.revenue));
    if (maxRev > 0) hours.forEach(h => { h.intensityPercentage = Math.round((h.revenue / maxRev) * 100); });
    return hours;
  });

  public linkCloudFolder() {
    this.activeModal.set({ type: 'success', title: '✅ Live Cloud Sync Active', message: 'The system is successfully linked to Google Firebase!', value: '', onConfirm: () => this.closeModal() });
  }

  public clearLedger(): void {
    if (this.db) this.transactions().forEach(tx => deleteDoc(doc(this.db, 'transactions', tx.id)));
  }

  public clearTransactions(): void {
    this.clearLedger();
  }

  public closeModal(): void {
    this.activeModal.set(null);
    setTimeout(() => this.activeModal.set(null), 10);
  }

  public async createCreditTab(
  customerName: string,
  items: BasketItem[] = this.basket(),
  totals = {
    subtotal: parseFloat(this.netSubtotal().toFixed(2)),
    taxAmount: parseFloat(this.taxAmount().toFixed(2)),
    grandTotal: parseFloat(this.grandTotal().toFixed(2))
  },
  cashierName: string = this.currentCashier() || 'Admin'
): Promise<CreditTab | null> {
  if (!items || items.length === 0) return null;

  const cleanName = customerName.trim() || 'Πελάτης Μπλοκάκι';
  const newTab: CreditTab = {
    id: 'TAB-' + Math.random().toString(36).substring(2, 11).toUpperCase(),
    customerName: cleanName,
    items: JSON.parse(JSON.stringify(items)),
    subtotal: totals.subtotal,
    taxAmount: totals.taxAmount,
    grandTotal: totals.grandTotal,
    status: 'OPEN',
    createdAt: new Date().toISOString(),
    createdBy: cashierName
  };

  // 1. Deduct physical stock once
  newTab.items.forEach((item) => {
    const productIdStr = String(item.product.id);
    if (!productIdStr.startsWith('MISC-') && !item.product.excludeFromInventoryCount) {
      const change = item.isRefund ? item.quantity : -item.quantity;
      this.catalogService.adjustProductStock(productIdStr, change);
    }
  });

  // 2. Clear basket & update local state immediately (before network I/O)
  this.clearBasket();
  this.isRefundMode.set(false);

  const updatedTabs = [newTab, ...this.creditTabs()];
  this.creditTabs.set(updatedTabs);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('maranth_credit_tabs', JSON.stringify(updatedTabs));
  }

  // 3. Persist to Firestore
  if (this.db) {
    try {
      await setDoc(doc(this.db, 'creditTabs', newTab.id), newTab);
    } catch (err) {
      console.error('[SalesService] Failed to sync creditTab to Firestore:', err);
    }
  }

  return newTab;
}

public async settleCreditTab(
    tabId: string,
    paymentMethod: 'Cash' | 'Card',
    cashierName: string = this.currentCashier() || 'Admin'
  ): Promise<TransactionRecord | null> {
    const tab = this.creditTabs().find((t) => t.id === tabId);
    if (!tab || tab.status === 'PAID') return null;

    // 1. Issue eXS II fiscal receipt first if FISCAL_EXS2 is active
    const fiscalRes = await this.issueFiscalReceiptIfEnabled(
      tab.items,
      tab.grandTotal,
      paymentMethod
    );

    if (!fiscalRes.ok) {
      this.activeModal.set({
        type: 'warning',
        title: '⚠️ Σφάλμα Σύνδεσης eXS II',
        message: `Η απόδειξη εξόφλησης ΔΕΝ εκδόθηκε:\n${fiscalRes.error}\n\nΤο υπόλοιπο παρέμεινε ανοιχτό στο Μπλοκάκι.`,
        value: '',
        onConfirm: () => {
          this.closeModal();
          this.triggerSearchFocus();
        }
      });
      return null;
    }

    const now = new Date().toISOString();
    const txId = 'TX-' + Math.random().toString(36).substring(2, 11).toUpperCase();

    // 2. Build a standard Cash/Card TransactionRecord using the saved item snapshot
    const settledTx: TransactionRecord & { fiscalMode?: string; fiscalSignature?: string } = {
      id: txId,
      timestamp: now,
      cashier: cashierName,
      cashierId: cashierName,
      paymentMethod,
      items: tab.items,
      subtotal: tab.subtotal,
      taxAmount: tab.taxAmount,
      grandTotal: tab.grandTotal,
      fiscalMode: this.fiscalMode(),
      ...(fiscalRes.signature ? { fiscalSignature: fiscalRes.signature } : {})
    };

    // 3. Mark the tab as PAID
    const updatedTab: CreditTab = {
      ...tab,
      status: 'PAID',
      paidAt: now,
      settledMethod: paymentMethod,
      settledTransactionId: txId
    };

    // 4. Update transactions + creditTabs signals & localStorage (0 Firestore reads)
    const updatedTxList = [settledTx, ...this.transactions()];
    this.transactions.set(updatedTxList);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('maranth_transactions', JSON.stringify(updatedTxList));
    }

    const updatedTabs = this.creditTabs().map((t) => (t.id === tabId ? updatedTab : t));
    this.creditTabs.set(updatedTabs);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('maranth_credit_tabs', JSON.stringify(updatedTabs));
    }

    // 5. Persist both documents to Firestore (2 writes, 0 reads)
    if (this.db) {
      await Promise.all([
        setDoc(doc(this.db, 'transactions', settledTx.id), settledTx),
        setDoc(doc(this.db, 'creditTabs', updatedTab.id), updatedTab, { merge: true })
      ]);
    }

    return settledTx;
  }

  public async settleCustomerTabs(
    tabIds: string[],
    paymentMethod: 'Cash' | 'Card',
    cashierName: string = this.currentCashier() || 'Admin'
  ): Promise<number> {
    const openTargets = this.creditTabs().filter(
      (t) => tabIds.includes(t.id) && t.status === 'OPEN'
    );
    if (openTargets.length === 0) return 0;

    // Single tab -> settle directly
    if (openTargets.length === 1) {
      const res = await this.settleCreditTab(openTargets[0].id, paymentMethod, cashierName);
      return res ? 1 : 0;
    }

    // Multiple tabs for the same customer -> combine into ONE fiscal receipt & ONE transaction
    const combinedItems = openTargets.flatMap((t) => t.items);
    const combinedSubtotal = Math.round(openTargets.reduce((s, t) => s + t.subtotal, 0) * 100) / 100;
    const combinedTax = Math.round(openTargets.reduce((s, t) => s + t.taxAmount, 0) * 100) / 100;
    const combinedGrandTotal = Math.round(openTargets.reduce((s, t) => s + t.grandTotal, 0) * 100) / 100;

    const fiscalRes = await this.issueFiscalReceiptIfEnabled(
      combinedItems,
      combinedGrandTotal,
      paymentMethod
    );

    if (!fiscalRes.ok) {
      this.activeModal.set({
        type: 'warning',
        title: '⚠️ Σφάλμα Σύνδεσης eXS II',
        message: `Η απόδειξη εξόφλησης ΔΕΝ εκδόθηκε:\n${fiscalRes.error}\n\nΤα υπόλοιπα παρέμειναν ανοιχτά στο Μπλοκάκι.`,
        value: '',
        onConfirm: () => {
          this.closeModal();
          this.triggerSearchFocus();
        }
      });
      return 0;
    }

    const now = new Date().toISOString();
    const txId = 'TX-' + Math.random().toString(36).substring(2, 11).toUpperCase();

    const settledTx: TransactionRecord & { fiscalMode?: string; fiscalSignature?: string } = {
      id: txId,
      timestamp: now,
      cashier: cashierName,
      cashierId: cashierName,
      paymentMethod,
      items: combinedItems,
      subtotal: combinedSubtotal,
      taxAmount: combinedTax,
      grandTotal: combinedGrandTotal,
      fiscalMode: this.fiscalMode(),
      ...(fiscalRes.signature ? { fiscalSignature: fiscalRes.signature } : {})
    };

    const settledIdSet = new Set(openTargets.map((t) => t.id));
    const updatedTabs = this.creditTabs().map((t) =>
      settledIdSet.has(t.id)
        ? {
            ...t,
            status: 'PAID' as const,
            paidAt: now,
            settledMethod: paymentMethod,
            settledTransactionId: txId
          }
        : t
    );

    const updatedTxList = [settledTx, ...this.transactions()];
    this.transactions.set(updatedTxList);
    this.creditTabs.set(updatedTabs);

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('maranth_transactions', JSON.stringify(updatedTxList));
      localStorage.setItem('maranth_credit_tabs', JSON.stringify(updatedTabs));
    }

    if (this.db) {
      await Promise.all([
        setDoc(doc(this.db, 'transactions', settledTx.id), settledTx),
        ...updatedTabs
          .filter((t) => settledIdSet.has(t.id))
          .map((t) => setDoc(doc(this.db, 'creditTabs', t.id), t, { merge: true }))
      ]);
    }

    return openTargets.length;
  }

private async issueFiscalReceiptIfEnabled(
    items: BasketItem[],
    grandTotal: number,
    method: 'Cash' | 'Card'
  ): Promise<{ ok: boolean; signature?: string; error?: string }> {
    if (this.fiscalMode() !== 'FISCAL_EXS2') {
      return { ok: true };
    }

    return this.fhmBridge.issueReceipt({
      paymentMethod: method === 'Cash' ? 'CASH' : 'CARD',
      totalAmount: grandTotal,
      items: items.map((item) => ({
        name: item.product.name,
        quantity: item.isRefund ? -item.quantity : item.quantity,
        price: item.product.price,
        vatRate: this.getFislinkVatCode(item.product)
      }))
    });
  }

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
      const display = tab.customerName.trim() || 'Πελάτης Μπλοκάκι';
      const key = display.toLowerCase();

      if (!groups.has(key)) {
        groups.set(key, {
          customerName: display,
          tabIds: [tab.id],
          items: JSON.parse(JSON.stringify(tab.items)),
          totalItemsCount: tab.items.length,
          grandTotal: tab.grandTotal,
          latestCreatedAt: tab.createdAt
        });
      } else {
        const g = groups.get(key)!;
        g.tabIds.push(tab.id);
        g.totalItemsCount += tab.items.length;
        g.grandTotal = Math.round((g.grandTotal + tab.grandTotal) * 100) / 100;
        if (new Date(tab.createdAt).getTime() > new Date(g.latestCreatedAt).getTime()) {
          g.latestCreatedAt = tab.createdAt;
        }

        // Merge same products in the preview list
        for (const item of tab.items) {
          const existing = g.items.find(
            (i) => String(i.product.id) === String(item.product.id) && !!i.isRefund === !!item.isRefund
          );
          if (existing) {
            existing.quantity = parseFloat((existing.quantity + item.quantity).toFixed(3));
          } else {
            g.items.push(JSON.parse(JSON.stringify(item)));
          }
        }
      }
    }

    return Array.from(groups.values()).sort(
      (a, b) => new Date(b.latestCreatedAt).getTime() - new Date(a.latestCreatedAt).getTime()
    );
  });
 public async recordSettledDebitTransaction(payload: {
    items: BasketItem[];
    subtotal: number;
    taxAmount: number;
    grandTotal: number;
    paymentMethod: 'Cash' | 'Card';
  }): Promise<TransactionRecord | null> {
    const fiscalRes = await this.issueFiscalReceiptIfEnabled(
      payload.items,
      payload.grandTotal,
      payload.paymentMethod
    );

    if (!fiscalRes.ok) {
      this.activeModal.set({
        type: 'warning',
        title: '⚠️ Σφάλμα Σύνδεσης eXS II',
        message: `Η απόδειξη εξόφλησης ΔΕΝ εκδόθηκε:\n${fiscalRes.error}\n\nΤο υπόλοιπο παρέμεινε ανοιχτό στο Μπλοκάκι.`,
        value: '',
        onConfirm: () => {
          this.closeModal();
          this.triggerSearchFocus();
        }
      });
      return null;
    }

    const activeCashier = this.currentCashier() || 'Admin';
    const tx: TransactionRecord & { fiscalMode?: string; fiscalSignature?: string } = {
      id: 'TX-' + Math.random().toString(36).substring(2, 11).toUpperCase(),
      timestamp: new Date().toISOString(),
      cashier: activeCashier,
      cashierId: activeCashier,
      paymentMethod: payload.paymentMethod,
      items: payload.items,
      subtotal: payload.subtotal,
      taxAmount: payload.taxAmount,
      grandTotal: payload.grandTotal,
      fiscalMode: this.fiscalMode(),
      ...(fiscalRes.signature ? { fiscalSignature: fiscalRes.signature } : {})
    };

    // Keep newest at top, capped at 100 records
    const updatedTxList = [tx, ...this.transactions()].slice(0, 100);
    this.transactions.set(updatedTxList);
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('maranth_transactions', JSON.stringify(updatedTxList));
    }

    if (this.db) {
      setDoc(doc(this.db, 'transactions', tx.id), tx).catch((err) =>
        console.error('[SalesService] Failed to save settled debit tx:', err)
      );
    }

    return tx;
  }
}