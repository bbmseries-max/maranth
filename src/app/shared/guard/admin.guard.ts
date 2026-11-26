import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';
import { SalesService } from '../services/sales';

export const adminGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  const salesService = inject(SalesService);
  const router = inject(Router);

  if (auth.isAdmin() || salesService.currentRole() === 'admin') {
    return true;
  }

  if (auth.isAuthenticated() || salesService.currentCashier()) {
    salesService.activeModal.set({
      type: 'warning',
      title: '⛔ Access Denied',
      message: 'You need Store Admin privileges to access the back-office.',
      value: '',
      onConfirm: () => salesService.activeModal.set(null),
    });
    return router.createUrlTree(['/pos']);
  }

  return router.createUrlTree(['/login']);
};