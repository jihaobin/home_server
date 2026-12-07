import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { SQL } from 'drizzle-orm';
import type { GeoLocationService } from 'src/common/services/geo-location.service';
import type { OrderCheckinRepository } from './order-checkin.repository';
import { OrderCheckinService } from './order-checkin.service';
import type { OrderRepository } from './order.reposityro';
import type { OrderService } from './order.service';

jest.mock('sharp', () => jest.fn());

describe('OrderCheckinService geofence verification', () => {
    const token = 'test-checkin-token';
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const mockUserPoint = { sql: 'POINT(116.397 39.908)' } as unknown as SQL;
    const mockTx = { tx: true } as any;

    const createBaseRecord = () => ({
        id: 'checkin_1',
        orderId: 'order_1',
        tokenHash,
        status: 'pending' as const,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        verifiedAt: null,
        verifiedBy: null,
        verifiedGeom: null,
        createdAt: new Date(),
        updatedAt: new Date(),
    });

    const createBaseOrder = () => ({
        id: 'order_1',
        customerId: 'customer_1',
        status: 'paid' as const,
        assignment: {
            servicePersonnel: {
                userId: 'staff_1',
            },
        },
    });

    const createVerifyDto = () => ({
        orderId: 'order_1',
        token,
        longitude: 116.397,
        latitude: 39.908,
        staffId: 'staff_1',
    });

    const createFixture = (env: Record<string, string | undefined> = {}) => {
        const orderCheckinRepository = {
            findByTokenHash: jest.fn().mockResolvedValue(createBaseRecord()),
            updateStatus: jest.fn(),
            isWithinRange: jest.fn().mockResolvedValue(true),
            markPendingVerified: jest
                .fn()
                .mockResolvedValue({ id: 'checkin_1', status: 'verified' }),
        } as unknown as jest.Mocked<OrderCheckinRepository>;

        const orderRepository = {
            getOrderById: jest.fn().mockResolvedValue(createBaseOrder()),
            transaction: jest
                .fn()
                .mockImplementation(async (callback: (tx: any) => Promise<void>) =>
                    callback(mockTx),
                ),
            completeOrderAndIncrementServicedCount: jest
                .fn()
                .mockResolvedValue({ id: 'order_1', status: 'completed' }),
        } as unknown as jest.Mocked<OrderRepository>;

        const orderService = {
            handleOrderCompletionSideEffects: jest
                .fn()
                .mockResolvedValue(undefined),
        } as unknown as jest.Mocked<OrderService>;

        const geoLocationService = {
            createUserPoint: jest.fn().mockReturnValue(mockUserPoint),
            metersToDegrees: jest
                .fn()
                .mockImplementation((meters: number) => meters / 111000),
        } as unknown as jest.Mocked<GeoLocationService>;

        const configService = {
            get: jest.fn((key: string) => env[key]),
        } as unknown as jest.Mocked<ConfigService>;

        const service = new OrderCheckinService(
            orderCheckinRepository,
            orderRepository,
            orderService,
            geoLocationService,
            configService,
        );

        return {
            service,
            orderCheckinRepository,
            orderRepository,
            orderService,
            geoLocationService,
            configService,
        };
    };

    it('开关默认开启且超距时拦截打卡并抛出 BadRequestException', async () => {
        const {
            service,
            orderCheckinRepository,
            orderRepository,
            orderService,
            geoLocationService,
        } = createFixture();
        orderCheckinRepository.isWithinRange.mockResolvedValue(false);

        await expect(
            service.verifyCompletionConfirmation(createVerifyDto()),
        ).rejects.toThrow(new BadRequestException('尚未到达服务地点附近'));

        expect(geoLocationService.metersToDegrees).toHaveBeenCalledWith(150);
        expect(orderCheckinRepository.isWithinRange).toHaveBeenCalledWith(
            'order_1',
            mockUserPoint,
            150 / 111000,
        );
        expect(orderRepository.transaction).not.toHaveBeenCalled();
        expect(
            orderService.handleOrderCompletionSideEffects,
        ).not.toHaveBeenCalled();
    });

    it('开关开启且在围栏范围内时正常放行并完成订单', async () => {
        const {
            service,
            orderCheckinRepository,
            orderRepository,
            orderService,
        } = createFixture({
            ORDER_CHECKIN_GEOFENCE_ENABLED: 'true',
            ORDER_CHECKIN_DISTANCE_METERS: '200',
        });
        orderCheckinRepository.isWithinRange.mockResolvedValue(true);

        const result = await service.verifyCompletionConfirmation(
            createVerifyDto(),
        );

        expect(result.orderId).toBe('order_1');
        expect(result.status).toBe('verified');
        expect(result.verifiedAt).toBeInstanceOf(Date);
        expect(orderCheckinRepository.isWithinRange).toHaveBeenCalledWith(
            'order_1',
            mockUserPoint,
            200 / 111000,
        );
        expect(
            orderCheckinRepository.markPendingVerified,
        ).toHaveBeenCalledWith(
            'checkin_1',
            expect.objectContaining({
                verifiedBy: 'staff_1',
                verifiedGeom: mockUserPoint,
            }),
            mockTx,
        );
        expect(
            orderRepository.completeOrderAndIncrementServicedCount,
        ).toHaveBeenCalledWith('order_1', mockTx);
        expect(
            orderService.handleOrderCompletionSideEffects,
        ).toHaveBeenCalledWith(
            'order_1',
            expect.objectContaining({ id: 'order_1' }),
        );
    });

    it.each(['false', '0', ' FALSE '])(
        '开关显式关闭（%s）时跳过地理围栏校验直接放行',
        async (flagValue) => {
            const {
                service,
                orderCheckinRepository,
                orderRepository,
                orderService,
                geoLocationService,
            } = createFixture({
                ORDER_CHECKIN_GEOFENCE_ENABLED: flagValue,
            });
            orderCheckinRepository.isWithinRange.mockResolvedValue(false);

            const result = await service.verifyCompletionConfirmation(
                createVerifyDto(),
            );

            expect(result.orderId).toBe('order_1');
            expect(result.status).toBe('verified');
            expect(geoLocationService.metersToDegrees).not.toHaveBeenCalled();
            expect(orderCheckinRepository.isWithinRange).not.toHaveBeenCalled();
            expect(
                orderCheckinRepository.markPendingVerified,
            ).toHaveBeenCalledWith(
                'checkin_1',
                expect.objectContaining({
                    verifiedBy: 'staff_1',
                    verifiedGeom: mockUserPoint,
                }),
                mockTx,
            );
            expect(
                orderRepository.completeOrderAndIncrementServicedCount,
            ).toHaveBeenCalledWith('order_1', mockTx);
            expect(
                orderService.handleOrderCompletionSideEffects,
            ).toHaveBeenCalledTimes(1);
        },
    );

    it('开关配置为非法值时安全回退到默认开启并拦截超距打卡', async () => {
        const { service, orderCheckinRepository, orderRepository } =
            createFixture({
                ORDER_CHECKIN_GEOFENCE_ENABLED: 'maybe',
            });
        orderCheckinRepository.isWithinRange.mockResolvedValue(false);

        await expect(
            service.verifyCompletionConfirmation(createVerifyDto()),
        ).rejects.toThrow(new BadRequestException('尚未到达服务地点附近'));

        expect(orderCheckinRepository.isWithinRange).toHaveBeenCalledTimes(1);
        expect(orderRepository.transaction).not.toHaveBeenCalled();
    });
});
