# 叮咚上门（Home Server）— O2O 上门服务全栈平台

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6)](https://www.typescriptlang.org/)
[![NestJS](https://img.shields.io/badge/NestJS-11-E0234E)](https://nestjs.com/)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000)](https://nextjs.org/)
[![Expo](https://img.shields.io/badge/Expo-54%20%2F%20RN%200.81-000020)](https://expo.dev/)
[![Drizzle ORM](https://img.shields.io/badge/Drizzle%20ORM-0.44-C5F74F)](https://orm.drizzle.team/)
[![Turborepo](https://img.shields.io/badge/Turborepo-2.5-EF4444)](https://turbo.build/)

面向真实 O2O 上门服务场景的多端全栈平台（用户端「叮咚上门」、服务人员端「叮咚上单」、运营管理后台、官网介绍页与 NestJS 后端核心服务），采用 pnpm + Turborepo Monorepo 架构，完整覆盖 **双渠道支付/退款/打款、Redis Stream 订单超时关单与 DLQ 兜底、Outbox 事务通知编排、PostGIS 空间检索与打卡地理围栏、以及自研 Expo 原生模块集成**。

---

## 1. 工程总览与 5 端 Monorepo 架构

```mermaid
graph TB
    subgraph Clients["5 端应用（apps/）"]
        MU["apps/mobile-user<br/>叮咚上门 · Expo 54 / RN 0.81"]
        MW["apps/mobile-worker<br/>叮咚上单 · Expo 54 / RN 0.81"]
        AW["apps/admin-web<br/>运营管理后台 · Next.js 16"]
        MK["apps/marketing-web<br/>官网介绍页 / 博客 / 法律文档 · Next.js 16"]
    end

    subgraph Core["后端核心服务"]
        BE["apps/backend<br/>NestJS 11 · Drizzle ORM · better-auth · Socket.IO"]
        W1["OrderExpireScanner / Consumer<br/>订单超时关单 Worker"]
        W2["NotificationOutboxRelay / Relay<br/>Outbox 事务通知与多通道分发 Worker"]
    end

    subgraph Infra["基础设施与外部能力"]
        PG[("PostgreSQL + PostGIS + PGroonga")]
        RD[("Redis · ZSet / Stream / DLQ / Redlock")]
        S3["RustFS / S3 对象存储"]
        PAY["微信支付 v3 · 支付宝 SDK（支付 / 退款 / 打款）"]
        MSG["腾讯云推送 · 阿里云短信 / 语音外呼 · WebSocket"]
    end

    MU --> BE
    MW --> BE
    AW --> BE
    BE --> PG
    BE --> RD
    BE --> S3
    BE --> PAY
    W1 <--> RD
    W1 --> PG
    W1 --> PAY
    W2 <--> PG
    W2 <--> RD
    W2 --> MSG
```

### 5 端应用矩阵

| 应用目录 | Workspace 包名 | 产品形态 | 技术栈与核心职责 |
| --- | --- | --- | --- |
| `apps/backend` | `backend` | 后端 API & 异步 Worker | NestJS 11、Drizzle ORM 0.44、PostgreSQL + PostGIS + PGroonga、Redis (`ioredis` + Redlock)、`better-auth`、Socket.IO、Prometheus (`prom-client`) |
| `apps/admin-web` | `admin-web` | 运营管理后台 | Next.js 16 App Router、React 19、TanStack Query / Table / Form、订单管理、服务上下架与申诉审核、技师提现审批、类目抽成策略 |
| `apps/marketing-web` | `marketing-web` | 官网与下载介绍页 | Next.js 16、React 19、基于 `content/` 构建产品介绍、FAQ、博客与隐私/协议法律文档 |
| `apps/mobile-user` | `mobile-user` | 用户端 App（叮咚上门） | Expo 54 / React Native 0.81、Expo Router、NativeWind、腾讯定位与地图选址、预约下单、微信/支付宝收银台、完成确认二维码生成 |
| `apps/mobile-worker` | `mobile-work` | 服务人员端 App（叮咚上单） | Expo 54 / React Native 0.81、Expo Router、技师接单大厅、扫码核销与地理围栏打卡、收益账单、支付宝/微信商家转账提现、厂商推送 |

### 8 个共享 Workspace 包（`packages/`）

- `@repo/types`：前后端共享的业务类型定义与契约模型
- `@repo/utils`：跨端通用工具函数
- `@repo/hooks`：移动端定位（`useLocation`、`location-single.ts`）与通用 React Hooks
- `@repo/lib`：移动端原生支付/授权封装（`packages/lib/src/pay.ts`）与客户端库
- `@repo/web-ui`：基于 shadcn/ui 的 Web 组件库
- `@repo/mobile-ui`：基于 NativeWind 的移动端组件库与极光 Config Plugin
- `@repo/eslint-config` / `@repo/typescript-config`：Monorepo 统一静态检查与编译配置

---

## 2. 核心工程亮点与交易/异步链路

### 2.1 双渠道支付、退款与技师打款（微信 + 支付宝）

- **统一策略分发**：支付、退款、提现打款均通过 Dispatcher 抽象屏蔽渠道差异：
  - `PaymentDispatcher`：`AlipayPaymentProvider`、`WechatPaymentProvider`
  - `RefundDispatcher`：`AlipayRefundProvider`、`WechatRefundProvider`
  - `PayoutDispatcher`：`AlipayPayoutProvider`、`WechatPayoutProvider`
- **回调验签与幂等入账**：异步回调（`handlePaymentNotify` / `handleWechatRefundNotify` / `handleWechatPayoutNotify`）与客户端结果回传主动查单（`reportAndQueryPaymentStatus`）互补，配合 Redis 分布式锁（`lock:payment:order:{orderId}`）及状态机幂等检查，避免重复入账或重复退款。
- **分账、抽成与提现闭环**：订单完成后按类目抽成策略（`WorkerCategoryCommissionService`）生成收益流水；服务人员提现先冻结余额、走后台审核或渠道打款，支持支付宝转账及微信商家转账确认收款，退款时联动回滚对应收益。

### 2.2 Redis Stream 订单超时关单 + 死信队列（DLQ）兜底

订单支付超时关闭采用「**Delay ZSet 定时触发 + Redis Stream 消费者组 + DLQ**」两阶段链路：

1. 下单写入 Redis ZSet 延迟队列（`order:payment-expire`，score 为过期时间戳）；
2. `OrderExpireScannerService` 持有 Redis 分布式锁（`lock:order-expire-scanner`），通过 `BZPOPMIN` 精确拉取到期订单，并推入 Redis Stream（`stream:order-expired`）；
3. `OrderExpireConsumerService` 以消费者组（`order-expired-group`）批量拉取（`XREADGROUP BLOCK`），幂等校验订单仍为 `pending_payment` 后关闭微信未支付单、更新订单状态为 `payment_timeout`、标记待支付记录失败并触发超时通知；
4. 消费异常按二次退避重试（`attempt` 上限 3 次），超过上限自动投递至死信流（`stream:order-expired-dlq`）并 `XACK`，保留错误现场供告警与人工重放。

### 2.3 Transactional Outbox 多通道通知系统

为避免「业务数据已提交但通知投递丢失」的双写不一致问题，通知模块采用 Outbox 模式解耦：

1. `NotificationRepository.createNotification` 在单个 PostgreSQL 事务内原子写入 `notifications`、`notification_targets` 与 `notification_outbox`（`sent = false`）；
2. `NotificationOutboxRelayService` 轮询待发送记录，通过带租约超时的条件更新抢占锁后写入通知 Redis Stream，随后原子标记 `sent = true` 与通知状态 `queued`；
3. `NotificationRelayService` 消费通知流并交由 `NotificationDispatcher` 按用户偏好与通道回退策略分发至 **站内 WebSocket（Socket.IO）、腾讯云移动推送、阿里云短信、阿里云语音外呼**，并记录投递状态与 Prometheus 指标。

### 2.4 扫码核销与 PostGIS 打卡地理围栏

服务完成确认采用「用户端生成一次性 SHA-256 哈希二维码（默认 15 分钟有效）+ 技师端扫码核销 + 地理围栏校验」机制：

- 后端通过 PostGIS `ST_DWithin` 校验服务人员上报坐标与订单服务地址的距离，并将核销坐标持久化到 `order_checkins.verified_geom` 用于审计；
- 地理围栏支持通过环境变量灵活控制，**默认安全开启**：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ORDER_CHECKIN_GEOFENCE_ENABLED` | `true` | 是否开启完成打卡地理围栏拦截；仅显式设为 `false` 或 `0` 时关闭，非法配置自动安全回退为开启 |
| `ORDER_CHECKIN_DISTANCE_METERS` | `150` | 允许核销打卡的地理围栏半径（米） |
| `ORDER_CHECKIN_EXPIRE_MINUTES` | `15` | 订单完成确认二维码有效期（分钟） |

---

## 3. Expo 原生能力集成与开源模块

移动端基于 Expo 54 + Custom Dev Client（`newArchEnabled: true`），针对国内 O2O 应用高频刚需集成了以下自研/定制原生模块：

| 能力领域 | 实际集成包名与版本 | 使用位置 | 说明 / 开源地址 |
| --- | --- | --- | --- |
| 腾讯高精度定位 | `expo-qq-location`（用户端 `0.2.1` / 技师端 `^0.2.1`） | `packages/hooks/src/location-single.ts`、`useLocation.ts`、`apps/mobile-user/app/address/*` | 自研开源 Expo Module，含系统 `expo-location` 降级容错：[github.com/jihaobin/expo-qq-location](https://github.com/jihaobin/expo-qq-location) |
| 支付宝 App 支付与授权 | `native-expo-alipay`（用户端 & 技师端 `^1.0.0`） | `packages/lib/src/pay.ts`、`apps/mobile-*/app.json` | 自研开源 Expo Module，覆盖订单支付与技师收款账户 OAuth 授权：[github.com/jihaobin/expo-alipay](https://github.com/jihaobin/expo-alipay) |
| 微信登录 / 支付 / 商家转账 | `expo-wechat`（本地归档 `file:../../expo-wechat-0.2.6.tgz`） | `packages/lib/src/pay.ts`、`apps/mobile-user/hooks/useWechatPayResultListener.ts`、`apps/mobile-worker/hooks/useWechat*Listener.ts` | 封装微信 App 支付、OAuth 授权与商家转账确认收款 |
| 一键登录 & 厂商推送 | `jverification-react-native` (`^2.8.7`)、`@tencentcloud/react-native-push` (`^1.3.0`) | `packages/mobile-ui/plugins/withJVerification`、`apps/mobile-worker/plugins/withPushVendors` | 极光号码认证一键登录、腾讯云移动推送与厂商通道配置 |

---

## 4. 产品截图与上线展示

> 截图资源目录已预建于 [docs/assets/README.md](./docs/assets/README.md)（当前仅包含资产说明文档，真机与商店截图待补充；补齐对应 PNG 文件后可取消下方注释块恢复图片展示）。

| 展示模块 | 规划截图文件 | 状态 | 拟展示内容 |
| --- | --- | --- | --- |
| vivo 应用商店上架 | `docs/assets/vivo-store-listing.png` | 待补充 | vivo 应用商店在架详情页（含应用名、版本号、下载状态） |
| 用户端「叮咚上门」 | `docs/assets/mobile-user-home.png` | 待补充 | 用户端首页服务列表、定位选址与预约下单流程 |
| 技师端「叮咚上单」与打卡 | `docs/assets/mobile-worker-order-checkin.png` | 待补充 | 技师端接单大厅、扫码核销与地理围栏打卡界面 |
| 运营管理后台 | `docs/assets/admin-web-dashboard.png` | 待补充 | 运营管理后台（订单监控、提现审核、类目抽成配置） |

<!--
补齐上述 4 张截图并存入 docs/assets/ 后，可取消此注释替换为直接图片表格：
| vivo 应用商店上架 | 用户端「叮咚上门」 | 技师端「叮咚上单」与打卡 | 运营管理后台 |
| --- | --- | --- | --- |
| ![vivo 商店上架截图](./docs/assets/vivo-store-listing.png) | ![用户端首页与下单截图](./docs/assets/mobile-user-home.png) | ![技师端接单与打卡截图](./docs/assets/mobile-worker-order-checkin.png) | ![运营管理后台截图](./docs/assets/admin-web-dashboard.png) |
-->

---

## 5. 核心代码导航表

| 模块 / 能力 | 核心文件 | 职责说明 |
| --- | --- | --- |
| 订单核心服务 | `apps/backend/src/modules/order/order.service.ts` | 指定技师下单预览与创建、订单状态流转、改约/取消/完成、提醒调度 |
| 打卡与地理围栏 | `apps/backend/src/modules/order/order-checkin.service.ts` | 完成确认二维码签发、一次性 Token 核销、PostGIS 地理围栏校验与开关控制 |
| 订单超时扫描器 | `apps/backend/src/modules/order/workers/order-expire-scanner.service.ts` | Redis 分布式锁 + Delay ZSet (`BZPOPMIN`) 扫描到期订单并投递至 Stream |
| 订单超时消费者 | `apps/backend/src/modules/order/workers/order-expire-consumer.service.ts` | Redis Stream 消费者组关单、退避重试与 DLQ 兜底 |
| 支付/退款/提现核心 | `apps/backend/src/modules/pay/pay.service.ts` | 双渠道收单、异步回调幂等入账、退款结算、收益分账、技师绑卡与提现 |
| 支付策略分发器 | `apps/backend/src/modules/pay/providers/*.ts` | 微信/支付宝 Payment、Refund、Payout Provider 策略抽象与分发 |
| Outbox 事务发布与中继 | `apps/backend/src/modules/notification/notification.repository.ts`<br/>`apps/backend/src/modules/notification/workers/notification-outbox-relay.service.ts` | 通知与 Outbox 同库事务写入、轮询抢锁投递至通知 Redis Stream |
| 通知流消费与多通道分发 | `apps/backend/src/modules/notification/workers/notification-relay.service.ts`<br/>`apps/backend/src/modules/notification/notification.dispatcher.ts` | 消费通知流并按策略路由至 WebSocket、腾讯云推送、短信与语音通知 |
| 空间坐标工具 | `apps/backend/src/common/services/geo-location.service.ts` | SRID 4326 坐标构造、PostGIS `ST_DWithin` / `ST_DistanceSphere` 查询封装 |
| 移动端支付与定位封装 | `packages/lib/src/pay.ts`<br/>`packages/hooks/src/location-single.ts` | 支付宝/微信原生调用桥接、腾讯定位优先 + 系统定位自动降级 |

---

## 6. 快速开始与测试运行

### 环境要求

- **Node.js** >= 18、**pnpm** >= 9（仓库锁定 `pnpm@10.26.1`）
- **Docker & Docker Compose**（本地启动 PostgreSQL + PostGIS + PGroonga、Redis、RustFS）

### 本地启动流程

```bash
# 1. 安装依赖
pnpm install

# 2. 启动 PostgreSQL / Redis / RustFS 基础服务
docker-compose up -d

# 3. 合并生成各应用的 .env.development / .env.production
pnpm env:setup

# 4. 执行后端数据库迁移
pnpm --filter backend db:migration

# 5. 按需启动各端开发服务
pnpm backend:dev        # 后端 API（默认 http://localhost:5050）
pnpm admin:dev          # 运营管理后台（默认 http://localhost:3000）
pnpm marketing:dev      # 官网介绍页
pnpm mobile-user:dev    # 用户端 App（Expo）
pnpm mobile-worker:dev  # 服务人员端 App（Expo）
```

> 后端启动后可访问在线接口文档：Swagger UI `http://localhost:5050/api/docs`、Scalar UI `http://localhost:5050/api/scalar`。

### 测试与静态检查命令

```bash
# 首次运行单测前先构建共享类型包
pnpm --filter @repo/types --filter @repo/utils build

# 运行后端全量单元测试（Jest）
pnpm --filter backend test

# 单独运行打卡地理围栏开关单元测试
pnpm --filter backend test src/modules/order/order-checkin.service.spec.ts

# 单独运行订单核心单元测试
pnpm --filter backend test src/modules/order/order.service.spec.ts

# Monorepo 构建、Lint 与类型检查
pnpm build
pnpm lint
pnpm type-check
```
