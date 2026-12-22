import type { YearEndQuestion } from "@shared/year-end";

type Field = YearEndQuestion["field"];
const ALLOWANCE_FIELDS: Field[] = ["forceMajeureAssetIds", "recaptureIfbCents", "recaptureGfbCents"];
const COMPARISON_FIELDS: Field[] = ["basisRate", "directSubcontractorCents", "previousTurnoverCents", "taxAdviceCents"];

/** id of the card on the page „Jahresabschluss“ that asks for an answer */
export const cardOf = (field: Field) => (ALLOWANCE_FIELDS.includes(field) ? "allowances" : COMPARISON_FIELDS.includes(field) ? "comparison" : "answers");
