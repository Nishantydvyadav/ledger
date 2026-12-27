import type { BaseRule } from "./base.js";
import {
  BenfordFirstTwoRule,
  FuzzyDuplicateRule,
  GapDetectionRule,
  RelativeSizeFactorRule,
  StratificationAgingRule,
} from "./ideaRules.js";
import { PeriodEndCutoffRule, RareAccountPairRule } from "./jeRules.js";
import {
  BenfordLawRule,
  DuplicateInvoiceRule,
  HighValueRoundNumberRule,
  SplitTransactionRule,
  WeekendOffHoursRule,
} from "./rules.js";

export function getDefaultRules(): BaseRule[] {
  return [
    new DuplicateInvoiceRule(),
    new BenfordLawRule(),
    new BenfordFirstTwoRule(),
    new WeekendOffHoursRule(),
    new SplitTransactionRule(),
    new HighValueRoundNumberRule(),
    new GapDetectionRule(),
    new FuzzyDuplicateRule(),
    new StratificationAgingRule(),
    new RelativeSizeFactorRule(),
    new RareAccountPairRule(),
    new PeriodEndCutoffRule(),
  ];
}
