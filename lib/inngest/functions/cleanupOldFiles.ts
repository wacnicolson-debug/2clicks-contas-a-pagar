import { inngest } from "@/lib/inngest/client";
import { prisma } from "@/lib/db/prisma";
import { removeDocumentFiles } from "@/lib/storage/supabase";

// O plano gratuito do Supabase guarda só 1 GB de arquivos. Todo dia 10 apaga o arquivo original dos envios
// com mais de 45 dias que já foram processados (os originais ficam guardados na Alterdata). O envio em si,
// os lançamentos e a planilha não mudam. Envios ainda esperando resposta ou processando ficam com o arquivo.
const KEEP_DAYS = 45;

export const cleanupOldFiles = inngest.createFunction(
  { id: "cleanup-old-files", retries: 2, triggers: [{ cron: "TZ=America/Sao_Paulo 0 6 10 * *" }] },
  async ({ step }) => {
    const cutoff = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000);

    const paths = await step.run("list-old-files", async () => {
      const rows = await prisma.$queryRaw<{ name: string }[]>`
        select o.name from storage.objects o
         where o.bucket_id = 'documentos' and o.created_at < ${cutoff}
           and (
             exists (select 1 from "Document" d where d."storagePath" = o.name and d.status in ('DONE', 'ERROR'))
             or not exists (select 1 from "Document" d where d."storagePath" = o.name)
           )`;
      return rows.map((r) => r.name);
    });

    let removed = 0;
    for (let i = 0; i < paths.length; i += 100) {
      removed += await step.run(`remove-${i}`, () => removeDocumentFiles(paths.slice(i, i + 100)));
    }
    return { cutoff: cutoff.toISOString(), found: paths.length, removed };
  }
);
