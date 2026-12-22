import { E1_GATES } from "@shared/e1";
import type { YearEndQuestion } from "@shared/year-end";

type Field = YearEndQuestion["field"];
const ALLOWANCE_FIELDS: Field[] = ["forceMajeureAssetIds", "recaptureIfbCents", "recaptureGfbCents"];
const COMPARISON_FIELDS: Field[] = ["basisRate", "directSubcontractorCents", "previousTurnoverCents", "taxAdviceCents"];
const E1_FIELDS: Field[] = ["employers", ...E1_GATES.map((g) => g.field)];

/** id of the card on the page „Jahresabschluss“ that asks for an answer */
export const cardOf = (field: Field) =>
  ALLOWANCE_FIELDS.includes(field) ? "allowances" : COMPARISON_FIELDS.includes(field) ? "comparison" : E1_FIELDS.includes(field) ? "e1" : "answers";
