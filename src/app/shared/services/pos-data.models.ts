export interface Product {
  id: string;
  name: string;
  price: number;
  stockQuantity: number;
  categoryId?: string;
  isActive?: boolean;
  expire?: string;    
  barcode?: string;
  altBarcodes?: string[];
  sku?: string;
  purchasePrice?: number;
  taxRate?: number;
  costPrice?: number;
  afterTaxRate?: number;
  status?: string;
  statusDate?: string;
  supplierId?: string;
  minStockWarning?: number;
  notes?: string;
  isWeighted?: boolean;
  imageUrl?: string;
  isFirstOfCategory?: boolean;
  displayCategoryName?: string;
  isPinned?: boolean;
  excludeFromInventoryCount?: boolean;
}

export interface Category {
  id: string;
  name: string;
  isActive?: boolean;
}

export interface Supplier {
  id: string;
  name: string;
  contact?: string;
  phone?: string;
  notes?: string;
  isActive?: boolean;
}

export interface BasketItem {
  product: Product;
  quantity: number;
  isRefund?: boolean;
}

export interface TransactionRecord {
  id: string;
  timestamp: string;
  items: BasketItem[];
  subtotal: number;
  taxAmount: number;
  grandTotal: number;
  paymentMethod: 'Cash' | 'Card' | 'Debit';
  cashierId?: string;
  cashier?: string;
}

export interface POSModal {
  type: 'warning' | 'success' | 'prompt' | 'confirm';
  title: string;
  message: string;
  value: string;
  inputType?: 'text' | 'number' | 'date';
  onConfirm: (val: string) => void;
}

export interface CreditTab {
  id: string;
  customerName: string;
  items: BasketItem[];
  subtotal: number;
  taxAmount: number;
  grandTotal: number;
  status: 'OPEN' | 'PAID';
  createdAt: string;
  createdBy: string;
  paidAt?: string;
  settledMethod?: 'Cash' | 'Card';
  settledTransactionId?: string;
}