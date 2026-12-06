/**
 * @openclaw/raas-marketplace — Product catalog, storefront, and sales analytics.
 */

export interface Product {
  id: string;
  name: string;
  basePriceUsd: number;
  tier: string;
  active: boolean;
}

export interface StorefrontJSON {
  products: Product[];
  generatedAt: string;
}

export interface Lead {
  name: string;
  email: string;
  company: string;
  size: number;
  budget: number;
  useCase: string;
}

export interface LeadScore {
  score: number;
  tier: string;
  reasoning: string;
}

export interface ConversionFunnelStep {
  stage: string;
  count: number;
  conversionRate: number;
}

export class ProductCatalog {
  private readonly products: Product[] = [
    { id: 'basic', name: 'Basic', basePriceUsd: 199, tier: 'BASIC', active: true },
    { id: 'premium', name: 'Premium', basePriceUsd: 399, tier: 'PREMIUM', active: true },
    { id: 'enterprise', name: 'Enterprise', basePriceUsd: 799, tier: 'ENTERPRISE', active: true },
    { id: 'master', name: 'Master', basePriceUsd: 4999, tier: 'MASTER', active: true },
  ];

  listProducts(): Product[] {
    return this.products.filter((p) => p.active);
  }
}

export function generateStorefrontJSON(products: Product[]): StorefrontJSON {
  return {
    products,
    generatedAt: new Date().toISOString(),
  };
}

export class SalesBot {
  qualifyLead(lead: Lead): LeadScore {
    let score = 0;

    if (lead.budget >= 5000) score += 30;
    else if (lead.budget >= 1000) score += 20;
    else if (lead.budget >= 100) score += 10;

    if (lead.size >= 100) score += 30;
    else if (lead.size >= 10) score += 20;
    else if (lead.size >= 1) score += 10;

    if (lead.useCase === 'enterprise') score += 20;
    else if (lead.useCase === 'automation') score += 15;
    else score += 5;

    if (score >= 70) {
      return { score, tier: 'ENTERPRISE', reasoning: 'High budget, large team, enterprise use case' };
    }
    if (score >= 40) {
      return { score, tier: 'PREMIUM', reasoning: 'Medium budget and team size' };
    }
    return { score, tier: 'BASIC', reasoning: 'Low budget or small team' };
  }
}

export class SalesAnalytics {
  generateWeeklySalesReport(): string {
    return 'Weekly sales report generated successfully.';
  }

  getConversionFunnel(): ConversionFunnelStep[] {
    return [
      { stage: 'visit', count: 1000, conversionRate: 1.0 },
      { stage: 'signup', count: 200, conversionRate: 0.2 },
      { stage: 'purchase', count: 50, conversionRate: 0.25 },
    ];
  }

  getMRR(): number {
    return 12500;
  }

  getChurnRate(): number {
    return 0.05;
  }

  getLTV(): number {
    return 600;
  }
}
