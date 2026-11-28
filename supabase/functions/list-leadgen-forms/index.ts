// Edge function: list-leadgen-forms
// Lista os formulários de cadastro (lead ads) de uma página do Facebook.
// Exige login da agência. Com accountId usa o perfil dono da conta; sem ele,
// o perfil padrão do workspace. Token resolvido em _shared/meta.ts.
import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  getWorkspaceToken,
  graph,
  handleCors,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const bodySchema = z.object({
  pageId: z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,32}$/, 'pageId inválido.')),
  accountId: metaZ.actId.nullish(),
  workspace_id: metaZ.uuid.nullish(),
})

interface LeadForm {
  id: string
  name?: string
  status?: string
  leads_count?: number
  created_time?: string
  questions?: unknown[]
}

Deno.serve(instrument('list-leadgen-forms', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = body.accountId
      ? await getAccountToken(admin, ctx.workspaceId, body.accountId)
      : await getWorkspaceToken(admin, ctx.workspaceId)

    const data = await graph<{ data?: LeadForm[] }>(token, `${body.pageId}/leadgen_forms`, {
      fields: 'id,name,status,leads_count,created_time,questions',
    })

    const forms = (data.data ?? []).map((form) => ({
      id: form.id,
      name: form.name,
      status: form.status,
      leads_count: form.leads_count || 0,
      created_time: form.created_time,
      questions: form.questions || [],
      is_active: form.status === 'ACTIVE',
    }))
    // Ativos primeiro; depois por número de leads.
    forms.sort((a, b) => (a.is_active !== b.is_active ? (b.is_active ? 1 : -1) : b.leads_count - a.leads_count))

    return jsonResponse({ success: true, forms, total: forms.length })
  } catch (err) {
    return errorResponse(err, 'list-leadgen-forms')
  }
}))
