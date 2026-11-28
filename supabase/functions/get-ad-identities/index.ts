// Edge function: get-ad-identities
// Lista as páginas do Facebook e contas do Instagram que podem assinar anúncios
// de uma conta. Exige login da agência; o token é o do perfil dono da conta
// (_shared/meta.ts), nunca vem do body.
// Token de página é usado só aqui dentro (para achar o Instagram ligado à
// página) e NUNCA vai na resposta nem no cache.
import { instrument } from '../_shared/logger.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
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

// Cache de 1 hora por conta.
const CACHE_DURATION_MS = 60 * 60 * 1000

const bodySchema = z.object({
  accountId: metaZ.actId,
  forceRefresh: z.boolean().optional(),
  workspace_id: metaZ.uuid.nullish(),
})

interface MetaIg {
  id?: string
  username?: string
  name?: string
  profile_picture_url?: string
}

interface MetaPage {
  id?: string
  name?: string
  picture?: { data?: { url?: string } }
  access_token?: string
  instagram_business_account?: MetaIg
}

interface PageOut {
  id: string
  name: string | undefined
  picture_url: string | undefined
}

interface IgOut {
  id: string
  name: string
  username: string
  picture_url: string | undefined
  page_id_vinculada: string | null
  is_page_backed: boolean
}

const PAGE_FIELDS = 'name,picture{url},access_token,instagram_business_account{id,username,profile_picture_url}'

/** Lista opcional: erro vira lista vazia (as estratégias se complementam). */
async function safeList<T>(token: string, path: string, params: Record<string, string | number>): Promise<T[]> {
  try {
    return (await graph<{ data?: T[] }>(token, path, params)).data ?? []
  } catch (err) {
    console.warn(`[get-ad-identities] ${path.split('/').pop()} falhou:`, err instanceof Error ? err.message : String(err))
    return []
  }
}

Deno.serve(instrument('get-ad-identities', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, { workspaceId: body.workspace_id })
    const { token } = await getAccountToken(admin, ctx.workspaceId, body.accountId)
    const accountId = body.accountId

    // Cache no schema 'ads' (fora do escopo desta mudança); falha só gera aviso.
    const ads = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
      db: { schema: 'ads' },
      auth: { persistSession: false },
    })

    if (!body.forceRefresh) {
      const { data: cached } = await ads
        .from('identity_cache')
        .select('pages, instagram_accounts, cached_at')
        .eq('ad_account_id', accountId)
        .maybeSingle()
      if (cached && Date.now() - new Date(cached.cached_at).getTime() < CACHE_DURATION_MS) {
        // Remove access_token de páginas gravadas por versões antigas.
        const pages = ((cached.pages ?? []) as (PageOut & { access_token?: string })[]).map(({ access_token: _t, ...p }) => p)
        return jsonResponse({ success: true, pages, instagramAccounts: cached.instagram_accounts || [], cached: true })
      }
    }

    const pagesMap = new Map<string, PageOut>()
    const pageTokens = new Map<string, string>()
    const igMap = new Map<string, IgOut>()

    const addInstagram = (ig: MetaIg, linkedPageId: string | null = null, isPageBacked = false) => {
      if (!ig.id) return
      const displayName = ig.username || ig.name || `Instagram ${ig.id.slice(-6)}`
      const existing = igMap.get(ig.id)
      if (existing) {
        if (linkedPageId && !existing.page_id_vinculada) existing.page_id_vinculada = linkedPageId
        if (isPageBacked) existing.is_page_backed = true
        if (ig.profile_picture_url && !existing.picture_url) existing.picture_url = ig.profile_picture_url
        if ((ig.username || ig.name) && existing.name.startsWith('Instagram ')) {
          existing.name = displayName
          existing.username = displayName
        }
        return
      }
      igMap.set(ig.id, {
        id: ig.id,
        name: displayName,
        username: displayName,
        picture_url: ig.profile_picture_url,
        page_id_vinculada: linkedPageId,
        is_page_backed: isPageBacked,
      })
    }

    const addPage = (p: MetaPage) => {
      if (!p.id || pagesMap.has(p.id)) return
      pagesMap.set(p.id, { id: p.id, name: p.name, picture_url: p.picture?.data?.url })
      if (p.access_token) pageTokens.set(p.id, p.access_token)
      if (p.instagram_business_account) addInstagram(p.instagram_business_account, p.id, false)
    }

    // 0) BM da conta.
    let businessId: string | null = null
    try {
      businessId = (await graph<{ business?: { id?: string } }>(token, accountId, { fields: 'business,name' })).business?.id ?? null
    } catch (err) {
      console.warn('[get-ad-identities] não leu a BM da conta:', err instanceof Error ? err.message : String(err))
    }

    // 1) Páginas do perfil e da BM.
    ;(await safeList<MetaPage>(token, 'me/accounts', { fields: PAGE_FIELDS, limit: 200 })).forEach(addPage)
    if (businessId && /^\d{1,32}$/.test(businessId)) {
      const [owned, client] = await Promise.all([
        safeList<MetaPage>(token, `${businessId}/owned_pages`, { fields: PAGE_FIELDS, limit: 200 }),
        safeList<MetaPage>(token, `${businessId}/client_pages`, { fields: PAGE_FIELDS, limit: 200 }),
      ])
      owned.forEach(addPage)
      client.forEach(addPage)
    }

    // 2) Instagram ligado à página (precisa do token da página).
    await Promise.all([...pageTokens.entries()].map(async ([pageId, pageToken]) => {
      try {
        const res = await graph<{ page_backed_instagram_accounts?: { data?: MetaIg[] } }>(pageToken, pageId, {
          fields: 'page_backed_instagram_accounts{id,username,profile_picture_url}',
        })
        res.page_backed_instagram_accounts?.data?.forEach((ig) => addInstagram(ig, pageId, true))
      } catch { /* página sem Instagram ligado */ }
    }))

    // 3) Instagram das BMs do perfil (até 5 BMs).
    const bms = await safeList<{ id: string }>(token, 'me/businesses', { limit: 20 })
    await Promise.all(bms.slice(0, 5).filter((bm) => /^\d{1,32}$/.test(bm.id)).map(async (bm) => {
      ;(await safeList<MetaIg>(token, `${bm.id}/owned_instagram_accounts`, { fields: 'id,username,profile_picture_url', limit: 50 }))
        .forEach((ig) => addInstagram(ig))
    }))

    // 4) Instagram ligado à própria conta.
    ;(await safeList<MetaIg>(token, `${accountId}/connected_instagram_accounts`, { fields: 'id,username,profile_picture_url' }))
      .forEach((ig) => addInstagram(ig))

    const pages = [...pagesMap.values()]
    const instagramAccounts = [...igMap.values()]

    const { error: cacheErr } = await ads.from('identity_cache').upsert({
      ad_account_id: accountId,
      user_id: ctx.userId,
      pages,
      instagram_accounts: instagramAccounts,
      cached_at: new Date().toISOString(),
    }, { onConflict: 'ad_account_id' })
    if (cacheErr) console.warn('[get-ad-identities] não gravou o cache:', cacheErr.message)

    return jsonResponse({ success: true, pages, instagramAccounts, cached: false })
  } catch (err) {
    return errorResponse(err, 'get-ad-identities')
  }
}))
