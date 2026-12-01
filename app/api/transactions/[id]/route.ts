import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db/prisma";
import {
  clearTransactionFromSheet,
  refMatchesDestination,
  sheetDestinationKey,
  syncTransactionToSheet,
  updateTransactionRowInPlace,
} from "@/lib/sheets/syncTransaction";
import { normalizeText } from "@/lib/utils/normalizeText";
import { deleteTransactionEverywhere } from "@/lib/transactions/deleteTransaction";
import { findIdenticalTransaction } from "@/lib/transactions/findIdentical";
import { capturePurchaseForTransaction, syncPurchaseSupplier } from "@/lib/stock/purchases";
import { resolveSupplier } from "@/lib/suppliers/resolveSupplier";

type PatchBody = {
  supplierName?: string; // corrige o beneficiário (o lançamento passa pro fornecedor desse nome)
  categoryName?: string;
  amount?: number;
  dueDate?: string; // AAAA-MM-DD
  noteNumber?: string | null;
  description?: string | null; // observação — vai pra coluna "Observações" da planilha
  paymentStatus?: "PAGO" | "A_PAGAR"; // fornecedor
  paid?: boolean; // cliente
};

// Corrige um lançamento já lançado (ex: categoria errada) sem precisar
// excluir e reenviar o documento inteiro — tira da planilha, atualiza no
// banco e recoloca no lugar certo (pode até mudar de aba/status se o que
// mudou for o vencimento ou o "pago"). Ao contrário do DELETE, não reseta
// o perfil aprendido do fornecedor — é só uma correção pontual.
export async function PATCH(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  }

  const { id } = await ctx.params;
  const body = (await request.json()) as PatchBody;

  const transaction = await prisma.transaction.findFirst({
    where: { id, companyId: session.companyId },
    include: { supplier: { select: { name: true, taxId: true } } },
  });
  if (!transaction) {
    return NextResponse.json({ error: "Lançamento não encontrado." }, { status: 404 });
  }

  let categoryId = transaction.categoryId;
  if (typeof body.categoryName === "string") {
    const trimmed = body.categoryName.trim();
    if (trimmed) {
      const name = trimmed.toUpperCase();
      const normalizedName = normalizeText(name);
      const category = await prisma.category.upsert({
        where: { companyId_normalizedName: { companyId: session.companyId, normalizedName } },
        update: {},
        create: { companyId: session.companyId, name, normalizedName },
      });
      categoryId = category.id;
    } else {
      categoryId = null;
    }
  }

  // Regra da casa: despesa não fica sem categoria de custo (vale também pra lançamento antigo sem ela).
  if (transaction.kind === "PAYABLE" && !categoryId) {
    return NextResponse.json(
      { error: "Informe a categoria de custo — não dá pra salvar sem ela." },
      { status: 400 }
    );
  }

  // Beneficiário corrigido: acha o fornecedor com esse nome (ou cria). Só este lançamento muda de fornecedor.
  let supplierId = transaction.supplierId;
  let supplierName = transaction.supplier.name;
  let supplierTaxId = transaction.supplier.taxId;
  const newName = typeof body.supplierName === "string" ? body.supplierName.trim() : "";
  if (newName && normalizeText(newName) !== normalizeText(transaction.supplier.name)) {
    const resolved = await resolveSupplier({ companyId: session.companyId, nameRaw: newName, taxId: null });
    supplierId = resolved.id;
    supplierName = resolved.name;
    supplierTaxId = resolved.taxId;
  }
  const supplierChanged = supplierId !== transaction.supplierId;

  const amount =
    typeof body.amount === "number" && body.amount > 0 ? body.amount : Number(transaction.amount);
  const dueDate = body.dueDate ? new Date(body.dueDate) : transaction.dueDate;

  // Regra da casa: no mesmo dia, mesmo fornecedor e mesmo valor só um lançamento.
  const identical = await findIdenticalTransaction({
    companyId: transaction.companyId,
    kind: transaction.kind,
    dueDate,
    amount,
    supplierId,
    supplierName,
    supplierTaxId,
    excludeId: transaction.id,
    description: body.description !== undefined ? body.description?.trim() || null : transaction.description,
  });
  if (identical) {
    return NextResponse.json(
      {
        error:
          "Já existe outro lançamento igual (mesmo fornecedor, vencimento e valor). Não pode ter dois iguais no mesmo dia.",
      },
      { status: 409 }
    );
  }

  const noteNumber =
    body.noteNumber !== undefined ? body.noteNumber?.trim() || null : transaction.noteNumber;
  const description =
    body.description !== undefined ? body.description?.trim() || null : transaction.description;

  let paymentStatus = transaction.paymentStatus;
  let paid = transaction.paid;
  if (transaction.kind === "PAYABLE" && body.paymentStatus) {
    paymentStatus = body.paymentStatus;
    paid = body.paymentStatus === "PAGO";
  } else if (transaction.kind === "RECEIVABLE" && typeof body.paid === "boolean") {
    paid = body.paid;
  }

  // Corrigir categoria, valor, nº da nota ou observação altera a linha que já
  // existe, no mesmo lugar. Só muda de lugar (tira da atual e coloca de novo)
  // se o vencimento ou o "pago" mudarem o destino — ou se o lançamento tem
  // também uma linha extra de custo em outro mês (nota de prazo longo).
  const newDestination = sheetDestinationKey({
    kind: transaction.kind,
    dueDate,
    noteDate: transaction.noteDate,
    paid,
  });
  const sameDestination =
    sheetDestinationKey({
      kind: transaction.kind,
      dueDate: transaction.dueDate,
      noteDate: transaction.noteDate,
      paid: transaction.paid,
    }) === newDestination;
  // Também precisa estar, de fato, na aba certa (ex: "a pagar" que ficou no
  // histórico de pagos) — senão corrigir no lugar manteria o erro.
  const inPlace =
    sameDestination &&
    !transaction.costLogCellRef &&
    refMatchesDestination(transaction.sheetCellRef, newDestination);
  const previousAmount = Number(transaction.amount);

  // Só o que a linha antiga ocupa na planilha importa aqui: se for mudar de
  // lugar, tira da posição atual (o clear confere o conteúdo com os dados
  // antigos). Editar NUNCA cria lançamento novo — se a linha não for achada,
  // a planilha fica como está e a tela avisa.
  // O banco é a fonte da verdade: uma falha na planilha não pode impedir de
  // salvar a correção — ela é avisada na tela com o motivo.
  let sheetError: string | null = null;
  let removedFromOldPlace = false;
  if (!inPlace) {
    try {
      removedFromOldPlace = await clearTransactionFromSheet(transaction.id);
    } catch (err) {
      console.error("Falha ao tirar o lançamento da linha antiga da planilha:", err);
      sheetError = err instanceof Error ? err.message : "erro desconhecido";
    }
  }

  const updated = await prisma.transaction.update({
    where: { id: transaction.id },
    data: {
      supplierId,
      categoryId,
      amount,
      dueDate,
      noteNumber,
      description,
      paymentStatus,
      paid,
      ...(removedFromOldPlace ? { sheetSyncStatus: "PENDING", sheetCellRef: null, costLogCellRef: null } : {}),
    },
  });

  // O que foi feito na planilha, devolvido pra tela avisar o usuário.
  let action: "updated" | "moved" | "not_found" = "not_found";
  try {
    if (inPlace) {
      action = (await updateTransactionRowInPlace(updated.id, previousAmount, transaction.supplier.name)) ? "updated" : "not_found";
    } else if (removedFromOldPlace) {
      // A linha antiga foi achada e tirada — a MESMA linha passa pro novo lugar.
      await syncTransactionToSheet(updated.id, { skipDuplicateGuard: true });
      action = "moved";
    }
  } catch (err) {
    console.error("Falha ao atualizar a planilha depois de salvar a edição:", err);
    sheetError = err instanceof Error ? err.message : "erro desconhecido";
    await prisma.transaction.update({ where: { id: updated.id }, data: { sheetSyncStatus: "PENDING" } });
  }

  if (supplierChanged) {
    try {
      await syncPurchaseSupplier(updated.documentPageId, supplierId);
    } catch (err) {
      console.error("Falha ao acertar o beneficiário nas planilhas de Compras/Estoque:", err);
    }
  }

  // Categoria editada pra uma de estoque (matéria-prima/químico) depois do
  // lançamento: passa a ler os itens da nota pra aba Estoque.
  try {
    await capturePurchaseForTransaction(updated.id);
  } catch (err) {
    console.error("Falha ao registrar a compra depois da edição:", err);
  }

  const finalRef = await prisma.transaction.findUnique({
    where: { id: updated.id },
    select: { sheetCellRef: true },
  });
  const [tab, cell] = (finalRef?.sheetCellRef ?? "").split("!");

  return NextResponse.json({
    ok: true,
    sheet: { action, tab: tab || null, row: Number(cell?.match(/\d+/)?.[0]) || null },
    sheetError,
  });
}

export async function DELETE(
  _request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  }

  const { id } = await ctx.params;

  const transaction = await prisma.transaction.findFirst({
    where: { id, companyId: session.companyId },
  });

  if (!transaction) {
    return NextResponse.json({ error: "Lançamento não encontrado." }, { status: 404 });
  }

  await deleteTransactionEverywhere(transaction.id);

  return NextResponse.json({ ok: true });
}
