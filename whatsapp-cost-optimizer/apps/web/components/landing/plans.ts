/**
 * Public plan table. Mirrors the plans seeded by the API (packages/services/src/seed.ts, PLANS):
 * change both together. `fee: null` = price on request. No plan has a message limit: the WCO team
 * recommends the plan for each operation. Every account starts with a free month.
 */
export const TRIAL_DAYS = 30;

export const PLANS: Array<{ code: string; name: string; fee: number | null; blurb: string }> = [
  { code: "STARTER", name: "Empresa pequena", fee: 199, blurb: "Para a operação que fala com clientes todos os dias." },
  { code: "PRO", name: "Empresa média", fee: 399, blurb: "Para volume maior e mais de um sistema enviando." },
  { code: "ENTERPRISE", name: "Empresa grande", fee: null, blurb: "Para grandes operações, com condições sob medida." },
];
