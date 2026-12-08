import type { sheets_v4 } from "googleapis";
import { columnLetter, findDayColumnOffset, findHeaderColumn } from "./dayBlockLayout";

// Coluna "TOTAL DA SEMANA" (O) nas abas de mês que têm a coluna "Semana": na linha de cada
// "SEMANA N" aparece a soma da coluna Valor até a semana seguinte, visível com a semana
// fechada. É uma fórmula só, no cabeçalho (linha 2), então acompanha linhas inseridas ou
// apagadas. O app só grava com a coluna O inteira vazia; não mexe em linhas nem em grupos.
const WEEK_TOTAL_COLUMN = 14; // O
const TITLE = "TOTAL DA SEMANA";
const RETRY_MS = 10 * 60 * 1000;
const lastAttempt = new Map<string, number>();

export function weekTotalFormula(semana: string, dia: string, valor: string): string {
  const col = `${semana}:${semana}`;
  const val = `${valor}:${valor}`;
  return (
    `=VSTACK("${TITLE}";LET(fim;MATCH("TOTAL DO M*";${dia}:${dia};0)-1;` +
    `MAP(INDEX(${col};3):INDEX(${col};fim);LAMBDA(celula;` +
    `IF(LEFT(celula;6)<>"SEMANA";"";LET(ini;ROW(celula);` +
    `prox;IFNA(MATCH("SEMANA*";INDEX(${col};ini+1):INDEX(${col};fim);0);fim-ini+1);` +
    `SUM(INDEX(${val};ini):INDEX(${val};ini+prox-1))))))))`
  );
}

export async function ensureWeekTotalColumn(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  headerByTab: Map<string, unknown[]>
): Promise<void> {
  const wanted = [...headerByTab].filter(
    ([, header]) =>
      findHeaderColumn(header, "semana") !== null &&
      findHeaderColumn(header, "valor") !== null &&
      findHeaderColumn(header, TITLE) === null &&
      String(header[WEEK_TOTAL_COLUMN] ?? "").trim() === ""
  );
  if (wanted.length === 0) return;
  const last = lastAttempt.get(spreadsheetId);
  if (last && Date.now() - last < RETRY_MS) return;
  lastAttempt.set(spreadsheetId, Date.now());

  const letter = columnLetter(WEEK_TOTAL_COLUMN);
  const current = await sheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges: wanted.map(([tab]) => `'${tab}'!${letter}3:${letter}`),
    valueRenderOption: "FORMULA",
  });
  const free = wanted.filter((_, i) =>
    (current.data.valueRanges?.[i]?.values ?? []).every((row) => String(row?.[0] ?? "").trim() === "")
  );
  if (free.length === 0) return;

  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties(sheetId,title)" });
  const column = { startColumnIndex: WEEK_TOTAL_COLUMN, endColumnIndex: WEEK_TOTAL_COLUMN + 1 };
  const requests: sheets_v4.Schema$Request[] = [];
  for (const [tab] of free) {
    const sheetId = meta.data.sheets?.find((s) => s.properties?.title === tab)?.properties?.sheetId;
    if (sheetId == null) continue;
    requests.push(
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, ...column },
          cell: {
            userEnteredFormat: {
              numberFormat: { type: "CURRENCY", pattern: '"R$" #,##0.00' },
              textFormat: { bold: true },
            },
          },
          fields: "userEnteredFormat.numberFormat,userEnteredFormat.textFormat.bold",
        },
      },
      {
        updateDimensionProperties: {
          range: { sheetId, dimension: "COLUMNS", startIndex: WEEK_TOTAL_COLUMN, endIndex: WEEK_TOTAL_COLUMN + 1 },
          properties: { pixelSize: 150 },
          fields: "pixelSize",
        },
      }
    );
  }
  if (requests.length > 0) await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: free.map(([tab, header]) => ({
        range: `'${tab}'!${letter}2`,
        values: [
          [
            weekTotalFormula(
              columnLetter(findHeaderColumn(header, "semana")!),
              columnLetter(findDayColumnOffset(header)),
              columnLetter(findHeaderColumn(header, "valor")!)
            ),
          ],
        ],
      })),
    },
  });
}
