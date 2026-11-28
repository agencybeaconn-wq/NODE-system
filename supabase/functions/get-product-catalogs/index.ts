// Edge function: get-product-catalogs
// Lista os catálogos de produto que a conta enxerga (perfil, BM da conta) e os
// conjuntos de produtos de cada um. Exige login da agência; o token é o do
// perfil dono da conta (_shared/meta.ts), nunca vem do body.
import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  graph,
  HttpError,
  handleCors,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const bodySchema = z.object({
  accountId: metaZ.actId,
  workspace_id: metaZ.uuid.nullish(),
})

const CATALOG_FIELDS = 'id,name,product_count,vertical'

interface Catalog {
  id: string
  name?: string
  product_count?: number
  vertical?: string
}

/** Busca uma lista de catálogos; falha de uma estratégia não derruba as outras. */
async function tryList(token: string, path: string, source: string): Promise<Catalog[]> {
  try {
    const res = await graph<{ data?: Catalog[] }>(token, path, { fields: CATALOG_FIELDS, limit: 100 })
    return res.data ?? []
  } catch (err) {
    console.warn(`[get-product-catalogs] estratégia ${source} falhou:`, err instanceof Error ? err.message : String(err))
    return []
  }
}

Deno.serve(instrument('get-product-catalogs', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, body.accountId)

    const { data: account, error: accErr } = await admin
      .from('ad_accounts')
      .select('name, business_id')
      .eq('workspace_id', ctx.workspaceId)
      .eq('account_id', body.accountId)
      .maybeSingle<{ name: string | null; business_id: string | null }>()
    if (accErr) throw new HttpError(500, 'Não foi possível ler a conta de anúncio.')

    // BM gravada na descoberta da conta; se faltar, pergunta à Meta.
    const storedBusinessId = account?.business_id ?? null
    let businessId = storedBusinessId
    let accountName = account?.name ?? null
    if (!businessId) {
      try {
        const info = await graph<{ business?: { id?: string }; name?: string }>(token, body.accountId, { fields: 'business,name' })
        businessId = info.business?.id ?? null
        accountName = accountName ?? info.name ?? null
      } catch (err) {
        console.warn('[get-product-catalogs] não foi possível ler a BM da conta:', err instanceof Error ? err.message : String(err))
      }
    }

    const catalogsMap = new Map<string, Catalog>()
    const add = (list: Catalog[]) => list.forEach((c) => c?.id && catalogsMap.set(c.id, c))

    // 1) Catálogos do próprio perfil.
    add(await tryList(token, 'me/product_catalogs', 'perfil'))

    // 2) Catálogos da BM da conta (genérico, próprios e de clientes).
    if (businessId) {
      const lists = await Promise.all([
        tryList(token, `${businessId}/product_catalogs`, 'bm'),
        tryList(token, `${businessId}/owned_product_catalogs`, 'bm_owned'),
        tryList(token, `${businessId}/client_product_catalogs`, 'bm_client'),
      ])
      lists.forEach(add)
    }

    // 3) Nada encontrado: varre as BMs do perfil.
    const deepSearch = catalogsMap.size === 0
    if (deepSearch) {
      try {
        const biz = await graph<{ data?: { product_catalogs?: { data?: Catalog[] } }[] }>(token, 'me/businesses', {
          fields: `id,name,product_catalogs{${CATALOG_FIELDS}}`,
          limit: 10,
        })
        for (const b of biz.data ?? []) add(b.product_catalogs?.data ?? [])
      } catch (err) {
        console.warn('[get-product-catalogs] busca nas BMs do perfil falhou:', err instanceof Error ? err.message : String(err))
      }
    }

    const catalogs = [...catalogsMap.values()]
    const catalogsWithSets = await Promise.all(catalogs.map(async (catalog) => {
      try {
        const sets = await graph<{ data?: unknown[] }>(token, `${catalog.id}/product_sets`, { fields: 'id,name,product_count', limit: 500 })
        return { ...catalog, product_sets: sets.data ?? [] }
      } catch {
        return { ...catalog, product_sets: [] }
      }
    }))

    return jsonResponse({
      success: true,
      catalogs: catalogsWithSets,
      debug: {
        businessId: businessId || 'NOT_FOUND',
        accountName: accountName || 'UNKNOWN',
        storedBusinessId: storedBusinessId || 'NONE',
        strategiesTried: [
          'user_direct',
          businessId ? 'business_generic' : 'skipped',
          businessId ? 'business_owned' : 'skipped',
          businessId ? 'business_client' : 'skipped',
          deepSearch ? 'deep_search' : 'skipped',
        ],
        totalUniqueCatalogs: catalogs.length,
      },
    })
  } catch (err) {
    return errorResponse(err, 'get-product-catalogs')
  }
}))
