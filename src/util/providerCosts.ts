import { isSafeCost } from './numeric';

interface CostFields {
  cached?: boolean;
  cost?: number;
  incurredCost?: number;
  error?: string;
  metadata?: Record<string, unknown>;
}

/** Track a known subtotal without presenting a partly priced sequence or retry as complete. */
export class ProviderCosts {
  private known?: number;
  private incurred?: number;
  private complete = true;
  private incurredComplete = true;

  add({ cost, incurredCost, cached, error, metadata }: CostFields) {
    // An error may have no charge. A successful unpriced call is never assumed free.
    const partial = metadata?.costIncomplete === true;
    const amount = partial ? metadata?.knownCost : cost;
    if (isSafeCost(amount)) {
      this.known = (this.known ?? 0) + amount;
    }
    if (partial || (!error && !isSafeCost(cost))) {
      this.complete = false;
    }

    const charge = incurredCost ?? (cached ? 0 : partial ? undefined : cost);
    if (isSafeCost(charge)) {
      this.incurred = (this.incurred ?? 0) + charge;
    } else if (partial || !error) {
      this.incurredComplete = false;
    }
  }

  apply<T extends CostFields>(response: T): T & CostFields {
    const result = { ...response };
    delete result.cost;
    delete result.incurredCost;
    if (this.complete && isSafeCost(this.known)) {
      result.cost = this.known;
    } else if (this.known !== undefined || (!this.complete && result.error)) {
      // Even an entirely unpriced failed attempt must invalidate a later retry total.
      result.metadata = {
        ...result.metadata,
        costIncomplete: true,
        knownCost: isSafeCost(this.known) ? this.known : undefined,
      };
    }
    if (this.incurredComplete && isSafeCost(this.incurred)) {
      result.incurredCost = this.incurred;
    }
    return result;
  }
}
