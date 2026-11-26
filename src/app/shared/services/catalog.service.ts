import { Injectable, signal } from '@angular/core';
import {
  Firestore,
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  getDocs,
  getDocsFromServer,
  query,
  orderBy,
  limit
} from 'firebase/firestore';
import { Product, Category, Supplier } from './pos-data.models';

export interface SpoilageLog {
  id: string;
  productId: string;
  productName: string;
  quantity: number;
  reason: string;
  timestamp: string;
}

@Injectable({
  providedIn: 'root'
})
export class CatalogService {
  private _products = signal<Product[]>([]);
  private _categories = signal<Category[]>([]);
  private _suppliers = signal<Supplier[]>([]);
  private _spoilageLogs = signal<SpoilageLog[]>([]);

  // Public read-only signals for POS, Inventory, and Reports
  public readonly products = this._products.asReadonly();
  public readonly categories = this._categories.asReadonly();
  public readonly suppliers = this._suppliers.asReadonly();
  public readonly spoilageLogs = this._spoilageLogs.asReadonly();

  private db: Firestore | null = null;
  private unsubscribers: (() => void)[] = [];

  /**
   * Attaches the Firestore instance from SalesService and starts quota-safe catalog sync.
   */
  public bindFirestore(db: Firestore): void {
    this.db = db;
    this.unsubscribers.forEach(unsub => unsub());
    this.unsubscribers = [];

    const normalizeProducts = (docs: any[]): Product[] =>
      docs.map((p: any) => ({
        ...p,
        isWeighted: p.isWeighted === true || String(p.isWeighted).trim().toLowerCase() === 'true'
      }));

    // 1. Load products once via getDocs + localStorage cache (prevents full-catalog re-downloads)
    void this.loadProductsOnce(normalizeProducts);

    // 2. Sync lightweight collections & recent spoilage logs with localStorage fallback
    this.syncCollection('categories', this._categories, 'maranth_categories');
    this.syncCollection('suppliers', this._suppliers, 'maranth_suppliers');
    this.syncCollection('spoilageLogs', this._spoilageLogs, 'maranth_spoilageLogs', undefined, 100);
  }

  public async loadProductsOnce(
    transform: (raw: any[]) => Product[] = (docs) =>
      docs.map((p: any) => ({
        ...p,
        isWeighted: p.isWeighted === true || String(p.isWeighted).trim().toLowerCase() === 'true'
      }))
  ): Promise<void> {
    if (typeof localStorage !== 'undefined') {
      const cached = localStorage.getItem('maranth_products');
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) {
            this._products.set(transform(parsed));
          }
        } catch {}
      }
    }

    if (!this.db) return;

    try {
      let snapshot;
      try {
        snapshot = await getDocsFromServer(collection(this.db, 'products'));
      } catch {
        snapshot = await getDocs(collection(this.db, 'products'));
      }

      console.log('[CatalogService] Loaded products from Firestore:', snapshot.size);

      if (!snapshot.empty) {
        const rawDocs = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        const normalized = transform(rawDocs);
        this._products.set(normalized);
        this.persistLocal('maranth_products', normalized);
      }
    } catch (err) {
      console.warn('[CatalogService] Failed to fetch products from Firestore:', err);
    }
  }

  private syncCollection<T>(
    collectionName: string,
    targetSignal: { set: (val: T[]) => void },
    storageKey: string,
    transform?: (raw: any[]) => T[],
    maxLimit?: number
  ): void {
    if (typeof localStorage !== 'undefined') {
      const localData = localStorage.getItem(storageKey);
      if (localData) {
        try {
          const parsed = JSON.parse(localData);
          if (Array.isArray(parsed) && parsed.length > 0) {
            targetSignal.set(transform ? transform(parsed) : (parsed as T[]));
          }
        } catch {
          // Ignore malformed legacy localStorage cache
        }
      }
    }

    if (!this.db) return;

    const colRef = collection(this.db, collectionName);
    const q = maxLimit
      ? query(colRef, orderBy('timestamp', 'desc'), limit(maxLimit))
      : colRef;

    const unsub = onSnapshot(
      q,
      (snapshot) => {
        if (snapshot.empty && typeof localStorage !== 'undefined') {
          const localData = localStorage.getItem(storageKey);
          if (localData) {
            try {
              const parsed = JSON.parse(localData);
              if (Array.isArray(parsed) && parsed.length > 0) {
                parsed.forEach((item: any) => {
                  const docId = String(item.id || item.username);
                  setDoc(doc(this.db!, collectionName, docId), item);
                });
                return;
              }
            } catch {
              // Ignore malformed cache
            }
          }
        }

        const rawDocs = snapshot.docs.map(d => d.data());
        const resolved = transform ? transform(rawDocs) : (rawDocs as T[]);
        targetSignal.set(resolved);
        this.persistLocal(storageKey, resolved);
      },
      (err) => {
        console.warn(`[CatalogService] Listener paused for ${collectionName}:`, err?.message || err);
      }
    );

    this.unsubscribers.push(unsub);
  }

  private persistLocal(key: string, data: unknown): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch {
      // Ignore storage quota errors
    }
  }

  // --- LOOKUP HELPERS ---

  public getCategoryName(categoryId: string | undefined): string {
    if (!categoryId) return 'Unassigned';
    const cleanId = categoryId.toString().trim();
    const match = this._categories().find(c => c.id.toString() === cleanId);
    return match && match.name ? match.name : `Category ${cleanId}`;
  }

  public isProductWeighted(product?: Product | null): boolean {
    if (!product) return false;
    const raw: unknown = product.isWeighted;
    return raw === true || String(raw).trim().toLowerCase() === 'true';
  }

  public isProductExpired(expireDate?: string): boolean {
    if (!expireDate) return false;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const exp = new Date(expireDate);
    exp.setHours(0, 0, 0, 0);
    return !isNaN(exp.getTime()) && exp.getTime() <= today.getTime();
  }

  // --- PRODUCT, CATEGORY, SUPPLIER & SPOILAGE CRUD ---

  public saveProduct(productId: string, payload: Product): void {
    const idStr = productId.toString();
    this._products.update(list => {
      const idx = list.findIndex(p => String(p.id) === idStr);
      if (idx > -1) {
        const next = [...list];
        next[idx] = payload;
        return next;
      }
      return [...list, payload];
    });
    this.persistLocal('maranth_products', this._products());

    if (this.db) {
      setDoc(doc(this.db, 'products', idStr), payload);
    }
  }

  public deleteProduct(productId: string): void {
    const idStr = productId.toString();
    this._products.update(list => list.filter(p => String(p.id) !== idStr));
    this.persistLocal('maranth_products', this._products());

    if (this.db) {
      deleteDoc(doc(this.db, 'products', idStr));
    }
  }

  public adjustProductStock(productId: string, delta: number): void {
    const idStr = productId.toString();
    const product = this._products().find(p => String(p.id) === idStr);
    if (!product) return;

    const currentStock = parseFloat(product.stockQuantity as any) || 0;
    const newQuantity = parseFloat((currentStock + delta).toFixed(3));
    this.saveProduct(idStr, { ...product, stockQuantity: newQuantity });
  }

  public updateProductExpiry(productId: string, newDate: string): void {
    const idStr = productId.toString();
    const product = this._products().find(p => String(p.id) === idStr);
    if (product) {
      this.saveProduct(idStr, { ...product, expire: newDate });
    }
  }

  public saveCategory(payload: Category): void {
    const idStr = payload.id.toString();
    this._categories.update(list => {
      const idx = list.findIndex(c => String(c.id) === idStr);
      if (idx > -1) {
        const next = [...list];
        next[idx] = payload;
        return next;
      }
      return [...list, payload];
    });
    this.persistLocal('maranth_categories', this._categories());

    if (this.db) {
      setDoc(doc(this.db, 'categories', idStr), payload);
    }
  }

  public saveSupplier(payload: Supplier): void {
    const idStr = payload.id.toString();
    this._suppliers.update(list => {
      const idx = list.findIndex(s => String(s.id) === idStr);
      if (idx > -1) {
        const next = [...list];
        next[idx] = payload;
        return next;
      }
      return [...list, payload];
    });
    this.persistLocal('maranth_suppliers', this._suppliers());

    if (this.db) {
      setDoc(doc(this.db, 'suppliers', idStr), payload);
    }
  }

  public logSpoilage(product: Partial<Product> | null, quantity: number, reason: string): void {
    const log: SpoilageLog = {
      id: 'SPOIL-' + Date.now(),
      productId: String(product?.id || ''),
      productName: product?.name || 'Unknown',
      quantity,
      reason,
      timestamp: new Date().toISOString()
    };

    this._spoilageLogs.update(logs => [...logs, log]);
    this.persistLocal('maranth_spoilageLogs', this._spoilageLogs());

    if (this.db) {
      setDoc(doc(this.db, 'spoilageLogs', log.id), log);
    }
  }
}