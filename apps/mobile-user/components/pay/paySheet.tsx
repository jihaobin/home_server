import { useCreateDesignatedOrder } from "@repo/hooks/api/order";
import { Text } from "@repo/mobile-ui/components/ui/text";
import type { CreateDesignatedOrder } from "@repo/types";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { toast } from "@repo/mobile-ui/lib/toast";
import { useOrderPayment } from "@/hooks/useOrderPayment";
import {
    PaymentMethodSheet,
    type SupportedMobilePaymentMethod,
} from "./PaymentMethodSheet";

export interface PaySheetProps {
    visible: boolean;
    onClose: () => void;
    orderData: CreateDesignatedOrder;
    totalAmount: number;
    onPaymentSuccess?: (orderId: string) => void;
    onPaymentFailed?: (orderId: string, message: string) => void;
    onPaymentCancelled?: () => void;
}

export function PaySheet({
    visible,
    onClose,
    orderData,
    totalAmount,
    onPaymentSuccess,
    onPaymentFailed,
    onPaymentCancelled,
}: PaySheetProps) {
    const router = useRouter();
    const [selectedPayment, setSelectedPayment] =
        useState<SupportedMobilePaymentMethod>("wechat_pay");
    const [isCreatingOrder, setIsCreatingOrder] = useState(false);
    const [isLaunchingPayment, setIsLaunchingPayment] = useState(false);
    const processingRef = useRef(false);
    const launchOverlayTimeoutRef = useRef<ReturnType<
        typeof setTimeout
    > | null>(null);

    const { mutateAsync: createOrderAsync } = useCreateDesignatedOrder();
    const { payOrder, isPaying } = useOrderPayment();

    const isProcessingPayment = isCreatingOrder || isPaying;

    useEffect(() => {
        if (visible) {
            setSelectedPayment("wechat_pay");
        }
    }, [visible]);

    const waitForModalDismissal = () =>
        new Promise<void>((resolve) => setTimeout(resolve, 250));

    const showLaunchOverlay = () => {
        if (launchOverlayTimeoutRef.current) {
            clearTimeout(launchOverlayTimeoutRef.current);
            launchOverlayTimeoutRef.current = null;
        }

        setIsLaunchingPayment(true);
        launchOverlayTimeoutRef.current = setTimeout(() => {
            setIsLaunchingPayment(false);
            launchOverlayTimeoutRef.current = null;
        }, 2500);
    };

    const hideLaunchOverlay = () => {
        if (launchOverlayTimeoutRef.current) {
            clearTimeout(launchOverlayTimeoutRef.current);
            launchOverlayTimeoutRef.current = null;
        }

        setIsLaunchingPayment(false);
    };

    useEffect(() => {
        return () => {
            if (launchOverlayTimeoutRef.current) {
                clearTimeout(launchOverlayTimeoutRef.current);
                launchOverlayTimeoutRef.current = null;
            }
        };
    }, []);

    // 处理支付
    const handlePayment = async () => {
        if (!selectedPayment) {
            toast.error("请选择支付方式");
            return;
        }

        if (isProcessingPayment || processingRef.current) {
            return;
        }

        processingRef.current = true;

        try {
            setIsCreatingOrder(true);
            const createdOrderResponse = await createOrderAsync(orderData);

            const {
                orderId: createdOrderId,
                pricing,
                paymentExpiresAt,
            } = createdOrderResponse.data;
            const payableAmount = pricing.totalAmount;
            // 关闭模态框并等待卸载，再跳转到外部支付，避免回调时原生视图仍在绘制
            showLaunchOverlay();
            onClose();
            await waitForModalDismissal();
            const paymentResult = await payOrder({
                orderId: createdOrderId,
                displayAmount: payableAmount,
                paymentExpiresAt,
                payType: selectedPayment,
            });

            if (paymentResult.success) {
                onPaymentSuccess?.(createdOrderId);
                router.push({
                    pathname: "/servicePersonnel/payment-result",
                    params: {
                        success: "true",
                        orderId: createdOrderId,
                        amount: payableAmount.toFixed(2),
                        paymentMethod: selectedPayment,
                    },
                });
                return;
            }

            if (paymentResult.action === "cancelled") {
                onPaymentCancelled?.();
                router.push({
                    pathname: "/(tabs)/orders",
                    params: {
                        requestId: String(Date.now()),
                    },
                });
                return;
            }

            if (paymentResult.action === "pending") {
                onPaymentCancelled?.();
                router.push({
                    pathname: "/(tabs)/orders",
                    params: {
                        requestId: String(Date.now()),
                    },
                });
                return;
            }

            if (paymentResult.action === "external_pending") {
                return;
            }

            const failureMessage =
                paymentResult.message ?? "支付失败，请稍后重试";
            onPaymentFailed?.(createdOrderId, failureMessage);
            router.push({
                pathname: "/servicePersonnel/payment-result",
                params: {
                    success: "false",
                    orderId: createdOrderId,
                    amount: payableAmount.toFixed(2),
                    paymentMethod: selectedPayment,
                    message: failureMessage,
                },
            });
        } catch (error) {
            const message =
                error instanceof Error
                    ? error.message
                    : "创建订单失败，请稍后重试";
            toast.error(message);
        } finally {
            setIsCreatingOrder(false);
            hideLaunchOverlay();
            processingRef.current = false;
        }
    };

    return (
        <>
            <PaymentMethodSheet
                visible={visible}
                onClose={onClose}
                totalAmount={totalAmount}
                selectedPayment={selectedPayment}
                onSelectPayment={setSelectedPayment}
                onConfirm={() => {
                    void handlePayment();
                }}
                isProcessingPayment={isProcessingPayment}
            />
            {isLaunchingPayment ? (
                <View
                    className="absolute inset-0 items-center justify-center"
                    pointerEvents="auto"
                    style={{ backgroundColor: "rgba(0, 0, 0, 0.35)" }}
                >
                    <View className="items-center rounded-2xl bg-card px-6 py-5">
                        <ActivityIndicator size="large" />
                        <Text className="mt-3 text-sm text-foreground">
                            支付中，请稍候...
                        </Text>
                    </View>
                </View>
            ) : null}
        </>
    );
}
