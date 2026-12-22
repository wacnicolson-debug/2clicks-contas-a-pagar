// Planilhas de Orçamento ("AAAA - Orçamento"): arquivos montados à mão fora
// do app (cópia viva das abas de mês via IMPORTRANGE + linhas de PROVISÃO
// digitadas). Não ficam no banco de dados — aqui só os links que aparecem na
// tela principal, por empresa.
const BUDGET_SHEETS: Record<string, { year: number; spreadsheetId: string }[]> = {
  // GLM CONFECÇÕES
  cmtq7kfc70000c4tln0eq9sp1: [{ year: 2027, spreadsheetId: "1XeRqfNU1MlQEUl_pOsnl4mSPdX0J13ubMQr9nqsuITM" }],
};

export function budgetSheetsOf(companyId: string) {
  return BUDGET_SHEETS[companyId] ?? [];
}
