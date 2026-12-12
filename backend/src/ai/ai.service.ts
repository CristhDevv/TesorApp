import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ValoresService } from '../valores/valores.service';
import { GastosService } from '../gastos/gastos.service';

const MONTH_NAMES = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

function formatCOP(val: number): string {
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    maximumFractionDigits: 0,
  }).format(val || 0);
}

function normalizeText(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

@Injectable()
export class AiService {
  constructor(
    private prisma: PrismaService,
    private valoresService: ValoresService,
    private gastosService: GastosService,
  ) {}

  async askCopilot(userQuery: string, history: any[] = [], context: any = {}) {
    const qNorm = normalizeText(userQuery);

    // 1. Fetch All Periods, Tables, and Churches from Database
    const [allPeriods, allTables, allChurches, allGastos, allIngresosFondos] = await Promise.all([
      this.prisma.periodo.findMany({
        orderBy: { fecha_inicio: 'asc' },
      }),
      this.prisma.tabla.findMany({
        orderBy: { nombre: 'asc' },
      }),
      this.prisma.iglesia.findMany({
        include: { tabla: true },
        orderBy: { orden: 'asc' },
      }),
      this.prisma.gasto.findMany({
        include: {
          periodo: { select: { id: true, nombre: true } },
          campo_fondo: { select: { id: true, nombre: true } },
          creado_por: { select: { id: true, nombre_completo: true } },
        },
        orderBy: { fecha: 'asc' },
      }),
      this.prisma.ingresoFondo.findMany({
        include: {
          periodo: { select: { id: true, nombre: true } },
          campo_fondo: { select: { id: true, nombre: true } },
          creado_por: { select: { id: true, nombre_completo: true } },
        },
        orderBy: { fecha: 'asc' },
      }),
    ]);

    if (allPeriods.length === 0 || allTables.length === 0) {
      return {
        text: '⚠️ No hay períodos o tablas contables configuradas en la base de datos.',
        modelUsed: 'TesorApp Engine',
      };
    }

    // 2. Determine Period Range (Multi-period vs Single period)
    let startMonthIdx = -1;
    let endMonthIdx = -1;

    // Detect range patterns: "de enero hasta agosto", "enero a agosto", "primer semestre", etc.
    for (let i = 0; i < MONTH_NAMES.length; i++) {
      const m1 = MONTH_NAMES[i];
      if (qNorm.includes(m1)) {
        if (startMonthIdx === -1) {
          startMonthIdx = i;
        } else {
          endMonthIdx = i;
        }
      }
    }

    if (qNorm.includes('primer semestre') || qNorm.includes('1er semestre') || qNorm.includes('semestre 1')) {
      startMonthIdx = 0; // Enero
      endMonthIdx = 5; // Junio
    } else if (qNorm.includes('segundo semestre') || qNorm.includes('2do semestre') || qNorm.includes('semestre 2')) {
      startMonthIdx = 6; // Julio
      endMonthIdx = 11; // Diciembre
    } else if (
      qNorm.includes('anual') ||
      qNorm.includes('ano') ||
      qNorm.includes('todo el ano') ||
      qNorm.includes('historico') ||
      qNorm.includes('acumulado') ||
      qNorm.includes('todos los meses') ||
      qNorm.includes('consolidado') ||
      (qNorm.includes('informe') && startMonthIdx === -1 && endMonthIdx === -1) ||
      (qNorm.includes('reporte') && startMonthIdx === -1 && endMonthIdx === -1)
    ) {
      // Full year / all available periods
      startMonthIdx = 0;
      endMonthIdx = allPeriods.length - 1;
    }

    // If single month matched without explicit range
    if (startMonthIdx !== -1 && endMonthIdx === -1) {
      if (qNorm.includes('hasta') || qNorm.includes(' a ') || qNorm.includes('-') || qNorm.includes('al')) {
        // e.g. "hasta agosto" -> from beginning up to August
        endMonthIdx = startMonthIdx;
        startMonthIdx = 0;
      } else {
        endMonthIdx = startMonthIdx;
      }
    }

    // Filter target periods
    let targetPeriods = allPeriods;
    if (startMonthIdx !== -1 && endMonthIdx !== -1) {
      const minIdx = Math.min(startMonthIdx, endMonthIdx);
      const maxIdx = Math.max(startMonthIdx, endMonthIdx);

      targetPeriods = allPeriods.filter((p) => {
        const pMonthIdx = new Date(p.fecha_inicio).getUTCMonth();
        return pMonthIdx >= minIdx && pMonthIdx <= maxIdx;
      });
      if (targetPeriods.length === 0) targetPeriods = allPeriods;
    }

    // 3. Compile Financial Data Across ALL Target Periods and ALL Tables
    const isMultiPeriod = targetPeriods.length > 1;
    const periodRangeTitle = isMultiPeriod
      ? `${targetPeriods[0].nombre} — ${targetPeriods[targetPeriods.length - 1].nombre}`
      : targetPeriods[0].nombre;

    interface MonthSummary {
      period: any;
      periodName: string;
      totalConsolidado: number;
      tableTotals: Record<string, { tableName: string; total: number; activeChurches: number; totalChurches: number }>;
      columnTotals: Record<string, { name: string; slug: string; total: number; isFund: boolean }>;
      activeChurchesCount: number;
      totalChurchesCount: number;
      churchTotals: Record<string, { name: string; total: number; hasValues: boolean; details: string[] }>;
    }

    const monthlySummaries: MonthSummary[] = [];
    const globalTableTotals: Record<string, { name: string; total: number; activeCount: number; churchCount: number }> = {};
    const globalColumnTotals: Record<string, { name: string; slug: string; total: number; isFund: boolean }> = {};
    const globalChurchTotals: Record<string, { name: string; tableName: string; total: number; monthsActive: number }> = {};

    allTables.forEach((t) => {
      globalTableTotals[t.id] = { name: t.nombre, total: 0, activeCount: 0, churchCount: 0 };
    });

    let grandTotalRecaudo = 0;

    for (const p of targetPeriods) {
      let monthTotal = 0;
      let monthActiveChurches = 0;
      let monthTotalChurches = 0;
      const monthTableTotals: Record<string, { tableName: string; total: number; activeChurches: number; totalChurches: number }> = {};
      const monthColumnTotals: Record<string, { name: string; slug: string; total: number; isFund: boolean }> = {};
      const monthChurchTotals: Record<string, { name: string; total: number; hasValues: boolean; details: string[] }> = {};

      for (const t of allTables) {
        let tableData: any = null;
        try {
          tableData = await this.valoresService.findTableValues(t.id, p.id, 'tesorero', undefined, false);
        } catch {
          tableData = { columnas: [], filas: [] };
        }

        const columns = tableData?.columnas || [];
        const rows = tableData?.filas || [];

        const totalIngresosCol = columns.find(
          (c: any) => c.slug === 'total_ingresos' || c.slug === 'ingreso_total' || (c.nombre && /total\s*(ingreso|general|recaudo)/i.test(c.nombre))
        );
        const inputCols = columns.filter(
          (c: any) => c.seccion !== 'Egresos' && c.seccion !== 'Totales' && c.id !== totalIngresosCol?.id
        );

        let tableSum = 0;
        let tableActive = 0;

        rows.forEach((r: any) => {
          const churchName = r.iglesia_nombre || r.iglesia?.nombre || 'Sede';
          let churchTotal = 0;
          let hasValues = false;
          const details: string[] = [];

          columns.forEach((col: any) => {
            const valObj = Array.isArray(r.valores) ? r.valores.find((v: any) => v.campo_id === col.id) : null;
            const isCalc = col.modo_calculo === 'calculado' || valObj?.modo_calculo === 'calculado';
            const isOverridden = isCalc && valObj?.valor_manual !== null && valObj?.valor_manual !== undefined;
            const num = Number(isCalc ? (isOverridden ? valObj?.valor_manual : (valObj?.valor_calculado || 0)) : (valObj?.valor_manual || 0)) || 0;

            if (num > 0) {
              hasValues = true;
              details.push(`${col.nombre}: ${formatCOP(num)}`);

              // Accumulate in monthColumnTotals & globalColumnTotals
              const colKey = col.slug || col.id;
              const isFund = col.es_fondo === true || (col.nombre && /fondo|mision|muser|templo|arriendo|construc|auxilio|ayuda|pastoral|regional/i.test(col.nombre));

              if (!monthColumnTotals[colKey]) {
                monthColumnTotals[colKey] = { name: col.nombre, slug: col.slug || '', total: 0, isFund };
              }
              monthColumnTotals[colKey].total += num;

              if (!globalColumnTotals[colKey]) {
                globalColumnTotals[colKey] = { name: col.nombre, slug: col.slug || '', total: 0, isFund };
              }
              globalColumnTotals[colKey].total += num;
            }
          });

          if (totalIngresosCol) {
            const valObj = Array.isArray(r.valores) ? r.valores.find((v: any) => v.campo_id === totalIngresosCol.id) : null;
            churchTotal = Number(valObj?.valor_calculado ?? valObj?.valor_manual ?? 0) || 0;
          } else {
            inputCols.forEach((col: any) => {
              const valObj = Array.isArray(r.valores) ? r.valores.find((v: any) => v.campo_id === col.id) : null;
              const isCalc = col.modo_calculo === 'calculado' || valObj?.modo_calculo === 'calculado';
              const isOverridden = isCalc && valObj?.valor_manual !== null && valObj?.valor_manual !== undefined;
              const num = Number(isCalc ? (isOverridden ? valObj?.valor_manual : (valObj?.valor_calculado || 0)) : (valObj?.valor_manual || 0)) || 0;
              churchTotal += num;
            });
          }

          if (hasValues) {
            tableActive++;
            monthActiveChurches++;
          }

          tableSum += churchTotal;

          monthChurchTotals[r.iglesia_id] = {
            name: churchName,
            total: churchTotal,
            hasValues,
            details,
          };

          // Global church aggregation
          if (!globalChurchTotals[r.iglesia_id]) {
            globalChurchTotals[r.iglesia_id] = {
              name: churchName,
              tableName: t.nombre,
              total: 0,
              monthsActive: 0,
            };
          }
          globalChurchTotals[r.iglesia_id].total += churchTotal;
          if (hasValues) globalChurchTotals[r.iglesia_id].monthsActive++;
        });

        monthTotal += tableSum;
        monthTotalChurches += rows.length;

        monthTableTotals[t.id] = {
          tableName: t.nombre,
          total: tableSum,
          activeChurches: tableActive,
          totalChurches: rows.length,
        };

        globalTableTotals[t.id].total += tableSum;
        globalTableTotals[t.id].churchCount = rows.length;
        if (tableActive > 0) globalTableTotals[t.id].activeCount++;
      }

      grandTotalRecaudo += monthTotal;

      monthlySummaries.push({
        period: p,
        periodName: p.nombre,
        totalConsolidado: monthTotal,
        tableTotals: monthTableTotals,
        columnTotals: monthColumnTotals,
        activeChurchesCount: monthActiveChurches,
        totalChurchesCount: monthTotalChurches,
        churchTotals: monthChurchTotals,
      });
    }

    // 4. Fetch exact fund summary from GastosService and prepare shared period slices
    const targetPeriodIds = new Set(targetPeriods.map((p) => p.id));
    const periodGastos = allGastos.filter((g) => targetPeriodIds.has(g.periodo_id));
    const totalGastosMonto = periodGastos.reduce((sum, g) => sum + Number(g.monto || 0), 0);

    const periodIngresosFondos = allIngresosFondos.filter((ing) => !ing.periodo_id || targetPeriodIds.has(ing.periodo_id));
    const totalIngresosFondosMonto = periodIngresosFondos.reduce((sum, ing) => sum + Number(ing.monto || 0), 0);

    let fondosResumen: any[] = [];
    try {
      const resumenTargetPeriodId =
        targetPeriods.length === 1 ? targetPeriods[0].id : 'all';
      fondosResumen = (await this.gastosService.getResumen(resumenTargetPeriodId)) || [];
    } catch {
      fondosResumen = [];
    }

    const totalFondosRecaudo = fondosResumen.reduce(
      (sum, f) => sum + Number((targetPeriods.length === 1 ? f.fondo_periodo : f.total_fondo) || 0),
      0,
    );
    const totalFondosGastos = fondosResumen.reduce(
      (sum, f) => sum + Number((targetPeriods.length === 1 ? f.gastos_periodo : f.total_gastos) || 0),
      0,
    );
    const totalFondosCaja = fondosResumen.reduce(
      (sum, f) => sum + Number(f.saldo_disponible || 0),
      0,
    );

    const globalColsList = Object.values(globalColumnTotals);
    const allChurchesList = Object.values(globalChurchTotals);

    const isGenericFundsQuery = /\b(todos los fondos|cada fondo|fondos|caja real|saldo en caja)\b/.test(qNorm);
    const isExpensesIntent = /\b(gasto|gastos|egreso|egresos|salida|salidas|prestamo|pago|pagos)\b/.test(qNorm);

    const matchByKeywords = (name: string, slug = '') => {
      const colNorm = normalizeText(name);
      const slugNorm = normalizeText(slug);
      if (colNorm && qNorm.includes(colNorm)) return true;
      if (slugNorm && slugNorm.length > 2 && qNorm.includes(slugNorm)) return true;
      if ((qNorm.includes('muser') || qNorm.includes('mision')) && (colNorm.includes('mision') || colNorm.includes('muser'))) return true;
      if ((qNorm.includes('arriendo') || qNorm.includes('misionero de zona')) && (colNorm.includes('arriendo') || colNorm.includes('misionero'))) return true;
      if (qNorm.includes('templo') && colNorm.includes('templo')) return true;
      if (qNorm.includes('regional') && colNorm.includes('regional')) return true;
      if (qNorm.includes('nacional') && (colNorm.includes('nacional') || colNorm.includes('10%') || colNorm.includes('10 porciento'))) return true;
      if (qNorm.includes('anos anteriores') && colNorm.includes('anos anteriores')) return true;
      if (qNorm.includes('sonido') && colNorm.includes('sonido')) return true;
      if (qNorm.includes('obra social') && colNorm.includes('obra social')) return true;
      if (qNorm.includes('ministerio') && colNorm.includes('ministerio')) return true;
      if (qNorm.includes('altamira') && colNorm.includes('altamira')) return true;
      if (qNorm.includes('3%') && colNorm.includes('3%')) return true;
      if (qNorm.includes('diezmo') && colNorm.includes('diezmo')) return true;
      if (qNorm.includes('emolumento') && colNorm.includes('emolumento')) return true;
      return false;
    };

    const matchedResumenFund = !isGenericFundsQuery
      ? fondosResumen.find((f) => matchByKeywords(f.campo_fondo_nombre, f.campo_fondo_slug))
      : undefined;
    const matchedPlanillaCol = !isGenericFundsQuery
      ? globalColsList.find((col) => matchByKeywords(col.name, col.slug))
      : undefined;

    // 4A. Specific Fund / Column Inquiry (handles both Planilla columns and manual funds)
    if ((matchedResumenFund || matchedPlanillaCol) && !isExpensesIntent) {
      const targetName = matchedResumenFund?.campo_fondo_nombre || matchedPlanillaCol!.name;
      const targetId = matchedResumenFund?.campo_fondo_id;
      const targetSlug = matchedResumenFund?.campo_fondo_slug || matchedPlanillaCol?.slug;

      if (matchedResumenFund) {
        const recaudoVal = targetPeriods.length === 1 ? matchedResumenFund.fondo_periodo : matchedResumenFund.total_fondo;
        const gastosVal = targetPeriods.length === 1 ? matchedResumenFund.gastos_periodo : matchedResumenFund.total_gastos;
        const saldoVal = matchedResumenFund.saldo_disponible;

        const monthlyFundEvolution = monthlySummaries.map((m) => {
          const found = Object.values(m.columnTotals).find(
            (c) => normalizeText(c.name) === normalizeText(targetName) || (targetSlug && c.slug === targetSlug),
          );
          return { month: m.periodName, total: found?.total || 0 };
        });
        const hasPlanillaSeries = monthlyFundEvolution.some((mf) => mf.total > 0);

        const fundGastos = periodGastos.filter((g) => g.campo_fondo_id === targetId);
        const fundIngresos = periodIngresosFondos.filter((i) => i.campo_fondo_id === targetId);

        let detailSection = '';
        if (hasPlanillaSeries) {
          detailSection =
            `\n\n### Evolución Mensual en Planilla\n\n` +
            `| Período | Aporte del Mes | Participación |\n` +
            `|:---|:---|:---|\n` +
            monthlyFundEvolution
              .map((mf) => `| ${mf.month} | ${formatCOP(mf.total)} | ${recaudoVal > 0 ? ((mf.total / recaudoVal) * 100).toFixed(1) : '0'}% |`)
              .join('\n');
        } else if (fundIngresos.length > 0 || fundGastos.length > 0) {
          const movRows = [
            ...fundIngresos.map((i) => `| ${new Date(i.fecha).toISOString().slice(0, 10)} | Ingreso | ${i.descripcion || 'Aporte manual'} | +${formatCOP(Number(i.monto || 0))} |`),
            ...fundGastos.map((g) => `| ${new Date(g.fecha).toISOString().slice(0, 10)} | Gasto | ${g.descripcion} | -${formatCOP(Number(g.monto || 0))} |`),
          ];
          detailSection =
            `\n\n### Movimientos del Fondo\n\n` +
            `| Fecha | Tipo | Descripción | Monto |\n` +
            `|:---|:---|:---|:---|\n` +
            movRows.join('\n');
        }

        return {
          text:
            `## INFORME OFICIAL — ${targetName.toUpperCase()}\n\n` +
            `**Período:** ${periodRangeTitle}\n\n` +
            `| Concepto | Valor |\n` +
            `|:---|:---|\n` +
            `| Recaudo (${targetPeriods.length === 1 ? 'Período' : 'Acumulado'}) | ${formatCOP(recaudoVal)} |\n` +
            `| Gastos Ejecutados | ${formatCOP(gastosVal)} |\n` +
            `| **Saldo Real en Caja** | **${formatCOP(saldoVal)}** |` +
            detailSection +
            `\n\n[Imprimir / Guardar PDF](#action:print) | [Ver Fondos y Gastos](#tab:gastos)`,
          modelUsed: 'TesorApp Engine (Fondos & Consolidado)',
        };
      }

      const col = matchedPlanillaCol!;
      const monthlyFundEvolution = monthlySummaries.map((m) => {
        const found = Object.values(m.columnTotals).find(
          (c) => normalizeText(c.name) === normalizeText(col.name) || (c.slug && c.slug === col.slug),
        );
        return { month: m.periodName, total: found?.total || 0 };
      });

      return {
        text:
          `## INFORME OFICIAL — ${col.name.toUpperCase()}\n\n` +
          `**Período:** ${periodRangeTitle} (${targetPeriods.length} ${targetPeriods.length === 1 ? 'mes' : 'meses'})\n` +
          `**Total Acumulado en este Concepto:** ${formatCOP(col.total)}\n\n` +
          `### Evolución Mes a Mes — ${col.name}\n\n` +
          `| Período | Aporte del Mes | Participación |\n` +
          `|:---|:---|:---|\n` +
          monthlyFundEvolution
            .map((mf) => `| ${mf.month} | ${formatCOP(mf.total)} | ${col.total > 0 ? ((mf.total / col.total) * 100).toFixed(1) : '0'}% |`)
            .join('\n') +
          `\n| **TOTAL ACUMULADO** | **${formatCOP(col.total)}** | **100%** |\n\n` +
          `[Imprimir / Guardar PDF](#action:print) | [Ver Planilla Contable](#tab:sheet)`,
        modelUsed: 'TesorApp Engine (Consolidado Multi-Tabla)',
      };
    }

    // 4B. Expenses / Gastos Inquiry
    if (isExpensesIntent) {
      const filteredGastos = matchedResumenFund
        ? periodGastos.filter((g) => g.campo_fondo_id === matchedResumenFund.campo_fondo_id)
        : periodGastos;
      const filteredTotal = filteredGastos.reduce((s, g) => s + Number(g.monto || 0), 0);
      const rowsMd =
        filteredGastos.length > 0
          ? filteredGastos
              .slice(-20)
              .reverse()
              .map(
                (g) =>
                  `| ${new Date(g.fecha).toISOString().slice(0, 10)} | ${g.descripcion} | ${g.campo_fondo?.nombre || 'Fondo'} | ${g.periodo?.nombre || '-'} | ${formatCOP(Number(g.monto || 0))} |`,
              )
              .join('\n')
          : `| — | No hay gastos registrados en este alcance | — | — | $0 |`;

      return {
        text:
          `## RELACIÓN DE GASTOS DE TESORERÍA\n\n` +
          `**Período:** ${periodRangeTitle}${matchedResumenFund ? ` | **Fondo:** ${matchedResumenFund.campo_fondo_nombre}` : ''}\n` +
          `**Total Gastos:** **${formatCOP(filteredTotal)}** (${filteredGastos.length} registros)\n\n` +
          `| Fecha | Concepto | Fondo | Período | Monto |\n` +
          `|:---|:---|:---|:---|:---|\n` +
          rowsMd +
          `\n| **TOTAL** | | | **${filteredGastos.length} reg.** | **${formatCOP(filteredTotal)}** |\n\n` +
          `[Imprimir / Guardar PDF](#action:print) | [Ver Fondos y Gastos](#tab:gastos)`,
        modelUsed: 'TesorApp Engine (Gastos)',
      };
    }

    // 4C. Real Cash / Funds Balance Inquiry
    if (/\b(caja|saldo|disponible|fondos)\b/.test(qNorm)) {
      const fundRowsMd =
        fondosResumen.length > 0
          ? fondosResumen
              .map((f) => {
                const rec = targetPeriods.length === 1 ? f.fondo_periodo : f.total_fondo;
                const gas = targetPeriods.length === 1 ? f.gastos_periodo : f.total_gastos;
                return `| ${f.campo_fondo_nombre} | ${formatCOP(rec)} | ${formatCOP(gas)} | **${formatCOP(f.saldo_disponible)}** |`;
              })
              .join('\n')
          : `| — | $0 | $0 | $0 |`;

      return {
        text:
          `## ESTADO DE CAJA REAL Y FONDOS DE TESORERÍA\n\n` +
          `**Período de Referencia:** ${periodRangeTitle}\n` +
          `**Saldo Real en Caja (Disponible):** **${formatCOP(totalFondosCaja)}**\n\n` +
          `| Fondo | Recaudo | Gastos | Saldo en Caja |\n` +
          `|:---|:---|:---|:---|\n` +
          fundRowsMd +
          `\n| **TOTAL REAL EN CAJA** | **${formatCOP(totalFondosRecaudo)}** | **${formatCOP(totalFondosGastos)}** | **${formatCOP(totalFondosCaja)}** |\n\n` +
          `[Imprimir / Guardar PDF](#action:print) | [Ver Fondos y Gastos](#tab:gastos)`,
        modelUsed: 'TesorApp Engine (Caja Real)',
      };
    }

    // 4D. Pending / Missing Churches Inquiry
    if (/\b(pendiente|pendientes|falta|faltan|sin reportar|no han reportado|incumpl|cumplimiento)\b/.test(qNorm)) {
      const latestMonth = monthlySummaries[monthlySummaries.length - 1];
      const latestRows = Object.values(latestMonth?.churchTotals || {});
      const pending = latestRows.filter((c) => !c.hasValues);
      const reported = latestRows.length - pending.length;

      const tableRows =
        pending.length > 0
          ? pending
              .map((c, idx) => `| ${idx + 1} | ${c.name} | Pendiente |`)
              .join('\n')
          : `| — | Todas las congregaciones tienen registros | Al día |`;

      return {
        text:
          `## CUMPLIMIENTO DE CONGREGACIONES — ${latestMonth?.periodName.toUpperCase()}\n\n` +
          `**Al día:** ${reported} de ${latestRows.length} sedes | **Pendientes:** ${pending.length}\n\n` +
          `| # | Congregación | Estado |\n` +
          `|:---|:---|:---|\n` +
          tableRows +
          `\n\n[Ver Planilla Contable](#tab:sheet)`,
        modelUsed: 'TesorApp Engine (Cumplimiento)',
      };
    }

    // 4E. Top / Ranking Churches Inquiry
    if (/\b(top|mayor|mayores|mas aporta|ranking)\b/.test(qNorm)) {
      const top10 = [...allChurchesList].sort((a, b) => b.total - a.total).slice(0, 10);
      return {
        text:
          `## TOP 10 CONGREGACIONES APORTANTES\n\n` +
          `**Período:** ${periodRangeTitle}\n\n` +
          `| # | Congregación | Tabla | Total Aportado | % |\n` +
          `|:---|:---|:---|:---|:---|\n` +
          top10
            .map((c, idx) => {
              const pct = grandTotalRecaudo > 0 ? ((c.total / grandTotalRecaudo) * 100).toFixed(1) : '0';
              return `| ${idx + 1} | ${c.name} | ${c.tableName} | ${formatCOP(c.total)} | ${pct}% |`;
            })
            .join('\n') +
          `\n\n[Imprimir / Guardar PDF](#action:print) | [Ver Planilla Contable](#tab:sheet)`,
        modelUsed: 'TesorApp Engine (Ranking)',
      };
    }

    // 4F. Specific Church Inquiry across the period range
    const matchedChurch = allChurchesList.find((c) => {
      const cNorm = normalizeText(c.name);
      return qNorm.includes(cNorm) || cNorm.split(' ').some((part) => part.length > 3 && qNorm.includes(part));
    });

    if (matchedChurch && (qNorm.includes('iglesia') || qNorm.includes('sede') || qNorm.includes('congregacion') || qNorm.includes(normalizeText(matchedChurch.name)))) {
      const monthlyChurchEvolution = monthlySummaries.map((m) => {
        const ch = Object.entries(m.churchTotals).find(([, obj]) => normalizeText(obj.name) === normalizeText(matchedChurch.name));
        return {
          month: m.periodName,
          total: ch ? ch[1].total : 0,
          hasValues: ch ? ch[1].hasValues : false,
          details: ch ? ch[1].details : [],
        };
      });

      return {
        text: `## INFORME DE CONGREGACIÓN — ${matchedChurch.name.toUpperCase()}\n\n` +
          `**Planilla / Tabla:** ${matchedChurch.tableName}\n` +
          `**Rango de Períodos:** ${periodRangeTitle} (${targetPeriods.length} ${targetPeriods.length === 1 ? 'mes' : 'meses'})\n` +
          `**Total Aportado Acumulado:** ${formatCOP(matchedChurch.total)}\n` +
          `**Meses con Informe Diligenciado:** ${matchedChurch.monthsActive} de ${targetPeriods.length} meses\n\n` +
          `### 1. Desglose Mes a Mes\n\n` +
          `| Mes | Estado | Total Aportado |\n` +
          `|:---|:---|:---|\n` +
          monthlyChurchEvolution.map((me) => `| ${me.month} | ${me.hasValues ? 'Al dia' : 'Pendiente'} | ${formatCOP(me.total)} |`).join('\n') +
          `\n| **TOTAL ACUMULADO** | | **${formatCOP(matchedChurch.total)}** |\n\n` +
          `[Imprimir / Guardar este Informe en PDF](#action:print) | [Ver Planilla Contable](#tab:sheet)`,
        modelUsed: 'TesorApp Engine (Consolidado Multi-Tabla)',
      };
    }

    // 5. Build Complete, Multi-Period & Multi-Table Consolidated Report
    const tableNamesList = allTables.map((t) => t.nombre);
    const topChurchesGlobal = [...allChurchesList].sort((a, b) => b.total - a.total).slice(0, 8);

    // Build Evolution Table Rows
    const evolutionTableRows = monthlySummaries.map((m) => {
      const tableCells = allTables.map((t) => formatCOP(m.tableTotals[t.id]?.total || 0)).join(' | ');
      const pct = m.totalChurchesCount > 0 ? Math.round((m.activeChurchesCount / m.totalChurchesCount) * 100) : 0;
      return `| ${m.periodName} | ${tableCells} | **${formatCOP(m.totalConsolidado)}** | ${m.activeChurchesCount}/${m.totalChurchesCount} (${pct}%) |`;
    });

    const tableHeaders = allTables.map((t) => `Tabla ${t.nombre}`).join(' | ');
    const tableSeparators = allTables.map(() => ':---').join(' | ');
    const tableFooterTotals = allTables.map((t) => `**${formatCOP(globalTableTotals[t.id].total)}**`).join(' | ');

    // Filter main financial concepts/funds
    const topFunds = globalColsList
      .filter((c) => c.total > 0 && c.slug !== 'total_ingresos' && c.slug !== 'ingreso_total')
      .sort((a, b) => b.total - a.total);

    const fullReportText =
      `## INFORME OFICIAL Y CONSOLIDADO DE TESORERÍA\n\n` +
      `**Período de Análisis:** ${periodRangeTitle} (${targetPeriods.length} ${targetPeriods.length === 1 ? 'mes' : 'meses auditados'})\n` +
      `**Planillas Incluidas:** ${tableNamesList.join(' y ')} — 100% de la Zona\n` +
      `**Recaudo Total Consolidado (Planillas):** ${formatCOP(grandTotalRecaudo)}\n` +
      `**Saldo Real en Caja (Fondos Propios):** ${formatCOP(totalFondosCaja)}\n\n` +
      `### 1. Evolución Mensual del Recaudo por Planillas\n\n` +
      `| Período | ${tableHeaders} | Total Consolidado | Cumplimiento |\n` +
      `|:---| ${tableSeparators} |:---|:---|\n` +
      evolutionTableRows.join('\n') +
      `\n| **TOTAL ACUMULADO** | ${tableFooterTotals} | **${formatCOP(grandTotalRecaudo)}** | **Consolidado** |\n\n` +
      `### 2. Aportes por Planillas\n\n` +
      allTables
        .map((t) => {
          const tot = globalTableTotals[t.id]?.total || 0;
          const share = grandTotalRecaudo > 0 ? ((tot / grandTotalRecaudo) * 100).toFixed(1) : '0';
          const churchCount = globalTableTotals[t.id]?.churchCount || 0;
          return `- **Tabla ${t.nombre}** (${churchCount} congregaciones): ${formatCOP(tot)} — ${share}% del recaudo total`;
        })
        .join('\n') +
      `\n\n### 3. Consolidado Acumulado por Conceptos de Planilla\n\n` +
      `| Concepto | Total Acumulado | % |\n` +
      `|:---|:---|:---|\n` +
      topFunds
        .map((f) => {
          const share = grandTotalRecaudo > 0 ? `${((f.total / grandTotalRecaudo) * 100).toFixed(1)}%` : '0%';
          return `| ${f.name} | ${formatCOP(f.total)} | ${share} |`;
        })
        .join('\n') +
      `\n\n### 4. Caja Real de Fondos de Tesorería\n\n` +
      `| Concepto | Valor |\n` +
      `|:---|:---|\n` +
      `| Recaudo Total de Fondos | ${formatCOP(totalFondosRecaudo)} |\n` +
      `| Gastos Ejecutados | ${formatCOP(totalFondosGastos)} |\n` +
      `| **Saldo Real en Caja (Disponible)** | **${formatCOP(totalFondosCaja)}** |\n\n` +
      `### 5. Principales Congregaciones Aportantes — ${periodRangeTitle}\n\n` +
      topChurchesGlobal
        .map((c, idx) => {
          const share = grandTotalRecaudo > 0 ? `${((c.total / grandTotalRecaudo) * 100).toFixed(1)}%` : '';
          return `${idx + 1}. **${c.name}** (${c.tableName}): ${formatCOP(c.total)} — ${share} | ${c.monthsActive}/${targetPeriods.length} meses al día`;
        })
        .join('\n') +
      `\n\n---\n` +
      `Certificación emitida con base en los registros contables oficiales del sistema TesorApp para las planillas ${tableNamesList.join(', ')}.\n\n` +
      `[Imprimir / Guardar este Informe en PDF](#action:print) | [Ver Planilla Contable](#tab:sheet) | [Ver Fondos y Gastos](#tab:gastos)`;

    return {
      text: fullReportText,
      modelUsed: 'TesorApp Engine (Consolidado Multi-Tabla & Multi-Periodo)',
    };
  }
}


