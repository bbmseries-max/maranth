import { Component, AfterViewInit, inject,
   signal,
    computed, effect, ViewChild, ElementRef } from '@angular/core';
import { CommonModule, DatePipe, SlicePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DebitButtonComponent } from './components/shopping-basket/debit-button/debit-button';
import { Router, RouterLink } from '@angular/router';
import { BarcodeService } from '../../shared/services/barcode.service';
import { SalesService } from '../../shared/services/sales';
import { Product } from '../../shared/services/pos-data.models';
import { FhmBridgeService } from '@shared/services/fhm-bridge.service';
import { ShoppingBasketComponent } from './components/shopping-basket/shopping-basket';
import { ThemeService } from '../../shared/services/theme.service';
import { PosSearchFocusDirective } from '../../shared/directives/pos-search-focus.directive';
import { CreditTabService } from '@shared/services/credit-tab.service';

@Component({
  selector: 'app-pos',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterLink,
    DatePipe,
    SlicePipe,
    ShoppingBasketComponent,
    ShoppingBasketComponent,
    PosSearchFocusDirective
  ],
  templateUrl: './pos.html',
  styleUrls: ['./pos.css']
})
export class PosComponent implements AfterViewInit {
  public salesService = inject(SalesService);
  public themeService = inject(ThemeService);
  public router = inject(Router);
  public barcodeService = inject(BarcodeService);
  private scanBurstTimer: any = null;
  public isLookingUpOnline = signal<boolean>(false);
  public creditTabService = inject(CreditTabService);
  // --- ΜΠΛΟΚΑΚΙ (CREDIT TABS) UI STATE ---
  public isCreditTabModalOpen = signal<boolean>(false);
  public isOpenTabsDrawerOpen = signal<boolean>(false);
  public tabCustomerName = signal<string>('');

  @ViewChild('searchInput') searchInput!: ElementRef<HTMLInputElement>;
  @ViewChild(ShoppingBasketComponent) basketComponent?: ShoppingBasketComponent;

  public searchQuery = signal<string>('');
  public selectedCategoryId = signal<string>('ALL');
  public isSidebarMobileOpen = signal<boolean>(false);
  public isMobileBasketOpen = signal<boolean>(false);
  private scanTimer: any = null;

  // Bridge connection
  public fhmBridge = inject(FhmBridgeService);
  public showBridgeMenu = signal(false);
  public customBridgeInput = signal('');

  // Quick edit product modal state
  public editingProduct = signal<Product | null>(null);
  public editForm: Partial<Product> = {};
  public expandedDebitCustomer = signal<string | null>(null);

  public toggleDebitExpand(customerName: string): void {
    const key = customerName.toLowerCase();
    this.expandedDebitCustomer.update((current) => (current === key ? null : key));
  }

  // 1. Add Quick-Create modal state right under `public editForm: Partial<Product> = {};`
public quickCreateModal = signal<{
  barcode: string;
  name: string;
  price: number | null;
  vatPercent: 13 | 24;
  stockQuantity: number;
  expireDate?: string;
  saveToCatalog: boolean;
} | null>(null);
  
ngOnInit(): void {
    this.fhmBridge.startHealthMonitor(() => this.salesService.fiscalMode() === 'FISCAL_EXS2');
  }

  ngOnDestroy(): void {
    this.fhmBridge.stopHealthMonitor();
  }

  public applyCustomBridgeUrl(): void {
    if (!this.customBridgeInput().trim()) return;
    this.fhmBridge.setBridgeUrl(this.customBridgeInput());
    this.customBridgeInput.set('');
    this.showBridgeMenu.set(false);
  }

  public async openQuickCreate(barcode = '', expireDate?: string): Promise<void> {
    const cleanBarcode = barcode.trim();

    this.quickCreateModal.set({
      barcode: cleanBarcode,
      name: '',
      price: null,
      vatPercent: 24,
      stockQuantity: 10,
      expireDate,
      saveToCatalog: !!cleanBarcode
    });

    // Only query online databases when a real numeric barcode (8-14 digits) was scanned
    if (!/^\d{8,14}$/.test(cleanBarcode)) {
      this.isLookingUpOnline.set(false);
      return;
    }

    this.isLookingUpOnline.set(true);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3500);

    const sources: Array<{ baseUrl: string; defaultVat: 13 | 24 }> = [
      { baseUrl: 'https://world.openfoodfacts.org', defaultVat: 13 },
      { baseUrl: 'https://world.openbeautyfacts.org', defaultVat: 24 },
      { baseUrl: 'https://world.openproductsfacts.org', defaultVat: 24 }
    ];

    try {
      for (const source of sources) {
        const url = `${source.baseUrl}/api/v2/product/${encodeURIComponent(cleanBarcode)}.json?fields=product_name_el,product_name,brands,quantity,categories_tags`;
        const res = await fetch(url, {
          signal: controller.signal,
          headers: { 'User-Agent': 'MaranthPOS/1.0 (Athens Retail POS)' }
        });

        if (!res.ok) continue;
        const data = await res.json();

        if (data?.status === 1 && data?.product) {
          const p = data.product;
          const rawName = (p.product_name_el || p.product_name || '').trim();
          const brand = (p.brands || '').split(',')[0].trim();
          const size = (p.quantity || '').trim();

          const parts: string[] = [];
          if (brand && !rawName.toLowerCase().includes(brand.toLowerCase())) {
            parts.push(brand);
          }
          if (rawName) parts.push(rawName);
          if (size && !rawName.toLowerCase().includes(size.toLowerCase())) {
            parts.push(size);
          }

          const formattedName = parts.join(' ').trim();
          if (!formattedName) continue;

          const tags: string[] = Array.isArray(p.categories_tags) ? p.categories_tags : [];
          const is24Vat =
            source.defaultVat === 24 ||
            tags.some((t) =>
              /alcoholic|beers|wines|spirits|sodas|sweetened-beverages|energy-drinks|cleaning|cosmetics|hygiene/i.test(t)
            );

          this.quickCreateModal.update((current) => {
            if (!current || current.barcode !== cleanBarcode) return current;
            return {
              ...current,
              name: current.name.trim() ? current.name : formattedName,
              vatPercent: is24Vat ? 24 : 13
            };
          });
          break; // Stop checking fallbacks once a match is found
        }
      }
    } catch {
      // Offline or timeout -> silently leave name blank for manual entry
    } finally {
      clearTimeout(timeoutId);
      this.isLookingUpOnline.set(false);
    }
  }

public closeQuickCreate(): void {
  this.quickCreateModal.set(null);
  this.salesService.triggerSearchFocus();
}

public confirmQuickCreate(): void {
  const form = this.quickCreateModal();
  if (!form || !form.price || form.price <= 0) return;

  if (form.saveToCatalog && form.barcode.trim()) {
    this.salesService.quickCreateAndAdd(
      form.barcode,
      form.name || `ΕΙΔΟΣ ${form.barcode}`,
      Number(form.price),
      form.vatPercent,
      Number(form.stockQuantity) || 1,
      form.expireDate
    );
  } else {
    this.salesService.addQuickMiscItem(
      form.name || 'ΔΙΑΦΟΡΑ ΕΙΔΗ',
      Number(form.price),
      form.vatPercent,
      1
    );
  }
  this.closeQuickCreate();
}

  // Categories source
  public categories = this.salesService.categories;

  // Daily Shift Note Signal with automatic LocalStorage persistence
  public dailyNote = signal<string>(
    typeof localStorage !== 'undefined' ? localStorage.getItem('maranth_daily_note') || '' : ''
  );

  constructor() {
    effect(() => {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('maranth_daily_note', this.dailyNote());
      }
    });

    effect(() => {
      if (this.salesService.basket().length === 0) {
        this.isMobileBasketOpen.set(false);
      }
    });
  }

  ngAfterViewInit(): void {
    setTimeout(() => {
      this.searchInput?.nativeElement?.focus();
    }, 100);
  }

  public selectCategory(catId: string): void {
    this.selectedCategoryId.set(catId);
    this.searchQuery.set('');
    this.isSidebarMobileOpen.set(false);
    this.salesService.triggerSearchFocus();
  }

  public openQuickEdit(prod: Product, event: Event): void {
    event.stopPropagation();
    this.editingProduct.set(prod);
    this.editForm = { ...prod };
  }

  public closeQuickEdit(): void {
    this.editingProduct.set(null);
    this.editForm = {};
    this.salesService.triggerSearchFocus();
  }

  public saveQuickEdit(): void {
    if (this.editForm.id) {
      const updatedProduct = {
        ...this.editingProduct(),
        ...this.editForm
      } as Product;
      this.salesService.saveProduct(this.editForm.id, updatedProduct);
    }
    this.closeQuickEdit();
  }

  public clearDailyNote(): void {
    this.dailyNote.set('');
  }

  public printDailyNote(): void {
    const printWindow = window.open('', '_blank');
    if (printWindow) {
      const safeNote = (this.dailyNote() || 'Δεν υπάρχουν σημειώσεις.')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

      printWindow.document.write(`
        <html>
          <head>
            <title>Σημειώσεις Βάρδιας - ${new Date().toLocaleDateString()}</title>
            <style>
              body { font-family: sans-serif; padding: 20px; line-height: 1.6; }
              h2 { border-bottom: 2px solid #333; padding-bottom: 8px; }
              pre { font-family: inherit; white-space: pre-wrap; font-size: 16px; }
            </style>
          </head>
          <body>
            <h2>🍊 Maranth POS - Σημειώσεις Βάρδιας / Ημέρας</h2>
            <p><strong>Ημερομηνία:</strong> ${new Date().toLocaleString('el-GR')}</p>
            <hr />
            <pre>${safeNote}</pre>
          </body>
        </html>
      `);
      printWindow.document.close();
      printWindow.print();
    }
  }

  public getLiveProduct(prod: Product): Product {
    return this.salesService.products().find(p => p.id === prod.id) || prod;
  }

  public getExpireStatus(expireDate?: string): 'danger' | 'warning' | 'safe' | 'none' {
    if (!expireDate) return 'none';
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const exp = new Date(expireDate);
    exp.setHours(0, 0, 0, 0);

    const diffDays = Math.ceil((exp.getTime() - today.getTime()) / (1000 * 3600 * 24));
    if (diffDays <= 0) return 'danger';
    if (diffDays <= 7) return 'warning';
    return 'safe';
  }

  public checkExpiredGuard(prod: Product): boolean {
    if (this.getExpireStatus(prod.expire) === 'danger') {
      this.salesService.activeModal.set({
        type: 'warning',
        title: '⛔ ΛΗΓΜΕΝΟ ΠΡΟΪΟΝ (EXPIRED)',
        message: `Το προϊόν "${prod.name}" έχει λήξει στις ${prod.expire}! Απαγορεύεται η πώληση.`,
        value: '',
        onConfirm: () => {
          this.salesService.closeModal();
          setTimeout(() => this.salesService.triggerSearchFocus(), 100);
        }
      });
      return false;
    }
    return true;
  }

  public getProductDisplay(name: string): { icon: string; text: string } {
    const nameLower = (name || '').toLowerCase();
    let icon = '📦';
    if (nameLower.includes('τοματ') || nameLower.includes('tomat')) icon = '🍅';
    else if (nameLower.includes('μήλ') || nameLower.includes('appl')) icon = '🍎';
    else if (nameLower.includes('μπαν') || nameLower.includes('banan')) icon = '🍌';
    else if (nameLower.includes('τυρ') || nameLower.includes('φετ') || nameLower.includes('chees')) icon = '🧀';
    else if (nameLower.includes('ψωμ') || nameLower.includes('bread')) icon = '🍞';
    else if (nameLower.includes('καφ') || nameLower.includes('coffe')) icon = '☕';
    else if (nameLower.includes('νερο') || nameLower.includes('water')) icon = '💧';
    else if (nameLower.includes('πορτοκ') || nameLower.includes('orang')) icon = '🍊';

    return { icon, text: name };
  }

  public getPinnedProducts = computed(() => {
    return this.salesService.products().filter(p => p.isActive !== false && p.isPinned === true);
  });

  public weightedProducts = computed(() => {
    return this.salesService.products().filter(
      p => p.isActive !== false && this.salesService.isProductWeighted(p)
    );
  });

  public filteredCatalogProducts = computed(() => {
    const query = this.searchQuery().toLowerCase().trim();
    const categoryId = this.selectedCategoryId();
    let products = this.salesService.products().filter(p => p.isActive !== false);

    if (categoryId !== 'ALL' && !query) {
      products = products.filter(p => p.categoryId === categoryId);
    }

    if (query) {
      products = products.filter(p =>
        (p.name && p.name.toLowerCase().includes(query)) ||
        (p.barcode && String(p.barcode).toLowerCase().includes(query)) ||
        (p.id && String(p.id).toLowerCase().includes(query)) ||
        (Array.isArray(p.altBarcodes) && p.altBarcodes.some(alt => String(alt).toLowerCase().includes(query)))
      );
    }

    return products;
  });

  public onSearchInput(rawValue: string): void {
  const value = rawValue ?? '';
  const trimmed = value.trim();

  if (!trimmed) {
    this.searchQuery.set('');
    return;
  }

  // 1. If this is a structured GS1 2D payload (URL or (01)... element string),
  //    preserve EVERY character intact and wait briefly for the scanner burst/Enter to finish.
  if (this.isStructuredGs1Input(trimmed)) {
    this.searchQuery.set(trimmed);

    if (this.scanBurstTimer) clearTimeout(this.scanBurstTimer);
    this.scanBurstTimer = setTimeout(() => {
      // Auto-submit if the handheld scanner didn't send a trailing Enter key
      if (this.searchQuery().trim() === trimmed) {
        this.onSearchEnter();
      }
    }, 120);
    return;
  }

  // 2. If it's a non-product QR code (plain website, Wi-Fi, AADE receipt QR), block immediately
  if (this.barcodeService.isNonProductQrPayload(trimmed)) {
    this.searchQuery.set('');
    this.salesService.activeModal.set({
      type: 'warning',
      title: '⚠️ Μη έγκυρο QR Code',
      message: 'Σαρώθηκε απλός σύνδεσμος/QR που δεν αντιστοιχεί σε κωδικό προϊόντος GS1.',
      value: '',
      onConfirm: () => {
        this.salesService.closeModal();
        this.salesService.triggerSearchFocus();
      }
    });
    return;
  }

  // 3. Standard 1D barcode / manual text search
  this.searchQuery.set(value);

  // Auto-add standard 1D numeric barcodes (EAN-8, UPC-A, EAN-13, GTIN-14) on exact match
  if (/^\d{8,14}$/.test(trimmed)) {
    const status = this.salesService.scanBarcodeExact(trimmed);
    if (status === 'added') {
      this.searchQuery.set('');
    }
  }
}

/**
 * Checks whether the current input looks like a structured GS1 2D barcode
 * (either a GS1 Digital Link URL or a parenthesized/FNC1 element string).
 */
private isStructuredGs1Input(val: string): boolean {
  const s = val.trim();
  return (
    /^https?:\/\/.+\/01\/\d{14}/i.test(s) ||
    /^\(?01\)?\d{14}/.test(s.replace(/[\x1D\u001d]/g, ''))
  );
}

  public onSearchEnter(event?: Event): void {
    if (event) {
      event.preventDefault();
    }

    if (this.scanBurstTimer) {
      clearTimeout(this.scanBurstTimer);
      this.scanBurstTimer = null;
    }

    const trimmed = this.searchQuery().trim();
    if (!trimmed) return;

    // 1. Try exact 1D or full GS1 2D resolution first
    const scanResult = this.salesService.scanBarcodeExact(trimmed);

    if (scanResult === 'added') {
      this.searchQuery.set('');
      return;
    }

    if (scanResult === 'qr_blocked') {
      this.searchQuery.set('');
      this.salesService.activeModal.set({
        type: 'warning',
        title: '⚠️ Μη έγκυρο QR Code',
        message: 'Το QR code που σαρώθηκε δεν περιέχει έγκυρο κωδικό προϊόντος (GTIN).',
        value: '',
        onConfirm: () => {
          this.salesService.closeModal();
          this.salesService.triggerSearchFocus();
        }
      });
      return;
    }

    // 2. Valid GS1 2D barcode not yet in catalog -> open Quick-Create with extracted EAN-13
    const gs1 = this.barcodeService.parseGs1Barcode(trimmed);
    if (gs1) {
      this.searchQuery.set('');
      this.openQuickCreate(gs1.ean13, gs1.expireDate || undefined);
      return;
    }

    // 3. Single fallback lookup (no duplicate q / matches declarations)
    const q = trimmed.toLowerCase();
    const matches = this.salesService.products().filter(p =>
      p.isActive !== false &&
      (
        p.name.toLowerCase().includes(q) ||
        String(p.barcode ?? '').toLowerCase() === q ||
        (Array.isArray(p.altBarcodes) && p.altBarcodes.some(a => String(a).toLowerCase() === q))
      )
    );

    if (matches.length === 1) {
      this.salesService.addToBasket(matches[0]);
      this.searchQuery.set('');
    } else if (matches.length === 0 && /^\d{4,14}$/.test(trimmed)) {
      this.searchQuery.set('');
      this.openQuickCreate(trimmed);
    }
  }

  public handleProductClick(prod: Product): void {
    if (!this.checkExpiredGuard(prod)) {
      return;
    }

    // Keep searchQuery intact so multiple similar search results remain visible!
    if (this.salesService.isProductWeighted(prod)) {
      this.salesService.activeModal.set({
        type: 'prompt',
        title: '⚖️ Scale Weight (kg)',
        message: `Enter the measured weight for ${prod.name}:`,
        value: '1.000',
        onConfirm: (val) => {
          const weight = parseFloat(val);
          if (!isNaN(weight) && weight > 0) this.salesService.addToBasket(prod, undefined, weight);
          this.salesService.closeModal();
          this.salesService.triggerSearchFocus();
        }
      });
    } else {
      this.salesService.addToBasket(prod);
    }
  }

  public formatMoney(amount: any): string {
    const num = Number(amount);
    return isNaN(num) ? '€0.00' : '€' + num.toFixed(2);
  }

  public onLogout(): void {
    this.salesService.logoutCashier();
    this.router.navigate(['/login']);
  }

  // Unique customer names from existing tabs for instant autocomplete
  public existingTabCustomers = computed(() => {
    const names = this.salesService
      .creditTabs()
      .map((t) => t.customerName?.trim())
      .filter((n): n is string => !!n);
    return Array.from(new Set(names)).sort();
  });

  public openCreateTabModal(): void {
    if (this.salesService.basket().length === 0) return;
    this.tabCustomerName.set('');
    this.isCreditTabModalOpen.set(true);
  }

  public async confirmCreateCreditTab(): Promise<void> {
    if (this.salesService.basket().length === 0) return;
    const customer = this.tabCustomerName().trim() || 'Πελάτης Μπλοκάκι';
    const created = await this.salesService.createCreditTab(customer);
    this.isCreditTabModalOpen.set(false);
    this.tabCustomerName.set('');

    if (created) {
      this.salesService.activeModal.set({
        type: 'success',
        title: '📒 Αποθηκεύτηκε στο Μπλοκάκι',
        message: `${created.customerName} — €${created.grandTotal.toFixed(2)}\n(Η αποθήκη ενημερώθηκε)`,
        value: '',
        onConfirm: () => {
          this.salesService.closeModal();
          this.salesService.triggerSearchFocus();
        }
      });
    }
  }

  public async settleTab(tabId: string, method: 'Cash' | 'Card'): Promise<void> {
    const settled = await this.salesService.settleCreditTab(tabId, method);
    if (settled) {
      this.salesService.activeModal.set({
        type: 'success',
        title: '✅ Εξόφληση Μπλοκάκι',
        message: `Ticket ${settled.id} — €${settled.grandTotal.toFixed(2)} (${method}) καταχωρήθηκε στις σημερινές πωλήσεις.`,
        value: '',
        onConfirm: () => {
          this.salesService.closeModal();
          this.salesService.triggerSearchFocus();
        }
      });
    }
  }

  public isAnyLocalModalOpen = computed(() => {
  return (
    !!this.salesService.activeModal() ||
    !!this.editingProduct() ||
    !!this.quickCreateModal() ||
    !!this.basketComponent?.isReturnModalOpen() ||
    !!this.basketComponent?.editingLine() ||
    !!this.basketComponent?.debitButton?.isOpen()
  );
});

public async settleCreditTabFromBar(
  tabIds: string[],
  customerName: string,
  method: 'Cash' | 'Card'
): Promise<void> {
  const count = await this.creditTabService.settleCustomerTabs(tabIds, method);
  if (count === 0) return;

  this.salesService.activeModal.set({
    type: 'success',
    title: '✅ Εξόφληση Μπλοκάκι',
    message: `${customerName} (${count} ${count === 1 ? 'καρτέλα' : 'καρτέλες'}) εξοφλήθηκε με ${method}.`,
    value: '',
    onConfirm: () => {
      this.salesService.closeModal();
      this.salesService.triggerSearchFocus();
    }
  });

  setTimeout(() => {
    if (this.salesService.activeModal()?.title?.includes('Εξόφληση')) {
      this.salesService.closeModal();
      this.salesService.triggerSearchFocus();
    }
  }, 2000);
}
}