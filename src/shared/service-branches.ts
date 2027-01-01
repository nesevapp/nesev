/**
 * Branchenkennzahlen (first three digits of the ÖNACE 2025) of the services to which the 20 % rate of the
 * Kleinunternehmerpauschalierung applies: § 1 Dienstleistungsbetriebe-Verordnung, BGBl II 615/2020 as amended by
 * BGBl II 300/2025, for assessments from 2025; 661 and 662 only from 2026 (§ 4 Abs 2).
 */
const SERVICE_BRANCHES = new Set(
  (
    "691 692 701 702 862 869 711 712 721 731 732 722 742 743 750 749 741 901 902 903 931 932 682 683 774 621 622 629 631 639 " +
    "799 461 781 782 811 812 821 829 961 962 963 964 969 855 856 881 889 332 024 091 099"
  ).split(" "),
);

export function isServiceBranch(code: string, year: number): boolean {
  return SERVICE_BRANCHES.has(code) || (year >= 2026 && (code === "661" || code === "662"));
}
