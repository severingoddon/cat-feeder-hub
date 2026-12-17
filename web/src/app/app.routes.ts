import { Routes } from '@angular/router';
import { MenuPage } from './pages/menu.page';
import { AnalysisPage } from './pages/analysis.page';
import { CostsPage } from './pages/costs.page';
import { LitterPage } from './pages/litter.page';
import { OrdersPage } from './pages/orders.page';
import { PlanPage } from './pages/plan.page';

export const routes: Routes = [
  { path: '', component: MenuPage, title: 'Schnauz Manager' },
  { path: 'plan', component: PlanPage, title: 'Futterplan · Schnauz Manager' },
  { path: 'analyse', component: AnalysisPage, title: 'Schnauz-Analyse · Schnauz Manager' },
  { path: 'kosten', component: CostsPage, title: 'Futterkosten · Schnauz Manager' },
  { path: 'bestellungen', component: OrdersPage, title: 'Futterbestellungen · Schnauz Manager' },
  { path: 'gaggomat', component: LitterPage, title: 'Gaggomat · Schnauz Manager' },
  { path: '**', redirectTo: '' },
];
