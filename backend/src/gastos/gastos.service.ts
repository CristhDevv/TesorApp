import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { HistorialService } from "../historial/historial.service";
import { EntidadAuditoria } from "@prisma/client";

/**
 * Links non-fund planilla columns from specific tables directly into a treasury fund
 * without altering planilla formulas (e.g., Campos Blancos 10% -> 3% fund).
 */
const FUND_SOURCE_COLUMN_LINKS: ReadonlyArray<{
  sourceSlug: string;
  targetFundSlug: string;
  tableNameFilter: string;
  movementLabel: string;
}> = [
  {
    sourceSlug: "c_10_porciento",
    targetFundSlug: "c_3_porciento",
    tableNameFilter: "campos blancos",
    movementLabel: "Recaudo mensual 10% Campos Blancos",
  },
];

@Injectable()
export class GastosService {
  constructor(
    private prisma: PrismaService,
    private historial: HistorialService,
  ) {}

  async findAll(periodoId?: string, campoFondoId?: string) {
    const isAllPeriods = periodoId === "all" || periodoId === "historico" || periodoId === "todos";
    return this.prisma.gasto.findMany({
      where: {
        ...(periodoId && !isAllPeriods ? { periodo_id: periodoId } : {}),
        ...(campoFondoId ? { campo_fondo_id: campoFondoId } : {}),
      },
      include: {
        campo_fondo: { select: { id: true, nombre: true, slug: true } },
        periodo: { select: { id: true, nombre: true } },
        creado_por: { select: { id: true, nombre_completo: true } },
      },
      orderBy: [{ periodo_id: "asc" }, { fecha: "desc" }],
    });
  }

  async getResumen(periodoId: string) {
    if (!periodoId) throw new BadRequestException("Se requiere periodo_id.");
    const isAllPeriods = periodoId === "all" || periodoId === "historico" || periodoId === "todos";

    let priorPeriodIds: string[] = [];
    if (isAllPeriods) {
      const allPeriods = await this.prisma.periodo.findMany({ select: { id: true } });
      priorPeriodIds = allPeriods.map((p) => p.id);
    } else {
      const periodo = await this.prisma.periodo.findUnique({ where: { id: periodoId } });
      if (!periodo) throw new NotFoundException("Periodo no encontrado.");

      // 1. Fetch all prior and current periods up to this period's end date
      const allPriorPeriods = await this.prisma.periodo.findMany({
        where: { fecha_fin: { lte: periodo.fecha_fin } },
        select: { id: true },
      });
      priorPeriodIds = allPriorPeriods.map((p) => p.id);
      if (!priorPeriodIds.includes(periodoId)) {
        priorPeriodIds.push(periodoId);
      }
    }

    // 2. Fetch all active designated fund fields (both column funds and standalone manual funds)
    const camposFondo = await this.prisma.campoPlantilla.findMany({
      where: {
        es_fondo: true,
        activo: true,
      },
      select: { 
        id: true, 
        nombre: true, 
        slug: true, 
        modo_calculo: true,
        es_acumulable: true, 
        es_temporal: true,
        es_transito: true,
        ente_superior_nombre: true,
        seccion: true, 
        orden: true,
        visible_para_tesorero: true,
        visible_para_iglesia: true,
      },
      orderBy: [{ seccion: "asc" }, { orden: "asc" }],
    });

    // 2b. Resolve linked planilla source columns (e.g. 10% from Campos Blancos -> 3%)
    const fundBySlug = new Map(camposFondo.map((f) => [f.slug, f]));
    const applicableLinks = FUND_SOURCE_COLUMN_LINKS.filter((l) => fundBySlug.has(l.targetFundSlug));
    const linkedSourceMap = new Map<string, { targetFundId: string; tableNameFilter: string }>();
    if (applicableLinks.length > 0) {
      const sourceFields = await this.prisma.campoPlantilla.findMany({
        where: {
          slug: { in: applicableLinks.map((l) => l.sourceSlug) },
          activo: true,
        },
        select: { id: true, slug: true, nombre: true },
      });
      for (const link of applicableLinks) {
        const targetFund = fundBySlug.get(link.targetFundSlug);
        const sourceField = sourceFields.find((s) => s.slug === link.sourceSlug);
        if (targetFund && sourceField && sourceField.id !== targetFund.id) {
          linkedSourceMap.set(sourceField.id, {
            targetFundId: targetFund.id,
            tableNameFilter: link.tableNameFilter,
          });
        }
      }
    }

    // 2c. Fetch manual fund incomes for current period and prior periods (summing multiple deposits)
    const currentIngresos = isAllPeriods
      ? []
      : await this.prisma.ingresoFondo.findMany({
          where: { periodo_id: periodoId },
        });
    const currentIngresosMap = new Map<string, number>();
    for (const i of currentIngresos) {
      currentIngresosMap.set(
        i.campo_fondo_id,
        (currentIngresosMap.get(i.campo_fondo_id) || 0) + Number(i.monto ?? 0),
      );
    }

    // Fetch manual fund incomes up to the selected period (historical continuity)
    const allManualIngresos = await this.prisma.ingresoFondo.findMany({
      where: isAllPeriods
        ? undefined
        : {
            OR: [{ periodo_id: { in: priorPeriodIds } }, { periodo_id: null }],
          },
      select: { campo_fondo_id: true, monto: true, fecha: true },
      orderBy: { fecha: "desc" },
    });
    const accumIngresosMap = new Map<string, number>();
    const latestFechaMap = new Map<string, string>();
    for (const i of allManualIngresos) {
      const current = accumIngresosMap.get(i.campo_fondo_id) || 0;
      accumIngresosMap.set(i.campo_fondo_id, current + Number(i.monto ?? 0));
      if (!latestFechaMap.has(i.campo_fondo_id) && i.fecha) {
        latestFechaMap.set(i.campo_fondo_id, i.fecha.toISOString().split("T")[0]);
      }
    }

    // 3. Gastos in current period (or all periods when isAllPeriods)
    const periodGastos = await this.prisma.gasto.groupBy({
      by: ["campo_fondo_id"],
      where: isAllPeriods ? undefined : { periodo_id: periodoId },
      _sum: { monto: true },
    });
    const periodGastosMap = new Map(periodGastos.map((g) => [g.campo_fondo_id, Number(g._sum.monto ?? 0)]));

    // 4. Accumulated gastos across all periods up to current period
    const accumGastos = await this.prisma.gasto.groupBy({
      by: ["campo_fondo_id"],
      where: isAllPeriods ? undefined : { periodo_id: { in: priorPeriodIds } },
      _sum: { monto: true },
    });
    const accumGastosMap = new Map(accumGastos.map((g) => [g.campo_fondo_id, Number(g._sum.monto ?? 0)]));

    // 5. Fetch active churches with their assigned table columns for exact planilla parity
    const activeChurches = await this.prisma.iglesia.findMany({
      where: { estado: "activa" },
      select: {
        id: true,
        tabla: {
          select: {
            nombre: true,
            campos: { select: { campo_id: true } },
          },
        },
      },
    });
    const churchAllowedFieldsMap = new Map<string, Set<string> | null>();
    const churchTableNameMap = new Map<string, string>();
    for (const ch of activeChurches) {
      const tableCampos = ch.tabla?.campos;
      churchAllowedFieldsMap.set(
        ch.id,
        Array.isArray(tableCampos) && tableCampos.length > 0
          ? new Set(tableCampos.map((ct) => ct.campo_id))
          : null,
      );
      churchTableNameMap.set(ch.id, ch.tabla?.nombre?.trim().toLowerCase() || "");
    }

    // 6. Compute planilla fund totals per field without double-counting overrides or out-of-table values
    const fundFieldIds = camposFondo.map((f) => f.id);
    const allQueryFieldIds = Array.from(new Set([...fundFieldIds, ...linkedSourceMap.keys()]));
    const activeChurchIds = activeChurches.map((c) => c.id);
    const priorValoresRecords =
      allQueryFieldIds.length > 0 && activeChurchIds.length > 0
        ? await this.prisma.valor.findMany({
            where: {
              campo_id: { in: allQueryFieldIds },
              iglesia_id: { in: activeChurchIds },
              ...(isAllPeriods ? {} : { periodo_id: { in: priorPeriodIds } }),
            },
            select: {
              iglesia_id: true,
              campo_id: true,
              periodo_id: true,
              valor_manual: true,
              valor_calculado: true,
            },
          })
        : [];

    const colCurrentSumMap = new Map<string, number>();
    const priorSumMap = new Map<string, number>();
    for (const v of priorValoresRecords) {
      const allowedSet = churchAllowedFieldsMap.get(v.iglesia_id);
      if (allowedSet && !allowedSet.has(v.campo_id)) continue;

      const valNum = Number(v.valor_manual ?? v.valor_calculado ?? 0);
      if (Number.isNaN(valNum)) continue;

      let targetFundId = v.campo_id;
      const link = linkedSourceMap.get(v.campo_id);
      if (link) {
        if (churchTableNameMap.get(v.iglesia_id) !== link.tableNameFilter) continue;
        targetFundId = link.targetFundId;
      }

      priorSumMap.set(targetFundId, (priorSumMap.get(targetFundId) || 0) + valNum);
      if (isAllPeriods || v.periodo_id === periodoId) {
        colCurrentSumMap.set(targetFundId, (colCurrentSumMap.get(targetFundId) || 0) + valNum);
      }
    }

    // 7. Map each fund field to its summary
    return camposFondo.map((f) => {
      const manualPeriodVal = isAllPeriods ? (accumIngresosMap.get(f.id) || 0) : (currentIngresosMap.get(f.id) || 0);
      const colPeriodVal = colCurrentSumMap.get(f.id) || 0;
      const fondoPeriodo = manualPeriodVal + colPeriodVal;

      const gastosPeriodo = periodGastosMap.get(f.id) || 0;
      const saldoPeriodo = fondoPeriodo - gastosPeriodo;

      // Accumulated calculation:
      // For any treasury fund (column-based or manual), the true cumulative collection up to this active period
      // is the sum of all monthly collections from planillas (colPriorSum) + direct fund deposits (manualAccum).
      const colPriorSum = priorSumMap.get(f.id) ?? 0;
      const manualAccum = accumIngresosMap.get(f.id) ?? 0;
      
      const isColumna = f.visible_para_tesorero !== false || f.visible_para_iglesia !== false;
      const isManual = !isColumna || (manualAccum > 0 && colPriorSum === 0);

      const totalFondo = colPriorSum + manualAccum;
      const fondoAcumulado = totalFondo;
        
      const gastosAcumulados = accumGastosMap.get(f.id) || 0;
      const totalGastos = gastosAcumulados;
      const saldoDisponible = totalFondo - totalGastos;
      const saldoAcumulado = saldoDisponible;

      return {
        campo_fondo_id: f.id,
        campo_fondo_nombre: f.nombre,
        campo_fondo_slug: f.slug,
        es_acumulable: f.es_acumulable,
        es_transito: f.es_transito,
        es_manual: isManual,
        es_columna: !isManual,
        ente_superior_nombre: f.ente_superior_nombre,
        seccion: f.seccion,
        fecha_ingreso: latestFechaMap.get(f.id) || null,
        // Período actual
        fondo_periodo: fondoPeriodo,
        gastos_periodo: gastosPeriodo,
        saldo_periodo: saldoPeriodo,
        // Histórico Acumulado
        fondo_acumulado: fondoAcumulado,
        gastos_acumulados: gastosAcumulados,
        saldo_acumulado: saldoAcumulado,
        // Totales efectivos para el fondo
        total_fondo: totalFondo,
        total_gastos: totalGastos,
        saldo_disponible: saldoDisponible,
      };
    });
  }

  async findOne(id: string) {
    const gasto = await this.prisma.gasto.findUnique({
      where: { id },
      include: {
        campo_fondo: { select: { id: true, nombre: true, slug: true } },
        periodo: { select: { id: true, nombre: true } },
        creado_por: { select: { id: true, nombre_completo: true } },
      },
    });
    if (!gasto) throw new NotFoundException("Gasto no encontrado.");
    return gasto;
  }

  async createFondoManual(
    data: {
      nombre: string;
      monto?: number;
      periodo_id?: string;
      fecha?: string;
      es_transito?: boolean;
      ente_superior_nombre?: string;
      es_acumulable?: boolean;
    },
    realizadoPor: string,
    userRol: string,
  ) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede crear fondos.");
    if (!data.nombre || !data.nombre.trim()) throw new BadRequestException("El nombre del fondo es requerido.");

    return this.prisma.$transaction(async (tx) => {
      let baseSlug = data.nombre.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "fondo";
      let slug = baseSlug;
      let counter = 1;
      while (await tx.campoPlantilla.findUnique({ where: { slug } })) {
        slug = `${baseSlug}_${counter++}`;
      }

      const campo = await tx.campoPlantilla.create({
        data: {
          nombre: data.nombre.trim(),
          slug,
          tipo: "moneda",
          modo_calculo: "manual",
          es_acumulable: data.es_acumulable ?? true,
          es_fondo: true,
          es_transito: data.es_transito ?? false,
          ente_superior_nombre: data.es_transito ? data.ente_superior_nombre?.trim() || null : null,
          seccion: "Egresos",
          seccion_iglesia: "Egresos",
          seccion_tesorero: "Egresos",
          orden: 999,
          aplica_a_todas_las_iglesias: false,
          visible_para_iglesia: false,
          visible_para_tesorero: false, // NOT a column in the planilla
          es_temporal: false,
          activo: true,
        },
      });

      let targetPeriodoId = data.periodo_id;
      if (!targetPeriodoId && data.fecha) {
        const matchPeriod = await tx.periodo.findFirst({
          where: {
            fecha_inicio: { lte: new Date(data.fecha) },
            fecha_fin: { gte: new Date(data.fecha) },
          },
        });
        targetPeriodoId = matchPeriod?.id;
      }
      if (!targetPeriodoId) {
        const earliest = await tx.periodo.findFirst({ orderBy: { fecha_inicio: "asc" } });
        targetPeriodoId = earliest?.id;
      }

      if (data.monto !== undefined && data.monto !== null && Number(data.monto) > 0) {
        const fechaVal = data.fecha ? new Date(data.fecha) : new Date();
        await tx.ingresoFondo.create({
          data: {
            campo_fondo_id: campo.id,
            periodo_id: targetPeriodoId,
            monto: Number(data.monto) || 0,
            fecha: fechaVal,
            descripcion: "Monto / Recaudo inicial",
            creado_por_id: realizadoPor,
          },
        });
      }

      await this.historial.log(tx, {
        entidad: EntidadAuditoria.campo_plantilla,
        entidadId: campo.id,
        accion: "creacion",
        valorNuevo: { ...campo, monto_inicial: data.monto, fecha_ingreso: data.fecha, periodo_id: targetPeriodoId },
        realizadoPor,
      });

      return campo;
    });
  }

  async updateFondoManual(
    id: string,
    data: {
      nombre?: string;
      monto?: number;
      periodo_id?: string;
      fecha?: string;
      es_transito?: boolean;
      ente_superior_nombre?: string;
      es_acumulable?: boolean;
    },
    realizadoPor: string,
    userRol: string,
  ) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede modificar fondos.");

    return this.prisma.$transaction(async (tx) => {
      const campo = await tx.campoPlantilla.findUnique({ where: { id } });
      if (!campo) throw new NotFoundException("Fondo no encontrado.");

      const updatedData: any = {};
      if (data.nombre && data.nombre.trim()) updatedData.nombre = data.nombre.trim();
      if (data.es_transito !== undefined) updatedData.es_transito = data.es_transito;
      if (data.ente_superior_nombre !== undefined) updatedData.ente_superior_nombre = data.ente_superior_nombre;
      if (data.es_acumulable !== undefined) updatedData.es_acumulable = data.es_acumulable;

      const updatedCampo = await tx.campoPlantilla.update({
        where: { id },
        data: updatedData,
      });

      let targetPeriodoId = data.periodo_id;
      if (!targetPeriodoId && data.fecha) {
        const matchPeriod = await tx.periodo.findFirst({
          where: {
            fecha_inicio: { lte: new Date(data.fecha) },
            fecha_fin: { gte: new Date(data.fecha) },
          },
        });
        targetPeriodoId = matchPeriod?.id;
      }
      if (!targetPeriodoId) {
        const earliest = await tx.periodo.findFirst({ orderBy: { fecha_inicio: "asc" } });
        targetPeriodoId = earliest?.id;
      }

      if (data.monto !== undefined && data.monto !== null) {
        const fechaVal = data.fecha ? new Date(data.fecha) : new Date();
        const existing = await tx.ingresoFondo.findFirst({
          where: { campo_fondo_id: id },
        });

        if (existing) {
          await tx.ingresoFondo.update({
            where: { id: existing.id },
            data: {
              monto: Number(data.monto) || 0,
              fecha: fechaVal,
              ...(targetPeriodoId ? { periodo_id: targetPeriodoId } : {}),
            },
          });
        } else if (targetPeriodoId) {
          await tx.ingresoFondo.create({
            data: {
              campo_fondo_id: id,
              periodo_id: targetPeriodoId,
              monto: Number(data.monto) || 0,
              fecha: fechaVal,
            },
          });
        }
      }

      await this.historial.log(tx, {
        entidad: EntidadAuditoria.campo_plantilla,
        entidadId: id,
        accion: "actualizacion",
        valorAnterior: campo,
        valorNuevo: { ...updatedCampo, monto_actualizado: data.monto, fecha_ingreso: data.fecha, periodo_id: targetPeriodoId },
        realizadoPor,
      });

      return updatedCampo;
    });
  }

  async setMontoFondo(
    id: string,
    data: { monto: number; periodo_id?: string; fecha?: string; observacion?: string; descripcion?: string },
    realizadoPor: string,
    userRol: string,
  ) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede actualizar montos de fondos.");

    let targetPeriodoId = data.periodo_id;
    if (!targetPeriodoId && data.fecha) {
      const matchPeriod = await this.prisma.periodo.findFirst({
        where: {
          fecha_inicio: { lte: new Date(data.fecha) },
          fecha_fin: { gte: new Date(data.fecha) },
        },
      });
      targetPeriodoId = matchPeriod?.id;
    }
    if (!targetPeriodoId) {
      const earliest = await this.prisma.periodo.findFirst({ orderBy: { fecha_inicio: "asc" } });
      targetPeriodoId = earliest?.id;
    }

    const fechaVal = data.fecha ? new Date(data.fecha) : new Date();

    const existing = await this.prisma.ingresoFondo.findFirst({
      where: { campo_fondo_id: id },
    });

    if (existing) {
      return this.prisma.ingresoFondo.update({
        where: { id: existing.id },
        data: {
          monto: Number(data.monto) || 0,
          fecha: fechaVal,
          descripcion: data.descripcion || data.observacion || null,
          observacion: data.observacion || null,
          ...(targetPeriodoId ? { periodo_id: targetPeriodoId } : {}),
        },
      });
    }

    return this.prisma.ingresoFondo.create({
      data: {
        campo_fondo_id: id,
        periodo_id: targetPeriodoId,
        monto: Number(data.monto) || 0,
        fecha: fechaVal,
        descripcion: data.descripcion || data.observacion || null,
        observacion: data.observacion || null,
      },
    });
  }

  async addIngresoFondo(
    campoFondoId: string,
    data: { monto: number; fecha?: string; descripcion?: string; observacion?: string; periodo_id?: string },
    realizadoPor: string,
    userRol: string,
  ) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede registrar ingresos a fondos.");
    if (!data.monto || Number(data.monto) <= 0) throw new BadRequestException("El monto debe ser mayor a 0.");

    const campo = await this.prisma.campoPlantilla.findUnique({ where: { id: campoFondoId } });
    if (!campo) throw new NotFoundException("Fondo no encontrado.");

    let targetPeriodoId = data.periodo_id;
    if (!targetPeriodoId && data.fecha) {
      const matchPeriod = await this.prisma.periodo.findFirst({
        where: {
          fecha_inicio: { lte: new Date(data.fecha) },
          fecha_fin: { gte: new Date(data.fecha) },
        },
      });
      targetPeriodoId = matchPeriod?.id;
    }
    if (!targetPeriodoId) {
      const earliest = await this.prisma.periodo.findFirst({ orderBy: { fecha_inicio: "asc" } });
      targetPeriodoId = earliest?.id;
    }

    const fechaVal = data.fecha ? new Date(data.fecha) : new Date();

    const ingreso = await this.prisma.ingresoFondo.create({
      data: {
        campo_fondo_id: campoFondoId,
        periodo_id: targetPeriodoId,
        monto: Number(data.monto),
        fecha: fechaVal,
        descripcion: data.descripcion?.trim() || null,
        observacion: data.observacion?.trim() || null,
        creado_por_id: realizadoPor,
      },
      include: {
        creado_por: { select: { id: true, nombre_completo: true } },
      },
    });

    await this.historial.log(this.prisma, {
      entidad: EntidadAuditoria.campo_plantilla,
      entidadId: campoFondoId,
      accion: "actualizacion",
      valorNuevo: {
        tipo_accion: "nuevo_ingreso_fondo",
        ingreso_id: ingreso.id,
        monto: data.monto,
        fecha: data.fecha,
        descripcion: data.descripcion,
      },
      realizadoPor,
    });

    return ingreso;
  }

  async updateIngresoFondo(
    ingresoId: string,
    data: { monto?: number; fecha?: string; descripcion?: string; observacion?: string },
    realizadoPor: string,
    userRol: string,
  ) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede modificar ingresos.");

    const existing = await this.prisma.ingresoFondo.findUnique({ where: { id: ingresoId } });
    if (!existing) throw new NotFoundException("Ingreso no encontrado.");

    const updatedData: any = {};
    if (data.monto !== undefined) updatedData.monto = Number(data.monto);
    if (data.fecha) updatedData.fecha = new Date(data.fecha);
    if (data.descripcion !== undefined) updatedData.descripcion = data.descripcion?.trim() || null;
    if (data.observacion !== undefined) updatedData.observacion = data.observacion?.trim() || null;

    const updated = await this.prisma.ingresoFondo.update({
      where: { id: ingresoId },
      data: updatedData,
    });

    await this.historial.log(this.prisma, {
      entidad: EntidadAuditoria.campo_plantilla,
      entidadId: existing.campo_fondo_id,
      accion: "actualizacion",
      valorAnterior: existing,
      valorNuevo: updated,
      realizadoPor,
    });

    return updated;
  }

  async deleteIngresoFondo(ingresoId: string, realizadoPor: string, userRol: string) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede eliminar ingresos.");

    const existing = await this.prisma.ingresoFondo.findUnique({ where: { id: ingresoId } });
    if (!existing) throw new NotFoundException("Ingreso no encontrado.");

    await this.prisma.ingresoFondo.delete({ where: { id: ingresoId } });

    await this.historial.log(this.prisma, {
      entidad: EntidadAuditoria.campo_plantilla,
      entidadId: existing.campo_fondo_id,
      accion: "eliminacion",
      valorAnterior: existing,
      realizadoPor,
    });

    return { success: true, message: "Ingreso eliminado correctamente." };
  }

  async getMovimientosFondo(campoFondoId: string) {
    const campo = await this.prisma.campoPlantilla.findUnique({
      where: { id: campoFondoId },
    });
    if (!campo) throw new NotFoundException("Fondo no encontrado.");

    const applicableLinks = FUND_SOURCE_COLUMN_LINKS.filter((l) => l.targetFundSlug === campo.slug);
    const linkedSourceMap = new Map<
      string,
      { sourceSlug: string; tableNameFilter: string; movementLabel: string }
    >();
    if (applicableLinks.length > 0) {
      const sourceFields = await this.prisma.campoPlantilla.findMany({
        where: {
          slug: { in: applicableLinks.map((l) => l.sourceSlug) },
          activo: true,
        },
        select: { id: true, slug: true },
      });
      for (const link of applicableLinks) {
        const sourceField = sourceFields.find((s) => s.slug === link.sourceSlug);
        if (sourceField && sourceField.id !== campoFondoId) {
          linkedSourceMap.set(sourceField.id, {
            sourceSlug: link.sourceSlug,
            tableNameFilter: link.tableNameFilter,
            movementLabel: link.movementLabel,
          });
        }
      }
    }

    const [ingresos, gastos, activeChurches, planillaValoresRaw, periodos] = await Promise.all([
      this.prisma.ingresoFondo.findMany({
        where: { campo_fondo_id: campoFondoId },
        include: {
          periodo: { select: { id: true, nombre: true } },
          creado_por: { select: { id: true, nombre_completo: true } },
        },
        orderBy: [{ fecha: "asc" }, { creado_en: "asc" }],
      }),
      this.prisma.gasto.findMany({
        where: { campo_fondo_id: campoFondoId },
        include: {
          periodo: { select: { id: true, nombre: true } },
          creado_por: { select: { id: true, nombre_completo: true } },
        },
        orderBy: [{ fecha: "asc" }, { creado_en: "asc" }],
      }),
      this.prisma.iglesia.findMany({
        where: { estado: "activa" },
        select: {
          id: true,
          tabla: { select: { nombre: true, campos: { select: { campo_id: true } } } },
        },
      }),
      this.prisma.valor.findMany({
        where: { campo_id: { in: [campoFondoId, ...linkedSourceMap.keys()] } },
        select: {
          iglesia_id: true,
          campo_id: true,
          periodo_id: true,
          valor_manual: true,
          valor_calculado: true,
        },
      }),
      this.prisma.periodo.findMany({
        orderBy: { fecha_inicio: "asc" },
      }),
    ]);

    const periodoMap = new Map(periodos.map((p) => [p.id, p]));
    const activeChurchIds = new Set(activeChurches.map((c) => c.id));
    const churchAllowedFieldsMap = new Map<string, Set<string> | null>();
    const churchTableNameMap = new Map<string, string>();
    for (const ch of activeChurches) {
      const tc = ch.tabla?.campos;
      churchAllowedFieldsMap.set(
        ch.id,
        Array.isArray(tc) && tc.length > 0 ? new Set(tc.map((x) => x.campo_id)) : null,
      );
      churchTableNameMap.set(ch.id, ch.tabla?.nombre?.trim().toLowerCase() || "");
    }

    const planillaByPeriodo = new Map<string, number>();
    const linkedBySourceAndPeriodo = new Map<string, Map<string, number>>();
    for (const v of planillaValoresRaw) {
      if (!activeChurchIds.has(v.iglesia_id)) continue;
      const allowedSet = churchAllowedFieldsMap.get(v.iglesia_id);
      if (allowedSet && !allowedSet.has(v.campo_id)) continue;
      const num = Number(v.valor_manual ?? v.valor_calculado ?? 0);
      if (Number.isNaN(num)) continue;

      if (v.campo_id === campoFondoId) {
        planillaByPeriodo.set(v.periodo_id, (planillaByPeriodo.get(v.periodo_id) || 0) + num);
      } else {
        const link = linkedSourceMap.get(v.campo_id);
        if (!link) continue;
        if (churchTableNameMap.get(v.iglesia_id) !== link.tableNameFilter) continue;
        if (!linkedBySourceAndPeriodo.has(v.campo_id)) {
          linkedBySourceAndPeriodo.set(v.campo_id, new Map());
        }
        const pMap = linkedBySourceAndPeriodo.get(v.campo_id)!;
        pMap.set(v.periodo_id, (pMap.get(v.periodo_id) || 0) + num);
      }
    }

    // Format all items into unified ledger entries
    const items: Array<{
      id: string;
      tipo: 'ingreso' | 'egreso';
      fecha: string;
      monto: number;
      descripcion: string;
      observacion?: string | null;
      periodo_nombre?: string | null;
      creado_por_nombre?: string | null;
      creado_en: Date;
      es_manual: boolean;
    }> = [];

    // 1. Planilla monthly collections
    for (const [pId, montoTotal] of planillaByPeriodo.entries()) {
      if (montoTotal > 0) {
        const per = periodoMap.get(pId);
        const fechaStr = per?.fecha_inicio
          ? per.fecha_inicio.toISOString().split('T')[0]
          : new Date().toISOString().split('T')[0];

        items.push({
          id: `planilla-${pId}`,
          tipo: 'ingreso',
          fecha: fechaStr,
          monto: montoTotal,
          descripcion: `Recaudo mensual planilla (${per?.nombre || 'Período'})`,
          observacion: 'Recaudado automáticamente desde los informes de las congregaciones',
          periodo_nombre: per?.nombre || null,
          creado_por_nombre: 'Planilla Contable',
          creado_en: per?.fecha_inicio ? new Date(per.fecha_inicio) : new Date(),
          es_manual: false,
        });
      }
    }

    // 1b. Linked table-scoped source column collections (e.g. 10% Campos Blancos -> 3%)
    for (const [sourceId, pMap] of linkedBySourceAndPeriodo.entries()) {
      const link = linkedSourceMap.get(sourceId);
      if (!link) continue;
      for (const [pId, montoTotal] of pMap.entries()) {
        if (montoTotal > 0) {
          const per = periodoMap.get(pId);
          const fechaStr = per?.fecha_inicio
            ? per.fecha_inicio.toISOString().split('T')[0]
            : new Date().toISOString().split('T')[0];

          items.push({
            id: `planilla-link-${link.sourceSlug}-${pId}`,
            tipo: 'ingreso',
            fecha: fechaStr,
            monto: montoTotal,
            descripcion: `${link.movementLabel} (${per?.nombre || 'Período'})`,
            observacion: 'Aporte del 10% de Campos Blancos integrado automáticamente al fondo',
            periodo_nombre: per?.nombre || null,
            creado_por_nombre: 'Planilla Contable',
            creado_en: per?.fecha_inicio ? new Date(per.fecha_inicio) : new Date(),
            es_manual: false,
          });
        }
      }
    }

    // 2. Manual Incomes
    for (const ing of ingresos) {
      items.push({
        id: ing.id,
        tipo: 'ingreso',
        fecha: ing.fecha ? ing.fecha.toISOString().split('T')[0] : ing.creado_en.toISOString().split('T')[0],
        monto: Number(ing.monto),
        descripcion: ing.descripcion || ing.observacion || 'Aporte / Ingreso al fondo',
        observacion: ing.observacion,
        periodo_nombre: ing.periodo?.nombre || null,
        creado_por_nombre: ing.creado_por?.nombre_completo || 'Gabriel Mosquera',
        creado_en: ing.creado_en,
        es_manual: true,
      });
    }

    // 3. Expenses
    for (const gst of gastos) {
      items.push({
        id: gst.id,
        tipo: 'egreso',
        fecha: gst.fecha ? gst.fecha.toISOString().split('T')[0] : gst.creado_en.toISOString().split('T')[0],
        monto: Number(gst.monto),
        descripcion: gst.descripcion,
        observacion: null,
        periodo_nombre: gst.periodo?.nombre || null,
        creado_por_nombre: gst.creado_por?.nombre_completo || null,
        creado_en: gst.creado_en,
        es_manual: true,
      });
    }

    // Sort chronologically (oldest to newest):
    // Incomes before expenses on the same date
    items.sort((a, b) => {
      const dateCmp = a.fecha.localeCompare(b.fecha);
      if (dateCmp !== 0) return dateCmp;
      if (a.tipo !== b.tipo) return a.tipo === 'ingreso' ? -1 : 1;
      return new Date(a.creado_en).getTime() - new Date(b.creado_en).getTime();
    });

    // Calculate running balance
    let runningBalance = 0;
    let totalIngresos = 0;
    let totalEgresos = 0;

    const movimientos = items.map((item) => {
      if (item.tipo === 'ingreso') {
        runningBalance += item.monto;
        totalIngresos += item.monto;
      } else {
        runningBalance -= item.monto;
        totalEgresos += item.monto;
      }
      return {
        ...item,
        saldo_resultante: runningBalance,
      };
    });

    return {
      campo_fondo: {
        id: campo.id,
        nombre: campo.nombre,
        slug: campo.slug,
        es_acumulable: campo.es_acumulable,
        es_transito: campo.es_transito,
        ente_superior_nombre: campo.ente_superior_nombre,
      },
      total_ingresos: totalIngresos,
      total_egresos: totalEgresos,
      saldo_actual: runningBalance,
      movimientos: movimientos.reverse(), // Return newest first for UI display
    };
  }

  async removeFondo(id: string, realizadoPor: string, userRol: string) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede eliminar fondos.");

    return this.prisma.$transaction(async (tx) => {
      const campo = await tx.campoPlantilla.findUnique({ where: { id } });
      if (!campo) throw new NotFoundException("Fondo no encontrado.");

      // Check if there are associated expenses
      const gastosCount = await tx.gasto.count({ where: { campo_fondo_id: id } });
      if (gastosCount > 0) {
        // Soft delete to preserve historical expense relations
        await tx.campoPlantilla.update({
          where: { id },
          data: { activo: false, es_fondo: false },
        });
      } else {
        await tx.campoPlantilla.delete({ where: { id } });
      }

      await this.historial.log(tx, {
        entidad: EntidadAuditoria.campo_plantilla,
        entidadId: id,
        accion: "eliminacion",
        valorAnterior: campo,
        realizadoPor,
      });

      return { success: true, message: "Fondo eliminado exitosamente." };
    });
  }

  async create(
    data: { descripcion: string; monto: number; fecha: string; periodo_id: string; campo_fondo_id: string },
    realizadoPor: string,
    userRol: string,
  ) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede registrar gastos.");

    const periodo = await this.prisma.periodo.findUnique({ where: { id: data.periodo_id } });
    if (!periodo) throw new NotFoundException("Periodo no encontrado.");
    if (periodo.estado === "cerrado") throw new BadRequestException("No se pueden registrar gastos en un periodo cerrado.");

    const campo = await this.prisma.campoPlantilla.findUnique({ where: { id: data.campo_fondo_id } });
    if (!campo) throw new NotFoundException("Campo fondo no encontrado.");
    if (!campo.es_fondo) throw new BadRequestException("La columna seleccionada no está configurada como un fondo de tesorería.");

    if (data.monto <= 0) throw new BadRequestException("El monto del gasto debe ser mayor a cero.");

    return this.prisma.$transaction(async (tx) => {
      const gasto = await tx.gasto.create({
        data: {
          descripcion: data.descripcion,
          monto: data.monto,
          fecha: new Date(data.fecha),
          periodo_id: data.periodo_id,
          campo_fondo_id: data.campo_fondo_id,
          creado_por_id: realizadoPor,
        },
        include: {
          campo_fondo: { select: { id: true, nombre: true, slug: true } },
          periodo: { select: { id: true, nombre: true } },
          creado_por: { select: { id: true, nombre_completo: true } },
        },
      });

      await this.historial.log(tx, {
        entidad: "gasto",
        entidadId: gasto.id,
        accion: "creacion",
        valorNuevo: gasto,
        realizadoPor,
      });

      return gasto;
    });
  }

  async update(
    id: string,
    data: { descripcion?: string; monto?: number; fecha?: string; campo_fondo_id?: string },
    realizadoPor: string,
    userRol: string,
  ) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede editar gastos.");

    return this.prisma.$transaction(async (tx) => {
      const original = await tx.gasto.findUnique({ where: { id } });
      if (!original) throw new NotFoundException("Gasto no encontrado.");

      if (data.campo_fondo_id) {
        const campo = await tx.campoPlantilla.findUnique({ where: { id: data.campo_fondo_id } });
        if (!campo) throw new NotFoundException("Campo fondo no encontrado.");
        if (!campo.es_fondo) throw new BadRequestException("La columna seleccionada no está configurada como un fondo de tesorería.");
      }

      if (data.monto !== undefined && data.monto <= 0) throw new BadRequestException("El monto debe ser mayor a cero.");

      const gasto = await tx.gasto.update({
        where: { id },
        data: {
          descripcion: data.descripcion,
          monto: data.monto,
          fecha: data.fecha ? new Date(data.fecha) : undefined,
          campo_fondo_id: data.campo_fondo_id,
        },
        include: {
          campo_fondo: { select: { id: true, nombre: true, slug: true } },
          periodo: { select: { id: true, nombre: true } },
          creado_por: { select: { id: true, nombre_completo: true } },
        },
      });

      await this.historial.log(tx, {
        entidad: "gasto",
        entidadId: id,
        accion: "actualizacion",
        valorAnterior: original,
        valorNuevo: gasto,
        realizadoPor,
      });

      return gasto;
    });
  }

  async remove(id: string, realizadoPor: string, userRol: string) {
    if (userRol !== "tesorero") throw new ForbiddenException("Solo el tesorero puede eliminar gastos.");

    return this.prisma.$transaction(async (tx) => {
      const original = await tx.gasto.findUnique({ where: { id } });
      if (!original) throw new NotFoundException("Gasto no encontrado.");

      await tx.gasto.delete({ where: { id } });

      await this.historial.log(tx, {
        entidad: "gasto",
        entidadId: id,
        accion: "eliminacion",
        valorAnterior: original,
        realizadoPor,
      });

      return original;
    });
  }
}

