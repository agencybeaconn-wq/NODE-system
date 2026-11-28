// Edge function: manage-ad-rules
// CRUD das regras de automação (automation_rules) e sincronização com as regras
// nativas da Meta (adrules_library). Exige login da agência (escrita bloqueia
// perfil restrito). Toda regra é do workspace do chamador; o token da Meta é o
// do perfil dono da conta da regra (_shared/meta.ts), nunca vem do body.
import { instrument } from '../_shared/logger.ts'
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { z } from 'https://esm.sh/zod@3.25.76'
import {
  createAdminClient,
  errorResponse,
  getAccountToken,
  graph,
  handleCors,
  HttpError,
  jsonResponse,
  metaZ,
  normalizeActId,
  parseBody,
  requireAgency,
} from '../_shared/meta.ts'

const WRITE_ACTIONS = new Set(['CREATE', 'UPDATE', 'DELETE', 'TOGGLE', 'EXECUTE_NOW', 'SYNC_FROM_META'])

const ruleDataSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).nullish(),
  status: z.enum(['ACTIVE', 'PAUSED']).optional(),
  rule_type: z.enum(['LOCAL', 'META_NATIVE']).optional(),
  trigger_type: z.string().max(50).optional(),
  schedule_spec: z.record(z.unknown()).nullish(),
  evaluation_spec: z.record(z.unknown()).optional(),
  execution_spec: z.record(z.unknown()).optional(),
})

const bodySchema = z.object({
  action: z.enum(['CREATE', 'READ_ALL', 'READ_ONE', 'UPDATE', 'DELETE', 'TOGGLE', 'PREVIEW', 'EXECUTE_NOW', 'GET_HISTORY', 'SYNC_FROM_META'], {
    errorMap: () => ({ message: 'Ação desconhecida.' }),
  }),
  ruleId: metaZ.uuid.optional(),
  ruleData: ruleDataSchema.optional(),
  accountId: metaZ.actId.optional(),
  workspaceId: metaZ.uuid.nullish(),
  workspace_id: metaZ.uuid.nullish(),
})

interface RuleRow {
  id: string
  workspace_id: string | null
  ad_account_id: string | null
  status: string | null
  meta_rule_id: string | null
  execution_count?: number | null
}

/** Regra do workspace do chamador; outra ou inexistente vira 404. */
// deno-lint-ignore no-explicit-any
async function loadRule(db: SupabaseClient<any, any, any>, ruleId: string, workspaceId: string): Promise<RuleRow> {
  const { data, error } = await db
    .from('automation_rules')
    .select('id, workspace_id, ad_account_id, status, meta_rule_id, execution_count')
    .eq('id', ruleId)
    .maybeSingle<RuleRow>()
  if (error) throw new HttpError(500, 'Não foi possível ler a regra.')
  if (!data || data.workspace_id !== workspaceId) throw new HttpError(404, 'Regra não encontrada.')
  return data
}

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err))

Deno.serve(instrument('manage-ad-rules', async (req: Request) => {
  const pre = handleCors(req)
  if (pre) return pre

  try {
    const admin = createAdminClient()
    const body = await parseBody(req, bodySchema)
    const ctx = await requireAgency(req, admin, {
      write: WRITE_ACTIONS.has(body.action),
      workspaceId: body.workspaceId ?? body.workspace_id,
    })
    const ws = ctx.workspaceId
    // Tabelas de regras no schema 'ads' (fora do escopo desta mudança).
    const db = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
      db: { schema: 'ads' },
      auth: { persistSession: false },
    })
    const tokenFor = async (account: string | null) => {
      if (!account) throw new HttpError(409, 'Regra sem conta de anúncio.')
      return (await getAccountToken(admin, ws, normalizeActId(account))).token
    }
    const needRule = () => {
      if (!body.ruleId) throw new HttpError(400, 'ruleId é obrigatório.')
      return loadRule(db, body.ruleId, ws)
    }

    switch (body.action) {
      case 'CREATE': {
        const rd = body.ruleData
        if (!rd || !body.accountId || !rd.name || !rd.evaluation_spec || !rd.execution_spec) {
          throw new HttpError(400, 'Informe ruleData (name, evaluation_spec, execution_spec) e accountId.')
        }
        // Garante que a conta é do workspace antes de gravar.
        const token = rd.rule_type === 'META_NATIVE' ? await tokenFor(body.accountId) : null

        const { data: newRule, error: insertError } = await db
          .from('automation_rules')
          .insert({
            workspace_id: ws,
            ad_account_id: body.accountId,
            name: rd.name,
            description: rd.description || null,
            status: 'ACTIVE',
            rule_type: rd.rule_type || 'LOCAL',
            trigger_type: rd.trigger_type || 'SCHEDULE',
            schedule_spec: rd.schedule_spec || null,
            evaluation_spec: rd.evaluation_spec,
            execution_spec: rd.execution_spec,
          })
          .select()
          .single()
        if (insertError) throw new HttpError(500, 'Não foi possível criar a regra.')

        if (token) {
          try {
            const meta = await graph<{ id: string }>(token, `${body.accountId}/adrules_library`, undefined, {
              method: 'POST',
              body: {
                name: rd.name,
                evaluation_spec: rd.evaluation_spec,
                execution_spec: rd.execution_spec,
                status: 'ENABLED',
                ...(rd.schedule_spec ? { schedule_spec: rd.schedule_spec } : {}),
              },
            })
            await db.from('automation_rules').update({ meta_rule_id: meta.id, last_synced_at: new Date().toISOString() }).eq('id', newRule.id)
            newRule.meta_rule_id = meta.id
          } catch (err) {
            // Regra local fica criada; o erro da Meta fica registrado nela.
            await db.from('automation_rules').update({ meta_sync_error: msg(err), last_synced_at: new Date().toISOString() }).eq('id', newRule.id)
            newRule.meta_sync_error = msg(err)
          }
        }
        return jsonResponse({ success: true, rule: newRule })
      }

      case 'READ_ALL': {
        if (!body.accountId) throw new HttpError(400, 'accountId é obrigatório.')
        const { data: rules, error } = await db
          .from('automation_rules')
          .select('*')
          .eq('workspace_id', ws)
          .eq('ad_account_id', body.accountId)
          .neq('status', 'DELETED')
          .order('created_at', { ascending: false })
        if (error) throw new HttpError(500, 'Não foi possível listar as regras.')
        return jsonResponse({ success: true, rules })
      }

      case 'READ_ONE': {
        const rule = await needRule()
        const [{ data: full }, { data: logs }] = await Promise.all([
          db.from('automation_rules').select('*').eq('id', rule.id).maybeSingle(),
          db.from('automation_rule_logs').select('*').eq('rule_id', rule.id).order('executed_at', { ascending: false }).limit(10),
        ])
        return jsonResponse({ success: true, rule: full, logs: logs || [] })
      }

      case 'UPDATE': {
        const rule = await needRule()
        const rd = body.ruleData
        if (!rd) throw new HttpError(400, 'ruleData é obrigatório.')
        const { data: updatedRule, error } = await db
          .from('automation_rules')
          .update({
            name: rd.name,
            description: rd.description,
            status: rd.status,
            trigger_type: rd.trigger_type,
            schedule_spec: rd.schedule_spec,
            evaluation_spec: rd.evaluation_spec,
            execution_spec: rd.execution_spec,
          })
          .eq('id', rule.id)
          .select()
          .single()
        if (error) throw new HttpError(500, 'Não foi possível atualizar a regra.')
        return jsonResponse({ success: true, rule: updatedRule })
      }

      case 'DELETE': {
        const rule = await needRule()
        let metaWarning: string | undefined
        if (rule.meta_rule_id) {
          try {
            await graph(await tokenFor(rule.ad_account_id), rule.meta_rule_id, undefined, { method: 'DELETE' })
          } catch (err) {
            metaWarning = `Regra removida no sistema, mas não na Meta: ${msg(err)}`
            console.error('[manage-ad-rules] falha ao apagar na Meta:', msg(err))
          }
        }
        const { error } = await db.from('automation_rules').update({ status: 'DELETED' }).eq('id', rule.id)
        if (error) throw new HttpError(500, 'Não foi possível apagar a regra.')
        return jsonResponse({ success: true, ...(metaWarning ? { meta_warning: metaWarning } : {}) })
      }

      case 'TOGGLE': {
        const rule = await needRule()
        const newStatus = rule.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'
        let metaWarning: string | undefined
        if (rule.meta_rule_id) {
          try {
            await graph(await tokenFor(rule.ad_account_id), rule.meta_rule_id, undefined, {
              method: 'POST',
              body: { status: newStatus === 'ACTIVE' ? 'ENABLED' : 'DISABLED' },
            })
          } catch (err) {
            metaWarning = `Status mudou no sistema, mas não na Meta: ${msg(err)}`
            console.error('[manage-ad-rules] falha ao mudar status na Meta:', msg(err))
          }
        }
        const { data: updatedRule, error } = await db
          .from('automation_rules')
          .update({ status: newStatus })
          .eq('id', rule.id)
          .select()
          .single()
        if (error) throw new HttpError(500, 'Não foi possível atualizar a regra.')
        return jsonResponse({ success: true, rule: updatedRule, ...(metaWarning ? { meta_warning: metaWarning } : {}) })
      }

      case 'PREVIEW': {
        const rule = await needRule()
        if (!rule.meta_rule_id) return jsonResponse({ success: false, error: 'Regra não sincronizada com a Meta.' })
        const preview = await graph(await tokenFor(rule.ad_account_id), `${rule.meta_rule_id}/preview`, undefined, { method: 'POST' })
        return jsonResponse({ success: true, preview })
      }

      case 'EXECUTE_NOW': {
        const rule = await needRule()
        if (!rule.meta_rule_id) return jsonResponse({ success: false, error: 'Regra não sincronizada com a Meta para execução manual.' })
        const execData = await graph<{ success?: boolean }>(await tokenFor(rule.ad_account_id), `${rule.meta_rule_id}/execute`, undefined, { method: 'POST' })
        await db.from('automation_rule_logs').insert({
          rule_id: rule.id,
          action_taken: 'MANUAL_EXECUTE',
          result: execData.success ? 'SUCCESS' : 'FAILED',
          details: execData,
        })
        await db
          .from('automation_rules')
          .update({ last_executed_at: new Date().toISOString(), execution_count: (rule.execution_count ?? 0) + 1 })
          .eq('id', rule.id)
        return jsonResponse({ success: true, execution: execData })
      }

      case 'GET_HISTORY': {
        const rule = await needRule()
        const { data: logs, error } = await db
          .from('automation_rule_logs')
          .select('*')
          .eq('rule_id', rule.id)
          .order('executed_at', { ascending: false })
          .limit(50)
        if (error) throw new HttpError(500, 'Não foi possível ler o histórico.')
        return jsonResponse({ success: true, logs })
      }

      case 'SYNC_FROM_META': {
        if (!body.accountId) throw new HttpError(400, 'accountId é obrigatório.')
        const token = await tokenFor(body.accountId)
        const meta = await graph<{ data?: { id: string; status?: string }[] }>(token, `${body.accountId}/adrules_library`, {
          fields: 'id,name,status,evaluation_spec,execution_spec,schedule_spec',
        })
        const metaRules = meta.data ?? []
        const metaIds = new Set(metaRules.map((r) => r.id))

        const { data: localRules, error: localError } = await db
          .from('automation_rules')
          .select('id, meta_rule_id, status')
          .eq('workspace_id', ws)
          .eq('ad_account_id', body.accountId)
          .not('meta_rule_id', 'is', null)
        if (localError) throw new HttpError(500, 'Não foi possível ler as regras locais.')

        const now = new Date().toISOString()
        let deletedCount = 0
        let updatedCount = 0
        for (const local of (localRules ?? []) as { id: string; meta_rule_id: string; status: string }[]) {
          if (!metaIds.has(local.meta_rule_id)) {
            await db.from('automation_rules').update({ status: 'DELETED', last_synced_at: now }).eq('id', local.id)
            deletedCount++
            continue
          }
          const metaRule = metaRules.find((m) => m.id === local.meta_rule_id)!
          const newStatus = metaRule.status === 'ENABLED' ? 'ACTIVE' : 'PAUSED'
          if (local.status !== newStatus && local.status !== 'DELETED') {
            await db.from('automation_rules').update({ status: newStatus, last_synced_at: now }).eq('id', local.id)
            updatedCount++
          }
        }
        return jsonResponse({ success: true, sync: { metaRulesCount: metaRules.length, deletedCount, updatedCount } })
      }
    }
  } catch (err) {
    return errorResponse(err, 'manage-ad-rules')
  }
}))
