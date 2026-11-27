import { Component, inject, computed, signal } from '@angular/core';
import { CommonModule, CurrencyPipe, DecimalPipe, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink, ActivatedRoute } from '@angular/router';
import { SalesService } from '../../shared/services/sales';
import { TransactionRecord } from '../../shared/services/pos-data.models';
import { doc, setDoc } from 'firebase/firestore';

@Component({
  selector: 'app-reports',
  standalone: true,
  imports: [CommonModule, FormsModule, DatePipe, RouterLink],
  templateUrl: './reports.html',
  styleUrls: ['./reports.css']
})
export class ReportsComponent {
  public salesService = inject(SalesService);

  // --- STATE ---
  public activeTab = signal<'zreport' | 'analytics' | 'dashboard'>('zreport');
  public selectedDate = signal<string>(new Date().toISOString().split('T')[0]);
  public isShiftModalOpen = signal<boolean>(false);
  public selectedTxnId = signal<string | null>(null);
  public showOnlySpoiled = signal<boolean>(false);
  private route = inject(ActivatedRoute);

  constructor() {
    this.route.queryParamMap.subscribe(params => {
      const tab = params.get('tab');
      if (tab === 'dashboard' || tab === 'analytics' || tab === 'zreport') {
        this.activeTab.set(tab);
      }
    });
  }

  // --- VAT DIVISOR HELPER ---
  private getTaxDivisor(product: any): number {
    if (!product) return 1.24;
    const rawRate = product.taxRate ?? product.vatRate ?? product.FPA ?? product.vat ?? product.fpa ?? product.tax 
                 ?? product.vat_rate ?? product.tax_rate ?? product.vatPercent ?? product.taxPercent 
                 ?? product.fpa_rate ?? product.fpaRate ?? product.vat_percent ?? product.vatPercent 
                 ?? product.FPA_RATE ?? product.VAT ?? product.TAX;

    if (rawRate === undefined || rawRate === null) return 1.24;
    let str = String(rawRate).trim().replace('%', '');
    let num = Number(str);
    if (isNaN(num)) return 1.24;

    if (num >= 1.0 && num <= 1.5) return num; // Already divisor e.g. 1.24
    if (num > 1.5) return 1 + (num / 100);    // Percentage e.g. 24 -> 1.24
    if (num > 0) return 1 + num;             // Decimal e.g. 0.24 -> 1.24
    return 1.0;                              // 0% VAT
  }

  // --- GETTERS & COMPUTED SIGNALS ---
  public get cashLogs() { return this.salesService.cashLogs; }

  public formatMoney(val: number): string {
    const num = val || 0;
    return '€' + num.toFixed(2);
  }

  public filteredTransactions = computed(() => {
    const dateFilter = this.selectedDate();
    return this.salesService.sortedTransactions().filter(tx => {
      return this.toLocalDateStr(tx.timestamp) === dateFilter;
    });
  });

  public totalRevenue = computed(() => {
    return this.filteredTransactions().reduce((sum, tx) => sum + tx.grandTotal, 0);
  });

  // 1. Local YYYY-MM-DD formatter (prevents UTC midnight shift in Greece)
  private toLocalDateStr(dateInput: string | Date): string {
    const d = new Date(dateInput);
    if (isNaN(d.getTime())) return '';
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  // 2. Unified Net Cost lookup (checks live catalog first, then transaction snapshot)
  private getUnitNetCost(product: any): number {
    if (!product) return 0;
    const liveProd = this.salesService.products().find(p => String(p.id) === String(product.id)) as any;
    const src = liveProd || product;
    const rawCost =
      src.costPrice ??
      src.purchasePrice ??
      src.wholesalePrice ??
      src.buyingPrice ??
      product.costPrice ??
      product.purchasePrice ??
      0;
    const parsed = Number(rawCost);
    return isNaN(parsed) ? 0 : parsed;
  }

// 1. Cash collected
public cashRevenue = computed(() => {
  return this.filteredTransactions()
    .filter(tx => tx.paymentMethod === 'Cash')
    .reduce((sum, tx) => sum + tx.grandTotal, 0);
});

// 2. Card / POS Terminal collected
public cardRevenue = computed(() => {
  return this.filteredTransactions()
    .filter(tx => tx.paymentMethod === 'Card')
    .reduce((sum, tx) => sum + tx.grandTotal, 0);
});

// 3. Store Credit / Τεφτέρι (Unpaid customer tabs)
public debitCreditRevenue = computed(() => {
  return this.filteredTransactions()
    .filter(tx => tx.paymentMethod === 'Debit')
    .reduce((sum, tx) => sum + tx.grandTotal, 0);
});

// 4. Total Real Money Collected in Register/Bank
public actualCollectedRevenue = computed(() => {
  return this.cashRevenue() + this.cardRevenue();
});

  public totalSalesCount = computed(() => this.filteredTransactions().length);

  public zReportStats = computed(() => {
    let salesProfit = 0;

    this.filteredTransactions().forEach(tx => {
      tx.items.forEach(item => {
        const unitCost = this.getUnitNetCost(item.product);
        const grossRetail = Number(item.product.price) || 0;
        const divisor = this.getTaxDivisor(item.product);
        const netRetail = grossRetail / divisor;
        const qty = item.isRefund ? -item.quantity : item.quantity;
        salesProfit += (netRetail - unitCost) * qty;
      });
    });

    const targetDate = this.selectedDate();
    let spoilageLoss = 0;
    (this.salesService.spoilageLogs() || []).forEach((log: any) => {
      if (log.timestamp && this.toLocalDateStr(log.timestamp) === targetDate) {
        const prod = this.salesService.products().find(
          p => String(p.id) === String(log.productId) || p.name === log.productName
        );
        spoilageLoss += (Number(log.quantity) || 0) * this.getUnitNetCost(prod);
      }
    });

    const totalProfit = Math.round((salesProfit - spoilageLoss) * 100) / 100;
    return { totalProfit, salesProfit: Math.round(salesProfit * 100) / 100, spoilageLoss: Math.round(spoilageLoss * 100) / 100 };
  });

  public topSellingProducts = computed(() => {
    const itemsMap = new Map<string, { id: string, name: string, unitsSold: number, totalRevenue: number, stockQuantity: number }>();
    this.filteredTransactions().forEach(tx => {
      tx.items.forEach(item => {
        const pIdStr = String(item.product.id);
        if (!itemsMap.has(pIdStr)) {
          itemsMap.set(pIdStr, { id: pIdStr, name: item.product.name, unitsSold: 0, totalRevenue: 0, stockQuantity: item.product.stockQuantity || 0 });
        }
        const stats = itemsMap.get(pIdStr)!;
        const qty = item.isRefund ? -item.quantity : item.quantity;
        stats.unitsSold += qty;
        stats.totalRevenue += (item.product.price * qty);
      });
    });
    return Array.from(itemsMap.values()).sort((a, b) => b.unitsSold - a.unitsSold);
  });

  public selectedTxnDetails = computed(() => {
  const id = this.selectedTxnId();
  if (!id) return null;
  return (
    this.filteredTransactions().find(tx => tx.id === id) ||
    this.salesService.transactions().find(tx => tx.id === id) ||
    null
  );
});
  public selectedTxn = this.selectedTxnDetails;


  public weeklyPerformanceMetrics = computed(() => {
    const days: { dateStr: string, label: string, revenue: number, intensityPercentage: number }[] = [];
    const today = new Date();

    for (let i = 6; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      const dayLabel = d.toLocaleDateString('en-US', { weekday: 'short' });

      const dayRevenue = this.salesService.transactions()
        .filter(tx => new Date(tx.timestamp).toISOString().split('T')[0] === dateStr)
        .reduce((sum, tx) => sum + tx.grandTotal, 0);

      days.push({ dateStr, label: dayLabel, revenue: dayRevenue, intensityPercentage: 0 });
    }

    const maxRev = Math.max(...days.map(d => d.revenue));
    if (maxRev > 0) {
      days.forEach(d => { d.intensityPercentage = Math.round((d.revenue / maxRev) * 100); });
    }
    return days;
  });

  public hourlyHeatmapMetrics = computed(() => {
    const hours = Array.from({ length: 24 }, (_, i) => ({
      hour: i, hourLabel: `${i.toString().padStart(2, '0')}:00`, revenue: 0, ticketCount: 0, intensityPercentage: 0, averageTicketSize: 0
    }));

    this.filteredTransactions().forEach(tx => {
      const hour = new Date(tx.timestamp).getHours();
      hours[hour].revenue += tx.grandTotal;
      hours[hour].ticketCount += 1;
    });

    const maxRev = Math.max(...hours.map(h => h.revenue));
    hours.forEach(h => {
      if (maxRev > 0) h.intensityPercentage = Math.round((h.revenue / maxRev) * 100);
      h.averageTicketSize = h.ticketCount > 0 ? h.revenue / h.ticketCount : 0;
    });

    return hours;
  });

  public todayProfit = computed(() => this.zReportStats().totalProfit);

  public manualCashNet = computed(() => {
    const targetDate = this.selectedDate();
    let net = 0;

    (this.salesService.cashLogs() || []).forEach(log => {
      if (!log.timestamp || this.toLocalDateStr(log.timestamp) !== targetDate) return;

      const amt = Number(log.amount) || 0;
      if (log.type === 'IN') net += amt;
      if (log.type === 'OUT') net -= amt;
    });

    return Math.round(net * 100) / 100;
  });

  // Expected Cash in Drawer Today (Starts at €0.00 each new day)
  public liveCashInDrawer = computed(() => {
    const total = this.cashRevenue() + this.manualCashNet();
    return Math.round(total * 100) / 100;
  });

  public categoryBreakdown = computed(() => {
    const catMap = new Map<string, { name: string, revenue: number, profit: number }>();
    this.filteredTransactions().forEach(tx => {
      tx.items.forEach(item => {
        const catName = this.salesService.getCategoryName(item.product.categoryId);
        if (!catMap.has(catName)) {
          catMap.set(catName, { name: catName, revenue: 0, profit: 0 });
        }
        const entry = catMap.get(catName)!;
        const qty = item.isRefund ? -item.quantity : item.quantity;
        const grossRev = (Number(item.product.price) || 0) * qty;
        const divisor = this.getTaxDivisor(item.product);
        const netRev = grossRev / divisor;
        const cost = this.getUnitNetCost(item.product) * qty;

        entry.revenue += grossRev;
        entry.profit += (netRev - cost);
      });
    });
    return Array.from(catMap.values());
  });

  public staffPerformance = computed(() => {
    const staffMap = new Map<string, { name: string, tickets: number, revenue: number, avgTicket: number }>();
    this.filteredTransactions().forEach(tx => {
      const cashierName = tx.cashier || tx.cashierId || (tx as any).cashierName || 'Admin';
      if (!staffMap.has(cashierName)) {
        staffMap.set(cashierName, { name: cashierName, tickets: 0, revenue: 0, avgTicket: 0 });
      }
      const entry = staffMap.get(cashierName)!;
      entry.tickets += 1;
      entry.revenue += tx.grandTotal;
      entry.avgTicket = entry.revenue / entry.tickets;
    });
    return Array.from(staffMap.values());
  });

  public inventoryValuation = computed(() => {
    let totalWholesaleValue = 0;
    let totalRetailValue = 0;
    let totalNetRetailValue = 0;
    let countedSkuCount = 0;

    this.salesService.products().forEach(p => {
      // Match the exact physical items included in the Yearly Count PDF
      if (
        p.isActive === false ||
        p.excludeFromInventoryCount === true ||
        String(p.id).startsWith('MISC-')
      ) {
        return;
      }

      const stock = Number(p.stockQuantity) || 0;
      const wholesale = this.getUnitNetCost(p);
      const grossRetail = Number(p.price) || 0;
      const divisor = this.getTaxDivisor(p);
      const netRetail = grossRetail / divisor;

      countedSkuCount += 1;
      totalWholesaleValue += stock * wholesale;
      totalRetailValue += stock * grossRetail;
      totalNetRetailValue += stock * netRetail;
    });

    return {
      countedSkuCount,
      totalWholesaleValue: Math.round(totalWholesaleValue * 100) / 100,
      totalRetailValue: Math.round(totalRetailValue * 100) / 100,
      expectedProfit: Math.round((totalNetRetailValue - totalWholesaleValue) * 100) / 100
    };
  });

  // Exact Z-Report totals summed from each ticket's actual mixed-VAT calculation
  public zReportFinancials = computed(() => {
    let grossTotal = 0;
    let netTotal = 0;
    let vatTotal = 0;

    this.filteredTransactions().forEach(tx => {
      grossTotal += Number(tx.grandTotal) || 0;
      if (tx.subtotal !== undefined && tx.taxAmount !== undefined) {
        netTotal += Number(tx.subtotal) || 0;
        vatTotal += Number(tx.taxAmount) || 0;
      } else {
        // Fallback for older receipts without saved subtotal/taxAmount
        tx.items.forEach(item => {
          const qty = item.isRefund ? -item.quantity : item.quantity;
          const lineGross = (Number(item.product.price) || 0) * qty;
          const lineNet = lineGross / this.getTaxDivisor(item.product);
          netTotal += lineNet;
          vatTotal += (lineGross - lineNet);
        });
      }
    });

    return {
      grossTotal: Math.round(grossTotal * 100) / 100,
      netTotal: Math.round(netTotal * 100) / 100,
      vatTotal: Math.round(vatTotal * 100) / 100
    };
  });

  public filteredCashLogs = computed(() => {
    const targetDate = this.selectedDate();
    return [...(this.salesService.cashLogs() || [])]
      .filter(log => log.timestamp && this.toLocalDateStr(log.timestamp) === targetDate)
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  });

  // Track how many sold items had €0 costPrice so Estimated Profit isn't misleading
  public missingCostCount = computed(() => {
    const missingIds = new Set<string>();
    this.filteredTransactions().forEach(tx => {
      tx.items.forEach(item => {
        if (this.getUnitNetCost(item.product) <= 0) {
          missingIds.add(String(item.product.id));
        }
      });
    });
    return missingIds.size;
  });

  public securityAuditor = computed(() => {
    const sketchyTxns: TransactionRecord[] = [];
    let refundTotal = 0;

    this.filteredTransactions().forEach(tx => {
      const isRefundTx = tx.grandTotal < 0 || tx.items.some(i => i.isRefund);
      if (isRefundTx) {
        sketchyTxns.push(tx);
        refundTotal += Math.abs(tx.grandTotal);
      }
    });

    return {
      refundCount: sketchyTxns.length,
      refundTotal,
      sketchyTxns
    };
  });

  public trueProfitReport = computed(() => {
    const reportMap = new Map<string, { name: string, qtySold: number, qtyWasted: number, revenue: number, costOfSold: number, costOfWasted: number, trueProfit: number, isLoss: boolean }>();

    this.filteredTransactions().forEach(tx => {
      tx.items.forEach(item => {
        const name = item.product.name;
        if (!reportMap.has(name)) {
          reportMap.set(name, { name, qtySold: 0, qtyWasted: 0, revenue: 0, costOfSold: 0, costOfWasted: 0, trueProfit: 0, isLoss: false });
        }
        const entry = reportMap.get(name)!;
        const qty = item.isRefund ? -item.quantity : item.quantity;
        const grossRev = item.product.price * qty;
        const cost = (item.product.purchasePrice || 0) * qty;

        entry.qtySold += qty;
        entry.revenue += grossRev;
        entry.costOfSold += cost;
      });
    });

    const targetDate = this.selectedDate();
    const wasteLogs = this.salesService.spoilageLogs ? this.salesService.spoilageLogs() : [];
    wasteLogs.forEach((log: any) => {
      if (log.timestamp && this.toLocalDateStr(log.timestamp) === targetDate) {
        const name = log.productName || 'Unknown';
        if (!reportMap.has(name)) {
          reportMap.set(name, { name, qtySold: 0, qtyWasted: 0, revenue: 0, costOfSold: 0, costOfWasted: 0, trueProfit: 0, isLoss: false });
        }
        const entry = reportMap.get(name)!;
        entry.qtyWasted += log.quantity;

        const prod = this.salesService.products().find(p => p.name === name);
        const wholesaleCost = prod?.purchasePrice || 0;
        entry.costOfWasted += (log.quantity * wholesaleCost);
      }
    });

    let results = Array.from(reportMap.values()).map(entry => {
      const prod = this.salesService.products().find(p => p.name === entry.name);
      const divisor = prod ? this.getTaxDivisor(prod) : 1.24;
      const netRevenue = entry.revenue / divisor;
      const totalCost = entry.costOfSold + entry.costOfWasted;
      const trueProfit = netRevenue - totalCost;
      return {
        ...entry,
        trueProfit,
        isLoss: trueProfit < 0
      };
    });

    if (this.showOnlySpoiled()) {
      results = results.filter(r => r.qtyWasted > 0);
    }

    return results;
  });

  // --- ACTIONS ---
  public selectTxn(id: string) {
    this.selectedTxnId.set(id);
  }

  public printZReport() {
    window.print();
  }

  public getHeatmapBg(intensityPercentage: number): string {
    if (intensityPercentage === 0) return 'var(--border-line, #f1f5f9)';
    if (intensityPercentage <= 25) return '#93c5fd';
    if (intensityPercentage <= 50) return '#3b82f6';
    if (intensityPercentage <= 75) return '#2563eb';
    return '#1d4ed8';
  }

  public addManualCash() {
    this.salesService.activeModal.set({
      type: 'prompt', 
      title: '💵 Add Cash (Step 1 of 2)', 
      message: 'Enter amount of cash added to drawer (€):', 
      value: '',
      onConfirm: (amountVal) => {
        const amt = parseFloat(amountVal);
        if (!isNaN(amt) && amt > 0) {
          setTimeout(() => {
            this.salesService.activeModal.set({
              type: 'prompt',
              title: '📝 Reason for Cash In (Step 2 of 2)',
              message: `Enter reason / excuse for adding €${amt.toFixed(2)}:`,
              value: 'Manual Top-up',
              onConfirm: (reasonVal) => {
                const log = { 
                  id: 'CASH-' + Date.now(), 
                  type: 'IN', 
                  amount: amt, 
                  reason: reasonVal?.trim() || 'Manual Top-up', 
                  timestamp: new Date().toISOString() 
                };
                
                this.salesService.cashLogs.update(logs => [...logs, log]);
                if (this.salesService.db) {
                  setDoc(doc(this.salesService.db, 'cashLogs', log.id), log);
                }
                this.salesService.closeModal();
              }
            });
          }, 100);
        } else {
          this.salesService.closeModal();
        }
      }
    });
  }

  public removeManualCash() {
    this.salesService.activeModal.set({
      type: 'prompt', 
      title: '📤 Cash Payout (Step 1 of 2)', 
      message: 'Enter payout amount removed from drawer (€):', 
      value: '',
      onConfirm: (amountVal) => {
        const amt = parseFloat(amountVal);
        if (!isNaN(amt) && amt > 0) {
          setTimeout(() => {
            this.salesService.activeModal.set({
              type: 'prompt',
              title: '📝 Reason for Payout (Step 2 of 2)',
              message: `Enter reason / excuse for removing €${amt.toFixed(2)}:`,
              value: 'Supplier Payout',
              onConfirm: (reasonVal) => {
                const log = { 
                  id: 'CASH-' + Date.now(), 
                  type: 'OUT', 
                  amount: amt, 
                  reason: reasonVal?.trim() || 'Supplier Payout', 
                  timestamp: new Date().toISOString() 
                };
                
                this.salesService.cashLogs.update(logs => [...logs, log]);
                if (this.salesService.db) {
                  setDoc(doc(this.salesService.db, 'cashLogs', log.id), log);
                }
                this.salesService.closeModal();
              }
            });
          }, 100);
        } else {
          this.salesService.closeModal();
        }
      }
    });
  }

  public onCloseShiftSubmit(event: Event) {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const amountInput = form.querySelector('#drawerAmount') as HTMLInputElement;
    
    const targetFloat = parseFloat(amountInput?.value || '0');
    const currentCash = this.liveCashInDrawer();

    const difference = Math.round((targetFloat - currentCash) * 100) / 100;

    if (difference !== 0) {
      const resetLog = {
        id: 'CASH-' + Date.now(),
        type: difference > 0 ? 'IN' : 'OUT',
        amount: Math.abs(difference),
        reason: '🔒 Shift Close & Cash Reset',
        timestamp: new Date().toISOString()
      };

      this.salesService.cashLogs.update(logs => [...logs, resetLog]);

      if (this.salesService.db) {
        setDoc(doc(this.salesService.db, 'cashLogs', resetLog.id), resetLog);
      }
    }

    this.isShiftModalOpen.set(false);
    
    this.salesService.activeModal.set({
      type: 'success', 
      title: '🔒 Shift Closed', 
      message: `Shift closed!\n\nDrawer reset from €${currentCash.toFixed(2)} to €${targetFloat.toFixed(2)}.`, 
      value: '',
      onConfirm: () => this.salesService.closeModal()
    });
  }

  public resetDrawerToZero() {
    const currentCash = this.liveCashInDrawer();
    if (currentCash !== 0) {
      const resetLog = {
        id: 'CASH-' + Date.now(),
        type: currentCash > 0 ? 'OUT' : 'IN',
        amount: Math.abs(currentCash),
        reason: '🔒 Shift Close & Cash Reset',
        timestamp: new Date().toISOString()
      };

      this.salesService.cashLogs.update(logs => [...logs, resetLog]);

      if (this.salesService.db) {
        setDoc(doc(this.salesService.db, 'cashLogs', resetLog.id), resetLog);
      }
    }

    this.isShiftModalOpen.set(false);
    
    this.salesService.activeModal.set({
      type: 'success', 
      title: '🔒 Shift Closed', 
      message: `Shift closed!\n\nDrawer reset from €${currentCash.toFixed(2)} to €0.00.`, 
      value: '',
      onConfirm: () => this.salesService.closeModal()
    });
  }

  public clearAllLedgerData() {
    this.salesService.activeModal.set({
      type: 'warning', title: '⚠️ Clear Sales Ledger', message: 'Are you sure you want to permanently erase all sales history?', value: '',
      onConfirm: () => {
        this.salesService.clearLedger();
        this.selectedTxnId.set(null);
        this.salesService.closeModal();
      }
    });
  }

  // --- UPDATE PAYMENT METHOD (Cash / Card / Debit - Μπλοκάκι) ---
  public async changeTransactionPayment(
    tx: TransactionRecord,
    newMethod: 'Cash' | 'Card' | 'Debit'
  ): Promise<void> {
    if (!tx || tx.paymentMethod === newMethod) return;

    const updatedTx: TransactionRecord = {
      ...tx,
      paymentMethod: newMethod
    };

    // 1. Update SalesService signal & localStorage immediately (0 Firestore reads)
    const updatedList = this.salesService.transactions().map((item) =>
      item.id === tx.id ? updatedTx : item
    );
    this.salesService.transactions.set(updatedList);

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('maranth_transactions', JSON.stringify(updatedList));
    }

    // 2. Persist change to Firestore (1 write, 0 reads)
    if (this.salesService.db) {
      try {
        await setDoc(
          doc(this.salesService.db, 'transactions', tx.id),
          { paymentMethod: newMethod },
          { merge: true }
        );
      } catch (err) {
        console.warn('[ReportsComponent] Failed to sync paymentMethod to Firestore:', err);
      }
    }
  }
  
}