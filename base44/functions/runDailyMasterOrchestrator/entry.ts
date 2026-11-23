import { createClientFromRequest } from 'npm:@base44/sdk@0.8.38';
import {
  logTokenPrecheckFailure,
  runAmazonAdsTokenPrecheck,
} from '../../shared/amazonAdsTokenPrecheck.ts';
import { AUTONOMOUS_ADS_RISK_POLICY } from '../../shared/dailyAiAdsPolicy.ts';

/**
 * runDailyMasterOrchestrator v5
 *
 * Arquitetura: fila com cadência controlada — sem janelas horárias fixas.
 * - Responde em < 5s (fire-and-forget com log de despacho)
 * - Cada etapa tem TTL diário via SyncExecutionLog
 * - Sem `await wait()` acumulados → zero risco de timeout
 * - Sem referência a "janelas" ou horários específicos
 * - Idempotente: reexecuções no mesmo dia são seguras
 */

function todayBRT(date = new Date()) { return new Date(date.getTime() - 3 * 3600000).toISOString().slice(0, 10); }
function lastClosedBRT() {
  return new Date(Date.now() - 3 * 3600000 - 86400000).toISOString().slice(0, 10);
}
function nowIso() { return new Date().toISOString(); }
function brtHour(now = new Date()): number {
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false,
  }).format(now);
  return Number(hour) % 24;
}

function keywordEvaluationSlot(now = new Date()): number {
  const hour = brtHour(now);
  if (hour < 10) return -1;
  if (hour < 14) return 0;
  if (hour < 18) return 1;
  return 2;
}

// Sincronização operacional três vezes ao dia: 10h, 14h e 18h BRT.
function adsRefreshSlot(now = new Date()): number {
  return keywordEvaluationSlot(now);
}

async function wasRunInCurrentRefreshSlot(base44: any, aid: string, operation: string, slot: number): Promise<boolean> {
  if (slot < 0) return true;
  try {
    const logs = await base44.asServiceRole.entities.SyncExecutionLog.filter(
      { amazon_account_id: aid, operation, status: 'success' },
      '-started_at', 20
    );
    return logs.some((log: any) => {
      const timestamp = log.completed_at || log.started_at || log.created_date;
      return timestamp && todayBRT(new Date(timestamp)) === todayBRT() &&
        keywordEvaluationSlot(new Date(timestamp)) === slot;
    });
  } catch { return false; }
}

async function wasRunTodaySuccessfully(base44: any, aid: string, operation: string): Promise<boolean> {
  try {
    const logs = await base44.asServiceRole.entities.SyncExecutionLog.filter(
      { amazon_account_id: aid, operation, execution_date: todayBRT(), status: 'success' },
      '-started_at', 1
    );
    return logs.length > 0;
  } catch { return false; }
}

async function hasValidReportJobsToday(base44: any, aid: string): Promise<boolean> {
  try {
    const yesterday = lastClosedBRT();
    const today = todayBRT();
    const jobs = await base44.asServiceRole.entities.AmazonAdsReportJob.filter(
      { amazon_account_id: aid }, '-created_date', 30
    );
    const required = ['spCampaigns', 'spSearchTerm', 'spAdvertisedProduct'];
    return required.every(rt =>
      jobs.some((j: any) =>
        j.report_type_id === rt &&
        ['completed', 'processed'].includes(String(j.status || '').toLowerCase()) &&
        String(j.end_date || '').slice(0, 10) === yesterday &&
        String(j.created_date || j.created_at || '').slice(0, 10) === today
      )
    );
  } catch { return false; }
}

Deno.serve(async (req) => {
  const t0 = Date.now();
  const startedAt = nowIso();

  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));

    if (!body._service_role) {
      const user = await base44.auth.me().catch(() => null);
      if (!user) return Response.json({ ok: false, error: 'Não autorizado' }, { status: 401 });
    }

    const force = body.force === true;
    const today = todayBRT();
    const maxNewCampaignsToday = today === AUTONOMOUS_ADS_RISK_POLICY.exceptionalDateBrt
      ? AUTONOMOUS_ADS_RISK_POLICY.exceptionalDailyMaxNewCampaigns
      : AUTONOMOUS_ADS_RISK_POLICY.maxNewCampaignsPerDay;

    // ── Resolver conta ────────────────────────────────────────────────────
    let account: any = null;
    if (body.amazon_account_id) {
      const accounts = await base44.asServiceRole.entities.AmazonAccount.filter(
        { id: String(body.amazon_account_id) }, '-updated_date', 1,
      ).catch(() => []);
      account = accounts[0] || null;
    } else {
      const accounts = await base44.asServiceRole.entities.AmazonAccount.list('-updated_date', 50).catch(() => []);
      account = accounts.find((item: any) => item.status === 'connected')
        || accounts.find((item: any) => item.ads_refresh_token)
        || accounts[0]
        || null;
    }
    if (!account) return Response.json({ ok: false, error: 'Nenhuma conta Amazon encontrada' }, { status: 400 });
    const aid = account.id;
    const bp = { amazon_account_id: aid, _service_role: true };

    const tokenPrecheck = await runAmazonAdsTokenPrecheck(base44, aid, 'runDailyMasterOrchestrator');
    if (!tokenPrecheck.ok) {
      const tokenSummary = {
        ok: false,
        error_type: tokenPrecheck.details?.error_type || null,
        amazon_error_code: tokenPrecheck.details?.amazon_error_code || null,
        status_code: tokenPrecheck.details?.status_code || null,
        requires_reauthorization: tokenPrecheck.details?.requires_reauthorization === true,
      };
      await logTokenPrecheckFailure(base44, {
        accountId: aid,
        operation: 'daily_master_orchestrator',
        triggerType: body._service_role ? 'automatic' : 'manual',
        startedAt,
        startedMs: t0,
        error: tokenPrecheck.error!,
        details: tokenSummary,
      });
      return Response.json({
        ok: false,
        orchestrator: 'daily_master_v5',
        account_id: aid,
        error: tokenPrecheck.error,
        error_message: tokenPrecheck.error,
        token_precheck: tokenSummary,
        dispatched: 0,
        tasks: [],
      }, { status: tokenPrecheck.httpStatus });
    }

    // Não há guard global diário aqui. O orquestrador pode ser chamado muitas
    // vezes ao dia: as etapas caras já têm TTL próprio abaixo, enquanto o motor
    // de decisão e o executor precisam continuar consumindo a fila entre os
    // ciclos para que uma decisão recém-criada não fique parada até amanhã.

    // ── Verificar estado de cada etapa em paralelo ────────────────────────
    const refreshSlot = adsRefreshSlot();
    const [
      catalogDone, salesDone, allJobsExist,
      campStateDone, invDone, manualTermsDone,
      eval72hDone, backupDone, acosCheckerDone,
    ] = await Promise.all([
      wasRunTodaySuccessfully(base44, aid, 'sync_catalog'),
      wasRunTodaySuccessfully(base44, aid, 'sync_sales'),
      hasValidReportJobsToday(base44, aid),
      wasRunInCurrentRefreshSlot(base44, aid, 'sync_campaign_states', refreshSlot),
      wasRunTodaySuccessfully(base44, aid, 'inventory_kickoff'),
      wasRunTodaySuccessfully(base44, aid, 'manual_campaign_terms'),
      wasRunTodaySuccessfully(base44, aid, 'evaluate_new_campaigns_72h'),
      wasRunTodaySuccessfully(base44, aid, 'daily_backup'),
      wasRunTodaySuccessfully(base44, aid, 'acos_violation_checker'),
    ]);

    // Verificar se hoje é segunda-feira (dia 1 da semana BRT)
    const todayBRTDate = new Date(Date.now() - 3 * 3600000);
    const isMonday = todayBRTDate.getDay() === 1;

    const pendingJobs = await base44.asServiceRole.entities.AmazonAdsReportJob.filter(
      { amazon_account_id: aid }, '-created_date', 10
    ).catch(() => []);
    const hasPending = pendingJobs.some((j: any) => ['pending', 'processing'].includes(j.status));
    const successfulToday = await base44.asServiceRole.entities.SyncExecutionLog.filter(
      { amazon_account_id: aid, execution_date: today, status: 'success' }, '-started_at', 500
    ).catch(() => []);
    const successfulLabels = new Set(successfulToday.map((row: any) => String(row.operation || '')));
    const dailyDue = (label: string) => force || !successfulLabels.has(label);
    // ── Montar fila (sem janelas horárias — apenas TTL diário) ────────────
    type Task = { fn: string; payload: object; label: string; ttl?: boolean };
    const queue: Task[] = [];
    const skipped: string[] = [];

    const add = (fn: string, label: string, extra: object = {}, ttl = false) =>
      queue.push({ fn, payload: { ...bp, ...extra }, label, ttl });

    // Sempre: token (idempotente, rápido)
    add('refreshAmazonAdsTokenDailyOrHourly', 'token_refresh');

    // 1x/dia: sincronizações de dados
    if (!catalogDone || force) add('syncProductCatalogV2', 'sync_catalog', {}, true);
    else skipped.push('sync_catalog');

    if (!salesDone || force) add('syncSalesDailyFromReports', 'sync_sales', {}, true);
    else skipped.push('sync_sales');

    // Relatórios: só se não existirem jobs válidos
    if (!allJobsExist || force) add('runDailyFullReportPipeline', 'daily_report_pipeline', { force: true });
    else skipped.push('daily_report_pipeline');

    // Poll: só se há jobs em andamento
    if (hasPending) add('pollAmazonAdsReportJobs', 'poll_report_jobs', { max_jobs: 5 });
    else skipped.push('poll_report_jobs');

    // 1x/dia: estados de campanha
    if (!campStateDone || force) {
      add('syncAdsCampaignStatesV2', 'sync_campaign_states', {}, true);
      add('syncAdGroupsAndKeywords', 'sync_ad_groups_keywords');
    } else skipped.push('sync_campaign_states');

    // 1x/dia: inventário
    if (!invDone || force) add('checkInventoryChangesAndKickoff', 'inventory_kickoff', {}, true);
    else skipped.push('inventory_kickoff');

    // Ciclo único de catálogo/Ads: produtos inativos saem da gestão e ficam
    // pausados; SKUs ativos com estoque recebem cobertura AUTO, respeitando o
    // limite global de no máximo cinco novas campanhas por dia.
    if (dailyDue('stock_campaign_coverage')) {
      add('reconcileDailyActiveSkuAds', 'stock_campaign_coverage', {
        dry_run: false, pause_inactive: true, max_new_campaigns: maxNewCampaignsToday,
      }, true);
    } else skipped.push('stock_campaign_coverage');

    // Sempre: motor de decisão + execução (idempotentes)
    add('runUnifiedDecisionEngine', 'decision_engine');
    add('executeApprovedDecisionQueue', 'execute_decisions');

    // Sempre: links + guardrails
    add('fixProductCampaignLinksV2', 'product_links');
    add('runHourlyAdsGuardrails', 'guardrails');

    // 1x/dia
    if (!manualTermsDone || force) add('enforceManualCampaignMinTerms', 'manual_campaign_terms', {}, true);
    else skipped.push('manual_campaign_terms');

    if (!eval72hDone || force) add('evaluateNewCampaigns72h', 'evaluate_new_campaigns_72h', {}, true);
    else skipped.push('evaluate_new_campaigns_72h');

    // Ciclo diário unificado: descoberta, previsão econômica, promoção,
    // defesa contra desperdício e registro de aprendizagem. As rotinas
    // internas mantêm seus próprios guardrails e limites de idempotência.
    const keywordSlot = keywordEvaluationSlot();
    const keywordLabel = keywordSlot >= 0 ? `daily_keyword_intelligence_${keywordSlot}` : 'daily_keyword_intelligence';
    const keywordIntelligenceDue = (keywordSlot >= 0 && dailyDue(keywordLabel)) || body.daily_ai_force === true;
    if (keywordIntelligenceDue) add('runDailyKeywordIntelligence', keywordLabel, {
      model: body.daily_ai_model || undefined,
      evaluation_slot: keywordSlot >= 0 ? keywordSlot : undefined,
      promotion_policy: {
        match_type: 'EXACT',
        bid: 0.40,
        daily_budget: 15,
        bidding_strategy: 'dynamic_up_and_down',
        top_of_search_placement_pct: 25,
        long_tail: { enabled: true, max_per_asin: 5, rank_by: 'potential' },
        medium_tail: { enabled: true, max_per_asin: 2, rank_by: 'potential' },
        active_products_only: true,
        deduplicate_by_asin_term: true,
        negative_in_source_auto_campaign: true,
        propagate_to_related_active_asins: true,
        require_same_product_group: true,
        budget_guard: {
          evaluate_per_day: 3,
          never_exceed_account_daily_cap: true,
          new_campaign_daily_budget: 15,
        },
        zero_spend_recovery: {
          enabled: true,
          no_spend_window_hours: 24,
          bid_increase_pct: 10,
          max_consecutive_days: 5,
          require_stock_and_active_campaign: true,
        },
      },
    }, true);
    else skipped.push('daily_keyword_intelligence');

    // Promoção diária de termos vencedores entre lixeiras e outros ASINs
    // compatíveis. A rotina exige atribuição no mesmo SKU, pelo menos dois
    // pedidos, relevância alta, estoque e ausência de keyword/campanha
    // duplicada; seus limites internos protegem a API e o orçamento.
    const crossAsinWinnerTermsDue = dailyDue('cross_asin_winner_terms') &&
      (brtHour() >= 10 || body.daily_ai_force === true);
    if (crossAsinWinnerTermsDue) add('promoteWinningSearchTerms', 'cross_asin_winner_terms', {
      dry_run: false,
      trigger_type: 'daily_cross_asin_winner_terms',
    }, true);
    else skipped.push('cross_asin_winner_terms');

    // Negative Product Target Guard: bloqueia ASINs concorrentes com clicks sem conversão
    // Executado após promoção de termos — age imediatamente na API da Amazon
    if (dailyDue('negative_product_target_guard')) add('runNegativeProductTargetGuard', 'negative_product_target_guard', {}, true);
    else skipped.push('negative_product_target_guard');

    // Bids iniciais: idempotente, só processa pendentes
    if (dailyDue('apply_initial_bids')) add('applyInitialBidsToAllCampaigns', 'apply_initial_bids', { batch_size: 10 }, true);
    else skipped.push('apply_initial_bids');

    // Confirmação pós-execução: verifica se a Amazon aplicou os valores (sempre — leve)
    add('confirmExecutedDecisions', 'confirm_decisions');

    // Auditoria de estados de campanha: valida divergências locais vs Amazon
    if (dailyDue('audit_campaign_states')) add('auditCampaignStateSync', 'audit_campaign_states', {}, true);
    else skipped.push('audit_campaign_states');

    // Auditoria de competição AUTO vs MANUAL: sempre — detecta colisões e negativa fire-and-forget
    if (dailyDue('audit_auto_manual_competition')) add('auditAutoManualCompetition', 'audit_auto_manual_competition', { trigger_type: 'automatic' }, true);
    else skipped.push('audit_auto_manual_competition');

    // A cobertura AUTO já é executada no ciclo único acima. Manter uma segunda
    // expansão diária causaria duplicidade de chamadas e poderia violar o teto
    // de cinco novas campanhas.
    skipped.push('expand_coverage_auto');

    // 1x/dia: Auditoria de divergência de budget — ativa KillSwitch se delta > 5%
    const budgetAuditDone = await wasRunTodaySuccessfully(base44, aid, 'audit_budget_divergence');
    if (!budgetAuditDone || force) add('auditBudgetDivergence', 'audit_budget_divergence', {}, true);
    else skipped.push('audit_budget_divergence');

    // 1x/dia: Redução de bids proporcional ao gap de lucro (pré-filtro: 2 dias consecutivos negativos)
    const profitBidReductionDone = await wasRunTodaySuccessfully(base44, aid, 'profit_bid_reduction');
    if (!profitBidReductionDone || force) add('adjustBidByProfitAfterAds', 'profit_bid_reduction', { require_consecutive_days: 2 }, true);
    else skipped.push('profit_bid_reduction');

    // Sempre: motor de proteção de rentabilidade — pausa ASINs com lucro pós-Ads negativo (atua 1 dia após redução de bids)
    if (dailyDue('profit_after_ads_pause_guard')) add('runProfitAfterAdsPauseGuard', 'profit_after_ads_pause_guard', {}, true);
    else skipped.push('profit_after_ads_pause_guard');

    // 1x/semana (segunda-feira): ACoS Violation Checker
    if (isMonday && (!acosCheckerDone || force)) add('runAcosViolationChecker', 'acos_violation_checker', {}, true);
    else skipped.push('acos_violation_checker');

    // Sempre: deduplicar e reescandar jobs travados da fila de kick-off
    if (dailyDue('kickoff_queue_reschedule')) add('rescheduleStaleKickoffJobs', 'kickoff_queue_reschedule', {}, true);
    else skipped.push('kickoff_queue_reschedule');

    // Reparo de campanhas incompletas: sempre — idempotente, só processa pendentes
    if (dailyDue('repair_incomplete_auto')) add('repairIncompleteAutoCampaigns', 'repair_incomplete_auto', { _window_execution: true }, true);
    else skipped.push('repair_incomplete_auto');
    if (dailyDue('repair_incomplete_manual_exact')) add('repairIncompleteManualExactCampaigns', 'repair_incomplete_manual_exact', { target: 'manual_only' }, true);
    else skipped.push('repair_incomplete_manual_exact');

    // Sempre: reativar campanhas AUTO pausadas com estoque + reparar incompletas
    if (dailyDue('reactivate_paused_with_stock')) add('reactivatePausedWithStock', 'reactivate_paused_with_stock', { targeting_type_filter: 'AUTO', include_incomplete: true }, true);
    else skipped.push('reactivate_paused_with_stock');

    // Sempre: criar campanhas MANUAL EXACT para winners do TermBank (1 campanha por termo)
    if (dailyDue('term_bank_to_campaigns')) add('runTermBankToCampaigns', 'term_bank_to_campaigns', { max_per_run: 5, max_per_asin: 5 }, true);
    else skipped.push('term_bank_to_campaigns');

    // Ultima acao de Ads: restaura e confirma remotamente o piso depois dos
    // guardrails, motores de lucro e reparos que podem alterar estados.
    if (dailyDue('sku_campaign_floor_final')) add('ensureSkuCampaignFloor', 'sku_campaign_floor_final', { manual_floor: 5 }, true);
    else skipped.push('sku_campaign_floor_final');
    // Trava final diária: reduz qualquer excesso ao teto salvo em Configurações.
    if (dailyDue('amazon_bid_ceiling_final')) add('bulkSetAllBids', 'amazon_bid_ceiling_final', {}, true);
    else skipped.push('amazon_bid_ceiling_final');
    // O estado local não é prova de ativação; confirmar novamente na Amazon.
    if (dailyDue('sku_campaign_floor_remote_verification')) add('verifyRemoteSkuCampaignFloor', 'sku_campaign_floor_remote_verification', { manual_floor: 5 }, true);
    else skipped.push('sku_campaign_floor_remote_verification');

    // 1x/dia: backup
    if (!backupDone || force) add('runBackupToDrive', 'daily_backup', { backup_type: 'daily_incremental' }, true);
    else skipped.push('daily_backup');

    // ── Disparar em fire-and-forget com intervalo mínimo entre tarefas ────
    // Intervalo de 800ms entre invocações para evitar sobrecarga da API interna
    // (não bloqueia a resposta — cada invoke retorna imediatamente)
    const TTL_LABELS = new Set(queue.filter(t => t.ttl).map(t => t.label));

    (async () => {
      // O motor de decisão materializa registros em OptimizationDecision. Executá-lo
      // em paralelo com o consumidor da fila causava uma corrida: o consumidor era
      // chamado antes de existirem decisões aprovadas e elas só seriam consideradas
      // no próximo ciclo. Estes dois passos precisam manter a ordem causal.
      const dependencyCriticalLabels = new Set(['decision_engine', 'execute_decisions']);
      for (let i = 0; i < queue.length; i++) {
        const t = queue[i];
        if (i > 0) await new Promise(r => setTimeout(r, 800)); // cadência mínima
        const handleResult = async (res: any) => {
            const data = res?.data || res || {};
            const ok = data?.ok !== false && !data?.error;
            if (!ok) {
              await base44.asServiceRole.entities.SyncExecutionLog.create({
                amazon_account_id: aid, operation: `orchestrator:fail:${t.label}`,
                trigger_type: 'automatic', status: 'error',
                execution_date: today, started_at: nowIso(), completed_at: nowIso(),
                error_message: (data?.error || 'erro desconhecido').slice(0, 300),
              }).catch(() => {});
            } else if (TTL_LABELS.has(t.label)) {
              await base44.asServiceRole.entities.SyncExecutionLog.create({
                amazon_account_id: aid, operation: t.label,
                trigger_type: 'automatic', status: 'success',
                execution_date: today, started_at: nowIso(), completed_at: nowIso(),
              }).catch(() => {});
            }
          };
        const handleFailure = async (e: any) => {
          await base44.asServiceRole.entities.SyncExecutionLog.create({
            amazon_account_id: aid, operation: `orchestrator:fail:${t.label}`,
            trigger_type: 'automatic', status: 'error',
            execution_date: today, started_at: nowIso(), completed_at: nowIso(),
            error_message: (e?.message || 'invoke failed').slice(0, 300),
          }).catch(() => {});
        };

        if (dependencyCriticalLabels.has(t.label)) {
          try {
            // Await apenas a cadeia motor → executor; as outras tarefas continuam
            // assíncronas para preservar a resposta rápida do orquestrador.
            await handleResult(await base44.asServiceRole.functions.invoke(t.fn, t.payload));
          } catch (e: any) {
            await handleFailure(e);
          }
          continue;
        }

        base44.asServiceRole.functions.invoke(t.fn, t.payload)
          .then(async (res: any) => {
            await handleResult(res);
          })
          .catch(async (e: any) => {
            await handleFailure(e);
          });
      }
    })();

    // ── Registrar execução ────────────────────────────────────────────────
    await base44.asServiceRole.entities.SyncExecutionLog.create({
      amazon_account_id: aid,
      operation: 'daily_master_orchestrator',
      trigger_type: body._service_role ? 'automatic' : 'manual',
      status: 'success',
      execution_date: today,
      started_at: startedAt,
      completed_at: nowIso(),
      duration_ms: Date.now() - t0,
      records_processed: queue.length,
      result_summary: JSON.stringify({
        dispatched: queue.length,
        skipped: skipped.length,
        tasks: queue.map(t => t.label),
        skipped_tasks: skipped,
        ads_refresh_slot: refreshSlot,
        ads_refresh_schedule_brt: ['10:00', '14:00', '18:00'],
      }),
    }).catch(() => {});

    return Response.json({
      ok: true,
      orchestrator: 'daily_master_v5',
      account_id: aid,
      date: today,
      dispatched: queue.length,
      skipped: skipped.length,
      tasks: queue.map(t => t.label),
      skipped_tasks: skipped,
      ads_refresh_slot: refreshSlot,
      ads_refresh_schedule_brt: ['10:00', '14:00', '18:00'],
      duration_ms: Date.now() - t0,
    });

  } catch (error: any) {
    return Response.json({ ok: false, error: error?.message, duration_ms: Date.now() - t0 }, { status: 500 });
  }
});

