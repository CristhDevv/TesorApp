import { JwtStrategy } from './jwt.strategy';
import { UnauthorizedException } from '@nestjs/common';

describe('JwtStrategy', () => {
  let strategy: JwtStrategy;
  const mockPrisma = {
    usuario: {
      findUnique: jest.fn(),
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    strategy = new JwtStrategy(mockPrisma as any);
  });

  it('debe validar y mapear un payload JWT válido para usuario activo', async () => {
    mockPrisma.usuario.findUnique.mockResolvedValue({
      id: 'user-id-123',
      correo: 'admin@tesorapp.com',
      rol: 'tesorero',
      iglesia_id: 'ig-123',
      nombre_completo: 'Administrador General',
      activo: true,
    });

    const payload = {
      sub: 'user-id-123',
      correo: 'admin@tesorapp.com',
      rol: 'tesorero',
      iglesiaId: 'ig-123',
      nombre: 'Administrador General',
    };

    const result = await strategy.validate(payload);

    expect(result).toEqual({
      userId: 'user-id-123',
      correo: 'admin@tesorapp.com',
      rol: 'tesorero',
      iglesiaId: 'ig-123',
      iglesia_id: 'ig-123',
      nombre: 'Administrador General',
    });
  });

  it('debe lanzar UnauthorizedException si el usuario está inactivo o no existe', async () => {
    mockPrisma.usuario.findUnique.mockResolvedValue({
      id: 'user-id-123',
      activo: false,
    });

    await expect(
      strategy.validate({ sub: 'user-id-123', correo: 'admin@tesorapp.com' }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('debe lanzar UnauthorizedException si falta sub en el payload', async () => {
    const invalidPayload = {
      correo: 'admin@tesorapp.com',
      rol: 'tesorero',
    };

    await expect(strategy.validate(invalidPayload)).rejects.toThrow(UnauthorizedException);
  });

  it('debe lanzar UnauthorizedException si falta correo en el payload', async () => {
    const invalidPayload = {
      sub: 'user-id-123',
      rol: 'tesorero',
    };

    await expect(strategy.validate(invalidPayload)).rejects.toThrow(UnauthorizedException);
  });
});
