import { Test, TestingModule } from '@nestjs/testing';
import { GastosService } from './gastos.service';
import { PrismaService } from '../prisma/prisma.service';
import { HistorialService } from '../historial/historial.service';
import { ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';

describe('GastosService', () => {
  let service: GastosService;
  let prisma: PrismaService;
  let historial: HistorialService;

  const mockPrismaService = {
    gasto: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      groupBy: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    periodo: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
    campoPlantilla: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
    },
    valor: {
      groupBy: jest.fn(),
      findMany: jest.fn(),
    },
    ingresoFondo: {
      findMany: jest.fn(),
    },
    iglesia: {
      findMany: jest.fn(),
    },
    $transaction: jest.fn((callback) => callback(mockPrismaService)),
  };

  const mockHistorialService = {
    log: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GastosService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: HistorialService, useValue: mockHistorialService },
      ],
    }).compile();

    service = module.get<GastosService>(GastosService);
    prisma = module.get<PrismaService>(PrismaService);
    historial = module.get<HistorialService>(HistorialService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('debe estar definido', () => {
    expect(service).toBeDefined();
  });

  describe('findAll & findOne', () => {
    it('findAll debe consultar gastos con filtros opcionales', async () => {
      mockPrismaService.gasto.findMany.mockResolvedValue([{ id: 'g1', monto: 50000 }]);

      const result = await service.findAll('p1', 'f1');
      expect(result).toEqual([{ id: 'g1', monto: 50000 }]);
      expect(mockPrismaService.gasto.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { periodo_id: 'p1', campo_fondo_id: 'f1' },
        }),
      );
    });

    it('findOne debe retornar gasto si existe', async () => {
      mockPrismaService.gasto.findUnique.mockResolvedValue({ id: 'g1', monto: 50000 });

      const result = await service.findOne('g1');
      expect(result).toEqual({ id: 'g1', monto: 50000 });
    });

    it('findOne debe lanzar NotFoundException si no existe', async () => {
      mockPrismaService.gasto.findUnique.mockResolvedValue(null);

      await expect(service.findOne('g999')).rejects.toThrow(NotFoundException);
    });
  });

  describe('getResumen', () => {
    it('debe lanzar BadRequestException si falta periodoId', async () => {
      await expect(service.getResumen('')).rejects.toThrow(BadRequestException);
    });

    it('debe lanzar NotFoundException si periodo no existe', async () => {
      mockPrismaService.periodo.findUnique.mockResolvedValue(null);
      await expect(service.getResumen('p-invalido')).rejects.toThrow(NotFoundException);
    });

    it('debe calcular resumen de fondos, gastos y saldos por periodo y acumulado', async () => {
      mockPrismaService.periodo.findUnique.mockResolvedValue({
        id: 'p1',
        fecha_fin: new Date(2026, 0, 31),
      });
      mockPrismaService.periodo.findMany.mockResolvedValue([{ id: 'p1' }]);
      mockPrismaService.campoPlantilla.findMany.mockResolvedValue([
        {
          id: 'f1',
          nombre: 'Fondo Templo',
          slug: 'fondo_templo',
          es_acumulable: true,
          es_transito: false,
          ente_superior_nombre: null,
          seccion: 'Fondos',
          orden: 1,
        },
      ]);
      mockPrismaService.ingresoFondo.findMany.mockResolvedValue([]);
      mockPrismaService.iglesia.findMany.mockResolvedValue([
        { id: 'ig-1', tabla: { campos: [{ campo_id: 'f1' }] } },
      ]);
      mockPrismaService.gasto.groupBy
        .mockResolvedValueOnce([{ campo_fondo_id: 'f1', _sum: { monto: 20000 } }]) // periodGastos
        .mockResolvedValueOnce([{ campo_fondo_id: 'f1', _sum: { monto: 20000 } }]); // accumGastos
      mockPrismaService.valor.findMany.mockResolvedValue([
        {
          iglesia_id: 'ig-1',
          campo_id: 'f1',
          periodo_id: 'p1',
          valor_manual: 100000,
          valor_calculado: null,
        },
      ]);

      const resumen = await service.getResumen('p1');

      expect(resumen).toHaveLength(1);
      expect(resumen[0]).toEqual(
        expect.objectContaining({
          campo_fondo_id: 'f1',
          fondo_periodo: 100000,
          gastos_periodo: 20000,
          saldo_periodo: 80000,
          fondo_acumulado: 100000,
          gastos_acumulados: 20000,
          saldo_disponible: 80000,
        }),
      );
    });

    it('no debe duplicar campos calculados sobrescritos ni sumar valores de tablas que no incluyen el fondo', async () => {
      mockPrismaService.periodo.findUnique.mockResolvedValue({
        id: 'p1',
        fecha_fin: new Date(2026, 0, 31),
      });
      mockPrismaService.periodo.findMany.mockResolvedValue([{ id: 'p1' }]);
      mockPrismaService.campoPlantilla.findMany.mockResolvedValue([
        {
          id: 'f1',
          nombre: 'Fondo Nacional',
          slug: 'fondo_nacional',
          es_acumulable: true,
          es_transito: true,
          ente_superior_nombre: 'Nacional',
          seccion: 'Ingresos',
          orden: 1,
          visible_para_tesorero: true,
          visible_para_iglesia: true,
        },
      ]);
      mockPrismaService.ingresoFondo.findMany
        .mockResolvedValueOnce([
          { campo_fondo_id: 'f1', monto: 5000 },
          { campo_fondo_id: 'f1', monto: 3000 },
        ])
        .mockResolvedValueOnce([
          { campo_fondo_id: 'f1', monto: 5000, fecha: new Date(2026, 0, 10) },
          { campo_fondo_id: 'f1', monto: 3000, fecha: new Date(2026, 0, 12) },
        ]);
      mockPrismaService.iglesia.findMany.mockResolvedValue([
        { id: 'ig-zona52', tabla: { campos: [{ campo_id: 'f1' }] } },
        { id: 'ig-campos', tabla: { campos: [{ campo_id: 'other-col' }] } },
      ]);
      mockPrismaService.gasto.groupBy
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      mockPrismaService.valor.findMany.mockResolvedValue([
        // Overridden calculated field: both valor_manual and valor_calculado are 100000 -> must count ONCE (100000)
        { iglesia_id: 'ig-zona52', campo_id: 'f1', periodo_id: 'p1', valor_manual: 100000, valor_calculado: 100000 },
        // Background-calculated value for Campos Blancos (table doesn't have f1) -> must be ignored
        { iglesia_id: 'ig-campos', campo_id: 'f1', periodo_id: 'p1', valor_manual: null, valor_calculado: 50000 },
      ]);

      const resumen = await service.getResumen('p1');

      expect(resumen[0].fondo_periodo).toBe(108000);
      expect(resumen[0].total_fondo).toBe(108000);
    });

    it('debe soportar periodoId="all" para calcular el histórico total desde el primer registro', async () => {
      mockPrismaService.periodo.findMany.mockResolvedValue([{ id: 'p1' }, { id: 'p2' }]);
      mockPrismaService.campoPlantilla.findMany.mockResolvedValue([
        {
          id: 'f1',
          nombre: '3%',
          slug: 'c_3_porciento',
          es_acumulable: true,
          es_transito: false,
          ente_superior_nombre: null,
          seccion: 'Ingresos',
          orden: 1,
          visible_para_tesorero: true,
          visible_para_iglesia: true,
        },
      ]);
      mockPrismaService.ingresoFondo.findMany.mockResolvedValue([
        { campo_fondo_id: 'f1', monto: 50000, fecha: new Date(2026, 0, 5) },
      ]);
      mockPrismaService.iglesia.findMany.mockResolvedValue([
        { id: 'ig-1', tabla: { campos: [{ campo_id: 'f1' }] } },
      ]);
      mockPrismaService.gasto.groupBy
        .mockResolvedValueOnce([{ campo_fondo_id: 'f1', _sum: { monto: 30000 } }])
        .mockResolvedValueOnce([{ campo_fondo_id: 'f1', _sum: { monto: 30000 } }]);
      mockPrismaService.valor.findMany.mockResolvedValue([
        { iglesia_id: 'ig-1', campo_id: 'f1', periodo_id: 'p1', valor_manual: null, valor_calculado: 100000 },
        { iglesia_id: 'ig-1', campo_id: 'f1', periodo_id: 'p2', valor_manual: null, valor_calculado: 200000 },
      ]);

      const resumen = await service.getResumen('all');

      expect(resumen[0].fondo_periodo).toBe(350000);
      expect(resumen[0].total_fondo).toBe(350000);
      expect(resumen[0].gastos_periodo).toBe(30000);
      expect(resumen[0].saldo_disponible).toBe(320000);
    });

    it('debe sumar el 10% únicamente de la tabla Campos Blancos al fondo 3% sin incluir ZONA 52', async () => {
      mockPrismaService.periodo.findUnique.mockResolvedValue({
        id: 'p1',
        fecha_fin: new Date(2026, 0, 31),
      });
      mockPrismaService.periodo.findMany.mockResolvedValue([{ id: 'p1' }]);
      mockPrismaService.campoPlantilla.findMany
        .mockResolvedValueOnce([
          {
            id: 'f-3',
            nombre: '3%',
            slug: 'c_3_porciento',
            es_acumulable: true,
            es_transito: false,
            ente_superior_nombre: null,
            seccion: 'Ingresos',
            orden: 1,
            visible_para_tesorero: true,
            visible_para_iglesia: true,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'c-10',
            nombre: '10%',
            slug: 'c_10_porciento',
          },
        ]);
      mockPrismaService.ingresoFondo.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      mockPrismaService.iglesia.findMany.mockResolvedValue([
        {
          id: 'ig-cb',
          tabla: {
            nombre: 'Campos Blancos',
            campos: [{ campo_id: 'f-3' }, { campo_id: 'c-10' }],
          },
        },
        {
          id: 'ig-z52',
          tabla: {
            nombre: 'ZONA 52',
            campos: [{ campo_id: 'f-3' }, { campo_id: 'c-10' }],
          },
        },
      ]);
      mockPrismaService.gasto.groupBy
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      mockPrismaService.valor.findMany.mockResolvedValue([
        { iglesia_id: 'ig-cb', campo_id: 'f-3', periodo_id: 'p1', valor_manual: null, valor_calculado: 100000 },
        { iglesia_id: 'ig-cb', campo_id: 'c-10', periodo_id: 'p1', valor_manual: null, valor_calculado: 300000 },
        { iglesia_id: 'ig-z52', campo_id: 'f-3', periodo_id: 'p1', valor_manual: null, valor_calculado: 200000 },
        { iglesia_id: 'ig-z52', campo_id: 'c-10', periodo_id: 'p1', valor_manual: null, valor_calculado: 500000 },
      ]);

      const resumen = await service.getResumen('p1');

      expect(resumen).toHaveLength(1);
      // 100000 (3% CB) + 200000 (3% Z52) + 300000 (10% CB) = 600000; 500000 (10% Z52) must be excluded
      expect(resumen[0].fondo_periodo).toBe(600000);
      expect(resumen[0].total_fondo).toBe(600000);
    });
  });

  describe('create', () => {
    it('debe denegar creación si el rol no es tesorero', async () => {
      await expect(
        service.create(
          {
            descripcion: 'Reparación techo',
            monto: 50000,
            fecha: '2026-01-15',
            periodo_id: 'p1',
            campo_fondo_id: 'f1',
          },
          'u1',
          'iglesia',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('debe rechazar creación si el periodo está cerrado', async () => {
      mockPrismaService.periodo.findUnique.mockResolvedValue({ id: 'p1', estado: 'cerrado' });

      await expect(
        service.create(
          {
            descripcion: 'Reparación',
            monto: 50000,
            fecha: '2026-01-15',
            periodo_id: 'p1',
            campo_fondo_id: 'f1',
          },
          'u1',
          'tesorero',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('debe rechazar creación si el campo no está configurado como fondo', async () => {
      mockPrismaService.periodo.findUnique.mockResolvedValue({ id: 'p1', estado: 'abierto' });
      mockPrismaService.campoPlantilla.findUnique.mockResolvedValue({ id: 'c1', es_fondo: false });

      await expect(
        service.create(
          {
            descripcion: 'Reparación',
            monto: 50000,
            fecha: '2026-01-15',
            periodo_id: 'p1',
            campo_fondo_id: 'c1',
          },
          'u1',
          'tesorero',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('debe rechazar creación si el monto es menor o igual a cero', async () => {
      mockPrismaService.periodo.findUnique.mockResolvedValue({ id: 'p1', estado: 'abierto' });
      mockPrismaService.campoPlantilla.findUnique.mockResolvedValue({ id: 'f1', es_fondo: true });

      await expect(
        service.create(
          {
            descripcion: 'Reparación',
            monto: 0,
            fecha: '2026-01-15',
            periodo_id: 'p1',
            campo_fondo_id: 'f1',
          },
          'u1',
          'tesorero',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('debe crear gasto y registrar auditoría exitosamente', async () => {
      mockPrismaService.periodo.findUnique.mockResolvedValue({ id: 'p1', estado: 'abierto' });
      mockPrismaService.campoPlantilla.findUnique.mockResolvedValue({ id: 'f1', es_fondo: true });
      const createdGasto = { id: 'g1', monto: 50000, descripcion: 'Reparación' };
      mockPrismaService.gasto.create.mockResolvedValue(createdGasto);

      const res = await service.create(
        {
          descripcion: 'Reparación',
          monto: 50000,
          fecha: '2026-01-15',
          periodo_id: 'p1',
          campo_fondo_id: 'f1',
        },
        'u1',
        'tesorero',
      );

      expect(res).toEqual(createdGasto);
      expect(mockHistorialService.log).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          entidad: 'gasto',
          accion: 'creacion',
        }),
      );
    });
  });

  describe('update & remove', () => {
    it('update debe denegar acceso a no tesoreros', async () => {
      await expect(service.update('g1', { monto: 1000 }, 'u1', 'iglesia')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('remove debe eliminar gasto y auditar', async () => {
      const original = { id: 'g1', monto: 50000 };
      mockPrismaService.gasto.findUnique.mockResolvedValue(original);
      mockPrismaService.gasto.delete.mockResolvedValue(original);

      const res = await service.remove('g1', 'u1', 'tesorero');
      expect(res).toEqual(original);
      expect(mockPrismaService.gasto.delete).toHaveBeenCalledWith({ where: { id: 'g1' } });
      expect(mockHistorialService.log).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          entidad: 'gasto',
          accion: 'eliminacion',
        }),
      );
    });
  });
});
