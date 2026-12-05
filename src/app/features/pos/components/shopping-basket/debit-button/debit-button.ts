import { Component, inject, signal, ViewChild, ElementRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SalesService } from '@shared/services/sales';
import { CreditTabService } from '@shared/services/credit-tab.service';

@Component({
  selector: 'app-debit-button',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    <!-- Debt Checkout Button -->
    <button type="button"
            (click)="openModal()"
            [disabled]="salesService.basket().length === 0"
            class="w-full h-full py-2.5 px-1 rounded-xl font-bold text-xs text-white bg-amber-500 hover:bg-amber-600 active:scale-95 transition-all shadow-sm disabled:opacity-40 disabled:cursor-not-allowed flex flex-col items-center justify-center gap-1">
      <span class="text-base leading-none">🏦</span>
      <span>Debt</span>
    </button>

    <!-- Self-Contained Debit Modal -->
    @if (isOpen()) {
      <div class="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[99999] flex items-center justify-center p-4"
           (click)="closeModal()">
        <div class="bg-panel rounded-2xl shadow-2xl w-full max-w-md overflow-hidden flex flex-col border border-line"
             (click)="$event.stopPropagation()">

          <div class="p-4 font-bold text-lg border-b border-amber-200 bg-amber-50 text-amber-900 flex items-center justify-between">
            <span>📒 Μπλοκάκι (Credit Tab)</span>
            <button type="button" (click)="closeModal()" class="text-amber-700 hover:text-amber-950 font-black text-xl leading-none">×</button>
          </div>

          <div class="p-5 bg-panel space-y-4">
            <div class="flex items-center justify-between px-3 py-2 rounded-xl bg-base border border-line">
              <span class="text-xs font-bold text-muted uppercase">Σύνολο Χρέωσης</span>
              <span class="text-xl font-black text-blue-600 font-mono">
                €{{ salesService.grandTotal().toFixed(2) }}
              </span>
            </div>

            <!-- 1-Tap Chips for Existing Open Customers (Merge) -->
            @if (creditTabService.groupedOpenCreditTabs().length > 0) {
              <div class="space-y-1.5">
                <span class="text-[11px] font-bold text-muted uppercase tracking-wider">
                  Υπάρχοντες Πελάτες (Πάτημα για προσθήκη):
                </span>
                <div class="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                  @for (group of creditTabService.groupedOpenCreditTabs(); track group.customerName) {
                    <button type="button"
                            (click)="selectExistingCustomer(group.customerName)"
                            class="px-2.5 py-1 rounded-lg text-xs font-bold border transition-all"
                            [ngClass]="customerName().trim().toLowerCase() === group.customerName.toLowerCase()
                              ? 'bg-amber-500 text-white border-amber-600'
                              : 'bg-amber-500/10 text-primary border-amber-500/30 hover:bg-amber-500/20'">
                      {{ group.customerName }} (€{{ group.grandTotal.toFixed(2) }})
                    </button>
                  }
                </div>
              </div>
            }

            <!-- Customer Name Input -->
            <div class="space-y-1.5">
              <label class="text-xs font-bold text-primary">Όνομα Πελάτη:</label>
              <input #nameInput
                     type="text"
                     [ngModel]="customerName()"
                     (ngModelChange)="customerName.set($event)"
                     (keydown.enter)="confirm($event)"
                     (keydown.escape)="closeModal()"
                     placeholder="Πληκτρολογήστε όνομα πελάτη..."
                     class="w-full px-4 py-3 border-2 border-amber-400 rounded-xl text-base font-bold focus:outline-none focus:ring-2 focus:ring-amber-500 text-primary bg-base"
                     autocomplete="off" />
            </div>
          </div>

          <div class="p-4 border-t border-line bg-base flex justify-end gap-3">
            <button type="button"
                    (click)="closeModal()"
                    [disabled]="isSubmitting()"
                    class="px-5 py-2.5 font-bold rounded-xl text-muted hover:bg-slate-200 active:scale-95 transition-all">
              Cancel
            </button>
            <button type="button"
                    (click)="confirm()"
                    [disabled]="isSubmitting()"
                    class="px-5 py-2.5 font-bold rounded-xl bg-amber-500 text-white shadow-md hover:bg-amber-600 active:scale-95 transition-all disabled:opacity-50">
              {{ isSubmitting() ? 'Αποθήκευση...' : 'Confirm' }}
            </button>
          </div>

        </div>
      </div>
    }
  `
})
export class DebitButtonComponent {
  public salesService = inject(SalesService);
  public creditTabService = inject(CreditTabService);

  @ViewChild('nameInput') private nameInput?: ElementRef<HTMLInputElement>;

  public isOpen = signal<boolean>(false);
  public isSubmitting = signal<boolean>(false);
  public customerName = signal<string>('');

  public openModal(): void {
    if (this.salesService.basket().length === 0) return;
    this.customerName.set('');
    this.isSubmitting.set(false);
    this.isOpen.set(true);
    setTimeout(() => this.nameInput?.nativeElement?.focus(), 40);
  }

  public closeModal(): void {
    this.isOpen.set(false);
    this.isSubmitting.set(false);
    this.salesService.triggerSearchFocus();
  }

  public selectExistingCustomer(name: string): void {
    this.customerName.set(name);
    setTimeout(() => this.nameInput?.nativeElement?.focus(), 20);
  }

  public async confirm(event?: Event): Promise<void> {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    if (this.isSubmitting()) return;

    this.isSubmitting.set(true);
    try {
      const created = await this.creditTabService.createFromCurrentBasket(this.customerName());
      this.isOpen.set(false);
      this.customerName.set('');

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

        setTimeout(() => {
          if (this.salesService.activeModal()?.title?.includes('Μπλοκάκι')) {
            this.salesService.closeModal();
            this.salesService.triggerSearchFocus();
          }
        }, 1500);
      }
    } finally {
      this.isSubmitting.set(false);
      this.salesService.triggerSearchFocus();
    }
  }
}