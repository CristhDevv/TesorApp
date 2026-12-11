import { Test, TestingModule } from '@nestjs/testing';
import { AiService } from './ai.service';
import { PrismaService } from '../prisma/prisma.service';
import { ValoresService } from '../valores/valores.service';
import { GastosService } from '../gastos/gastos.service';

describe('AiService', () => {
  let service: AiService;

  const mockPrisma = {
    periodo: { findMany: jest.fn().mockResolvedValue([]) },
    tabla: { findMany: jest.fn().mockResolvedValue([]) },
    iglesia: { findMany: jest.fn().mockResolvedValue([]) },
    gasto: { findMany: jest.fn().mockResolvedValue([]) },
    ingresoFondo: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const mockValores = { findTableValues: jest.fn() };
  const mockGastos = { getResumen: jest.fn().mockResolvedValue([]) };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AiService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ValoresService, useValue: mockValores },
        { provide: GastosService, useValue: mockGastos },
      ],
    }).compile();

    service = module.get<AiService>(AiService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('debe estar definido', () => {
    expect(service).toBeDefined();
  });

  describe('askCopilot', () => {
    const mockContext = {
      periodName: 'Enero 2026',
      columns: [
        { id: 'c1', nombre: 'Total Ingresos' },
        { id: 'c2', nombre: 'Misiones' },
      ],
      rows: [
        {
          iglesia_id: 'ig-1',
          iglesia_nombre: 'Sede Central',
          valores: [
            { campo_id: 'c1', valor_manual: 1000000, modo_calculo: 'manual' },
            { campo_id: 'c2', valor_manual: 250000, modo_calculo: 'manual' },
          ],
        },
      ],
    };

    it('debe retornar advertencia si no hay períodos o tablas configuradas', async () => {
      mockPrisma.periodo.findMany.mockResolvedValue([]);
      mockPrisma.tabla.findMany.mockResolvedValue([]);

      const result = await service.askCopilot('¿Cuál es el balance?', [], mockContext);

      expect(result.text).toContain('No hay períodos o tablas contables configuradas');
      expect(result.modelUsed).toContain('TesorApp Engine');
    });

    it('debe calcular consolidado con TesorApp Engine cuando hay períodos y tablas', async () => {
      mockPrisma.periodo.findMany.mockResolvedValue([
        { id: 'p1', nombre: 'Enero 2026', fecha_inicio: new Date('2026-01-01'), estado: 'abierto' },
      ]);
      mockPrisma.tabla.findMany.mockResolvedValue([{ id: 't1', nombre: 'Zona 52' }]);
      mockPrisma.iglesia.findMany.mockResolvedValue([{ id: 'ig-1', nombre: 'Sede Central', tabla: { id: 't1', nombre: 'Zona 52' } }]);
      mockValores.findTableValues.mockResolvedValue({
        columnas: [{ id: 'c1', nombre: 'Diezmos', slug: 'diezmos', modo_calculo: 'manual', seccion: 'Ingresos' }],
        filas: [
          {
            iglesia_id: 'ig-1',
            iglesia_nombre: 'Sede Central',
            valores: [{ campo_id: 'c1', valor_manual: 1000000, modo_calculo: 'manual' }],
          },
        ],
      });

      const result = await service.askCopilot('enero', [], mockContext);

      expect(result.modelUsed).toContain('TesorApp Engine');
      expect(result.text).toContain('Enero 2026');
    });
  });
});
