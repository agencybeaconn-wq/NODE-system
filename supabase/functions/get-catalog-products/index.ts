// Edge function: get-catalog-products
// Lista produtos de um catálogo (ou de um conjunto de produtos) da Meta.
// Exige login da agência; o token é o do perfil dono da conta (_shared/meta.ts).
import { instrument } from '../_shared/logger.ts'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  graph,
  handleCors,
  jsonResponse,
  metaZ,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const bodySchema = z
  .object({
    accountId: metaZ.actId,
    catalogId: metaZ.objectId.nullish(),
    productSetId: metaZ.objectId.nullish(),
    limit: z.coerce.number().int().min(1).max(100).default(10),
    workspace_id: metaZ.uuid.nullish(),
  })
  .refine((b) => !!b.catalogId || !!b.productSetId, { message: 'Informe catalogId ou productSetId.', path: ['catalogId'] })

interface MetaProduct {
  id: string
  name?: string
  description?: string
  price?: string
  sale_price?: string
  currency?: string
  image_url?: string
  url?: string
  brand?: string
  availability?: string
}

Deno.serve(instrument('get-catalog-products', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, body.accountId)

    const sourceId = body.productSetId || body.catalogId
    const data = await graph<{ data?: MetaProduct[] }>(token, `${sourceId}/products`, {
      fields: 'id,name,description,price,sale_price,currency,image_url,url,brand,availability',
      limit: body.limit,
    })

    const products = (data.data ?? []).map((p) => ({
      id: p.id,
      name: p.name || 'Produto',
      description: p.description || '',
      price: p.price || '0',
      sale_price: p.sale_price || null,
      currency: p.currency || 'BRL',
      image_url: p.image_url || '',
      url: p.url || '',
      brand: p.brand || '',
      availability: p.availability || 'in stock',
    }))
    return jsonResponse({ products })
  } catch (err) {
    return errorResponse(err, 'get-catalog-products')
  }
}))
